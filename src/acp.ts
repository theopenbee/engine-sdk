import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { dirname } from "node:path";

import { lineSplitter, resolveCli } from "./cli.js";
import { log } from "./main.js";
import type { SessionStore } from "./sessions.js";
import type { RunResult } from "./types.js";

const PROTOCOL_VERSION = 2;
const EXIT_GRACE_MS = 6000;
const CLOSE_WAIT_MS = 1000;
const DEFAULT_IDLE_GRACE_MS = 1000;

type Json = Record<string, unknown>;

export interface AcpRunOptions {
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  prompt: string;
  logPath: string;
  sessions: SessionStore;
  sessionId: string;
  resume: boolean;
  model?: string;
  mcp?: { name: string; url: string; api_key_env: string };
  clientInfo: { name: string; version: string };
  idleGraceMs?: number;
}

class AcpError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface TurnEnd {
  stopReason: string;
  error?: string;
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

function within(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  return Promise.race([promise.then(() => true), late]).finally(() => clearTimeout(timer));
}

function choosePermission(params: unknown): Json {
  const options = isObject(params) && Array.isArray(params.options) ? params.options.filter(isObject) : [];
  for (const kind of ["allow_once", "allow_always"]) {
    const option = options.find((o) => o.kind === kind && typeof o.optionId === "string");
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

class Connection {
  private readonly opts: AcpRunOptions;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly logStream: WriteStream;
  private readonly logClosed: Promise<void>;
  private readonly exited: Promise<void>;
  private readonly closed: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private readonly messages = new Map<string, string>();
  private nextId = 1;
  private exitError: Error | undefined;
  private lastStderr = "";
  private root: string | undefined;
  private prompted = false;
  private lastMessageId: string | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private exitTimer: NodeJS.Timeout | undefined;
  private pendingEnd: TurnEnd | undefined;
  private lastNotice: string | undefined;
  private turnDone: ((end: TurnEnd) => void) | undefined;
  private turnFailed: ((err: Error) => void) | undefined;

  constructor(opts: AcpRunOptions, env: NodeJS.ProcessEnv) {
    this.opts = opts;
    mkdirSync(dirname(opts.logPath), { recursive: true });
    this.logStream = createWriteStream(opts.logPath, { flags: "w" });
    this.logStream.on("error", (err) => log.warn(`writing ${opts.logPath} failed: ${err.message}`));
    this.logClosed = new Promise((done) => this.logStream.once("close", () => done()));

    const cli = resolveCli(opts.command);
    this.child = spawn(cli.command, [...cli.args, ...opts.args], {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
      windowsHide: true,
    });
    const stdout = lineSplitter((line) => this.onLine(line));
    const stderr = lineSplitter((line) => {
      this.logStream.write(line + "\n");
      if (line.trim() !== "") this.lastStderr = line.trim();
    });
    this.child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    this.child.stdin.on("error", () => {});
    this.child.stdout.on("error", () => {});
    this.child.stderr.on("error", () => {});
    this.child.on("error", (err) => this.fail(new Error(`start ${opts.agent}: ${err.message}`)));
    this.exited = new Promise((done) => {
      this.child.on("error", () => done());
      this.child.on("exit", (code, signal) => {
        this.exitTimer = setTimeout(() => this.fail(this.exitFailure(code, signal)), CLOSE_WAIT_MS);
        done();
      });
    });
    this.closed = new Promise((done) => {
      this.child.on("error", () => done());
      this.child.on("close", (code, signal) => {
        stdout.end();
        stderr.end();
        clearTimeout(this.exitTimer);
        this.fail(this.exitFailure(code, signal));
        done();
      });
    });
  }

  private exitFailure(code: number | null, signal: NodeJS.Signals | null): Error {
    const base = code === null ? `${this.opts.agent} was terminated by signal ${signal ?? "unknown"}` : `${this.opts.agent} exited with code ${code}`;
    return new Error(this.lastStderr === "" ? base : `${base}: ${this.lastStderr}`);
  }

  async run(): Promise<RunResult> {
    try {
      const end = await this.converse();
      const text = this.replyText();
      if (end.stopReason === "end_turn" || end.stopReason === "") return { text };
      if (end.error !== undefined) return { text, error: end.error };
      if (end.stopReason === "error") return { text, error: this.lastNotice ?? "the agent reported an error" };
      return { text, error: `the agent stopped: ${end.stopReason}` };
    } catch (err) {
      return { text: this.replyText(), error: errorMessage(err) };
    }
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.child.stdin.end();
    if (!(await within(this.exited, EXIT_GRACE_MS))) {
      this.child.kill("SIGKILL");
      await within(this.exited, EXIT_GRACE_MS);
    }
    await within(this.closed, CLOSE_WAIT_MS);
    clearTimeout(this.exitTimer);
    this.logStream.end();
    await this.logClosed;
  }

  private async converse(): Promise<TurnEnd> {
    const { agent, cwd } = this.opts;
    let init: unknown;
    try {
      init = await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, info: this.opts.clientInfo, capabilities: {} });
    } catch (err) {
      if (err instanceof AcpError && err.code === -32022) throw new Error(`${agent} does not speak ACP v2`);
      throw err;
    }
    if (!isObject(init) || init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`${agent} does not speak ACP v2`);

    const mcpServers = this.mcpServers(init);
    const sessionId = await this.openSession(cwd, mcpServers);
    this.root = sessionId;
    this.writeLog({ at: Date.now(), session: sessionId });

    if (this.opts.model) {
      await this.request("session/set_config_option", { sessionId, configId: "model", type: "id", value: this.opts.model });
    }

    const turn = new Promise<TurnEnd>((resolve, reject) => {
      this.turnDone = resolve;
      this.turnFailed = reject;
    });
    turn.catch(() => {});
    this.prompted = true;
    await this.request("session/prompt", { sessionId, prompt: [{ type: "text", text: this.opts.prompt }] });
    return turn;
  }

  private mcpServers(init: Json): Json[] {
    const mcp = this.opts.mcp;
    if (!mcp?.url) return [];
    const caps = isObject(init.capabilities) ? init.capabilities : {};
    const session = isObject(caps.session) ? caps.session : {};
    const transports = isObject(session.mcp) ? session.mcp : {};
    if (!isObject(transports.http)) {
      log.warn(`${this.opts.agent} does not accept MCP servers over http, ${mcp.name} is not available`);
      return [];
    }
    const key = { ...process.env, ...this.opts.env }[mcp.api_key_env] ?? "";
    if (key === "") log.warn(`${mcp.api_key_env} is not set, ${mcp.name} is passed without credentials`);
    const headers = key === "" ? [] : [{ name: "Authorization", value: `Bearer ${key}` }];
    return [{ type: "http", name: mcp.name, url: mcp.url, headers }];
  }

  private async openSession(cwd: string, mcpServers: Json[]): Promise<string> {
    const { sessions, sessionId, resume, agent } = this.opts;
    const stored = resume ? sessions.get(sessionId) : undefined;
    if (stored !== undefined) {
      try {
        await this.request("session/resume", { sessionId: stored, cwd, mcpServers });
        return stored;
      } catch (err) {
        if (!(err instanceof AcpError) || err.code !== -32002) throw err;
        log.warn(`${agent} no longer has session ${stored}, starting a new session`);
      }
    } else if (resume) {
      log.warn(`${agent} session mapping not found for ${JSON.stringify(sessionId)}, starting a new session`);
    }
    const created = await this.request("session/new", { cwd, mcpServers });
    const id = isObject(created) ? created.sessionId : undefined;
    if (typeof id !== "string" || id === "") throw new Error(`${agent} returned no session id`);
    sessions.set(sessionId, id);
    return id;
  }

  private request(method: string, params: Json): Promise<unknown> {
    if (this.exitError) return Promise.reject(this.exitError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private send(msg: Json): void {
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  private writeLog(entry: Json): void {
    this.logStream.write(JSON.stringify(entry) + "\n");
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = undefined;
    }
    if (!isObject(msg)) {
      this.logStream.write(line + "\n");
      return;
    }
    this.writeLog({ at: Date.now(), msg });
    if (typeof msg.method === "string") {
      if (msg.id !== undefined && msg.id !== null) this.onRequest(msg.id, msg.method, msg.params);
      else if (msg.method === "session/update") this.onUpdate(msg.params);
      return;
    }
    if (typeof msg.id !== "number") return;
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (isObject(msg.error)) {
      const code = typeof msg.error.code === "number" ? msg.error.code : 0;
      waiter.reject(new AcpError(code, stringOr(msg.error.message, `${this.opts.agent} returned error ${code}`)));
    } else {
      waiter.resolve(msg.result);
    }
  }

  private onRequest(id: unknown, method: string, params: unknown): void {
    if (method === "session/request_permission") {
      const answer = choosePermission(params);
      const title = isObject(params) ? stringOr(params.title, "a tool call") : "a tool call";
      log.warn(`${this.opts.agent} asked for permission to ${title}; answered ${JSON.stringify(answer.outcome)}`);
      this.send({ jsonrpc: "2.0", id, result: answer });
      return;
    }
    this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }

  private onUpdate(params: unknown): void {
    if (!this.prompted || !isObject(params) || params.sessionId !== this.root || !isObject(params.update)) return;
    const update = params.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const messageId = stringOr(update.messageId, "");
      const content = isObject(update.content) ? update.content : {};
      if (content.type === "text" && typeof content.text === "string") {
        this.messages.set(messageId, (this.messages.get(messageId) ?? "") + content.text);
        this.lastMessageId = messageId;
      }
      return;
    }
    if (update.sessionUpdate === "notice" && update.severity === "error") {
      this.lastNotice = stringOr(update.title, this.lastNotice ?? "");
      return;
    }
    if (update.sessionUpdate !== "state_update") return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.pendingEnd = undefined;
    const background = Array.isArray(update.background) ? update.background : [];
    if (update.state !== "idle" || background.length > 0) return;
    const error = isObject(update.error) ? stringOr(update.error.message, "") : "";
    const end: TurnEnd = { stopReason: stringOr(update.stopReason, "") };
    if (error !== "") end.error = error;
    this.pendingEnd = end;
    this.idleTimer = setTimeout(() => this.turnDone?.(end), this.opts.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS);
  }

  private replyText(): string {
    return this.lastMessageId === undefined ? "" : (this.messages.get(this.lastMessageId) ?? "");
  }

  private fail(err: Error): void {
    if (this.exitError) return;
    this.exitError = err;
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
    if (this.pendingEnd) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.turnDone?.(this.pendingEnd);
      return;
    }
    this.turnFailed?.(err);
  }
}

export async function runAcp(opts: AcpRunOptions): Promise<RunResult> {
  const env = { ...process.env, ...opts.env };
  const connection = new Connection(opts, env);
  try {
    return await connection.run();
  } finally {
    await connection.close();
  }
}
