/**
 * The market routes: CoinGecko's naira rate, and "pay with any token".
 *
 *   GET  /v1/market/rate?currency=NGN     USDC in naira, from CoinGecko
 *   POST /v1/anytoken/offers   { mints }  which of these tokens can pay, and their prices
 *   POST /v1/anytoken/prepare  { customer, merchant, usdcMint, amount, inputMint,
 *                                inputDecimals, reference }
 *                                         an unsigned payment for the customer's wallet
 *
 * They live here, behind the settlement service's bearer token, because both
 * CoinGecko's and Jupiter's keys are secrets and the phone is not a place for
 * one. The work itself is `@nelo/anytoken`, tested with fakes; this file is
 * the wiring: parse, call, reply.
 *
 * The naira rate needs only a CoinGecko key; paying with any token also needs
 * a Jupiter key and a mainnet RPC. Without them the routes still answer, with
 * a 503 that says what is missing, rather than the app finding out through a
 * 404 that reads like a typo in its address.
 */
import type { FastifyInstance } from "fastify";
import {
  ATTRIBUTION,
  coingecko,
  jupiter,
  lookupTableAddresses,
  offers,
  prepare,
  type CoinGecko,
  type Jupiter,
  type PrepareInput,
} from "@nelo/anytoken";
import type { Lifetime } from "@nelo/redeem";
import { reach } from "./net.ts";

/** What building a swap needs on top of prices. Mainnet: Jupiter routes only exist there. */
export interface SwapDeps {
  jupiter: Jupiter;
  lookupTables: (tables: readonly string[]) => Promise<Record<string, string[]>>;
  lifetime: () => Promise<Lifetime>;
}

export interface MarketDeps {
  coingecko: CoinGecko;
  /** Null: the rate works, paying with any token answers 503. */
  swap: SwapDeps | null;
  /** The only USDC mint a payment may deliver: what the till asks for and paj.cash cashes out. */
  usdcMint: string;
  /** Unix milliseconds. */
  now: () => number;
  /** How long a naira rate is reused. Default 60 s: CoinGecko updates about that often. */
  rateTtlMs?: number;
}

/** Real clients from the environment's keys. Swaps only when the Jupiter key and a mainnet RPC are both there. */
export function marketFromKeys(config: {
  coingeckoKey: string;
  coingeckoPlan?: "pro" | "demo";
  jupiterKey?: string;
  rpcUrl?: string;
  usdcMint: string;
}): MarketDeps {
  return {
    coingecko: coingecko({ apiKey: config.coingeckoKey, ...(config.coingeckoPlan ? { plan: config.coingeckoPlan } : {}) }),
    swap: config.jupiterKey && config.rpcUrl ? swapFromKeys(config.jupiterKey, config.rpcUrl) : null,
    usdcMint: config.usdcMint,
    now: Date.now,
  };
}

