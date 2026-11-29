/**
 * dori image: draw a picture with this account's ChatGPT subscription login, the way Codex does (the Responses API's
 * image_generation tool at chatgpt.com/backend-api/codex). omo's generate_image does not work on the Dori accounts until
 * code-yeongyu/senpi#5674 is fully fixed: with no OpenAI API key it says "Image generation is not configured" (since
 * senpi#5677 it no longer tries xAI), and in a host that runs several sessions a GPT session's native-bypass flag leaks
 * into a Claude session, which then only gets "use the native image_generation tool" back (senpi#5676, open). Every Dori
 * account already has the chatgpt-subscription OAuth login omo keeps fresh in ~/.omo/agent/auth.json, so this reads it,
 * never prints it, and writes the PNG. Image models draw Korean letters badly: ask for blank signs and put the words on
 * with code afterwards (references/writing.md, "Pictures").
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import type { Command } from "./cli-context.ts";
import { die } from "./cli-context.ts";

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

export const imageLogin = (auth: unknown): Login | undefined => {
  const entry = (auth as Record<string, unknown> | null)?.["chatgpt-subscription"] as Record<string, unknown> | undefined;
  const access = entry?.["access"];
  const accountId = entry?.["accountId"];
  return typeof access === "string" && access && typeof accountId === "string" && accountId ? { access, accountId } : undefined;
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

type Deps = { readonly agentDir: string; readonly fetch: (url: string, init: RequestInit) => Promise<Response> };
type Job = { readonly out: string; readonly prompt: string; readonly size: string; readonly model: string; readonly refs: readonly string[] };

export const makeImage = async (deps: Deps, job: Job): Promise<{ out: string; bytes: number; revised?: string }> => {
  const authPath = join(deps.agentDir, "auth.json");
  const login = imageLogin(await Bun.file(authPath).json().catch(() => null));
  if (!login) throw new ImageError("IMAGE_NO_LOGIN", `no chatgpt-subscription login in ${authPath}: log in to ChatGPT in omo (/login) on this account`);
  const refs = await Promise.all(job.refs.map(async (p) => ({ mime: MIME[extname(p).toLowerCase()] ?? "image/png", data: Buffer.from(await Bun.file(p).arrayBuffer()).toString("base64") })));
  const { url, init } = imageRequest(login, { prompt: job.prompt, size: job.size, model: job.model, refs });
  const res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(600_000) });
  const text = await res.text();
  if (res.status !== 200) throw new ImageError(`IMAGE_HTTP_${res.status}`, `${text.slice(0, 300)}${res.status === 401 ? " (the login may be stale: run omo once on this account so it refreshes)" : ""}`);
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
  const agentDir = process.env["OMO_CODING_AGENT_DIR"]?.trim() || join(homedir(), ".omo", "agent");
  try {
    const made = await makeImage({ agentDir, fetch }, { out, prompt, size, model: opt("model") ?? DEFAULT_MODEL, refs: many("file") });
    console.log(`IMAGE_WROTE ${made.out} bytes=${made.bytes}`);
    if (made.revised) console.log(`IMAGE_PROMPT ${made.revised.replace(/\s+/g, " ").slice(0, 400)}`);
  } catch (e) {
    if (e instanceof ImageError) die(e.message, e.code === "IMAGE_NO_LOGIN" ? 2 : 1);
    throw e;
  }
};

export const imageCommands: Readonly<Record<string, Command>> = { image: imageCommand };
