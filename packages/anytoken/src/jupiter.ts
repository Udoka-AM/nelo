/**
 * Jupiter: turn whatever the customer holds into the exact USDC the till asked
 * for, delivered straight to the merchant.
 *
 * Jupiter documents this as "payments through swap": an **ExactOut** quote
 * fixes what arrives, and `destinationTokenAccount` sends it to the merchant's
 * token account instead of the customer's. The merchant receives USDC exactly
 * as from any other wallet, so the till's own check (`validatePayment` in
 * `@nelo/pay`, which reads token-balance deltas by owner) needs no change.
 *
 * `swap-instructions` rather than `swap`: the till finds a payment by its
 * Solana Pay reference, so that key must ride in the transaction, and Jupiter's
 * prebuilt transaction has nowhere to put it. With the instructions in hand the
 * transaction is assembled here (see build.ts) with the reference on an
 * instruction of Nelo's own.
 *
 * ExactOut routes only through some venues (Orca Whirlpool, Raydium CLMM and
 * CPMM, per Jupiter's docs), so a token may have a price and still no route.
 * That is reported as "no route", not as an error.
 *
 * The API key is server-side, like CoinGecko's.
 */
import { AccountRole, type Instruction } from "@nelo/redeem";
import { getBase64Encoder } from "@solana/kit";

export const JUPITER_BASE = "https://api.jup.ag/swap/v1";

export interface QuoteRequest {
  inputMint: string;
  /** The till's USDC mint. */
  outputMint: string;
  /** Exactly what the merchant must receive, in USDC base units. */
  amountOut: bigint;
  slippageBps: number;
  /** Keeps the route small enough to fit one transaction with Nelo's own instructions. */
  maxAccounts?: number;
}

export function quotePath(q: QuoteRequest): string {
  if (q.amountOut <= 0n) throw new Error("amount must be positive");
  if (!Number.isInteger(q.slippageBps) || q.slippageBps < 1 || q.slippageBps > 500) throw new Error("slippage out of range");
  const params = new URLSearchParams({
    inputMint: q.inputMint,
    outputMint: q.outputMint,
    amount: q.amountOut.toString(),
    swapMode: "ExactOut",
    slippageBps: String(q.slippageBps),
    restrictIntermediateTokens: "true",
    maxAccounts: String(q.maxAccounts ?? 48),
  });
  return `/quote?${params.toString()}`;
}

export interface Quote {
  inputMint: string;
  outputMint: string;
  /** What the route expects the customer to pay, in input base units. */
  inAmount: bigint;
  outAmount: bigint;
  /** For ExactOut, the most the customer can be charged after slippage. */
  maxIn: bigint;
  /** Jupiter's estimate of how far this order moves the price, as a fraction: 0.01 is 1%. */
  priceImpact: number;
  slippageBps: number;
  /** The response as received: `swap-instructions` wants it back verbatim. */
  raw: unknown;
}

export type QuoteResult = { ok: true; quote: Quote } | { ok: false; reason: string; noRoute?: boolean };

export function parseQuote(body: unknown, expected: QuoteRequest): QuoteResult {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return { ok: false, reason: "Jupiter returned nothing" };
  if (typeof b.error === "string" || typeof b.errorCode === "string") {
    const text = String(b.error ?? b.errorCode);
    const noRoute = /route|no_routes|could not find/i.test(text);
    return { ok: false, reason: noRoute ? "No swap route for this token" : `Jupiter: ${text}`, ...(noRoute ? { noRoute } : {}) };
  }
  const int = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : null);
  const inAmount = int(b.inAmount);
  const outAmount = int(b.outAmount);
  const maxIn = int(b.otherAmountThreshold);
  if (inAmount === null || outAmount === null || maxIn === null) return { ok: false, reason: "Jupiter's quote is missing amounts" };
  // The quote must be for what was asked. A route that delivers less, in a
  // different mint, or in the wrong mode is a sale the till will refuse.
  if (b.swapMode !== "ExactOut") return { ok: false, reason: "Jupiter did not return an ExactOut quote" };
  if (b.inputMint !== expected.inputMint || b.outputMint !== expected.outputMint) return { ok: false, reason: "Jupiter quoted different tokens" };
  if (outAmount < expected.amountOut) return { ok: false, reason: "Jupiter's route delivers less than the price" };
  if (maxIn < inAmount) return { ok: false, reason: "Jupiter's slippage bound is below its own estimate" };
  const impact = Number(b.priceImpactPct ?? "0");
  return {
    ok: true,
    quote: {
      inputMint: expected.inputMint,
      outputMint: expected.outputMint,
      inAmount,
      outAmount,
      maxIn,
      priceImpact: Number.isFinite(impact) ? Math.abs(impact) : 1,
      slippageBps: typeof b.slippageBps === "number" ? b.slippageBps : expected.slippageBps,
      raw: body,
    },
  };
}

