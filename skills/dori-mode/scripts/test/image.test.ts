import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ImageError, imageFromStream, imageLogin, imageRequest, makeImage } from "../src/image.ts";
import type { Ran, Runner } from "../src/run.ts";

const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
// an OAuth access token as ChatGPT issues it: the account id is a claim of the token
const jwt = (account?: string): string => `${b64url({ alg: "none" })}.${b64url(account ? { "https://api.openai.com/auth": { chatgpt_account_id: account } } : {})}.sig`;
const login = { access: "tok-test", accountId: "acct-test" };
const event = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const done = (result: string, revised = "a revised prompt"): string =>
  event({ type: "response.output_item.done", item: { type: "image_generation_call", result, revised_prompt: revised } });
// omo answering print-bearer-token: the argv it was asked with is kept
const omo = (ran: Ran, asked: (readonly string[])[] = []): Runner => async (argv) => { asked.push(argv); return ran; };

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

test("the login is the token omo gives for chatgpt-subscription, with the account id from its claim", async () => {
  // Given
  const asked: (readonly string[])[] = [];
  // When
  const got = await imageLogin(omo({ code: 0, out: `${jwt("acct-B")}\n`, err: "" }, asked));
  // Then
  expect(got).toEqual({ access: jwt("acct-B"), accountId: "acct-B" });
  expect(asked).toEqual([["omo", "auth", "print-bearer-token", "--provider", "chatgpt-subscription", "--min-expiry", "15m"]]);
});

test.each<[string, Ran]>([
  ["omo has no login", { code: 1, out: "", err: 'Error: Provider "chatgpt-subscription" is not configured with an OAuth bearer token' }],
  ["omo is missing", { code: 127, out: "", err: "omo: not found" }],
  ["omo fails after printing a token", { code: 1, out: jwt("acct-A"), err: "refresh failed" }],
  ["the token names no account", { code: 0, out: jwt(), err: "" }],
  ["the answer is not one token", { code: 0, out: `${jwt("a")}\n${jwt("b")}`, err: "" }],
])("%s: IMAGE_NO_LOGIN", async (_what, ran) => {
  await expect(imageLogin(omo(ran))).rejects.toMatchObject({ code: "IMAGE_NO_LOGIN" });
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
const loggedIn = omo({ code: 0, out: jwt("acct-test"), err: "" });

test("no login is refused before any request", async () => {
  // Given
  let calls = 0;
  const out = join(dir(), "x.png");
  // When
  const made = makeImage({ run: omo({ code: 1, out: "", err: "not configured" }), fetch: async () => { calls++; return new Response(""); } }, { out, prompt: "p", size: "1024x1024", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toBeInstanceOf(ImageError);
  expect(calls).toBe(0);
  expect(await Bun.file(out).exists()).toBe(false);
});

test("an image in the stream is written to the out path, sent with omo's token and reference images as data URLs", async () => {
  // Given
  const tmp = dir();
  const ref = join(tmp, "ref.png");
  writeFileSync(ref, "PNGDATA");
  let sent: RequestInit = {};
  const out = join(tmp, "sub", "out.png");
  // When
  const made = await makeImage({ run: loggedIn, fetch: async (_url, init) => { sent = init; return new Response(done(Buffer.from("IMG").toString("base64"))); } }, { out, prompt: "p", size: "auto", model: "m", refs: [ref] });
  // Then
  expect(await Bun.file(out).text()).toBe("IMG");
  expect(made).toEqual({ out, bytes: 3, revised: "a revised prompt" });
  expect(sent.headers).toMatchObject({ Authorization: `Bearer ${jwt("acct-test")}`, "chatgpt-account-id": "acct-test" });
  expect(JSON.parse(String(sent.body)).input[0].content[1]).toEqual({ type: "input_image", image_url: `data:image/png;base64,${Buffer.from("PNGDATA").toString("base64")}` });
});

test.each([
  [401, "IMAGE_HTTP_401"],
  [500, "IMAGE_HTTP_500"],
])("an HTTP %i answer is an error, nothing written", async (status, code) => {
  // Given
  const out = join(dir(), "out.png");
  // When
  const made = makeImage({ run: loggedIn, fetch: async () => new Response("nope", { status }) }, { out, prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code });
  expect(await Bun.file(out).exists()).toBe(false);
});

test("a stream with no image is IMAGE_NONE", async () => {
  // When
  const made = makeImage({ run: loggedIn, fetch: async () => new Response(event({ type: "response.failed", response: { error: { message: "moderation" } } })) }, { out: join(dir(), "o.png"), prompt: "p", size: "auto", model: "m", refs: [] });
  // Then
  await expect(made).rejects.toMatchObject({ code: "IMAGE_NONE" });
});
