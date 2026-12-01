import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpTranscript } from "../dist/index.js";

const root = mkdtempSync(join(tmpdir(), "engine-sdk-acp-transcript-"));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

const ROOT = "s_root";

function update(body, at = 0, sessionId = ROOT) {
  return { at, msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } } };
}

function writeLog(entries) {
  const path = join(root, `exec-${++seq}.log`);
  const lines = entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e)));
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

const opened = { at: 0, session: ROOT };
const chunk = (messageId, text, at = 0) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } }, at);
const thought = (messageId, text) => update({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text } });
const textContent = (text) => [{ type: "content", content: { type: "text", text } }];

test("message chunks join without separators", () => {
  const path = writeLog([opened, chunk("a1", "Hel"), chunk("a1", "lo"), chunk("a2", "Next")]);
  assert.deepEqual(acpTranscript(path), [{ type: "text", text: "Hello\n\nNext" }]);
});

test("thinking chunks", () => {
  const path = writeLog([opened, thought("a1", "Check "), thought("a1", "the tests."), chunk("a2", "Done")]);
  assert.deepEqual(acpTranscript(path), [
    { type: "thinking", text: "Check the tests." },
    { type: "text", text: "Done" },
  ]);
});

test("tool lifecycle", () => {
  const path = writeLog([
    opened,
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", name: "bash", title: "echo hi", kind: "execute", status: "in_progress", rawInput: { command: "echo hi" } }, 1000),
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: textContent("hi") }, 1500),
  ]);
  assert.deepEqual(acpTranscript(path), [
    { type: "tool", kind: "command", name: "bash", summary: "echo hi", output: "hi", status: "done", duration_ms: 500 },
  ]);
});

test("kinds", () => {
  const tool = (id, kind, name, rawInput) =>
    update({ sessionUpdate: "tool_call_update", toolCallId: id, name, title: `${name} title`, kind, status: "in_progress", rawInput });
  const path = writeLog([
    opened,
    tool("t1", "read", "read", { path: "a.txt" }),
    tool("t2", "edit", "edit", { path: "b.txt" }),
    tool("t3", "delete", "rm", { path: "c.txt" }),
    tool("t4", "move", "mv", { path: "d.txt" }),
    tool("t5", "search", "grep", { pattern: "TODO" }),
    tool("t6", "fetch", "web_fetch", { url: "https://x.test" }),
    tool("t7", "think", "plan", {}),
    tool("t8", "other", "mcp__openbee__send_message", { content: "hello boss" }),
  ]);
  const steps = acpTranscript(path).map((s) => [s.kind, s.name, s.summary, s.status]);
  assert.deepEqual(steps, [
    ["read", "read", "a.txt", "running"],
    ["edit", "edit", "b.txt", "running"],
    ["edit", "rm", "c.txt", "running"],
    ["edit", "mv", "d.txt", "running"],
    ["search", "grep", "TODO", "running"],
    ["web", "web_fetch", "https://x.test", "running"],
    ["other", "plan", "plan title", "running"],
    ["message", "send_message", "hello boss", "running"],
  ]);
});

test("failed tool", () => {
  const path = writeLog([
    opened,
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", name: "bash", kind: "execute", status: "in_progress", rawInput: { command: "false" } }),
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed", content: textContent("exit 1") }),
  ]);
  const [step] = acpTranscript(path);
  assert.equal(step.status, "error");
  assert.equal(step.output, "exit 1");
});

test("diff from content", () => {
  const path = writeLog([
    opened,
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      name: "edit",
      kind: "edit",
      status: "completed",
      rawInput: { path: "a.txt" },
      content: [{ type: "diff", path: "a.txt", oldText: "a\nb", newText: "a\nc\n" }],
    }),
  ]);
  let called = false;
  const [step] = acpTranscript(path, {
    diff() {
      called = true;
      return "+hook";
    },
  });
  assert.equal(step.diff, "-a\n-b\n+a\n+c");
  assert.equal(called, false);
});

test("diff from the hook", () => {
  const path = writeLog([
    opened,
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", name: "write", kind: "edit", status: "in_progress", rawInput: { path: "x.txt", content: "x" } }),
  ]);
  const seen = [];
  const [step] = acpTranscript(path, {
    diff(name, rawInput) {
      seen.push([name, rawInput]);
      return "+x";
    },
  });
  assert.equal(step.diff, "+x");
  assert.deepEqual(seen, [["write", { path: "x.txt", content: "x" }]]);
});

test("child sessions are skipped", () => {
  const path = writeLog([
    opened,
    update({ sessionUpdate: "agent_message_chunk", messageId: "c1", content: { type: "text", text: "child" } }, 0, "child_1"),
    update({ sessionUpdate: "tool_call_update", toolCallId: "ct", name: "read", kind: "read", status: "in_progress", rawInput: { path: "x" } }, 0, "child_1"),
  ]);
  assert.deepEqual(acpTranscript(path), []);
});

test("errors", () => {
  const path = writeLog([
    opened,
    chunk("a1", "Trying."),
    update({ sessionUpdate: "notice", severity: "error", title: "rate limited" }),
    update({ sessionUpdate: "notice", severity: "info", title: "compacted" }),
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "boom" }, background: [] }),
  ]);
  assert.deepEqual(acpTranscript(path), [
    { type: "text", text: "Trying." },
    { type: "error", text: "rate limited" },
    { type: "error", text: "boom" },
  ]);
});

test("an error the notice already showed is not repeated", () => {
  const path = writeLog([
    opened,
    update({ sessionUpdate: "notice", severity: "error", title: "HTTP 400: bad request" }),
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "HTTP 400: bad request\n{\"detail\": \"x\"}" }, background: [] }),
  ]);
  assert.deepEqual(acpTranscript(path), [{ type: "error", text: "HTTP 400: bad request" }]);
});

test("any stop that carries an error message shows it", () => {
  const path = writeLog([
    opened,
    chunk("a1", "Working."),
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "_budget", error: { code: -32603, message: "the cost budget (budget_usd) is used up" }, background: [] }),
  ]);
  assert.deepEqual(acpTranscript(path), [
    { type: "text", text: "Working." },
    { type: "error", text: "the cost budget (budget_usd) is used up" },
  ]);
});

test("updates before the session opens are skipped", () => {
  const path = writeLog([
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "error", background: [] }),
    opened,
    chunk("a1", "ok"),
  ]);
  assert.deepEqual(acpTranscript(path), [{ type: "text", text: "ok" }]);
});

test("missing log and non-JSON lines", () => {
  assert.deepEqual(acpTranscript(join(root, "missing.log")), []);
  const path = writeLog(["oi: warming up", opened, chunk("a1", "ok"), "{truncated"]);
  assert.deepEqual(acpTranscript(path), [{ type: "text", text: "ok" }]);
});
