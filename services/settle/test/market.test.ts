/**
 * The market routes over HTTP: the real CoinGecko and Jupiter clients, with
 * fake APIs behind them, and a fake chain for lookup tables and a blockhash.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { coingecko, inspectPayment, jupiter } from "@nelo/anytoken";
import { buildSettle, memoryCashouts, pajClient, PajPartner, type MarketDeps, type SwapDeps } from "../src/index.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";
const NOW = Date.parse("2026-12-05T10:00:00Z");
const NOW_SEC = Math.floor(NOW / 1000);
const CUSTOMER = "EWn19L89nM6tAWZ3YAmwJiE6ZqkUcBh6H2aiD8XbdwGs";
const MERCHANT = "Hfvo35H3PiQaGJAE8pkoMWXHMVe8B9i85MYDyzELm9eB";
const REFERENCE = "4Fb5ko2uE7p4nZQAnZcWs82GKygoXqnh375kCJpL8BtC";
const TABLE = "69LLMRPbXFUgRBxJvD7UQapddLk62hEXbahL4Ac3GuRh";
const ROUTE = ["9ZPHEDw6NNJm8wXg9CP9ucy2TEG5tZX4n3J2AzaL4iYV", "cfiwp9HabMG2ibzWExCNS4xDrvpp2TMVvNZAsBqDxf2", "FuP9hBCgULMhefwHVTMijTmjD1YQN77zZwtTTbYKRytW"];
const BLOCKHASH = "2scQdigh5q3foLsiD9Hw7CeqfkZjNkZzDKhvn537yHAn";

type Reply = { ok: boolean; status: number; json: () => Promise<unknown> };
const answer = (body: unknown, status = 200): Reply => ({ ok: status < 300, status, json: async () => body });

function world(o: { rateAge?: number; thin?: boolean; noSwap?: boolean; inAmount?: string } = {}) {
  const asked: string[] = [];
  const cg = async (url: string): Promise<Reply> => {
    asked.push(`coingecko ${new URL(url).pathname}`);
    if (url.includes("/simple/price")) return answer({ "usd-coin": { ngn: 1452.3378, last_updated_at: NOW_SEC - (o.rateAge ?? 30) } });
    if (url.includes("/onchain/simple/networks/solana/token_price/")) {
      return answer({
        data: {
          attributes: {
            token_prices: { [WSOL]: "150" },
            total_reserve_in_usd: { [WSOL]: o.thin ? "400" : "250000000" },
            h24_volume_usd: { [WSOL]: "1000000000" },
            last_trade_timestamp: { [WSOL]: NOW_SEC - 60 },
          },
        },
      });
    }
    return answer({ error: "not found" }, 404);
  };
  const jup = async (url: string): Promise<Reply> => {
    asked.push(`jupiter ${new URL(url).pathname}`);
    if (url.includes("/quote?")) {
      const q = new URL(url).searchParams;
      return answer({
        inputMint: q.get("inputMint"),
        outputMint: q.get("outputMint"),
        inAmount: o.inAmount ?? "66800000",
        outAmount: q.get("amount"),
        otherAmountThreshold: String((BigInt(o.inAmount ?? "66800000") * 1005n) / 1000n),
        swapMode: q.get("swapMode"),
        slippageBps: 50,
        priceImpactPct: "0.0004",
        routePlan: [],
      });
    }
    if (url.endsWith("/swap-instructions")) {
      const ix = (programId: string, accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]) => ({ programId, accounts, data: "AQID" });
      return answer({
        computeBudgetInstructions: [ix("ComputeBudget111111111111111111111111111111", [])],
        setupInstructions: [],
        swapInstruction: ix("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", [
          { pubkey: CUSTOMER, isSigner: true, isWritable: true },
          ...ROUTE.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
        ]),
        cleanupInstruction: null,
        otherInstructions: [],
        addressLookupTableAddresses: [TABLE],
      });
    }
    return answer({ error: "not found" }, 404);
  };
  const swap: SwapDeps = {
    jupiter: jupiter({ apiKey: "jup", fetch: jup as unknown as typeof fetch }),
    lookupTables: async () => ({ [TABLE]: ROUTE }),
    lifetime: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 300_000_000n }),
  };
  const market: MarketDeps = {
    coingecko: coingecko({ apiKey: "cg", fetch: cg as unknown as typeof fetch }),
    swap: o.noSwap ? null : swap,
    usdcMint: USDC,
    now: () => NOW,
  };
  const app = buildSettle({
    partner: new PajPartner({
      client: pajClient({ apiKey: "k", fetch: async () => ({ ok: false, status: 404, text: async () => "{}" }) }),
      mint: USDC,
      tokenDecimals: 6,
      localCurrency: "NGN",
      localDigits: 2,
      webhookURL: "https://settle.example/v1/paj/webhook/hook-secret",
      now: () => NOW,
    }),
    store: memoryCashouts(),
    now: () => NOW,
    token: "app-token",
    webhookSecret: "hook-secret",
    tokenCurrency: "USDC",
    localCurrency: "NGN",
    limits: { perMerchantPerDay: 5, minTokenMinor: 500_000n },
    market,
  });
  const auth = { authorization: "Bearer app-token" };
  return { app, asked, auth };
}

const sale = {
  customer: CUSTOMER,
  merchant: MERCHANT,
  usdcMint: USDC,
  amount: "10000000",
  inputMint: WSOL,
  inputDecimals: 9,
  reference: REFERENCE,
};

test("the naira rate comes from CoinGecko, credited, and is reused for a minute", async () => {
  const { app, asked, auth } = world();
  const first = await app.inject({ method: "GET", url: "/v1/market/rate?currency=NGN", headers: auth });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { source: "coingecko", currency: "NGN", rate: "1452.3378", updatedAt: NOW_SEC - 30, attribution: "Data by CoinGecko API" });
  await app.inject({ method: "GET", url: "/v1/market/rate?currency=NGN", headers: auth });
  assert.equal(asked.length, 1);
});

test("the routes sit behind the settlement token", async () => {
  const { app } = world();
  assert.equal((await app.inject({ method: "GET", url: "/v1/market/rate" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/v1/anytoken/prepare", payload: sale })).statusCode, 401);
});

test("a stale rate is refused rather than shown as live", async () => {
  const { app, auth } = world({ rateAge: 3600 });
  const r = await app.inject({ method: "GET", url: "/v1/market/rate?currency=NGN", headers: auth });
  assert.equal(r.statusCode, 503);
  assert.match(r.json().error, /60 minutes old/);
});

test("without the Jupiter key the rate still works and swaps say what is missing", async () => {
  const { app, auth } = world({ noSwap: true });
  assert.equal((await app.inject({ method: "GET", url: "/v1/market/rate", headers: auth })).statusCode, 200);
  const r = await app.inject({ method: "POST", url: "/v1/anytoken/prepare", headers: auth, payload: sale });
  assert.equal(r.statusCode, 503);
  assert.match(r.json().error, /JUPITER_API_KEY/);
});

test("with no keys at all every market route answers 503, not 404", async () => {
  const { auth } = world();
  const bare = buildSettle({
    partner: new PajPartner({
      client: pajClient({ apiKey: "k", fetch: async () => ({ ok: false, status: 404, text: async () => "{}" }) }),
      mint: USDC,
      tokenDecimals: 6,
      localCurrency: "NGN",
      localDigits: 2,
      webhookURL: "https://settle.example/v1/paj/webhook/x",
    }),
    store: memoryCashouts(),
    now: () => NOW,
    token: "app-token",
    webhookSecret: "x",
    tokenCurrency: "USDC",
    localCurrency: "NGN",
    limits: { perMerchantPerDay: 5, minTokenMinor: 500_000n },
  });
  for (const [method, url] of [["GET", "/v1/market/rate"], ["POST", "/v1/anytoken/offers"], ["POST", "/v1/anytoken/prepare"]] as const) {
    const r = await bare.inject({ method, url, headers: auth, ...(method === "POST" ? { payload: {} } : {}) });
    assert.equal(r.statusCode, 503, url);
  }
});

test("offers say which tokens can pay, and why not", async () => {
  const good = world();
  const r = await good.app.inject({ method: "POST", url: "/v1/anytoken/offers", headers: good.auth, payload: { mints: [WSOL] } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().offers, [{ mint: WSOL, usable: true, usd: "150", reserveUsd: 250_000_000 }]);
  assert.equal(r.json().attribution, "Data by CoinGecko API");

  const thin = world({ thin: true });
  const t = await thin.app.inject({ method: "POST", url: "/v1/anytoken/offers", headers: thin.auth, payload: { mints: [WSOL] } });
  assert.equal(t.json().offers[0].usable, false);
  assert.ok(t.json().offers[0].reason);

  const bad = await good.app.inject({ method: "POST", url: "/v1/anytoken/offers", headers: good.auth, payload: { mints: ["not a mint"] } });
  assert.equal(bad.statusCode, 400);
});

test("a payment is built for the customer to sign, and the phone's own check accepts it", async () => {
  const { app, asked, auth } = world();
  const r = await app.inject({ method: "POST", url: "/v1/anytoken/prepare", headers: auth, payload: sale });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.outAmount, "10000000");
  assert.equal(b.inAmount, "66800000");
  assert.equal(b.overpayBps, 20);
  assert.equal(b.attribution, "Data by CoinGecko API");
  assert.deepEqual(asked, ["coingecko /api/v3/onchain/simple/networks/solana/token_price/" + WSOL, "jupiter /swap/v1/quote", "jupiter /swap/v1/swap-instructions"]);
  const wire = new Uint8Array(Buffer.from(b.transaction, "base64"));
  assert.deepEqual(inspectPayment(wire, CUSTOMER, REFERENCE), { ok: true });
});

test("a route that costs too much is refused with a reason a customer can read", async () => {
  const { app, auth } = world({ inAmount: "72000000" });
  const r = await app.inject({ method: "POST", url: "/v1/anytoken/prepare", headers: auth, payload: sale });
  assert.equal(r.statusCode, 422);
  assert.match(r.json().error, /more/);
});

test("a till on devnet USDC cannot be paid with a mainnet swap", async () => {
  const { app, asked, auth } = world();
  const r = await app.inject({
    method: "POST",
    url: "/v1/anytoken/prepare",
    headers: auth,
    payload: { ...sale, usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" },
  });
  assert.equal(r.statusCode, 422);
  assert.deepEqual(asked, []);
});

test("a malformed body is a 400, not a crash", async () => {
  const { app, auth } = world();
  for (const payload of [{}, { ...sale, amount: 10 }, { ...sale, amount: "1e7" }, { ...sale, inputDecimals: "9" }]) {
    const r = await app.inject({ method: "POST", url: "/v1/anytoken/prepare", headers: auth, payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
  }
});
