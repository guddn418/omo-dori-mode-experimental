import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ImageError, imageFromStream, imageLogin, imageRequest, makeImage } from "../src/image.ts";

const login = { access: "tok-test", accountId: "acct-test" };
const event = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const done = (result: string, revised = "a revised prompt"): string =>
  event({ type: "response.output_item.done", item: { type: "image_generation_call", result, revised_prompt: revised } });

test("the request asks Codex for one image_generation call with the prompt, size and reference images", () => {
  // When
  const { url, init } = imageRequest(login, { prompt: "a red fox", size: "1536x1024", model: "gpt-6.1-sol", refs: [{ mime: "image/jpeg", data: "QUJD" }] });
  // Then
  expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(init.method).toBe("POST");
  expect(init.headers).toEqual({
    Authorization: "Bearer tok-test",
    "chatgpt-account-id": "acct-test",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  });
  const body = JSON.parse(String(init.body));
  expect(body.model).toBe("gpt-6.1-sol");
  expect(body.stream).toBe(true);
  expect(body.store).toBe(false);
  expect(body.tools).toEqual([{ type: "image_generation", size: "1536x1024", quality: "high", output_format: "png" }]);
  expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "a red fox" }, { type: "input_image", image_url: "data:image/jpeg;base64,QUJD" }] }]);
});

const NOW = 1_800_000_000_000;
const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
// an OAuth access token as ChatGPT issues it: the account id is a claim of the token
const jwt = (account: string): string => `${b64url({ alg: "none" })}.${b64url({ "https://api.openai.com/auth": { chatgpt_account_id: account } })}.sig`;

test("the login is the chatgpt-subscription OAuth entry; anything else is no login", () => {
  expect(imageLogin({ "chatgpt-subscription": { type: "oauth", access: "a", accountId: "b", refresh: "r" } }, NOW)).toEqual({ access: "a", accountId: "b" });
  expect(imageLogin({ "chatgpt-subscription": { type: "oauth", access: "a" } }, NOW)).toBeUndefined();
  expect(imageLogin({ openai: { key: "x" } }, NOW)).toBeUndefined();
  expect(imageLogin(null, NOW)).toBeUndefined();
});

test("a pinned account is used with its own account id, not the stale flat one", () => {
  // Given: the flat fields still hold account A while the pin names a fresh account B
  const auth = { "chatgpt-subscription": { type: "oauth", access: jwt("acct-A"), accountId: "acct-A", expires: NOW - 1, pinned: "login-2", accounts: [
    { name: "default", access: jwt("acct-A"), refresh: "ra", expires: NOW - 1 },
    { name: "login-2", access: jwt("acct-B"), refresh: "rb", expires: NOW + 60_000 },
  ] } };
  // Then
  expect(imageLogin(auth, NOW)).toEqual({ access: jwt("acct-B"), accountId: "acct-B" });
});

test("a pinned account that is signed out or expired is no login, never another account", () => {
  const pool = (slot: Record<string, unknown>) => ({ "chatgpt-subscription": { type: "oauth", access: jwt("acct-A"), accountId: "acct-A", expires: NOW + 60_000, pinned: "login-2", accounts: [{ name: "login-2", access: jwt("acct-B"), refresh: "rb", ...slot }] } });
  expect(imageLogin(pool({ expires: NOW + 60_000, signedOut: true }), NOW)).toBeUndefined();
  expect(imageLogin(pool({ expires: NOW - 1 }), NOW)).toBeUndefined();
});

test("with no pin an expired flat login gives way to the first live account in the user's order", () => {
  // Given
  const auth = { "chatgpt-subscription": { type: "oauth", access: jwt("acct-A"), accountId: "acct-A", expires: NOW - 1, order: ["login-4"], accounts: [
    { name: "default", access: jwt("acct-A"), refresh: "ra", expires: NOW - 1 },
    { name: "login-2", access: jwt("acct-C"), refresh: "rc", expires: NOW + 60_000, signedOut: true },
    { name: "login-3", access: jwt("acct-D"), refresh: "rd", expires: NOW + 60_000 },
    { name: "login-4", access: jwt("acct-E"), refresh: "re", expires: NOW + 60_000 },
  ] } };
  // Then
  expect(imageLogin(auth, NOW)).toEqual({ access: jwt("acct-E"), accountId: "acct-E" });
});

test("the stream gives the last image and the error events", () => {
  // Given
  const sse = `${event({ type: "response.created" })}data: not json\n\n${done("AAAA")}${event({ type: "error", message: "boom" })}`;
  // When
  const parsed = imageFromStream(sse);
  // Then
  expect(parsed.image).toBe("AAAA");
  expect(parsed.revised).toBe("a revised prompt");
  expect(parsed.errors).toEqual([JSON.stringify({ type: "error", message: "boom" })]);
});

const dir = (): string => mkdtempSync(join(tmpdir(), "dori-image-test-"));

test("no chatgpt login is refused before any request", async () => {
  // Given
  const agentDir = dir();
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
  let calls = 0;
  // When
  const made = makeImage({ agentDir, fetch: async () => { calls++; return new Response(""); } }, { out: join(agentDir, "x.png"), prompt: "p", size: "1024x1024", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toThrow(new ImageError("IMAGE_NO_LOGIN", `no usable chatgpt-subscription login in ${join(agentDir, "auth.json")} (none, signed out, expired, or the pinned account is): log in to ChatGPT in omo (/login) on this account, or run omo once so it refreshes`));
  expect(calls).toBe(0);
});

test("an image in the stream is written to the out path with reference images sent as data URLs", async () => {
  // Given
  const agentDir = dir();
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "chatgpt-subscription": { type: "oauth", ...login } }));
  const ref = join(agentDir, "ref.png");
  writeFileSync(ref, "PNGDATA");
  let sent = "";
  const out = join(agentDir, "sub", "out.png");
  // When
  const made = await makeImage({ agentDir, fetch: async (_url, init) => { sent = String(init.body); return new Response(done(Buffer.from("IMG").toString("base64"))); } }, { out, prompt: "p", size: "auto", model: "m", refs: [ref] });
  // Then
  expect(await Bun.file(out).text()).toBe("IMG");
  expect(made).toEqual({ out, bytes: 3, revised: "a revised prompt" });
  expect(JSON.parse(sent).input[0].content[1]).toEqual({ type: "input_image", image_url: `data:image/png;base64,${Buffer.from("PNGDATA").toString("base64")}` });
});

test.each([
  [401, "IMAGE_HTTP_401"],
  [500, "IMAGE_HTTP_500"],
])("an HTTP %i answer is an error, nothing written", async (status, code) => {
  // Given
  const agentDir = dir();
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "chatgpt-subscription": { type: "oauth", ...login } }));
  const out = join(agentDir, "out.png");
  // When
  const made = makeImage({ agentDir, fetch: async () => new Response("nope", { status }) }, { out, prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code });
  expect(await Bun.file(out).exists()).toBe(false);
});

test("a stream with no image is IMAGE_NONE", async () => {
  // Given
  const agentDir = dir();
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "chatgpt-subscription": { type: "oauth", ...login } }));
  // When
  const made = makeImage({ agentDir, fetch: async () => new Response(event({ type: "response.failed", response: { error: { message: "moderation" } } })) }, { out: join(agentDir, "o.png"), prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code: "IMAGE_NONE" });
});
