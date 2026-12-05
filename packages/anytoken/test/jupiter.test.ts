import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountRole } from "@nelo/redeem";
import { jupiter, parseQuote, parseSwapInstructions, quotePath, type QuoteRequest } from "../src/jupiter.ts";
import { key, swapResponse, USDC, WSOL } from "./fixtures.ts";

const asked: QuoteRequest = { inputMint: WSOL, outputMint: USDC, amountOut: 10_000_000n, slippageBps: 50 };
const body = (over: Record<string, unknown> = {}) => ({
  inputMint: WSOL,
  outputMint: USDC,
  inAmount: "66800000",
  outAmount: "10000000",
  otherAmountThreshold: "67134000",
  swapMode: "ExactOut",
  slippageBps: 50,
  priceImpactPct: "0.0004",
  routePlan: [],
  ...over,
});

test("asks for ExactOut: the shop's amount is fixed, the customer's is quoted", () => {
  const path = quotePath(asked);
  assert.match(path, /swapMode=ExactOut/);
  assert.match(path, /amount=10000000/);
  assert.throws(() => quotePath({ ...asked, amountOut: 0n }));
  assert.throws(() => quotePath({ ...asked, slippageBps: 5_000 }));
});

test("refuses a quote that is not for what was asked", () => {
  assert.equal(parseQuote(body({ swapMode: "ExactIn" }), asked).ok, false);
  assert.equal(parseQuote(body({ outAmount: "9999999" }), asked).ok, false);
  assert.equal(parseQuote(body({ outputMint: WSOL }), asked).ok, false);
  assert.equal(parseQuote(body({ otherAmountThreshold: "1" }), asked).ok, false);
  assert.equal(parseQuote(body({ inAmount: undefined }), asked).ok, false);
});

test("no route is an answer for the customer, not a fault", () => {
  const r = parseQuote({ error: "Could not find any route", errorCode: "COULD_NOT_FIND_ANY_ROUTE" }, asked);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.noRoute, true);
});

test("an unreadable price impact counts as the worst case", () => {
  const r = parseQuote(body({ priceImpactPct: "lots" }), asked);
  assert.equal(r.ok && r.quote.priceImpact, 1);
});

test("reads a good quote, keeping the raw body for swap-instructions", () => {
  const r = parseQuote(body(), asked);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.quote.inAmount, 66_800_000n);
  assert.equal(r.quote.maxIn, 67_134_000n);
  assert.equal(r.quote.priceImpact, 0.0004);
  assert.equal((r.quote.raw as { swapMode: string }).swapMode, "ExactOut");
});

test("instructions keep every account's signer and writable flags", () => {
  const customer = key();
  const route = [key(), key()];
  const parsed = parseSwapInstructions(swapResponse(customer, route, key()));
  assert.equal(parsed.swap.accounts[0]!.role, AccountRole.WRITABLE_SIGNER);
  assert.equal(parsed.swap.accounts[1]!.role, AccountRole.WRITABLE);
  assert.deepEqual([...parsed.swap.data], [1, 2, 3]);
  assert.equal(parsed.computeBudget.length, 1);
  assert.equal(parsed.cleanup.length, 0);
  assert.throws(() => parseSwapInstructions({ ...swapResponse(customer, route, key()), tokenLedgerInstruction: {} }));
  assert.throws(() => parseSwapInstructions({ error: "bad" }), /Jupiter: bad/);
});

test("the client sends the key, and reads a 400 with an error body as no route", async () => {
  let sentKey = "";
  const fake = (async (_url: string, init: { headers: Record<string, string> }) => {
    sentKey = init.headers["x-api-key"]!;
    return new Response(JSON.stringify({ error: "Could not find any route" }), { status: 400 });
  }) as unknown as typeof fetch;
  const r = await jupiter({ apiKey: "jk", fetch: fake }).quote(asked);
  assert.equal(sentKey, "jk");
  assert.equal(r.ok, false);
  const down = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
  await assert.rejects(jupiter({ apiKey: "jk", fetch: down }).quote(asked), /HTTP 502/);
});
