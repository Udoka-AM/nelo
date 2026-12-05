import { test } from "node:test";
import assert from "node:assert/strict";
import { checkQuote, judgeToken } from "../src/guard.ts";
import { market, NOW, quote } from "./fixtures.ts";

test("a token with no price, unknown or thin liquidity, or no recent trade is not offered", () => {
  assert.equal(judgeToken(undefined, NOW).usable, false);
  assert.equal(judgeToken(market({ reserveUsd: null }), NOW).usable, false);
  const thin = judgeToken(market({ reserveUsd: 800 }), NOW);
  assert.equal(thin.usable, false);
  assert.match(!thin.usable ? thin.reason : "", /\$800 in its pools/);
  assert.equal(judgeToken(market({ lastTradeAt: NOW - 2 * 86_400 }), NOW).usable, false);
});

test("a deep, live token is offered", () => {
  assert.deepEqual(judgeToken(market(), NOW), { usable: true });
  assert.deepEqual(judgeToken(market({ lastTradeAt: null }), NOW), { usable: true });
});

test("a route that charges well above CoinGecko's value is refused, with the number", () => {
  // 0.07 SOL at $150 is $10.50 for $10.00 of USDC: 5% over.
  const r = checkQuote(quote({ inAmount: 70_000_000n }), 9, market());
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /5\.0% more/);
});

test("a route far below CoinGecko's value means one price is wrong", () => {
  const r = checkQuote(quote({ inAmount: 60_000_000n }), 9, market());
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /disagree/);
});

test("an order that moves the pool too far is refused", () => {
  const r = checkQuote(quote({ priceImpact: 0.02 }), 9, market());
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /2\.0%/);
});

test("a fair route passes, and reports how far above market it is", () => {
  const r = checkQuote(quote(), 9, market());
  assert.deepEqual(r, { ok: true, overpayBps: 20 });
});
