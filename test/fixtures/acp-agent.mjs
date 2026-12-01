import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = JSON.parse(readFileSync(process.env.ACP_SCENARIO, "utf8"));
const record = process.env.ACP_RECORD;
const waiting = new Map();
let open;
let nextId = 1;

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

function reply(id, result) {
  send({ id, result });
}

function fail(id, code, message) {
  send({ id, error: { code, message } });
}

function update(sessionId, body) {
  send({ method: "session/update", params: { sessionId, update: body } });
}

function request(method, params) {
  const id = `oi-${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function runTurn() {
  for (const step of scenario.turn ?? []) {
    if (step.update) update(open, step.update);
    else if (step.childUpdate) update("child_1", step.childUpdate);
    else if (step.request) await request(step.request.method, step.request.params);
    else if (step.wait) await new Promise((resolve) => setTimeout(resolve, step.wait));
    else if ("exit" in step) process.exit(step.exit);
  }
}

for (const line of scenario.stdout ?? []) process.stdout.write(line + "\n");
for (const line of scenario.stderr ?? []) process.stderr.write(line + "\n");

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (line.trim() === "") return;
  if (record) appendFileSync(record, line + "\n");
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
    return;
  }
  const params = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      reply(msg.id, {
        protocolVersion: scenario.protocolVersion ?? 2,
        info: { name: "fake", version: "1" },
        capabilities: { session: { prompt: {}, ...(scenario.mcp ? { mcp: { http: {} } } : {}) } },
      });
      return;
    case "session/new":
      open = scenario.newSession ?? "s_new";
      reply(msg.id, { sessionId: open, configOptions: [] });
      return;
    case "session/resume":
      if (!(scenario.sessions ?? []).includes(params.sessionId)) {
        fail(msg.id, -32002, "unknown or inactive session");
        return;
      }
      open = params.sessionId;
      update(open, { sessionUpdate: "state_update", state: "idle", background: [] });
      reply(msg.id, { configOptions: [] });
      return;
    case "session/set_config_option":
      if (!(scenario.models ?? []).includes(params.value)) {
        fail(msg.id, -32602, `unknown model "${params.value}"`);
        return;
      }
      reply(msg.id, { configOptions: [] });
      return;
    case "session/prompt":
      reply(msg.id, { messageId: "m_user" });
      void runTurn();
      return;
    default:
      if (msg.id !== undefined) fail(msg.id, -32601, `method not found: ${msg.method}`);
  }
});
lines.on("close", () => process.exit(0));