function swapFromKeys(jupiterKey: string, rpcUrl: string): SwapDeps {
  const call = async <T>(method: string, params: unknown[]): Promise<T> => {
    const response = await reach(rpcUrl, () =>
      fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const body = (await response.json()) as { result?: T; error?: { message?: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message ?? "RPC error"}`);
    return body.result as T;
  };
  return {
    jupiter: jupiter({ apiKey: jupiterKey }),
    lookupTables: async (tables) => {
      if (tables.length === 0) return {};
      const r = await call<{ value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [
        tables,
        { encoding: "base64", commitment: "confirmed" },
      ]);
      const out: Record<string, string[]> = {};
      r.value.forEach((account, i) => {
        if (account) out[tables[i]!] = lookupTableAddresses(new Uint8Array(Buffer.from(account.data[0], "base64")));
      });
      return out;
    },
    lifetime: async () => {
      const r = await call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight) };
    },
  };
}

const NO_RATE = "The market rate is not set up on this server (COINGECKO_API_KEY).";
const NO_SWAP = "Pay with any token is not set up on this server (COINGECKO_API_KEY, JUPITER_API_KEY and MARKET_RPC_URL).";

export function registerMarket(app: FastifyInstance, deps: MarketDeps | null): void {
  const rates = new Map<string, { at: number; body: unknown }>();

  app.get("/v1/market/rate", async (request, reply) => {
    if (!deps) return reply.code(503).send({ error: NO_RATE });
    const currency = String((request.query as { currency?: unknown }).currency ?? "NGN").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) return reply.code(400).send({ error: "currency must be a three-letter code" });
    const now = deps.now();
    const cached = rates.get(currency);
    if (cached && now - cached.at < (deps.rateTtlMs ?? 60_000)) return cached.body;
    try {
      const r = await deps.coingecko.marketRate(currency, Math.floor(now / 1000));
      if (!r.ok) return reply.code(503).send({ error: r.reason });
      const body = { source: "coingecko", currency: r.currency, rate: r.rate, updatedAt: r.updatedAt, attribution: ATTRIBUTION };
      rates.set(currency, { at: now, body });
      return body;
    } catch (e) {
      return reply.code(503).send({ error: e instanceof Error ? e.message : "CoinGecko unreachable" });
    }
  });

  app.post("/v1/anytoken/offers", async (request, reply) => {
    if (!deps?.swap) return reply.code(503).send({ error: NO_SWAP });
    const b = request.body as { mints?: unknown } | null;
    if (!b || !Array.isArray(b.mints) || !b.mints.every((m) => typeof m === "string")) {
      return reply.code(400).send({ error: "expected { mints: string[] }" });
    }
    try {
      return { offers: await offers(b.mints as string[], { coingecko: deps.coingecko, nowSec: Math.floor(deps.now() / 1000) }), attribution: ATTRIBUTION };
    } catch (e) {
      const bad = e instanceof Error && /not a Solana address|at most/.test(e.message);
      return reply.code(bad ? 400 : 503).send({ error: e instanceof Error ? e.message : "unavailable" });
    }
  });

  app.post("/v1/anytoken/prepare", async (request, reply) => {
    const swap = deps?.swap;
    if (!deps || !swap) return reply.code(503).send({ error: NO_SWAP });
    const b = request.body as Record<string, unknown> | null;
    const strings = ["customer", "merchant", "usdcMint", "amount", "inputMint", "reference"] as const;
    if (!b || strings.some((k) => typeof b[k] !== "string") || typeof b.inputDecimals !== "number" || !/^\d{1,20}$/.test(b.amount as string)) {
      return reply.code(400).send({ error: "expected { customer, merchant, usdcMint, amount: base units as a string, inputMint, inputDecimals, reference }" });
    }
    if (b.usdcMint !== deps.usdcMint) return reply.code(422).send({ error: "This till is not taking mainnet USDC, so it cannot be paid with a swap." });
    const input: PrepareInput = {
      customer: b.customer as string,
      merchant: b.merchant as string,
      usdcMint: b.usdcMint as string,
      amountOut: BigInt(b.amount as string),
      inputMint: b.inputMint as string,
      inputDecimals: b.inputDecimals as number,
      reference: b.reference as string,
    };
    try {
      const r = await prepare(input, { coingecko: deps.coingecko, ...swap, nowSec: Math.floor(deps.now() / 1000) });
      if (!r.ok) return reply.code(422).send({ error: r.reason, ...(r.retry ? { retry: true } : {}) });
      return {
        transaction: Buffer.from(r.wire).toString("base64"),
        inAmount: r.inAmount.toString(),
        maxIn: r.maxIn.toString(),
        outAmount: r.outAmount.toString(),
        overpayBps: r.overpayBps,
        priceImpact: r.priceImpact,
        usd: r.usd,
        lastValidBlockHeight: r.lastValidBlockHeight.toString(),
        attribution: r.attribution,
      };
    } catch (e) {
      return reply.code(503).send({ error: e instanceof Error ? e.message : "unavailable" });
    }
  });
}
