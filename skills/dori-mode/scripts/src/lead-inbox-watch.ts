import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { shellWords } from "./handover.ts";
import type { readManifest } from "./handover.ts";

// A pair-bot row is information, never a request, except one that calls this Dori (one of discord.callNames in it, or its
// bot mentioned) and another Dori's lead alert (a LEAD_<WORD> line such as LEAD_RUNAWAY or LEAD_COMPACTION_STUCK asks the
// other Dori to act; Discord's sender escapes its underscores); a lead's inbox monitor may drop the rest (MooDori
// 2026-11-11: 121 of 155 pair-bot rows named another Dori). With no callNames every one counts; with no bot id known, any
// mention does.
export const callsThisDori = (text: string, names: readonly string[], botId: string): boolean => {
  const said = text.replaceAll("\\_", "_"), lower = said.toLowerCase(), own = names.map((n) => n.trim().toLowerCase()).filter(Boolean);
  return !own.length || /^LEAD_[A-Z_]+\b/.test(said) || [...said.matchAll(/<@!?(\d+)>/g)].some((m) => !botId || m[1] === botId) || own.some((n) => lower.includes(n));
};

type Entry = ReturnType<typeof readManifest>[number] & { readonly deliveryPaused?: boolean };

// The tool-result text that shows raw inbox rows the lead read: as is, or inside the JSON strings and result envelopes
// ({ stdout: ... }) an eval returned (2026-12-02 YooDori read the owner's missed row as a JSON string), also on a line of its
// own after a text prefix ("Eval cell <id> (js) is completed."). The wrappers are unwrapped structurally down to the first
// level that holds rows; a row's own content stays opaque, so an id it merely quotes is not taken for a delivered row.
export const rawRows = (text: string): string[] => {
  const out: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    // the whole piece, else from its first { or " (a payload after a label on the same line)
    const json = (s: string): boolean => {
      const t = s.trim();
      for (const from of new Set([0, t.indexOf("{"), t.indexOf('"')].filter((i) => i >= 0))) {
        const piece = t.slice(from);
        if (!/^["{[]/.test(piece)) continue;
        try {
          walk(JSON.parse(piece), depth + 1);
          return true;
        } catch {}
      }
      return false;
    };
    if (typeof value === "string") {
      if (value.includes('"channel_id"') && value.includes('"scope"')) out.push(value);
      else if (!json(value) && value.includes("\n")) for (const line of value.split("\n")) json(line);
    } else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
    else if (typeof value === "object" && value !== null) {
      if ("channel_id" in value && "scope" in value) out.push(JSON.stringify(value));
      else for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(text, 0);
  return out;
};

// owner rows LEAD_OWNER_WAITING verified answered (missed-answers.ts reconcileRows): the lead heard what it answered
export const answeredIds = (stateDir: string): ReadonlySet<string> => {
  try {
    const ids = JSON.parse(readFileSync(join(stateDir, "lead-answered.json"), "utf8")) as unknown;
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
};

// A paced monitor event carries a few lines and ends "[N more lines in <session dir>/extensions/terminal/overflow/<monitor>.log]";
// the rest is only in that file (2026-12-02 YooDori: eight file-delivered rows pushed the owner's message there, #dori-pair
// 1577599608438128640). The overflow file of this session's monitors that holds the row, if any.
export const overflowWith = (manifestFile: string, id: string): string | undefined => {
  const dir = join(dirname(manifestFile), "overflow");
  try {
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".log")).sort()) {
      if (new RegExp(`"id"\\s*:\\s*"${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(readFileSync(join(dir, name), "utf8"))) return join(dir, name);
    }
  } catch {}
  return undefined;
};

const plain = (s: string, n: number): string => s.replace(/\s+/g, " ").replace(/`/g, "'").replaceAll("$(", "$ (").trim().slice(0, n);

const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const OPTION_VALUES = new Set(["-o", "+o", "-O", "+O", "--init-file", "--rcfile"]);
const stripEnvironment = (command: string): string => {
  let rest = command;
  for (;;) {
    let i = 0;
    const spaces = () => { while (/\s/.test(rest[i] ?? "")) i++; };
    spaces();
    if (rest.startsWith("export", i) && /\s/.test(rest[i + 6] ?? "")) { i += 6; spaces(); }
    const name = /^[A-Za-z_]\w*=/.exec(rest.slice(i));
    if (!name) return rest;
    i += name[0].length;
    let quote = "", depth = 0, escaped = false;
    const quoteDepths: { depth: number; quote: string }[] = [];
    for (; i < rest.length; i++) {
      const c = rest[i] ?? "", next = rest[i + 1] ?? "";
      if (escaped) { escaped = false; continue; }
      if (c === "\\" && quote !== "single") { escaped = true; continue; }
      if (c === "$" && next === "(" && quote !== "single") {
        depth++;
        quoteDepths.push({ depth, quote });
        quote = "";
        i++;
        continue;
      }
      if (quote) {
        const end = quote === "double" ? '"' : "'";
        if (c === end) { quote = ""; continue; }
        if (c === "\\" && quote !== "single") { escaped = true; continue; }
        continue;
      }
      if (c === "\\") { escaped = true; continue; }
      if (c === "$" && next === "'") { quote = "ansi"; i++; continue; }
      if (c === "'") { quote = "single"; continue; }
      if (c === '"') { quote = "double"; continue; }
      if (c === "(" && depth > 0) { depth++; continue; }
      if (c === ")" && depth > 0) {
        const saved = quoteDepths.at(-1);
        if (saved?.depth === depth) { quote = saved.quote; quoteDepths.pop(); }
        depth--;
        continue;
      }
      if (depth === 0 && (c === ";" || /\s/.test(c))) break;
    }
    if (quote || depth > 0) return rest;
    spaces();
    if (rest[i] === ";") i++;
    spaces();
    rest = rest.slice(i);
  }
};
const scriptCalls = (command: string): string[] => {
  const words = shellWords(stripEnvironment(command)) ?? [];
  const offset = (words[0] ?? "").split("/").at(-1) === "exec" ? 1 : 0;
  const first = words[offset] ?? "";
  const shell = first.split("/").at(-1);
  const dNoExec = shell !== "zsh";
  if (first.startsWith("/") && first.endsWith(".sh")) return [first];
  if (!SHELLS.has(shell ?? "")) return [];
  for (let i = offset + 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "--") {
      const script = words[i + 1];
      return script?.startsWith("/") && script.endsWith(".sh") ? [script] : [];
    }
    if (/^-[A-Za-z]*[sn][A-Za-z]*$/.test(word) || (dNoExec && /^-[A-Za-z]*D[A-Za-z]*$/.test(word)) || ["--help", "--version", "--dump-strings", "--dump-po-strings"].includes(word)) return [];
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) {
      let j = i + 1;
      for (; j < words.length; j++) {
        const w = words[j] ?? "";
        if (w === "--") { j++; break; }
        if (w === "-n" || (/^-[A-Za-z]+$/.test(w) && (w.includes("n") || (dNoExec && w.includes("D"))))) return [];
        if (w === "--dump-strings" || w === "--dump-po-strings") return [];
        if (OPTION_VALUES.has(w) || /^[-+][A-Za-z]+[oO]$/.test(w)) {
          if (w.startsWith("-") && words[j + 1] === "noexec") return [];
          j++;
          continue;
        }
        if (w.startsWith("-") || w.startsWith("+")) continue;
        break;
      }
      const nested = words[j];
      return nested ? scriptCalls(nested) : [];
    }
    if (/^[-+][A-Za-z]+[oO]$/.test(word)) {
      if (word.startsWith("-") && words[i + 1] === "noexec") return [];
      i++;
    } else if (OPTION_VALUES.has(word)) {
      if (word === "-o" && words[i + 1] === "noexec") return [];
      i++;
    } else if (!word.startsWith("-") && !word.startsWith("+")) {
      return word.startsWith("/") && word.endsWith(".sh") ? [word] : [];
    }
  }
  return [];
};

// why the session hears no inbox row, or undefined while a monitor on the inbox file runs and delivers
export const watchProblem = (entries: readonly Entry[], inbox: string, now: number, alive: (pid: number) => boolean): string | undefined => {
  const name = basename(inbox);
  const on = entries.filter((e) => {
    if (e.command?.includes(name)) return true;
    return scriptCalls(e.command ?? "").some((word) => {
      try {
        return readFileSync(word, "utf8").includes(name);
      } catch {
        return false;
      }
    });
  });
  if (!on.length) return `no monitor on ${name}`;
  const expired = (e: Entry): boolean => e.expiresAt != null && e.expiresAt <= now;
  const gone = (e: Entry): boolean => e.runtime?.pid === undefined || !alive(e.runtime.pid);
  if (on.some((e) => !e.suspended && !e.deliveryPaused && !expired(e) && !gone(e))) return undefined;
  const e = on[0] as Entry;
  const why = e.deliveryPaused ? "its delivery is paused" : e.suspended ? "it is suspended" : expired(e) ? "it expired" : "its process is gone";
  return `${plain(e.description || "the inbox monitor", 80)} armed but ${why}`;
};
