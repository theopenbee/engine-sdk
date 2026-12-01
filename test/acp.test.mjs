import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore, openSessionStore, runAcp } from "../dist/index.js";

const root = mkdtempSync(join(tmpdir(), "engine-sdk-acp-"));
after(() => rmSync(root, { recursive: true, force: true }));
const fixture = fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url));
const OPENBEE_ID = "6f1c5a52-0000-4000-8000-000000000000";
let seq = 0;

const chunk = (messageId, text) => ({ update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });
const state = (value, extra = {}) => ({ update: { sessionUpdate: "state_update", state: value, ...extra } });
const idle = (stopReason = "end_turn", extra = {}) => state("idle", { stopReason, background: [], ...extra });

async function run(scenario, options = {}) {
  const dir = join(root, `case-${++seq}`);
  mkdirSync(dir, { recursive: true });
  const scenarioPath = join(dir, "scenario.json");
  const record = join(dir, "record.jsonl");
  const store = options.store ?? openSessionStore(join(dir, "sessions"));
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const logPath = join(dir, "logs", "exec.log");
  const result = await runAcp({
    agent: "fake",
    command: process.execPath,
    args: [fixture],
    cwd: dir,
    env: { ACP_SCENARIO: scenarioPath, ACP_RECORD: record, ...(options.env ?? {}) },
    prompt: options.prompt ?? "hello",
    logPath,
    sessions: store,
    sessionId: OPENBEE_ID,
    resume: options.resume ?? false,
    model: options.model,
    mcp: options.mcp,
    clientInfo: { name: "test", version: "0" },
    idleGraceMs: 50,
  });
  const sent = existsSync(record)
    ? readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  return { result, sent, log, store, dir };
}

const methods = (sent) => sent.filter((m) => m.method).map((m) => m.method);
const sentOf = (sent, method) => sent.find((m) => m.method === method);

test("new session: reply is the last agent message", async () => {
  const { result, sent, log, store } = await run({
    newSession: "s_1",
    turn: [state("running"), chunk("a1", "Hel"), chunk("a1", "lo"), chunk("a2", "Done"), idle()],
  });
  assert.deepEqual(result, { text: "Done" });
  assert.equal(store.get(OPENBEE_ID), "s_1");
  assert.deepEqual(methods(sent), ["initialize", "session/new", "session/prompt"]);
  assert.equal(sentOf(sent, "initialize").params.protocolVersion, 2);
  assert.deepEqual(sentOf(sent, "session/prompt").params.prompt, [{ type: "text", text: "hello" }]);
  const lines = log.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.session === "s_1"));
  assert.ok(lines.every((line) => typeof line.at === "number"));
  assert.ok(lines.some((line) => line.msg?.params?.update?.sessionUpdate === "agent_message_chunk"));
});

test("resume uses the stored session", async () => {
  const store = new SessionStore(join(root, "resume-store"));
  openSessionStore(store.dir).set(OPENBEE_ID, "s_old");
  const { result, sent } = await run({ sessions: ["s_old"], turn: [state("running"), chunk("a1", "again"), idle()] }, { store, resume: true });
  assert.deepEqual(result, { text: "again" });
  assert.deepEqual(methods(sent), ["initialize", "session/resume", "session/prompt"]);
  assert.equal(sentOf(sent, "session/resume").params.sessionId, "s_old");
});

test("resume of a lost session starts a new one", async () => {
  const store = openSessionStore(join(root, "lost-store"));
  store.set(OPENBEE_ID, "s_gone");
  const { result, sent } = await run({ newSession: "s_fresh", turn: [state("running"), chunk("a1", "new"), idle()] }, { store, resume: true });
  assert.deepEqual(result, { text: "new" });
  assert.deepEqual(methods(sent), ["initialize", "session/resume", "session/new", "session/prompt"]);
  assert.equal(store.get(OPENBEE_ID), "s_fresh");
});

test("resume false ignores a stored session", async () => {
  const store = openSessionStore(join(root, "fresh-store"));
  store.set(OPENBEE_ID, "s_old");
  const { sent } = await run({ newSession: "s_2", sessions: ["s_old"], turn: [idle()] }, { store });
  assert.deepEqual(methods(sent), ["initialize", "session/new", "session/prompt"]);
  assert.equal(store.get(OPENBEE_ID), "s_2");
});

