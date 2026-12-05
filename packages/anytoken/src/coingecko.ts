/**
 * CoinGecko: the naira rate, and what a Solana token is worth and how deeply
 * it trades.
 *
 * Two questions, two endpoints:
 *
 *  - **What is a dollar worth in naira?** `/simple/price` for USD Coin in
 *    `ngn`. Pyth publishes no NGN feed at all (see apps/merchant/src/rate.ts),
 *    so this is the first live market rate the till has had that is not the
 *    payout partner's own.
 *  - **What is this token worth, and can it be sold?** The onchain
 *    `/simple/networks/solana/token_price` endpoint, by mint address, which
 *    covers tokens no centralised exchange lists, with the USD held in the
 *    token's pools (`total_reserve_in_usd`) and when it last traded. Those two
 *    figures decide whether a token is deep enough to pay with at all.
 *
 * The key is a server-side secret. The phone never calls CoinGecko directly:
 * it asks Nelo's settlement service, which holds the key (services/settle).
 * Anything compiled into an APK is public, and a leaked key is a disqualified
 * hackathon entry and a bill.
 *
 * CoinGecko asks that its data be attributed wherever it appears;
 * {@link ATTRIBUTION} is the line, and every screen that shows one of these
 * figures carries it.
 */
import { toScaled } from "./decimal.ts";

export const ATTRIBUTION = "Data by CoinGecko API";

/** CoinGecko's network id for Solana in the onchain endpoints. */
export const SOLANA_NETWORK = "solana";

/** CoinGecko's coin id for USDC. */
export const USDC_COIN_ID = "usd-coin";

export type Plan = "pro" | "demo";

export interface CoinGeckoConfig {
  apiKey: string;
  /** "pro" for paid plans (Analyst and up, including the hackathon's); "demo" for the free key. */
  plan?: Plan;
  fetch?: typeof fetch;
}

export function baseUrl(plan: Plan = "pro"): string {
  return plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
}

export function keyHeader(plan: Plan = "pro"): string {
  return plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
}

// ------------------------------------------------------------ naira rate ---

export function marketRatePath(currency: string): string {
  const vs = currency.toLowerCase();
  if (!/^[a-z]{3}$/.test(vs)) throw new Error(`not a currency code: ${currency}`);
  return `/simple/price?ids=${USDC_COIN_ID}&vs_currencies=${vs}&include_last_updated_at=true&precision=full`;
}

export type MarketRate =
  | { ok: true; currency: string; /** Local currency per 1 USDC, a plain decimal string. */ rate: string; updatedAt: number }
  | { ok: false; reason: string };

/**
 * Read `/simple/price` for USDC. A rate older than `maxAgeSec` is refused: a
 * till that prices a sale at yesterday's rate in a currency that moves 1% in
 * a day is underpaying the merchant on every sale.
 */
export function parseMarketRate(body: unknown, currency: string, nowSec: number, maxAgeSec = 15 * 60): MarketRate {
  const vs = currency.toLowerCase();
  const entry = (body as Record<string, Record<string, unknown>> | null)?.[USDC_COIN_ID];
  const value = entry?.[vs];
  const updatedAt = entry?.last_updated_at;
  if (typeof value !== "number" && typeof value !== "string") return { ok: false, reason: `CoinGecko returned no ${currency} rate` };
  const text = typeof value === "number" ? numberText(value) : value;
  const scaled = toScaled(text);
  if (scaled === null || scaled <= 0n) return { ok: false, reason: `CoinGecko's ${currency} rate is not a positive number` };
  if (typeof updatedAt !== "number") return { ok: false, reason: "CoinGecko's rate has no timestamp" };
  if (nowSec - updatedAt > maxAgeSec) {
    return { ok: false, reason: `CoinGecko's ${currency} rate is ${Math.round((nowSec - updatedAt) / 60)} minutes old` };
  }
  // Naira is quoted to two places; six keeps the arithmetic honest without
  // carrying CoinGecko's full float tail into every sale.
  return { ok: true, currency: currency.toUpperCase(), rate: trimTo(text, 6), updatedAt };
}

// -------------------------------------------------------- token prices ---

