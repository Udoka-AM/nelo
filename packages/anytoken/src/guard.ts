/**
 * The checks between "the customer holds this token" and "the customer signs".
 *
 * Paying with a long-tail token has two ways to hurt someone, and neither is
 * the merchant: the swap is ExactOut into the merchant's account, so the till
 * is paid exactly or not at all. The risk is the customer's:
 *
 *  1. **A pool too thin to sell into.** A token with a price and $800 of
 *     liquidity behind it can be sold, once, at a terrible rate. CoinGecko's
 *     reserve figure and last-trade time say whether a token is deep and alive
 *     enough to offer at all, before any quote is asked for.
 *  2. **A route that charges far more than the token is worth.** Jupiter finds
 *     the best route it can; "best" in a dead pool is still bad. So the quote
 *     is checked against CoinGecko's independent price: if paying ₦2,500
 *     would cost the customer more than {@link LIMITS.maxOverpayBps} above
 *     what CoinGecko says those tokens are worth, the token is refused with
 *     that number on screen. Two sources that must agree is the point.
 *
 * Every refusal is a sentence a customer at a counter can act on: "pick
 * another token", not an error code.
 */
import type { TokenMarket } from "./coingecko.ts";
import type { Quote } from "./jupiter.ts";
import { toScaled, usdcToScaled, usdValue } from "./decimal.ts";

export const LIMITS = {
  /** Below this much USD across a token's pools, it is not offered. */
  minReserveUsd: 10_000,
  /** A token nobody has traded for a day has a price nobody stands behind. */
  maxSilenceSec: 24 * 60 * 60,
  /** Most the customer may pay above CoinGecko's value of the tokens: 3%. */
  maxOverpayBps: 300,
  /** If the route is this much *cheaper* than CoinGecko, one of the prices is wrong. */
  maxUnderpayBps: 500,
  /** Jupiter's own estimate of how far this order moves the pool. */
  maxPriceImpact: 0.015,
} as const;

export type Usable = { usable: true } | { usable: false; reason: string };

/** Whether to offer a token at all, from CoinGecko's figures alone. */
export function judgeToken(market: TokenMarket | undefined, nowSec: number, limits = LIMITS): Usable {
  if (!market) return { usable: false, reason: "No market price for this token" };
  if (market.reserveUsd === null) return { usable: false, reason: "Its liquidity is unknown" };
  if (market.reserveUsd < limits.minReserveUsd) {
    return { usable: false, reason: `Too little liquidity ($${Math.floor(market.reserveUsd).toLocaleString("en-US")} in its pools)` };
  }
  if (market.lastTradeAt !== null && nowSec - market.lastTradeAt > limits.maxSilenceSec) {
    return { usable: false, reason: "Not traded in the last day" };
  }
  return { usable: true };
}

export type Checked =
  | { ok: true; /** Signed: positive means the customer pays above CoinGecko's value. */ overpayBps: number }
  | { ok: false; reason: string; overpayBps?: number };

/**
 * Check a quote against CoinGecko's price for the input token.
 *
 * Compares what the customer is expected to pay (`inAmount`, valued at
 * CoinGecko's price) with what the merchant receives (`outAmount` in USDC,
 * taken at $1). The slippage bound (`maxIn`) is shown to the customer but not
 * judged here: it is a ceiling the swap refuses to exceed, set by Nelo.
 */
export function checkQuote(quote: Quote, inputDecimals: number, market: TokenMarket, limits = LIMITS): Checked {
  if (quote.priceImpact > limits.maxPriceImpact) {
    return { ok: false, reason: `This payment would move the token's price ${(quote.priceImpact * 100).toFixed(1)}%. Pick another token or a smaller amount.` };
  }
  const price = toScaled(market.usd);
  if (price === null || price <= 0n) return { ok: false, reason: "No market price for this token" };
  const valueIn = usdValue(quote.inAmount, inputDecimals, price);
  const valueOut = usdcToScaled(quote.outAmount);
  if (valueOut <= 0n) return { ok: false, reason: "Nothing would reach the shop" };
  const overpayBps = Number(((valueIn - valueOut) * 10_000n) / valueOut);
  if (overpayBps > limits.maxOverpayBps) {
    return { ok: false, overpayBps, reason: `You would pay ${(overpayBps / 100).toFixed(1)}% more than this token is worth. Pick another token.` };
  }
  if (-overpayBps > limits.maxUnderpayBps) {
    return { ok: false, overpayBps, reason: "The swap price and the market price disagree. Pick another token." };
  }
  return { ok: true, overpayBps };
}
