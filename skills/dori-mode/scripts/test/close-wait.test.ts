import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

// dori close of a lane still writing its last answer after its done claim (dori-superagent #298, read only): 44 of 68
// claimed closes on our accounts in 7 days cut that answer off (stopReason "aborted"). The close waits for the turn to end.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const SESSION = "0b4c9f2e-1111-4222-8333-944455556666";
const lane: Lane = { key: "talk-lane", title: "talk", thread: "none", pane: "w:p1", brief: "/briefs/talk.md", done: "merged acme/app#1", cwd: "/repo", session: SESSION, openedAt: new Date(T0 - 3_600_000).toISOString() };

let state: ReturnType<typeof withState>;
let world: World;
let log: string;
const deps = (ms = T0) => depsFor(world, fakeClock(ms), state.dir, { sessionsDir: join(state.dir, "sessions") });
const closedVia = () => world.calls.filter((c) => c[0] === "herdr" && (c[1] === "pane" || c[1] === "tab") && c[2] === "close");
const entry = (message: Record<string, unknown>, at = Date.now()) => `${JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message })}\n`;
const toolUse = entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "eval" }] });
const toolResult = entry({ role: "toolResult", content: [{ type: "text", text: "claim 0 LANE_DONE_CLAIMED" }] });
const said = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done: merged, report written." }] };
const answer = entry(said);
// an answer given two minutes ago: the lane has been quiet since
const oldAnswer = () => entry(said, Date.now() - 120_000);
// what senpi's stop hook injects right after an answer (todo owed, goal continuation): it starts the next turn
const followUp = `${JSON.stringify({ type: "custom_message", customType: "senpi.todo-owed", timestamp: new Date().toISOString(), content: "todo owed" })}\n`;
const QUIET = 200;

