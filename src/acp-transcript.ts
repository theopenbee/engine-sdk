import { TranscriptBuilder, readJsonLines, stripMcpPrefix } from "./transcript.js";
import type { ToolKind, TranscriptStep } from "./types.js";

type Json = Record<string, unknown>;

export interface AcpTranscriptHooks {
  diff?(name: string, rawInput: unknown): string | undefined;
}

const KINDS: Record<string, ToolKind> = {
  execute: "command",
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  search: "search",
  fetch: "web",
};

const SUMMARY_KEYS = ["command", "path", "file_path", "pattern", "query", "url"];

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function toolKind(name: string, kind: unknown): ToolKind {
  if (name.includes("send_message")) return "message";
  return (typeof kind === "string" ? KINDS[kind] : undefined) ?? "other";
}

function toolSummary(kind: ToolKind, rawInput: unknown, title: unknown): string | undefined {
  if (isObject(rawInput)) {
    const keys = kind === "message" ? ["content"] : SUMMARY_KEYS;
    for (const key of keys) {
      const value = nonEmpty(rawInput[key]);
      if (value !== undefined) return value;
    }
  }
  return nonEmpty(title);
}

function contentItems(content: unknown): Json[] {
  return Array.isArray(content) ? content.filter(isObject) : [];
}

function contentText(content: unknown): string | undefined {
  const texts = contentItems(content)
    .filter((item) => item.type === "content" && isObject(item.content) && item.content.type === "text")
    .map((item) => String((item.content as Json).text ?? ""))
    .filter((text) => text !== "");
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function markLines(text: unknown, marker: string): string[] {
  if (typeof text !== "string" || text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => marker + line);
}

function contentDiff(content: unknown): string | undefined {
  const lines = contentItems(content)
    .filter((item) => item.type === "diff")
    .flatMap((item) => [...markLines(item.oldText, "-"), ...markLines(item.newText, "+")]);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function acpTranscript(logPath: string, hooks: AcpTranscriptHooks = {}): TranscriptStep[] {
  const builder = new TranscriptBuilder();
  const tools = new Set<string>();
  let root: string | undefined;
  let open: { kind: "text" | "thinking"; id: string; text: string } | undefined;
  let lastError: string | undefined;

  const error = (text: string) => {
    builder.error(text);
    lastError = text;
  };

  const flush = () => {
    if (!open) return;
    if (open.kind === "text") builder.text(open.text);
    else builder.thinking(open.text);
    if (open.text.trim() !== "") lastError = undefined;
    open = undefined;
  };

  const tool = (update: Json, at: number | undefined) => {
    const id = nonEmpty(update.toolCallId);
    if (id === undefined) return;
    if (!tools.has(id)) {
      tools.add(id);
      const rawName = nonEmpty(update.name) ?? nonEmpty(update.title) ?? "tool";
      const name = stripMcpPrefix(rawName);
      const kind = toolKind(rawName, update.kind);
      const diff = contentDiff(update.content) ?? hooks.diff?.(name, update.rawInput);
      builder.toolStart(id, { kind, name, summary: toolSummary(kind, update.rawInput, update.title), diff }, at);
    }
    if (update.status === "completed" || update.status === "failed") {
      builder.toolEnd(id, { output: contentText(update.content), isError: update.status === "failed", diff: contentDiff(update.content) }, at);
    }
  };

  for (const entry of readJsonLines(logPath)) {
    if (typeof entry.session === "string") {
      root ??= entry.session;
      continue;
    }
    const msg = entry.msg;
    if (root === undefined || !isObject(msg) || msg.method !== "session/update" || !isObject(msg.params)) continue;
    if (msg.params.sessionId !== root || !isObject(msg.params.update)) continue;
    const update = msg.params.update;
    const at = typeof entry.at === "number" ? entry.at : undefined;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
        const id = nonEmpty(update.messageId) ?? "";
        const text = isObject(update.content) && typeof update.content.text === "string" ? update.content.text : "";
        if (open && (open.kind !== kind || open.id !== id)) flush();
        open ??= { kind, id, text: "" };
        open.text += text;
        break;
      }
      case "tool_call_update":
        flush();
        tool(update, at);
        lastError = undefined;
        break;
      case "notice":
        if (update.severity === "error") {
          flush();
          error(nonEmpty(update.title) ?? "error");
        }
        break;
      case "state_update": {
        if (update.state !== "idle") break;
        flush();
        const message = isObject(update.error) ? nonEmpty(update.error.message) : undefined;
        if (message !== undefined) {
          if (lastError === undefined || !(message.startsWith(lastError) || lastError.startsWith(message))) error(message);
        } else if (update.stopReason === "error" && lastError === undefined) {
          error("the agent reported an error");
        }
        break;
      }
    }
  }
  flush();
  return builder.steps();
}
