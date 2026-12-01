import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainFileName(id: unknown): id is string {
  return typeof id === "string" && id !== "" && id !== "." && id !== ".." && !/[\\/\0]/.test(id);
}

export class SessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  get(sessionId: string): string | undefined {
    if (!isPlainFileName(sessionId)) return undefined;
    let data: string;
    try {
      data = readFileSync(join(this.dir, sessionId), "utf8");
    } catch {
      return undefined;
    }
    const value = data.trim();
    return value === "" ? undefined : value;
  }

  set(sessionId: string, value: string): void {
    if (!isPlainFileName(sessionId)) throw new Error(`invalid session id ${JSON.stringify(sessionId)}`);
    const dest = join(this.dir, sessionId);
    const tmp = `${dest}.tmp`;
    try {
      writeFileSync(tmp, value);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new Error(`write temp session file: ${errorMessage(err)}`);
    }
    try {
      renameSync(tmp, dest);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new Error(`rename session file: ${errorMessage(err)}`);
    }
  }
}

export function openSessionStore(dir: string): SessionStore {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`create sessions dir: ${errorMessage(err)}`);
  }
  return new SessionStore(dir);
}
