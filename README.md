# @theopenbee/engine-sdk

Node.js SDK for building openbee engine plugins. An engine plugin wraps one agent CLI (Claude Code, Codex, pi, ...) so openbee can run it. The SDK implements the one-shot JSON protocol between openbee and the plugin and ships the helpers every wrapper needs: locating the CLI, spawning it with a log file, and reading its version.

Requires Node.js 20 or newer. Plugins also run on Bun.

```sh
npm install @theopenbee/engine-sdk
```

## How openbee calls a plugin

For every engine call openbee starts the plugin command (for example `node dist/index.js`) as a new process group, writes **one JSON request line** to its stdin and closes stdin, then reads **one JSON response line** from its stdout. The plugin starts the agent CLI as a child process, waits for it and answers. One process serves one call.

Request (protocol version `1`):

```json
{
  "protocol_version": 1,
  "method": "run",
  "openbee_version": "0.9.0",
  "engine_id": "claude",
  "language": "en",
  "config": { "path": "/usr/local/bin/claude" },
  "data_dir": "~/.openbee/plugins/data/claude/",
  "state_dir": "~/.openbee/.claude/",
  "params": {}
}
```

| Field | Description |
|---|---|
| `method` | `check`, `run`, `usage`, `models` or `transcript` |
| `config` | The plugin's configuration as set by the user (for example `path`) |
| `data_dir` | Private directory for the plugin, deleted when the plugin is uninstalled |
| `state_dir` | Directory for state that must survive an uninstall; openbee never deletes it |
| `params` | Method specific, see below |

Response, exactly one line:

```json
{"result": {}}
{"error": {"message": "what went wrong"}}
```

`runEngine` produces the response and exits with code 0, including for errors. An unknown method, an unsupported `protocol_version` or an exception thrown by the engine becomes an `{"error": ...}` response.

| Method | `params` | `result` |
|---|---|---|
| `check` | `{}` | `{ version, path }` |
| `run` | `{ role, work_dir, prompt, session_id, resume, extra_args, log_path, model?, effort?, mcp? }` | `{ text, error? }` |
| `usage` | `{ session_ids }` | `{ usage: { <session_id>: TokenUsage[] } }` |
| `models` | `{}` | `{ models: ModelInfo[], efforts?: string[] }` |
| `transcript` | `{ log_path }` | `{ steps: TranscriptStep[], usage?: TokenUsage[] }` |

`model` is the worker's model for this engine; openbee leaves it out when none is set, and the engine then uses its own default. `effort` is the thinking depth, one of the levels `models` reported or a value the user typed; it is also left out when none is set. Pass it to the CLI's own option, and keep the value from `extra_args` when they already set one. `mcp` is `{ name, url, api_key_env }`: the MCP server the CLI should use and the name of the environment variable that holds its API key. `models` lists the models openbee suggests for a worker; `id` is what openbee later sends as `model`. `efforts` on the result lists the thinking levels in the CLI's own words, weakest first; return it only when the engine passes `effort` on, and `[]` when the levels cannot be listed. A model's own `efforts` and `default_effort` replace the engine's list for that model. openbee runs it with the Env settings but without `OPENBEE_API_KEY`, so provider keys set there are visible. `check`, `models` and `transcript` must finish within 30 seconds and `usage` within 60 seconds; `run` is only bounded by openbee stopping the task.

## The Engine interface

