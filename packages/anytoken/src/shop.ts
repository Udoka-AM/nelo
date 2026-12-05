/**
 * The customer's side, before anything is asked of a server: what the till's
 * code wants, and which of the tokens in the wallet could cover it.
 *
 * Pure, so it is tested here rather than discovered on a phone. The phone
 * reads its balances, asks the settlement service which tokens CoinGecko
 * judges deep enough, and hands both to `choices`.
 */
import { decodeBase58 } from "@nelo/voucher";
import { toScaled, usdcToScaled, usdValue } from "./decimal.ts";
import { LIMITS } from "./guard.ts";
import { WSOL_MINT } from "./prepare.ts";

export interface ShopCode {
  ok: true;
  merchant: string;
  /** USDC base units. */
  amount: bigint;
  reference: string;
  label?: string;
  /** The till writes the local price here, e.g. "₦15,000.00". */
  message?: string;
}

const isAddress = (s: string) => {
  try {
    return decodeBase58(s).length === 32;
  } catch {
    return false;
  }
};

/**
 * A Solana Pay transfer request for `usdcMint`, with one reference. Parsed by
 * hand: React Native's URLSearchParams is not one to trust with money.
 */
export function readShopCode(text: string, usdcMint: string): ShopCode | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!text.startsWith("solana:")) return no("That is not a shop's payment code.");
  const rest = text.slice("solana:".length);
  const q = rest.indexOf("?");
  const recipient = q === -1 ? rest : rest.slice(0, q);
  if (!isAddress(recipient)) return no("The shop's address is not valid.");
  const params = new Map<string, string[]>();
  for (const pair of (q === -1 ? "" : rest.slice(q + 1)).split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
      value = decodeURIComponent((eq === -1 ? "" : pair.slice(eq + 1)).replace(/\+/g, " "));
    } catch {
      return no("The payment code is damaged.");
    }
    params.set(key, [...(params.get(key) ?? []), value]);
  }
  const one = (key: string) => params.get(key)?.[0];
  if ((params.get("amount")?.length ?? 0) > 1 || (params.get("spl-token")?.length ?? 0) > 1) return no("The payment code is ambiguous.");
  const token = one("spl-token");
  if (token === undefined) return no("This code asks for SOL, not a priced sale.");
  if (token !== usdcMint) return no("This till is not taking mainnet USDC, so it cannot be paid with another token.");
  const amountText = one("amount");
  const m = amountText === undefined ? null : /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(amountText);
  if (!m) return no("The code has no price, or one this app cannot read.");
  const amount = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (amount === 0n) return no("The code asks for nothing.");
  const references = params.get("reference") ?? [];
  if (references.length !== 1 || !isAddress(references[0]!)) {
    return no("The code has no single reference, so the till could not tell this payment was for it.");
  }
  const label = one("label");
  const message = one("message");
  return { ok: true, merchant: recipient, amount, reference: references[0]!, ...(label ? { label } : {}), ...(message ? { message } : {}) };
}

/** A token in the customer's wallet, base units. SOL is listed under the wrapped-SOL mint. */
export interface Holding {
  mint: string;
  decimals: number;
  balance: bigint;
}

/** What the settlement service said about a mint (see `offers`). */
export interface OfferLike {
  mint: string;
  usable: boolean;
  reason?: string;
  usd?: string;
}

export interface Choice extends Holding {
  /** USD value of the balance, as decimal text with two places, when CoinGecko priced it. */
  usdHeld: string | null;
  canPay: boolean;
  /** Why not, in words for the customer. */
  reason?: string;
}

/** Kept back from a SOL balance: the fee, a priority fee, and rent for the accounts the swap opens. */
export const SOL_RESERVE = 10_000_000n;

/**
 * Which holdings could pay `amount` USDC: priced, judged deep enough by
 * CoinGecko, and worth at least the price plus the most the guard would let
 * the route cost. Payable first, then by value held.
 */
export function choices(holdings: readonly Holding[], offers: readonly OfferLike[], amount: bigint, usdcMint: string): Choice[] {
  const byMint = new Map(offers.map((o) => [o.mint, o]));
  const needed = (usdcToScaled(amount) * BigInt(10_000 + LIMITS.maxOverpayBps)) / 10_000n;
  const out = holdings
    .filter((h) => h.mint !== usdcMint && h.balance > 0n)
    .map((h): Choice & { value: bigint } => {
      const offer = byMint.get(h.mint);
      const price = offer?.usd ? toScaled(offer.usd) : null;
      const spendable = h.mint === WSOL_MINT ? (h.balance > SOL_RESERVE ? h.balance - SOL_RESERVE : 0n) : h.balance;
      const value = price === null ? 0n : usdValue(spendable, h.decimals, price);
      const usdHeld = price === null ? null : cents(usdValue(h.balance, h.decimals, price));
      const base = { ...h, usdHeld, value };
      if (!offer || price === null) return { ...base, canPay: false, reason: "CoinGecko has no price for it" };
      if (!offer.usable) return { ...base, canPay: false, reason: offer.reason ?? "Not enough trading in it" };
      if (value < needed) return { ...base, canPay: false, reason: h.mint === WSOL_MINT ? "Not enough, after keeping SOL for the fee" : "Not enough to cover the price" };
      return { ...base, canPay: true };
    });
  out.sort((a, b) => Number(b.canPay) - Number(a.canPay) || (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  return out.map(({ value: _value, ...c }) => c);
}

/** A scaled USD amount as "12.34", rounded down. */
function cents(scaled: bigint): string {
  const c = scaled / 10n ** 16n;
  return `${c / 100n}.${(c % 100n).toString().padStart(2, "0")}`;
}
