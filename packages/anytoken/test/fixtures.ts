/** Shared fakes: addresses, a CoinGecko market, a Jupiter quote and instructions. */
import { randomBytes } from "node:crypto";
import { encodeBase58 } from "@nelo/voucher";
import { getBase64Decoder } from "@solana/kit";
import type { TokenMarket } from "../src/coingecko.ts";
import type { Quote } from "../src/jupiter.ts";

export const key = () => encodeBase58(new Uint8Array(randomBytes(32)));
export const b64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);

export const NOW = 1_796_400_000;
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const WSOL = "So11111111111111111111111111111111111111112";

export function market(over: Partial<TokenMarket> = {}): TokenMarket {
  // SOL at $150: a deep pool, traded a minute ago.
  return { mint: WSOL, usd: "150", reserveUsd: 250_000_000, volume24hUsd: 1e9, lastTradeAt: NOW - 60, ...over };
}

/** $10.00 of USDC out for 0.0668 SOL in: 0.2% above $150 a SOL. */
export function quote(over: Partial<Quote> = {}): Quote {
  return {
    inputMint: WSOL,
    outputMint: USDC,
    inAmount: 66_800_000n,
    outAmount: 10_000_000n,
    maxIn: 67_134_000n,
    priceImpact: 0.0004,
    slippageBps: 50,
    raw: { swapMode: "ExactOut" },
    ...over,
  };
}

export function wireIx(programId: string, accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[], data = Uint8Array.of(1, 2, 3)) {
  return { programId, accounts, data: b64(data) };
}

/** A Jupiter swap-instructions response for `customer`, with route accounts that live in one lookup table. */
export function swapResponse(customer: string, route: string[], table: string) {
  return {
    computeBudgetInstructions: [wireIx("ComputeBudget111111111111111111111111111111", [], Uint8Array.of(2, 0x40, 0x0d, 0x03, 0))],
    setupInstructions: [],
    swapInstruction: wireIx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", [
      { pubkey: customer, isSigner: true, isWritable: true },
      ...route.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    ]),
    cleanupInstruction: null,
    otherInstructions: [],
    addressLookupTableAddresses: [table],
  };
}

/** An address lookup table account holding `addresses`. */
export function tableAccount(addresses: string[], decode: (a: string) => Uint8Array): Uint8Array {
  const out = new Uint8Array(56 + 32 * addresses.length);
  out[0] = 1; // LookupTable
  addresses.forEach((a, i) => out.set(decode(a), 56 + 32 * i));
  return out;
}
