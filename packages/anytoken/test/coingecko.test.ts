import { test } from "node:test";
import assert from "node:assert/strict";
import { coingecko, marketRatePath, parseMarketRate, parseTokenPrices, tokenPricesPath } from "../src/coingecko.ts";
import { BONK, NOW, WSOL } from "./fixtures.ts";

test("a missing, non-positive or stale naira rate is refused, with the reason", () => {
  assert.equal(parseMarketRate({}, "NGN", NOW).ok, false);
  assert.equal(parseMarketRate({ "usd-coin": { ngn: 0, last_updated_at: NOW } }, "NGN", NOW).ok, false);
  assert.equal(parseMarketRate({ "usd-coin": { ngn: 1530.2 } }, "NGN", NOW).ok, false);
  const stale = parseMarketRate({ "usd-coin": { ngn: 1530.2, last_updated_at: NOW - 3_600 } }, "NGN", NOW);
  assert.equal(stale.ok, false);
  assert.match(!stale.ok ? stale.reason : "", /60 minutes old/);
});

test("a fresh naira rate is read as a decimal string, cut to six places", () => {
  const r = parseMarketRate({ "usd-coin": { ngn: 1530.123456789, last_updated_at: NOW - 30 } }, "NGN", NOW);
  assert.deepEqual(r, { ok: true, currency: "NGN", rate: "1530.123456", updatedAt: NOW - 30 });
});

test("asks for USDC in the right currency, and refuses a currency that is not a code", () => {
  assert.equal(marketRatePath("NGN"), "/simple/price?ids=usd-coin&vs_currencies=ngn&include_last_updated_at=true&precision=full");
  assert.throws(() => marketRatePath("ngn&ids=bitcoin"));
});

test("token prices: only real Solana addresses, at most thirty a request", () => {
  assert.throws(() => tokenPricesPath([]));
  assert.throws(() => tokenPricesPath(["0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"]));
  assert.throws(() => tokenPricesPath(Array(31).fill(WSOL)));
  assert.match(tokenPricesPath([WSOL, BONK]), /token_price\/So1+2,DezX.*include_total_reserve_in_usd=true/);
});

test("a mint CoinGecko does not know is absent, never zero", () => {
  const body = { data: { attributes: { token_prices: { [WSOL]: "150.1" }, total_reserve_in_usd: { [WSOL]: "250000000" } } } };
  const prices = parseTokenPrices(body, [WSOL, BONK]);
  assert.equal(prices.has(BONK), false);
  assert.equal(prices.get(WSOL)?.reserveUsd, 250_000_000);
});

test("reads every figure, including exponent prices and keys CoinGecko lowercased", () => {
  const body = {
    data: {
      attributes: {
        token_prices: { [BONK.toLowerCase()]: "2.15e-5" },
        total_reserve_in_usd: { [BONK.toLowerCase()]: "48000000.5" },
        h24_volume_usd: { [BONK.toLowerCase()]: "91000000" },
        last_trade_timestamp: { [BONK.toLowerCase()]: String(NOW - 5) },
      },
    },
  };
  assert.deepEqual(parseTokenPrices(body, [BONK]).get(BONK), {
    mint: BONK,
    usd: "2.15e-5",
    reserveUsd: 48_000_000.5,
    volume24hUsd: 91_000_000,
    lastTradeAt: NOW - 5,
  });
});

test("the client sends the key in the plan's header, to the plan's host, and names a refused key", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fake = (async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ "usd-coin": { ngn: 1500, last_updated_at: NOW } }), { status: 200 });
  }) as unknown as typeof fetch;
  await coingecko({ apiKey: "k", fetch: fake }).marketRate("NGN", NOW);
  assert.match(seen[0]!.url, /^https:\/\/pro-api\.coingecko\.com\/api\/v3\/simple\/price/);
  assert.equal(seen[0]!.headers["x-cg-pro-api-key"], "k");
  await coingecko({ apiKey: "d", plan: "demo", fetch: fake }).marketRate("NGN", NOW);
  assert.match(seen[1]!.url, /^https:\/\/api\.coingecko\.com/);
  assert.equal(seen[1]!.headers["x-cg-demo-api-key"], "d");

  const refused = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(coingecko({ apiKey: "x", fetch: refused }).tokenPrices([WSOL]), /API key was refused/);
});
