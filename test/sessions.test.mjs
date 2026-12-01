import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, openSessionStore } from "../dist/index.js";

const root = mkdtempSync(join(tmpdir(), "engine-sdk-sessions-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("set then get returns the value", () => {
  const store = openSessionStore(join(root, "a"));
  store.set("6f1c5a52-0000-4000-8000-000000000000", "s_abc");
  assert.equal(store.get("6f1c5a52-0000-4000-8000-000000000000"), "s_abc");
  store.set("6f1c5a52-0000-4000-8000-000000000000", "s_def");
  assert.equal(store.get("6f1c5a52-0000-4000-8000-000000000000"), "s_def");
});

test("get of an unknown id is undefined", () => {
  const store = openSessionStore(join(root, "b"));
  assert.equal(store.get("nope"), undefined);
});

test("set rejects ids with a path separator or ..", () => {
  const store = openSessionStore(join(root, "c"));
  for (const id of ["../x", "a/b", "a\\b", "..", ".", ""]) {
    assert.throws(() => store.set(id, "s"), /invalid session id/);
  }
});

test("get of a path-like id is undefined", () => {
  const store = new SessionStore(join(root, "d"));
  assert.equal(store.get("../etc/passwd"), undefined);
});

test("openSessionStore creates the directory", () => {
  const dir = join(root, "e", "sessions");
  openSessionStore(dir);
  assert.ok(existsSync(dir));
});
