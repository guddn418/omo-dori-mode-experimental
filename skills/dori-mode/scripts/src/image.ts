/**
 * dori image: draw a picture with this account's ChatGPT subscription login, the way Codex does (the Responses API's
 * image_generation tool at chatgpt.com/backend-api/codex). omo's generate_image does not work on the Dori accounts until
 * code-yeongyu/senpi#5674 is fully fixed: with no OpenAI API key it says "Image generation is not configured" (since
 * senpi#5677 it no longer tries xAI), and in a host that runs several sessions a GPT session's native-bypass flag leaks
 * into a Claude session, which then only gets "use the native image_generation tool" back (its fix senpi#5676 was closed unmerged on 2026-11-24). Every Dori
 * account already has the chatgpt-subscription OAuth login, so this asks omo for its token (imageLogin), never prints it,
 * and writes the PNG. Image models draw Korean letters badly: ask for blank signs and put the words on
 * with code afterwards (references/writing.md, "Pictures").
 */
import { mkdir } from "node:fs/promises";
import { dirname, extname } from "node:path";
import type { Command } from "./cli-context.ts";
import { die } from "./cli-context.ts";
import { run, type Runner } from "./run.ts";

const ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_MODEL = "gpt-6.1-sol";
const DEFAULT_SIZE = "1024x1024";

export class ImageError extends Error {
  constructor(readonly code: string, detail: string) {
    super(`${code} ${detail}`);
  }
}

type Login = { readonly access: string; readonly accountId: string };
type Ref = { readonly mime: string; readonly data: string };
type Ask = { readonly prompt: string; readonly size: string; readonly model: string; readonly refs: readonly Ref[] };

// the ChatGPT account id is a claim of the OAuth access token
const tokenAccountId = (access: string): string | undefined => {
  try {
    const claims = JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8"));
    const id = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined; // not a JWT: no account id to send
  }
};

/**
 * The login is omo's own: `omo auth print-bearer-token` gives the token omo would use for chatgpt-subscription (its
 * pinned account, its pool and rotation, refreshed when it would expire within 15 minutes), so this never reads or
 * second-guesses auth.json. The token stays in this process: never printed, logged or written.
 */
const BEARER_ARGV = ["omo", "auth", "print-bearer-token", "--provider", "chatgpt-subscription", "--min-expiry", "15m"] as const;

export const imageLogin = async (run: Runner): Promise<Login> => {
  const ran = await run(BEARER_ARGV, { timeoutMs: 60_000 });
  const access = ran.code === 0 ? ran.out.trim() : "";
  if (!access || access.includes("\n")) throw new ImageError("IMAGE_NO_LOGIN", `omo has no chatgpt-subscription login on this account (${BEARER_ARGV.join(" ")}: exit ${ran.code} ${ran.err.split("\n")[0] ?? ""}): log in to ChatGPT in omo (/login)`);
  const accountId = tokenAccountId(access);
  if (!accountId) throw new ImageError("IMAGE_NO_LOGIN", "the chatgpt-subscription token omo gave names no ChatGPT account (no chatgpt_account_id claim)");
  return { access, accountId };
};

export const imageRequest = (login: Login, ask: Ask): { url: string; init: RequestInit } => ({
  url: ENDPOINT,
  init: {
    method: "POST",
    headers: {
      Authorization: `Bearer ${login.access}`,
      "chatgpt-account-id": login.accountId,
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      model: ask.model,
      instructions: "You generate images with the image_generation tool. Call it exactly once.",
      input: [{ role: "user", content: [{ type: "input_text", text: ask.prompt }, ...ask.refs.map((r) => ({ type: "input_image", image_url: `data:${r.mime};base64,${r.data}` }))] }],
      tools: [{ type: "image_generation", size: ask.size, quality: "high", output_format: "png" }],
      tool_choice: "auto",
      stream: true,
      store: false,
    }),
  },
});

// the server-sent events of one response: the image of the last image_generation_call item, and every error event
export const imageFromStream = (sse: string): { image?: string; revised?: string; errors: string[] } => {
  const out: { image?: string; revised?: string; errors: string[] } = { errors: [] };
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let ev: { type?: string; item?: { type?: string; result?: string; revised_prompt?: string } };
    try {
      ev = JSON.parse(line.slice(6));
    } catch {
      continue; // a keep-alive or a non-JSON data line carries no image
    }
    if (ev.type === "error" || ev.type === "response.failed") out.errors.push(line.slice(6));
    if (ev.type === "response.output_item.done" && ev.item?.type === "image_generation_call" && ev.item.result) {
      out.image = ev.item.result;
      if (ev.item.revised_prompt) out.revised = ev.item.revised_prompt;
    }
  }
  return out;
};

const MIME: Readonly<Record<string, string>> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".png": "image/png" };

type Deps = { readonly run: Runner; readonly fetch: (url: string, init: RequestInit) => Promise<Response> };
type Job = { readonly out: string; readonly prompt: string; readonly size: string; readonly model: string; readonly refs: readonly string[] };

export const makeImage = async (deps: Deps, job: Job): Promise<{ out: string; bytes: number; revised?: string }> => {
  const login = await imageLogin(deps.run);
  const refs = await Promise.all(job.refs.map(async (p) => ({ mime: MIME[extname(p).toLowerCase()] ?? "image/png", data: Buffer.from(await Bun.file(p).arrayBuffer()).toString("base64") })));
  const { url, init } = imageRequest(login, { prompt: job.prompt, size: job.size, model: job.model, refs });
  const res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(600_000) });
  const text = await res.text();
  if (res.status !== 200) throw new ImageError(`IMAGE_HTTP_${res.status}`, `${text.slice(0, 300)}${res.status === 401 ? " (ChatGPT refused omo's chatgpt-subscription login: log in again in omo with /login)" : ""}`);
  const parsed = imageFromStream(text);
  if (!parsed.image) throw new ImageError("IMAGE_NONE", parsed.errors.join(" ").slice(0, 500) || "the answer held no image");
  const png = Buffer.from(parsed.image, "base64");
  await mkdir(dirname(job.out), { recursive: true });
  await Bun.write(job.out, png);
  return { out: job.out, bytes: png.length, ...(parsed.revised ? { revised: parsed.revised } : {}) };
};

const USAGE_LINE = "usage: dori image <out.png> --text PROMPT | --text-file FILE [--size WxH|auto] [--file REF_IMAGE ...] [--model M]";

const imageCommand: Command = async (context) => {
  const { key, onlyOptions, opt, many, textOrFile } = context;
  onlyOptions("image", ["text", "text-file", "size", "file", "model"], 1);
  const out = key ?? die(USAGE_LINE, 2);
  const size = opt("size") ?? DEFAULT_SIZE;
  if (!/^(\d+x\d+|auto)$/.test(size)) die(`IMAGE_BAD_SIZE ${size}: give WxH (1024x1024, 1536x1024, 1024x1536) or auto`, 2);
  const prompt = await textOrFile(opt("text"), USAGE_LINE);
  try {
    const made = await makeImage({ run, fetch }, { out, prompt, size, model: opt("model") ?? DEFAULT_MODEL, refs: many("file") });
    console.log(`IMAGE_WROTE ${made.out} bytes=${made.bytes}`);
    if (made.revised) console.log(`IMAGE_PROMPT ${made.revised.replace(/\s+/g, " ").slice(0, 400)}`);
  } catch (e) {
    if (e instanceof ImageError) die(e.message, e.code === "IMAGE_NO_LOGIN" ? 2 : 1);
    throw e;
  }
};

export const imageCommands: Readonly<Record<string, Command>> = { image: imageCommand };
