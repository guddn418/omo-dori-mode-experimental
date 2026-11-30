import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { runDirectiveAudit } from "../src/directive-audit.ts";
import { COMMON_LEDGER } from "../src/directives.ts";
import { renderBrief } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

const fields = "ulw\n\n[목표] 로그인 고침\n[끝난 상태] x\n[사용자와 장면] y\n[넘으면 안 되는 선] 없음\n\n위치: ~/app\n";
const write = async (name: string, text: string) => {
  const path = join(state.dir, name);
  await Bun.write(path, text);
  return path;
};
const flake = (at: string) => String((BigInt(Date.parse(at)) - 1420070400000n) << 22n);

test("directive-audit: a local entry the owner said seconds before the lane opened but written into the ledger after it is not its gap; the ledger ids launch recorded decide, and with none recorded the same KST day is order unknown", async () => {
  // YooDori 2026-11-30: said 07:36:49Z, the lane opened 07:36:53.8Z, the line was written 07:38Z
  const said = `https://discord.com/channels/${flake("2025-01-01T00:00:00Z")}/${flake("2026-10-01T00:00:00Z")}/${flake("2026-10-16T07:36:49.124Z")}`;
  const entry = { id: "options-ledger", name: "옵션 장부·순서 기록", by: "owner", basis: "fixture basis line", words: "옵션들이 학습에 유용했는지 다 표로 정리되어 있었으면 좋겠어", prompt: "형이 시도하는 옵션들이 학습에 얼마나 유용했는지 모두 표로 정리되어 있게 한다.", date: "2026-10-16", source: said, scope: { repos: ["hr35-isaac"] }, mode: "inject" };
  const local = await write("local.json", JSON.stringify({ entries: [entry], reviewed: [] }));
  const deps = await depsFor(world, fakeClock(Date.parse("2026-10-16T06:00:00Z")), state.dir, { directives: { common: COMMON_LEDGER, local }, watchLog: join(state.dir, "watch.log") });
  // launch records the ids the ledger held when it rendered the brief
  const brief = await write("rec.md", fields);
  const recorded = (await renderBrief(deps, { key: "lane-a", title: "t", brief, done: 'command ["bun","test"]', cwd: "/work/hr35-isaac", goal: "g", noThread: "test lane" })).draft.directives?.ledger ?? [];
  expect(recorded).toEqual(expect.arrayContaining(["options-ledger", "docs-same-pr", "eight-steps"]));
  const before = recorded.filter((id) => id !== "options-ledger");
  const lane = { title: "g", thread: "discord:42", done: "x", cwd: "/work/hr35-isaac", openedAt: "2026-10-16T07:36:53.832Z" };
  await deps.registry.write({ ...lane, key: "legacy", brief: await write("legacy.md", fields) });
  await deps.registry.write({ ...lane, key: "notyet", brief: await write("notyet.md", fields), directives: { applied: [], waived: [], ledger: before } });
  await deps.registry.write({ ...lane, key: "had", brief: await write("had.md", fields), directives: { applied: [], waived: [], ledger: recorded } });
  // a lane opened the next KST day with none recorded: the entry was there
  await deps.registry.write({ ...lane, key: "nextday", brief: await write("nextday.md", fields), openedAt: "2026-10-17T03:00:00.000Z" });
  const r = await runDirectiveAudit(deps, { since: "2026-10-15T15:00:00.000Z", inbox: await write("inbox.jsonl", ""), owner: "7", dryRun: true });
  const ids = r.gaps.map((g) => `${g.lane} ${g.id}`);
  expect(ids).not.toContain("legacy options-ledger");
  expect(r.lines.some((l) => l.startsWith("DIRECTIVE_LATE legacy options-ledger:") && l.includes("order unknown"))).toBe(true);
  expect(ids).not.toContain("notyet options-ledger");
  expect(r.lines.some((l) => l.startsWith("DIRECTIVE_LATE notyet options-ledger:") && l.includes("not in the ledger when the lane launched"))).toBe(true);
  expect(ids).toEqual(expect.arrayContaining(["had options-ledger", "nextday options-ledger", "legacy docs-same-pr", "notyet docs-same-pr"]));
});

test("directive-audit: a lane launched while the ledger was empty records that, so an entry added later with an older date is not its gap", async () => {
  const local = await write("empty.json", JSON.stringify({ entries: [], reviewed: [] }));
  const deps = await depsFor(world, fakeClock(Date.parse("2026-10-16T06:00:00Z")), state.dir, { directives: { common: "", local }, watchLog: join(state.dir, "watch.log") });
  const brief = await write("empty-lane.md", fields);
  const draft = (await renderBrief(deps, { key: "empty-lane", title: "t", brief, done: 'command ["bun","test"]', cwd: "/work/hr35-isaac", goal: "g", noThread: "test lane" })).draft;
  expect(draft.directives?.ledger).toEqual([]);
  await deps.registry.write({ ...draft, openedAt: "2026-10-16T06:00:00.000Z" });
  await Bun.write(local, JSON.stringify({ entries: [{ id: "old-rule", name: "옛 규칙", by: "owner", basis: "fixture basis line", words: "항상 표로 정리해", prompt: "항상 표로 정리한다.", date: "2026-10-01", source: "x", scope: { repos: ["hr35-isaac"] }, mode: "inject" }], reviewed: [] }));
  const r = await runDirectiveAudit(deps, { since: "2026-10-15T15:00:00.000Z", inbox: await write("inbox.jsonl", ""), owner: "7", dryRun: true });
  expect(r.gaps.map((g) => `${g.lane} ${g.id}`)).not.toContain("empty-lane old-rule");
  expect(r.lines.some((l) => l.startsWith("DIRECTIVE_LATE empty-lane old-rule:") && l.includes("not in the ledger when the lane launched"))).toBe(true);
});
