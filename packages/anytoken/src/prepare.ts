/**
 * The whole "pay with any token" decision, in order, with every dependency
 * passed in: CoinGecko, Jupiter, and two reads of the chain. The settlement
 * service runs it with real clients; the tests run it with fakes. Nothing here
 * holds a key or opens a socket of its own.
 *
 *   1. Is the token worth offering?        CoinGecko price, liquidity, last trade
 *   2. What would the shop's price cost?   Jupiter ExactOut quote
 *   3. Is that a fair price?               the quote against CoinGecko's value
 *   4. The transaction                     Jupiter's instructions + the reference
 */
import type { Lifetime } from "@nelo/redeem";
import { decodeBase58 } from "@nelo/voucher";
import { ATTRIBUTION, MAX_MINTS, type CoinGecko, type TokenMarket } from "./coingecko.ts";
import { buildPayment, merchantUsdcAccount } from "./build.ts";
import { checkQuote, judgeToken, LIMITS } from "./guard.ts";
import type { Jupiter } from "./jupiter.ts";

/** Wrapped SOL: what Jupiter and CoinGecko both call SOL. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface Offer {
  mint: string;
  usable: boolean;
  reason?: string;
  usd?: string;
  reserveUsd?: number | null;
}

/** Which of the customer's tokens can pay, and what each is worth. One CoinGecko call. */
export async function offers(mints: readonly string[], deps: { coingecko: Pick<CoinGecko, "tokenPrices">; nowSec: number }): Promise<Offer[]> {
  const unique = [...new Set(mints)].slice(0, MAX_MINTS);
  if (unique.length === 0) return [];
  const markets = await deps.coingecko.tokenPrices(unique);
  return unique.map((mint) => {
    const market = markets.get(mint);
    const judged = judgeToken(market, deps.nowSec);
    return {
      mint,
      usable: judged.usable,
      ...(judged.usable ? {} : { reason: judged.reason }),
      ...(market ? { usd: market.usd, reserveUsd: market.reserveUsd } : {}),
    };
  });
}

export interface PrepareInput {
  customer: string;
  merchant: string;
  usdcMint: string;
  /** What the till asked for, in USDC base units. */
  amountOut: bigint;
  inputMint: string;
  inputDecimals: number;
  reference: string;
}

export interface PrepareDeps {
  coingecko: Pick<CoinGecko, "tokenPrices">;
  jupiter: Pick<Jupiter, "quote" | "swapInstructions">;
  /** Address lookup table → its addresses, read from the chain. */
  lookupTables: (tables: readonly string[]) => Promise<Record<string, string[]>>;
  lifetime: () => Promise<Lifetime>;
  nowSec: number;
  slippageBps?: number;
}

export type Prepared =
  | {
      ok: true;
      wire: Uint8Array;
      inAmount: bigint;
      maxIn: bigint;
      outAmount: bigint;
      overpayBps: number;
      priceImpact: number;
      usd: string;
      lastValidBlockHeight: bigint;
      attribution: string;
    }
  | { ok: false; reason: string; retry?: boolean };

/** Refuse what is not plausibly a request from the payer app before spending a call on it. */
export function validInput(i: PrepareInput): string | null {
  for (const [name, value] of Object.entries({ customer: i.customer, merchant: i.merchant, usdcMint: i.usdcMint, inputMint: i.inputMint, reference: i.reference })) {
    let ok = false;
    try {
      ok = decodeBase58(value).length === 32;
    } catch {
      ok = false;
    }
    if (!ok) return `${name} is not a Solana address`;
  }
  if (i.amountOut <= 0n || i.amountOut > 10_000_000_000n) return "amount out of range (at most $10,000)";
  if (!Number.isInteger(i.inputDecimals) || i.inputDecimals < 0 || i.inputDecimals > 18) return "inputDecimals out of range";
  if (i.inputMint === i.usdcMint) return "That is already USDC: pay it straight from your wallet";
  if (i.customer === i.merchant) return "The customer and the shop are the same wallet";
  return null;
}

export async function prepare(i: PrepareInput, deps: PrepareDeps): Promise<Prepared> {
  const invalid = validInput(i);
  if (invalid) return { ok: false, reason: invalid };

  const market: TokenMarket | undefined = (await deps.coingecko.tokenPrices([i.inputMint])).get(i.inputMint);
  const judged = judgeToken(market, deps.nowSec);
  if (!judged.usable || !market) return { ok: false, reason: judged.usable ? "No market price for this token" : judged.reason };

  const quoted = await deps.jupiter.quote({
    inputMint: i.inputMint,
    outputMint: i.usdcMint,
    amountOut: i.amountOut,
    slippageBps: deps.slippageBps ?? 50,
  });
  if (!quoted.ok) return { ok: false, reason: quoted.reason };
  const quote = quoted.quote;

  const checked = checkQuote(quote, i.inputDecimals, market);
  if (!checked.ok) return { ok: false, reason: checked.reason };

  const swap = await deps.jupiter.swapInstructions(quote, i.customer, merchantUsdcAccount(i.merchant, i.usdcMint));
  const [tables, lifetime] = await Promise.all([deps.lookupTables(swap.lookupTables), deps.lifetime()]);
  let built;
  try {
    built = buildPayment({ customer: i.customer, merchant: i.merchant, usdcMint: i.usdcMint, reference: i.reference, swap }, lifetime, tables);
  } catch (e) {
    // Too big for one transaction: a route through fewer pools usually fits.
    return { ok: false, reason: e instanceof Error ? e.message : "could not build the payment", retry: true };
  }
  return {
    ok: true,
    wire: built.wire,
    inAmount: quote.inAmount,
    maxIn: quote.maxIn,
    outAmount: quote.outAmount,
    overpayBps: checked.overpayBps,
    priceImpact: quote.priceImpact,
    usd: market.usd,
    lastValidBlockHeight: lifetime.lastValidBlockHeight,
    attribution: ATTRIBUTION,
  };
}

export { LIMITS };
