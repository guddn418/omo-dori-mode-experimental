import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// What happens between the close's last wait and its teardown (review 4 of #542): a turn begun while it posts in the
// thread is not cut, a lane that joined the thread meanwhile keeps it open, and the watcher's last wait is short.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SESSION = "0b4c9f2e-1111-4222-8333-944455556666";
const THREAD = "discord:1566844859174756462";
const lane: Lane = { key: "talk-lane", title: "talk", thread: THREAD, pane: "w:p1", brief: "/briefs/talk.md", done: "merged acme/app#1", cwd: "/repo", session: SESSION, openedAt: new Date(T0 - 3_600_000).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
let log: string;
const deps = (ms = T0) => depsFor(world, fakeClock(ms), state.dir, { sessionsDir: join(state.dir, "sessions") });
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const entry = (message: Record<string, unknown>, at = Date.now()) => `${JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message })}\n`;
const toolUse = entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "eval" }] });
const oldAnswer = () => entry({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }, Date.now() - 120_000);
const QUIET = 200;
// the registry of d, with act run once at the read that matches nth (counted from 0)
const onRead = (d: ReturnType<typeof deps>, nth: number, act: () => void | Promise<void>): ReturnType<typeof deps>["registry"] => {
  let reads = 0;
  return new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (reads++ === nth) await act(); return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  log = join(dir, `2026-01-01T11-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(log, `${JSON.stringify({ type: "session", id: SESSION })}\n${oldAnswer()}`);
  await deps().registry.write(lane);
});
afterEach(() => state.done());

test("a turn begun while the close posts in the thread is not cut: CLOSE_WAITING_LANE, and the next close posts no second summary", async () => {
  const posts: string[] = [];
  const d = { ...deps(), postInThread: async (_thread: string, text: string) => { posts.push(text); appendFileSync(log, toolUse); }, markThreadDone: async () => {} };
  const r = await closeLane(d, lane, "closed by the lead", "Done: merged.", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its last tool call has not been answered yet; nothing was closed/);
  expect(closedVia()).toHaveLength(0);
  const kept = (await deps().registry.read(lane.key))!;
  expect(statusOf(kept)).toBe("working");
  expect(kept.claim?.posted).toBeTruthy();
  appendFileSync(log, oldAnswer());
  const again = await closeLane(d, kept, "closed by the lead", undefined, undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(again.closed).toBe(true);
  expect(again.lines).toContainEqual(expect.stringMatching(/^CLOSE_SUMMARY_SKIPPED talk-lane/));
  expect(posts).toEqual(["Done: merged."]);
  expect(closedVia().length).toBeGreaterThan(0);
});

test("a lane that joins the thread while the close waits keeps the thread open: the summary is a reply, the thread not marked done", async () => {
  const posts: string[] = [];
  let marked = 0;
  const d = deps();
  // the close's last wait reads the record first: another lane opens on the same thread right then
  const registry = onRead(d, 0, () => d.registry.write({ ...lane, key: "other-lane", pane: "w:p9", session: undefined }));
  const r = await closeLane({ ...d, registry, postInThread: async (_thread, text) => void posts.push(text), markThreadDone: async () => void marked++ }, lane, "closed by the lead", "Done: merged.", undefined, [], { quietMs: QUIET, lastWaitMs: 300 });
  expect(r.closed).toBe(true);
  expect(marked).toBe(0);
  expect(posts).toEqual(["talk: Done: merged."]);
});

test("the watcher's last wait is as short as its first: a turn begun after the first wait leaves the close to the next pass", async () => {
  const quiet: Lane = { ...lane, thread: "none" };
  await deps().registry.write(quiet);
  await claimDone(deps(), quiet, "merged acme/app#1");
  await watchTick(deps(T0 + 60_000));
  const d = deps(T0 + 6 * 60_000);
  let gh = 0;
  let armed = false;
  // the close's own Done check is the watcher's second gh pr call: the next record read is its last wait's
  const run: typeof d.run = async (argv, opts) => {
    const out = await d.run(argv, opts);
    if (argv[0] === "gh" && argv[1] === "pr" && ++gh === 2) armed = true;
    return out;
  };
  const registry = new Proxy(d.registry, { get: (t, p) => p === "read" ? async (key: string) => { if (armed) { armed = false; appendFileSync(log, toolUse); } return t.read(key); } : (Reflect.get(t, p) as unknown) instanceof Function ? (Reflect.get(t, p) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p) });
  const out = await watchTick({ ...d, run, registry });
  expect(out.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its last tool call has not been answered yet after [0-4] s/);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
});