```ts
interface Engine {
  check(req: EngineRequest<Record<string, never>>): Promise<CheckResult>;
  run(req: EngineRequest<RunParams>): Promise<RunResult>;
  usage(req: EngineRequest<{ session_ids: string[] }>): Promise<Record<string, TokenUsage[]>>;
  models?(req: EngineRequest<Record<string, never>>): Promise<ModelInfo[] | ModelsResult>;
  transcript?(req: EngineRequest<TranscriptParams>): Promise<TranscriptStep[] | TranscriptResult>;
}

interface CheckResult { version: string; path: string }
interface RunResult { text: string; error?: string }
interface TokenUsage {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
}
interface ModelInfo { id: string; name?: string; efforts?: string[]; default_effort?: string }
interface ModelsResult { models: ModelInfo[]; efforts?: string[] }
interface TranscriptParams { log_path: string }
interface TranscriptResult { steps: TranscriptStep[]; usage?: TokenUsage[] }
type ToolKind = "command" | "read" | "edit" | "search" | "web" | "message" | "other";
type TranscriptStep =
  | { type: "text" | "thinking" | "error"; text: string }
  | {
      type: "tool";
      kind: ToolKind;
      name: string;
      summary?: string;
      diff?: string;
      output?: string;
      status: "running" | "done" | "error";
      duration_ms?: number;
    };
```

`runEngine(engine)` reads the request, dispatches on `method` and writes the response. `usage` returns a map from session id to its token usage; `runEngine` wraps it as `{ "usage": ... }` for you. `models` is optional and returns the model list, wrapped as `{ "models": ... }`, or a `ModelsResult` when it also reports `efforts`; an engine without it answers `{ "models": [] }`.

## Transcript

`transcript` is optional. openbee calls it to show what a finished or running task did: the engine reads the log file `run` wrote to `log_path` and returns the steps in order, oldest first. `runEngine` wraps a list as `{ "steps": ... }`; an engine without `transcript` answers `unknown method "transcript"`, which openbee treats as "no transcript available".