/** The body for `POST /swap-instructions`. */
export function swapInstructionsBody(quote: Quote, customer: string, merchantTokenAccount: string): unknown {
  return {
    quoteResponse: quote.raw,
    userPublicKey: customer,
    destinationTokenAccount: merchantTokenAccount,
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    // A sale at a counter should land in seconds; capped so a fee spike cannot
    // quietly cost the customer more than a few cents.
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 200_000, priorityLevel: "high" } },
  };
}

interface WireInstruction {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

export interface SwapInstructions {
  computeBudget: Instruction[];
  setup: Instruction[];
  swap: Instruction;
  cleanup: Instruction[];
  other: Instruction[];
  lookupTables: string[];
}

const fromBase64 = (text: string) => new Uint8Array(getBase64Encoder().encode(text));

function instruction(w: unknown): Instruction {
  const i = w as WireInstruction;
  if (!i || typeof i.programId !== "string" || !Array.isArray(i.accounts) || typeof i.data !== "string") {
    throw new Error("Jupiter returned a malformed instruction");
  }
  return {
    programAddress: i.programId,
    accounts: i.accounts.map((a) => ({
      address: a.pubkey,
      role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
    data: fromBase64(i.data),
  };
}

export function parseSwapInstructions(body: unknown): SwapInstructions {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") throw new Error("Jupiter returned nothing");
  if (typeof b.error === "string") throw new Error(`Jupiter: ${b.error}`);
  if (b.tokenLedgerInstruction) throw new Error("Jupiter asked for a token ledger, which this flow does not use");
  const list = (v: unknown) => (Array.isArray(v) ? v.map(instruction) : []);
  return {
    computeBudget: list(b.computeBudgetInstructions),
    setup: list(b.setupInstructions),
    swap: instruction(b.swapInstruction),
    cleanup: b.cleanupInstruction ? [instruction(b.cleanupInstruction)] : [],
    other: list(b.otherInstructions),
    lookupTables: Array.isArray(b.addressLookupTableAddresses) ? b.addressLookupTableAddresses.filter((a): a is string => typeof a === "string") : [],
  };
}

export class JupiterError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function jupiter(config: { apiKey: string; base?: string; fetch?: typeof fetch }) {
  const base = config.base ?? JUPITER_BASE;
  const doFetch = config.fetch ?? fetch;
  const headers = { accept: "application/json", "content-type": "application/json", "x-api-key": config.apiKey };
  return {
    async quote(q: QuoteRequest): Promise<QuoteResult> {
      const response = await doFetch(`${base}${quotePath(q)}`, { headers });
      const body = await response.json().catch(() => null);
      // Jupiter answers "no route" as a 400 with an error body; that is an answer, not a fault.
      if (!response.ok && !(body && typeof body === "object" && ("error" in body || "errorCode" in body))) {
        throw new JupiterError(`Jupiter: HTTP ${response.status}`, response.status);
      }
      return parseQuote(body, q);
    },
    async swapInstructions(quote: Quote, customer: string, merchantTokenAccount: string): Promise<SwapInstructions> {
      const response = await doFetch(`${base}/swap-instructions`, {
        method: "POST",
        headers,
        body: JSON.stringify(swapInstructionsBody(quote, customer, merchantTokenAccount)),
      });
      if (!response.ok) throw new JupiterError(`Jupiter: HTTP ${response.status}`, response.status);
      return parseSwapInstructions(await response.json());
    },
  };
}

export type Jupiter = ReturnType<typeof jupiter>;
