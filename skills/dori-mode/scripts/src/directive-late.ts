import type { Directive } from "./directives.ts";
import type { Lane } from "./registry.ts";

// dori directive-audit: whether a directive a lane's brief lacks was in the ledger when the lane opened. A lane dori launch
// recorded the ledger's ids for (lane.directives.ledger) is read from that record. A lane launched before it uses at, when
// the entry entered the ledger (enteredAt): for a local line that is only its earliest evidence, its date or the owner's
// message its source links, since the line keeps no time of its own (YooDori 2026-11-30: said 07:36:49Z, the lane opened
// 07:36:53Z, the line was written 07:38Z), so on the KST day the lane opened the order is unknown and it is not counted.
// A DIRECTIVE_LATE line when it is not the lane's gap; undefined when it is.
const kstDay = (ms: number): string => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);

export const lateLine = (lane: Pick<Lane, "key" | "openedAt" | "directives">, id: string, at: number | undefined, e: Pick<Directive, "layer"> | undefined): string | undefined => {
  const had = lane.directives?.ledger;
  if (had) return had.includes(id) ? undefined : `DIRECTIVE_LATE ${lane.key} ${id}: not in the ledger when the lane launched (${lane.openedAt}); not counted`;
  const opened = Date.parse(lane.openedAt);
  if (at === undefined || Number.isNaN(opened)) return undefined;
  if (at > opened) return `DIRECTIVE_LATE ${lane.key} ${id}: entered the ledger ${new Date(at).toISOString()}, after the lane opened ${lane.openedAt}; not counted`;
  if (e?.layer === "local" && kstDay(at) === kstDay(opened)) return `DIRECTIVE_LATE ${lane.key} ${id}: a local ledger line keeps no time, and its earliest evidence ${new Date(at).toISOString()} is the KST day (${kstDay(at)}) the lane opened ${lane.openedAt}; order unknown, not counted`;
  return undefined;
};