// resolves once the watch log holds a line matching re (subscribed before the close starts; bounded)
const logLine = (re: RegExp, ms = 5_000): Promise<string> => {
  const file = deps().config.watchLog;
  if (!existsSync(file)) writeFileSync(file, "");
  return new Promise((resolve, reject) => {
    const hit = () => readFileSync(file, "utf8").split("\n").find((l) => re.test(l));
    const w = watch(file, () => {
      const line = hit();
      if (line) finish(() => resolve(line));
    });
    const timer = setTimeout(() => finish(() => reject(new Error(`no watch-log line ${re} in ${ms} ms`))), ms);
    const finish = (f: () => void) => { w.close(); clearTimeout(timer); f(); };
    const line = hit();
    if (line) finish(() => resolve(line));
  });
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  log = join(dir, `2026-01-01T11-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(log, `${JSON.stringify({ type: "session", id: SESSION })}\n${toolUse}${toolResult}`);
  await deps().registry.write(lane);
});
afterEach(() => state.done());

test("a close while the lane's turn runs waits for its answer and closes the lane after it", async () => {
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(deps(), lane, "closed by the lead", undefined, undefined, [], { quietMs: QUIET });
  await waiting;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(r.lines).toContainEqual(expect.stringMatching(/^CLOSE_WAITED talk-lane \d+ s: its turn ended$/));
  expect(closedVia()).toHaveLength(1);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("closed");
});

test("a lane still busy at the bound is not closed: CLOSE_WAITING_LANE, nothing changed; --force cuts it", async () => {
  const r = await closeLane(deps(), lane, "closed by the lead", undefined, undefined, [], { waitMs: 300 });
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: it is writing its answer after \d+ s; nothing was closed\..*--force/);
  expect(closedVia()).toHaveLength(0);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("working");
  const forced = await closeLane(deps(), lane, "closed by the lead", undefined, undefined, [], { force: true });
  expect(forced.closed).toBe(true);
  expect(closedVia()).toHaveLength(1);
});

test("a follow-up injected right after the answer is a new turn: the close waits for that one too", async () => {
  appendFileSync(log, answer);
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(deps(), lane, "closed by the lead", undefined, undefined, [], { quietMs: 60_000, waitMs: 60_000 });
  await waiting;
  appendFileSync(log, followUp);
  const busy = logLine(/CLOSE_WAIT_BUSY talk-lane: a follow-up was injected \(senpi.todo-owed\)/);
  await busy;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(closedVia()).toHaveLength(1);
});

test("a lane whose turn already ended closes at once", async () => {
  appendFileSync(log, oldAnswer());
  const r = await closeLane(deps(), lane, "closed by the lead", undefined, undefined, [], { waitMs: 60_000 });
  expect(r.closed).toBe(true);
  expect(r.lines.some((l) => l.startsWith("CLOSE_WAITED "))).toBe(false);
});

test("a lane with no session log and a running turn on its screen is refused at once", async () => {
  world.screen = "── • Working (4s • esc to interrupt) ──\n❯ \n────────";
  const r = await closeLane(deps(), { ...lane, session: undefined }, "closed by the lead");
  expect(r.closed).toBe(false);
  expect(r.lines.at(-1)).toMatch(/^CLOSE_WAITING_LANE talk-lane: its screen shows a running turn/);
});

// runs act once, at the first gh pr call of the deps (the Done check): the moment between a check and the close's wait
const atDoneCheck = (d: ReturnType<typeof deps>, act: () => void | Promise<void>): ReturnType<typeof deps> => {
  let done = false;
  return { ...d, run: async (argv, opts) => {
    if (!done && argv[0] === "gh" && argv[1] === "pr") { done = true; await act(); }
    return d.run(argv, opts);
  } };
};

test("a follow-up injected while the watcher checks a claimed lane defers the close to the next pass, the claim kept", async () => {
  await claimDone(deps(), lane, "merged acme/app#1");
  appendFileSync(log, oldAnswer());
  await watchTick(deps(T0 + 60_000));
  const out = await watchTick(atDoneCheck(deps(T0 + 6 * 60_000), () => appendFileSync(log, followUp)));
  expect(out.at(-1)).toStartWith("CLOSE_WAITING_LANE talk-lane");
  const kept = (await deps().registry.read(lane.key))!;
  expect(statusOf(kept)).toBe("done-claimed");
  expect(kept.objection).toBeUndefined();
  expect(world.calls.some((c) => c.join(" ").includes("[LEAD] not done:"))).toBe(false);
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  expect((await watchTick(deps(T0 + 7 * 60_000))).at(-1)).toStartWith("LANE_CLOSED talk-lane");
}, 20_000);

test("a revive that gives the lane a new busy pane while the close runs is waited for before that pane closes", async () => {
  appendFileSync(log, oldAnswer());
  const revived = "1c5d0a3f-2222-4333-8444-a55566667777";
  const fresh = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), `2026-01-01T11-30-00-000Z_${revived}.jsonl`);
  const d = atDoneCheck(deps(), async () => {
    writeFileSync(fresh, `${JSON.stringify({ type: "session", id: revived })}\n${toolUse}`);
    await deps().registry.write({ ...lane, pane: "w:p2", session: revived });
  });
  const waiting = logLine(/CLOSE_WAIT_LANE talk-lane/);
  const closing = closeLane(d, lane, "closed by the lead", undefined, undefined, [], { quietMs: QUIET });
  await waiting;
  expect(closedVia()).toHaveLength(0);
  appendFileSync(fresh, answer);
  const r = await closing;
  expect(r.closed).toBe(true);
  expect(r.lines.some((l) => l.startsWith("CLOSE_CUT_WARN "))).toBe(false);
  expect(closedVia().length).toBeGreaterThan(0);
});

test("the watcher does not settle a claimed lane while its turn runs, and does once it ended", async () => {
  await claimDone(deps(), lane, "merged acme/app#1");
  await watchTick(deps(T0 + 60_000));
  expect(await watchTick(deps(T0 + 6 * 60_000))).toEqual([]);
  expect(statusOf((await deps().registry.read(lane.key))!)).toBe("done-claimed");
  expect(closedVia()).toHaveLength(0);
  appendFileSync(log, oldAnswer());
  expect((await watchTick(deps(T0 + 7 * 60_000))).at(-1)).toStartWith("LANE_CLOSED talk-lane");
});
