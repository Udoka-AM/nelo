import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectPayment } from "../src/build.ts";
import type { TokenMarket } from "../src/coingecko.ts";
import { parseSwapInstructions, type QuoteResult } from "../src/jupiter.ts";
import { offers, prepare, type PrepareDeps, type PrepareInput } from "../src/prepare.ts";
import { key, market, NOW, quote, swapResponse, USDC, WSOL } from "./fixtures.ts";

function setup(over: { market?: TokenMarket | undefined; quote?: QuoteResult } = {}) {
  const input: PrepareInput = {
    customer: key(),
    merchant: key(),
    usdcMint: USDC,
    amountOut: 10_000_000n,
    inputMint: WSOL,
    inputDecimals: 9,
    reference: key(),
  };
  const table = key();
  const route = Array.from({ length: 20 }, key);
  const calls: string[] = [];
  const deps: PrepareDeps = {
    coingecko: {
      tokenPrices: async (mints) => {
        calls.push("coingecko");
        const m = "market" in over ? over.market : market();
        return new Map(m ? [[mints[0]!, m]] : []);
      },
    },
    jupiter: {
      quote: async () => {
        calls.push("quote");
        return over.quote ?? { ok: true, quote: quote() };
      },
      swapInstructions: async () => {
        calls.push("swap-instructions");
        return parseSwapInstructions(swapResponse(input.customer, route, table));
      },
    },
    lookupTables: async () => ({ [table]: route }),
    lifetime: async () => ({ blockhash: key(), lastValidBlockHeight: 1n }),
    nowSec: NOW,
  };
  return { input, deps, calls };
}

test("nonsense input is refused before any call is spent", async () => {
  const { input, deps, calls } = setup();
  assert.equal((await prepare({ ...input, customer: "not-an-address" }, deps)).ok, false);
  assert.equal((await prepare({ ...input, amountOut: 0n }, deps)).ok, false);
  assert.equal((await prepare({ ...input, inputMint: USDC }, deps)).ok, false);
  assert.deepEqual(calls, []);
});

test("a thin token stops at CoinGecko: Jupiter is never asked", async () => {
  const { input, deps, calls } = setup({ market: market({ reserveUsd: 500 }) });
  const r = await prepare(input, deps);
  assert.equal(r.ok, false);
  assert.deepEqual(calls, ["coingecko"]);
});

test("an overpriced route stops before any transaction is built", async () => {
  const { input, deps, calls } = setup({ quote: { ok: true, quote: quote({ inAmount: 72_000_000n }) } });
  const r = await prepare(input, deps);
  assert.equal(r.ok, false);
  assert.deepEqual(calls, ["coingecko", "quote"]);
});

test("a good token becomes one transaction the phone accepts", async () => {
  const { input, deps, calls } = setup();
  const r = await prepare(input, deps);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(calls, ["coingecko", "quote", "swap-instructions"]);
  assert.equal(r.outAmount, 10_000_000n);
  assert.equal(r.overpayBps, 20);
  assert.equal(r.attribution, "Data by CoinGecko API");
  assert.deepEqual(inspectPayment(r.wire, input.customer, input.reference), { ok: true });
});

test("offers: one CoinGecko call, each token judged, duplicates once", async () => {
  const thin = key();
  let asked: readonly string[] = [];
  const result = await offers([WSOL, thin, WSOL], {
    nowSec: NOW,
    coingecko: {
      tokenPrices: async (mints) => {
        asked = mints;
        return new Map([
          [WSOL, market()],
          [thin, market({ mint: thin, reserveUsd: 1_000 })],
        ]);
      },
    },
  });
  assert.deepEqual(asked, [WSOL, thin]);
  assert.equal(result[0]!.usable, true);
  assert.equal(result[1]!.usable, false);
});
