// dori backlog add --cwd: a directory that is not there is refused at add, not hours later when a pass starts the lane in it
// (upstream #245, https://github.com/sisyphuslabs/dori-superagent/pull/245).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addItem, BacklogError, readItem } from "../src/backlog.ts";
import { run } from "../src/run.ts";
import { viaEnvFile } from "./fakes.ts";

let root: string;
let state: string;
let brief: string;

const add = (id: string, cwd?: string) => addItem(state, { id, title: id, brief, done: "file /tmp/x", ...(cwd === undefined ? {} : { cwd }) }, { registered: false, at: "2026-11-17T00:00:00Z" }).item;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backlog-cwd-"));
  state = join(root, "state");
  brief = join(root, "brief.md");
  writeFileSync(brief, "ulw\n\n[목표] read a file\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("add refuses a --cwd that is missing or a file and stores nothing; a real directory is kept; no --cwd stays without one", () => {
  // Given / When / Then
  expect(() => add("c1", join(root, "gone"))).toThrow(BacklogError);
  expect(() => add("c1", join(root, "gone"))).toThrow(`--cwd ${join(root, "gone")} is not a directory`);
  expect(() => add("c1", brief)).toThrow(`--cwd ${brief} is not a directory`);
  expect(() => add("c1", join(brief, "child"))).toThrow(`--cwd ${join(brief, "child")} is not a directory`);
  expect(readItem(state, "c1")).toBeUndefined();
  mkdirSync(join(root, "repo"));
  expect(add("c2", join(root, "repo", "..", "repo")).cwd).toBe(join(root, "repo"));
  expect(add("c3").cwd).toBeUndefined();
});

// upstream sisyphuslabs/dori-superagent#303 (https://github.com/sisyphuslabs/dori-superagent/pull/303, issue #302): the
// lead's backlog add must say where the change lives, as dori launch does; our place is --cwd. Items the intake makes
// from #dori-pair, the board or the owner's orders go through addItem and keep defaultCwd.
test("CLI backlog add without --cwd is refused and stores nothing; with --cwd it is added", async () => {
  // Given
  const cli = join(import.meta.dir, "../src/cli.ts");
  const backlogAdd = (...extra: string[]) => run(viaEnvFile(["env", `DORI_CONFIG=${join(root, "missing.json")}`, `DORI_STATE_DIR=${state}`, `DORI_ENV_FILE=${join(root, "missing.env")}`,
    process.execPath, cli, "backlog", "add", "q1", "--title", "t", "--brief", brief, "--done", "file /tmp/x", "--no-thread", "qa", ...extra]), { timeoutMs: 20_000 });
  // When
  const refused = await backlogAdd();
  // Then
  expect({ code: refused.code, out: refused.out, written: existsSync(join(state, "backlog", "items", "q1.json")) }).toEqual({ code: 2, out: "", written: false });
  expect(refused.err.trim()).toStartWith("BACKLOG_REFUSED no --cwd; ");
  mkdirSync(join(root, "repo"));
  const added = await backlogAdd("--cwd", join(root, "repo"));
  expect({ code: added.code, cwd: readItem(state, "q1")?.cwd }).toEqual({ code: 0, cwd: join(root, "repo") });
});