export interface TokenMarket {
  mint: string;
  /** USD per whole token, as CoinGecko sent it. */
  usd: string;
  /** USD held across the token's pools, or null when CoinGecko did not say. */
  reserveUsd: number | null;
  volume24hUsd: number | null;
  /** Unix seconds of the last trade CoinGecko saw, or null. */
  lastTradeAt: number | null;
}

/** At most this many mints per request; CoinGecko's own limit is 100 on paid plans. */
export const MAX_MINTS = 30;

export function tokenPricesPath(mints: readonly string[]): string {
  if (mints.length === 0) throw new Error("no mints");
  if (mints.length > MAX_MINTS) throw new Error(`at most ${MAX_MINTS} mints per request`);
  for (const m of mints) if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)) throw new Error(`not a Solana address: ${m}`);
  return (
    `/onchain/simple/networks/${SOLANA_NETWORK}/token_price/${mints.join(",")}` +
    `?include_total_reserve_in_usd=true&include_24hr_vol=true`
  );
}

/**
 * Read the onchain token-price response into one record per mint that has a
 * price. A mint CoinGecko does not know is simply absent: the caller treats
 * absent as "cannot pay with this", never as zero.
 *
 * CoinGecko keys its maps by address and has been known to lowercase them on
 * other networks. Solana addresses are case-sensitive base58, so the lookup
 * goes back through the mints that were asked for rather than trusting keys.
 */
export function parseTokenPrices(body: unknown, asked: readonly string[]): Map<string, TokenMarket> {
  const attrs = (body as { data?: { attributes?: Record<string, Record<string, unknown> | undefined> } } | null)?.data?.attributes;
  const out = new Map<string, TokenMarket>();
  if (!attrs) return out;
  const pick = (field: string, mint: string): unknown => {
    const map = attrs[field];
    if (!map) return undefined;
    return map[mint] ?? map[mint.toLowerCase()];
  };
  for (const mint of asked) {
    const price = pick("token_prices", mint);
    const text = typeof price === "number" ? numberText(price) : typeof price === "string" ? price : null;
    if (!text) continue;
    const scaled = toScaled(text);
    if (scaled === null || scaled <= 0n) continue;
    out.set(mint, {
      mint,
      usd: text,
      reserveUsd: num(pick("total_reserve_in_usd", mint)),
      volume24hUsd: num(pick("h24_volume_usd", mint)),
      lastTradeAt: num(pick("last_trade_timestamp", mint)),
    });
  }
  return out;
}

// --------------------------------------------------------------- client ---

export class CoinGeckoError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function coingecko(config: CoinGeckoConfig) {
  const plan = config.plan ?? "pro";
  const doFetch = config.fetch ?? fetch;
  async function get(path: string): Promise<unknown> {
    const response = await doFetch(`${baseUrl(plan)}${path}`, {
      headers: { accept: "application/json", [keyHeader(plan)]: config.apiKey },
    });
    if (!response.ok) {
      // 401/403 is a key problem, 429 is the rate limit: both are Nelo's to fix, and say so.
      const hint = response.status === 429 ? "rate limited" : response.status === 401 || response.status === 403 ? "the API key was refused" : `HTTP ${response.status}`;
      throw new CoinGeckoError(`CoinGecko: ${hint}`, response.status);
    }
    return response.json();
  }
  return {
    marketRate: async (currency: string, nowSec: number) => parseMarketRate(await get(marketRatePath(currency)), currency, nowSec),
    tokenPrices: async (mints: readonly string[]) => parseTokenPrices(await get(tokenPricesPath(mints)), mints),
  };
}

export type CoinGecko = ReturnType<typeof coingecko>;

// -------------------------------------------------------------- helpers ---

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** A JSON number back to text without losing what JSON gave us. */
function numberText(n: number): string {
  return Number.isFinite(n) && n >= 0 ? String(n) : "";
}

/** At most `places` decimals, truncated, never rounded up. */
function trimTo(text: string, places: number): string {
  const scaled = toScaled(text, places);
  if (scaled === null) return text;
  const s = scaled.toString().padStart(places + 1, "0");
  const whole = s.slice(0, -places);
  const fraction = s.slice(-places).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