test("model is set after the session opens", async () => {
  const ok = await run({ models: ["x/y"], turn: [chunk("a1", "ok"), idle()] }, { model: "x/y" });
  assert.deepEqual(ok.result, { text: "ok" });
  assert.deepEqual(methods(ok.sent), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
  assert.deepEqual(sentOf(ok.sent, "session/set_config_option").params, { sessionId: "s_new", configId: "model", type: "id", value: "x/y" });

  const bad = await run({ models: ["x/y"], turn: [idle()] }, { model: "nope/z" });
  assert.equal(bad.result.text, "");
  assert.match(bad.result.error, /unknown model/);
  assert.ok(!methods(bad.sent).includes("session/prompt"));
});

test("mcp server passed only when advertised", async () => {
  const mcp = { name: "openbee", url: "http://127.0.0.1:19876/mcp", api_key_env: "ACP_TEST_KEY" };
  process.env.ACP_TEST_KEY = "secret-123";
  try {
    const on = await run({ mcp: true, turn: [idle()] }, { mcp });
    assert.deepEqual(sentOf(on.sent, "session/new").params.mcpServers, [
      { type: "http", name: "openbee", url: mcp.url, headers: [{ name: "Authorization", value: "Bearer secret-123" }] },
    ]);
    assert.ok(!on.log.includes("secret-123"));
    const off = await run({ mcp: false, turn: [idle()] }, { mcp });
    assert.deepEqual(sentOf(off.sent, "session/new").params.mcpServers, []);
  } finally {
    delete process.env.ACP_TEST_KEY;
  }
});

test("mcp without api key", async () => {
  const mcp = { name: "openbee", url: "http://127.0.0.1:19876/mcp", api_key_env: "ACP_TEST_MISSING_KEY" };
  const { sent } = await run({ mcp: true, turn: [idle()] }, { mcp });
  assert.deepEqual(sentOf(sent, "session/new").params.mcpServers, [{ type: "http", name: "openbee", url: mcp.url, headers: [] }]);
});

test("permission request picks allow_once", async () => {
  const ask = (options) => ({ request: { method: "session/request_permission", params: { sessionId: "s_new", title: "write a.txt", options } } });
  const { sent } = await run({
    turn: [
      ask([
        { optionId: "no", name: "Reject", kind: "reject_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "yes", name: "Allow", kind: "allow_once" },
      ]),
      ask([{ optionId: "always", name: "Always", kind: "allow_always" }]),
      ask([{ optionId: "no", name: "Reject", kind: "reject_once" }]),
      idle(),
    ],
  });
  const replies = sent.filter((m) => m.method === undefined).map((m) => m.result);
  assert.deepEqual(replies, [
    { outcome: { outcome: "selected", optionId: "yes" } },
    { outcome: { outcome: "selected", optionId: "always" } },
    { outcome: { outcome: "cancelled" } },
  ]);
});

test("unknown agent request", async () => {
  const { result, sent } = await run({
    turn: [{ request: { method: "fs/read_text_file", params: { sessionId: "s_new", path: "/etc/hosts" } } }, chunk("a1", "fine"), idle()],
  });
  assert.deepEqual(result, { text: "fine" });
  const answer = sent.find((m) => m.method === undefined && m.id === "oi-1");
  assert.equal(answer.error.code, -32601);
});

test("stop reasons", async () => {
  const failed = await run({ turn: [chunk("a1", "partial"), idle("error", { error: { code: -32603, message: "boom" } })] });
  assert.deepEqual(failed.result, { text: "partial", error: "boom" });
  const bare = await run({ turn: [idle("error")] });
  assert.deepEqual(bare.result, { text: "", error: "the agent reported an error" });
  const cut = await run({ turn: [chunk("a1", "long"), idle("max_tokens")] });
  assert.deepEqual(cut.result, { text: "long", error: "the agent stopped: max_tokens" });
});

test("a stop that carries an error message reports it", async () => {
  const budget = await run({ turn: [chunk("a1", "so far"), idle("_budget", { error: { code: -32603, message: "the cost budget (budget_usd) is used up" } })] });
  assert.deepEqual(budget.result, { text: "so far", error: "the cost budget (budget_usd) is used up" });
  const noticed = await run({
    turn: [{ update: { sessionUpdate: "notice", severity: "error", title: "rate limited" } }, idle("error")],
  });
  assert.deepEqual(noticed.result, { text: "", error: "rate limited" });
});

test("an agent that exits during the idle grace keeps the result", async () => {
  const { result } = await run({ turn: [chunk("a1", "all done"), idle(), { exit: 0 }] });
  assert.deepEqual(result, { text: "all done" });
});

test("waits for background work", async () => {
  const { result } = await run({
    turn: [
      state("running"),
      chunk("a1", "Started a helper."),
      idle("end_turn", { background: [{ type: "subagent", sessionId: "child_1" }] }),
      { wait: 150 },
      state("running"),
      chunk("a3", "Final"),
      idle(),
    ],
  });
  assert.deepEqual(result, { text: "Final" });
});

test("a turn the agent starts right after idle is waited for", async () => {
  const { result } = await run({
    turn: [chunk("a1", "first"), idle(), { wait: 10 }, state("running"), chunk("a2", "second"), idle()],
  });
  assert.deepEqual(result, { text: "second" });
});

test("child session updates are ignored for the reply", async () => {
  const { result } = await run({
    turn: [chunk("a1", "root"), { childUpdate: { sessionUpdate: "agent_message_chunk", messageId: "c1", content: { type: "text", text: "child" } } }, idle()],
  });
  assert.deepEqual(result, { text: "root" });
});

test("agent exits early", async () => {
  const { result } = await run({ stderr: ["bad thing"], turn: [chunk("a1", "so far"), { exit: 3 }] });
  assert.deepEqual(result, { text: "so far", error: "fake exited with code 3: bad thing" });
});

test("not ACP v2", async () => {
  const { result, sent } = await run({ protocolVersion: 1, turn: [idle()] });
  assert.deepEqual(result, { text: "", error: "fake does not speak ACP v2" });
  assert.deepEqual(methods(sent), ["initialize"]);
});

test("large prompt arrives intact", async () => {
  const prompt = ("line \"quoted\" 🐝 中文\n".repeat(120_000)).slice(0, 3 * 1024 * 1024);
  const { result, sent } = await run({ turn: [chunk("a1", "got it"), idle()] }, { prompt });
  assert.deepEqual(result, { text: "got it" });
  assert.equal(sentOf(sent, "session/prompt").params.prompt[0].text, prompt);
});

test("stray stdout lines are skipped", async () => {
  const { result, log } = await run({ stdout: ["warming up", "{not json"], turn: [chunk("a1", "ok"), idle()] });
  assert.deepEqual(result, { text: "ok" });
  assert.ok(log.includes("warming up"));
});
