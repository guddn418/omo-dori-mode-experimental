import { closeSync, openSync, readSync, realpathSync, statSync, watch } from "node:fs";
import { resolve } from "node:path";
import { captureTmux, paneLife } from "./aoe.ts";
import type { FlowDeps } from "./done-flow-state.ts";
import type { Lane } from "./registry.ts";
import { sessionFile } from "./rollover.ts";
import { sessionDirFor } from "./session-id.ts";
import { turnRunning } from "./submit.ts";
import { watchLog } from "./watch-log.ts";

// dori close of a lane that is still talking (dori-superagent #298, read only): a lane claims done and then writes its
// last answer; a close in that moment closed its session mid-turn and the answer ended "aborted" (44 of 68 claimed closes
// on our accounts, 2026-11-23..30). A close now waits until the lane's turn ended, up to CLOSE_WAIT_MS.
export const CLOSE_WAIT_MS = 120_000;

export type LaneRest = { readonly atRest: boolean; readonly why: string; readonly log?: string };

const CHUNK = 256 * 1024;

// The last message entry of an omo session log, read backwards a chunk at a time (a log runs to many MB and one entry
// may be larger than a chunk); undefined when there is none or the file cannot be read.
const lastMessage = (file: string): { readonly role?: string; readonly stopReason?: string } | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    let end = statSync(file).size;
    let tail = "";
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      tail = buf.toString("utf8") + tail;
      end = start;
      const lines = tail.split("\n");
      // the first line may be cut by the chunk edge: read it only once the start of the file is in
      const whole = end > 0 ? lines.slice(1) : lines;
      for (let i = whole.length - 1; i >= 0; i--) {
        const line = whole[i]!;
        if (!line.includes('"message"')) continue;
        try {
          const e = JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string } };
          if (e.type === "message" && e.message) return e.message;
        } catch {}
      }
      tail = end > 0 ? (lines[0] ?? "") : "";
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const laneLog = (deps: FlowDeps, lane: Lane): string | undefined => {
  if (!lane.session) return undefined;
  const at = resolve(lane.cwd ?? deps.config.defaultCwd);
  let real = at;
  try {
    real = realpathSync(at);
  } catch {}
  for (const dir of new Set([sessionDirFor(deps.config.sessionsDir, at), sessionDirFor(deps.config.sessionsDir, real)])) {
    const file = sessionFile(dir, lane.session);
    if (file) return file;
  }
  return undefined;
};

// At rest: the lane's turn ended, read from its session log (the last message is an assistant answer that asks for no
// tool), so nothing it is writing or running is cut. A lane with no log found is read from its screen (omo's busy mark,
// submit.ts turnRunning); a lane whose pane is gone has nothing left to cut.
export const laneRest = async (deps: FlowDeps, lane: Lane): Promise<LaneRest> => {
  const log = laneLog(deps, lane);
  if (log) {
    const m = lastMessage(log);
    if (!m || (m.role === "assistant" && m.stopReason !== "toolUse")) return { atRest: true, why: "its turn ended", log };
    if (lane.pane && !(await paneLife(deps.run, lane.pane)).live) return { atRest: true, why: "its pane is gone", log };
    return { atRest: false, why: m.role === "assistant" ? "its last tool call has not been answered yet" : "it is writing its answer", log };
  }
  if (!lane.pane) return { atRest: true, why: "it has no pane" };
  const screen = await captureTmux(deps.run, lane.pane).catch(() => "");
  return turnRunning(screen) ? { atRest: false, why: "its screen shows a running turn" } : { atRest: true, why: "its screen shows no running turn" };
};

// Waits up to ms for the lane to be at rest: woken by every write to its session log (no polling), and read once more at
// the bound. A lane with no log cannot be watched, so it is read once.
export const waitLaneRest = async (deps: FlowDeps, lane: Lane, ms: number): Promise<LaneRest & { readonly waited: boolean; readonly waitedMs: number }> => {
  const first = await laneRest(deps, lane);
  const log = first.log;
  if (first.atRest || ms <= 0 || !log) return { ...first, waited: false, waitedMs: 0 };
  const start = Date.now();
  watchLog(deps.config.watchLog, deps.clock, { source: "close", line: `CLOSE_WAIT_LANE ${lane.key}: ${first.why}; the close waits up to ${Math.round(ms / 1000)} s for its turn to end` });
  const rest = await new Promise<LaneRest>((done) => {
    let settled = false;
    let reading = false;
    let again = false;
    const finish = (r: LaneRest): void => {
      if (settled) return;
      settled = true;
      watcher.close();
      clearTimeout(timer);
      done(r);
    };
    const read = async (): Promise<void> => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      do {
        again = false;
        const r = await laneRest(deps, lane);
        if (r.atRest) return finish(r);
      } while (again && !settled);
      reading = false;
    };
    const watcher = watch(log, () => void read());
    const timer = setTimeout(() => void laneRest(deps, lane).then(finish), ms);
    // a turn that ended between the first read and the watch
    void read();
  });
  return { ...rest, waited: true, waitedMs: Date.now() - start };
};