To also show the tokens the run used, return `{ steps, usage }` instead: `usage` lists `TokenUsage` per model for this run so far, read from the same log (use `""` as the model when the log doesn't name it). `[]` means nothing used yet; leaving `usage` out means the engine can't tell, and openbee shows no token count.

| Step | Fields |
|---|---|
| `text` | `text`: assistant reply text; consecutive text merges with a blank line |
| `thinking` | `text`: non-empty reasoning only |
| `tool` | `kind` (`command`, `read`, `edit`, `search`, `web`, `message` or `other`), `name` (tool name without the `mcp__<server>__` prefix), `summary` (one line, at most 300 characters), `diff` (optional, for tools that change a file: one line per changed line, each starting with `+`, `-` or a space, joined with `\n`, no headers; when longer than 4000 characters only whole lines are kept: lines from the start up to 1000 characters, a line holding only `…`, then lines from the end up to 2997 characters; a single line over its budget is cut and ends with `…`), `output` (at most 4000 characters: the first 1000, `\n…\n`, then the last 2997 when longer), `status` (`running`, `done` or `error`), `duration_ms` (only when both timestamps are known) |
| `error` | `text` |

`text` is at most 20000 characters. Skip lines that are not JSON (the log also holds stderr), skip a truncated last line, and skip events of nested sub-agents. `message` is the openbee `send_message` tool; its `summary` is the message content. A tool that has no result yet stays `running`.

`TranscriptBuilder` applies all of these limits, so an engine only translates its own log format:

```js
import { TranscriptBuilder, readJsonLines, stripMcpPrefix } from "@theopenbee/engine-sdk";

async transcript(req) {
  const builder = new TranscriptBuilder();
  for (const event of readJsonLines(req.params.log_path)) {
    if (event.type === "assistant_text") builder.text(event.text);
    if (event.type === "tool_call") {
      builder.toolStart(event.id, { kind: "command", name: stripMcpPrefix(event.name), summary: event.input }, event.at);
    }
    if (event.type === "tool_result") builder.toolEnd(event.id, { output: event.output, isError: event.failed }, event.at);
  }
  return builder.steps();
}
```

## ACP agents

`runAcp` drives an agent that speaks [ACP](https://agentclientprotocol.com) version 2 over stdio, so an engine for such an agent does not parse a CLI's output at all. It starts the agent, opens or resumes the session, sends the prompt and waits until the agent is idle with no background work left.

```js
import { acpTranscript, findCli, openSessionStore, runAcp, runEngine } from "@theopenbee/engine-sdk";
import { join } from "node:path";

runEngine({
  async run(req) {
    const p = req.params;
    return runAcp({
      agent: "myagent",
      command: findCli(req.config, "myagent"),
      args: ["acp", ...p.extra_args],
      cwd: p.work_dir,
      prompt: p.prompt,
      logPath: p.log_path,
      sessions: openSessionStore(join(req.state_dir, "sessions")),
      sessionId: p.session_id,
      resume: p.resume,
      model: p.model,
      mcp: p.mcp,
      clientInfo: { name: "openbee-engine-myagent", version: "0.1.0" },
    });
  },
  async transcript(req) {
    return acpTranscript(req.params.log_path);
  },
  // check, usage, models
});
```

| Option | Use |
|---|---|
| `agent` | Name used in errors: `myagent does not speak ACP v2`, `myagent exited with code 1: <last stderr line>`. |
| `command`, `args`, `cwd`, `env` | How to start the agent, as for `spawnCli`. |
| `sessions`, `sessionId`, `resume` | openbee's session id is mapped to the agent's in the store. With `resume` the stored session is resumed; when the agent no longer has it, or there is none, a new session starts and the mapping is replaced. |
| `model` | Set with `session/set_config_option` (`configId: "model"`) after the session opens. An unknown model fails the run with the agent's message. |
| `mcp` | Passed as an `http` server in `mcpServers`, with `Authorization: Bearer <value of api_key_env>`, when the agent advertises `session.mcp.http`. |
| `clientInfo` | Sent as `info` in `initialize`. |
| `idleGraceMs` | How long an idle agent stays idle before the run ends (default 1000), in case it starts a turn of its own. |

The result is the reply text, the text of the agent's last message. A stop reason other than `end_turn` becomes the run's error (`error` uses the agent's message). Permission requests are answered with the first `allow_once` option, else `allow_always`, else cancelled; start the agent in a mode that does not ask. Other requests from the agent get `-32601`.

The log at `log_path` holds one JSON line per message from the agent, `{"at": <ms>, "msg": <message>}`, a `{"at": <ms>, "session": "<id>"}` line once the session is open, and the agent's stderr. Messages sent to the agent are not logged, so the API key never reaches the file. `acpTranscript(logPath, hooks?)` turns that log into transcript steps for the opened session (sub-agent sessions are skipped). Tools take their kind from the ACP `kind`, their summary from `rawInput` (`command`, `path`, `file_path`, `pattern`, `query`, `url`) or the title, and their diff from `diff` content; `hooks.diff(name, rawInput)` supplies one for agents that send none.

## Minimal plugin

```js
import { runEngine, findCli, spawnCli, cliVersion } from "@theopenbee/engine-sdk";

runEngine({
  async check(req) {
    const path = findCli(req.config, "mycli");
    return { version: await cliVersion(path), path };
  },

  async run(req) {
    const { work_dir, prompt, extra_args, log_path, model } = req.params;
    const command = findCli(req.config, "mycli");
    let text = "";
    const res = await spawnCli({
      command,
      args: ["--print", ...(model ? ["--model", model] : []), ...extra_args],
      cwd: work_dir,
      input: prompt,
      logPath: log_path,
      onStdoutLine(line) {
        text += line + "\n";
        return line;
      },
    });
    if (res.code !== 0) {
      return { text: text.trim(), error: res.stderrTail || `mycli exited with code ${res.code}` };
    }
    return { text: text.trim() };
  },

  async usage() {
    return {};
  },
});
```

## Helpers

| Helper | Description |
|---|---|
| `findCli(config, name)` | Returns `config.path` when it is set and exists, otherwise searches `PATH` (honouring `PATHEXT` on Windows). Throws `<path> not found` or `<name> not found on PATH`. |
| `spawnCli(opts)` | Spawns the CLI in the plugin's process group, writes `input` to stdin and closes it, and appends stdout lines and stderr to `logPath` (created or truncated). `onStdoutLine` sees every stdout line before it is logged: return the text to log or `null` to drop it. Resolves with `{ code, signal, stderrTail }` where `stderrTail` is the last 4 KB of stderr. `opts.env` is merged over the plugin's environment; a key set to `undefined` is removed. |
| `cliVersion(path, args?)` | Runs `<path> --version` (or `args`) with a 10 second timeout and returns the trimmed first line. |
| `execCli(path, args, options, callback)` | `execFile` for a CLI found with `findCli`: same options and callback, with stdout and stderr as strings. Use it for every other CLI call, such as listing models or reading usage. |
| `resolveCli(path)` | The command and leading arguments that start `path`. `spawnCli`, `cliVersion` and `execCli` use it, so plugins rarely need it. |
| `TranscriptBuilder` | Collects transcript steps. `text`, `thinking` and `error` add steps (blank `text` and `thinking` are ignored and consecutive `text` merges); `toolStart(id, { kind, name, summary?, diff? }, at?)` adds a running tool; `toolEnd(id, { output?, isError?, diff? }, at?)` finishes it (an unknown `id` is ignored; a non-blank `diff` replaces the one from `toolStart`) and sets `duration_ms` from the two `at` timestamps in milliseconds; `steps()` returns the steps with every limit applied. |
| `readJsonLines(path)` | Reads a log file and returns its JSON objects. Blank lines, lines that are not JSON, lines that are not objects and a truncated last line are skipped; a missing file gives `[]`. |
| `stripMcpPrefix(name)` | Removes the `mcp__<server>__` prefix: `mcp__openbee__send_message` becomes `send_message`. |
| `runAcp(opts)` | Runs one prompt against an ACP v2 agent; see [ACP agents](#acp-agents). |
| `acpTranscript(logPath, hooks?)` | Transcript steps from a `runAcp` log; see [ACP agents](#acp-agents). |
| `SessionStore`, `openSessionStore(dir)` | Maps openbee session ids to an agent's own ids, one file per session under `dir` (`openSessionStore` creates it), written atomically. `get(id)` returns `undefined` for unknown or path-like ids; `set(id, value)` throws for path-like ids. |
| `log.info/warn/error(msg)` | Writes a line to stderr. |

## Process rules

- **stdout carries only the response.** The SDK redirects `console.log`, `console.info` and `console.debug` to stderr as soon as `runEngine` starts, but never write to `process.stdout` yourself and do not let the CLI inherit your stdout.
- **Logs go to stderr.** Use `log.info/warn/error` or `console.error`; openbee collects the plugin's stderr.
- **Never spawn the CLI detached.** openbee starts the plugin as its own process group and kills the whole group when a task is stopped or times out. A detached child, a `setsid` wrapper or a daemonised helper escapes that and is left running. `spawnCli` never detaches.
- **Exit once you have answered.** `runEngine` exits with code 0 right after writing the response; a plugin that exits without a response, or non-zero, counts as failed.
- **Stay portable.** Use `node:` built-ins only so the plugin runs on Node 20+ and on Bun.
- **Start CLIs through the SDK on Windows.** npm installs CLIs on Windows as `.cmd` scripts, which Node cannot start without a shell, and a shell would interpret the prompt. `spawnCli`, `cliVersion` and `execCli` run such a script's JavaScript file with `node` instead, and a `.js` path the same way. A `.cmd` or `.bat` that is not an npm script fails with a message to set `path` to the CLI's `.exe` or `.js` file. Never call `execFile` or `spawn` on a path from `findCli` yourself, and never pass `shell: true`.

## Development

```sh
npm install
npm test
```

`npm install` also builds `dist/`; run `npm run build` after changing `src/`. The tests run the engine fixture in child `node` processes, and under Bun when it is installed (`bun` on `PATH` or `~/.openbee/runtime/bun-*/bun`).

## License

MIT
