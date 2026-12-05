/**
 * The payment transaction: the customer's token in, the merchant's exact USDC
 * out, and the till's reference on board so the till can find it.
 *
 *   ComputeBudget …              Jupiter's, so the fee is set once, here
 *   ATA CreateIdempotent         the merchant's USDC account, opened if missing;
 *                                carries the Solana Pay reference, read-only
 *   setup …                      Jupiter's (wrap SOL, open the customer's accounts)
 *   swap                         ExactOut into the merchant's USDC account
 *   cleanup / other …            Jupiter's (unwrap SOL)
 *
 * Why the reference rides on CreateIdempotent: Solana Pay finds a payment by a
 * read-only key named in the transaction, and the swap instruction cannot take
 * an extra account (its trailing accounts are the route). The ATA program
 * reads the accounts it needs and ignores what follows, the same way the
 * System and Token programs do for the references `@solana/pay` appends to a
 * plain transfer. Opening the merchant's account in the same transaction also
 * means a merchant who has never held mainnet USDC can still be paid.
 *
 * Version 0, with Jupiter's address lookup tables: a routed swap does not fit
 * a legacy transaction. Every Mobile Wallet Adapter wallet in use on Seeker
 * signs version 0; the redemption path stays legacy for the reasons in
 * `@nelo/redeem`.
 */
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  AccountRole,
  associatedTokenAddress,
  createDepositAccountInstruction,
  PACKET_LIMIT,
  TOKEN_PROGRAM_ID,
  type Instruction,
  type Lifetime,
} from "@nelo/redeem";
import { encodeBase58 } from "@nelo/voucher";
import type { SwapInstructions } from "./jupiter.ts";

export interface PaymentParts {
  customer: string;
  merchant: string;
  usdcMint: string;
  /** The Solana Pay reference from the till's code. */
  reference: string;
  swap: SwapInstructions;
}

/** The merchant's USDC account, where the swap delivers. USDC is a classic SPL Token mint. */
export function merchantUsdcAccount(merchant: string, usdcMint: string): string {
  return associatedTokenAddress(merchant, usdcMint, TOKEN_PROGRAM_ID);
}

export function paymentInstructions(p: PaymentParts): Instruction[] {
  const open = createDepositAccountInstruction({ payer: p.customer, owner: p.merchant, mint: p.usdcMint });
  const withReference: Instruction = {
    ...open,
    accounts: [...open.accounts, { address: p.reference, role: AccountRole.READONLY }],
  };
  return [...p.swap.computeBudget, withReference, ...p.swap.setup, p.swap.swap, ...p.swap.cleanup, ...p.swap.other];
}

/**
 * An address lookup table account's addresses. The account is a 56-byte
 * header (type, deactivation slot, last-extended slot and index, an optional
 * authority, padding) followed by 32-byte addresses.
 */
export const LOOKUP_TABLE_HEADER = 56;

export function lookupTableAddresses(data: Uint8Array): string[] {
  if (data.length < LOOKUP_TABLE_HEADER || (data.length - LOOKUP_TABLE_HEADER) % 32 !== 0) {
    throw new Error("not an address lookup table");
  }
  const out: string[] = [];
  for (let at = LOOKUP_TABLE_HEADER; at < data.length; at += 32) out.push(encodeBase58(data.subarray(at, at + 32)));
  return out;
}

export interface BuiltPayment {
  /** The whole unsigned transaction, as the wallet takes it. */
  wire: Uint8Array;
  message: Uint8Array;
}

export function buildPayment(
  p: PaymentParts,
  lifetime: Lifetime,
  tables: Readonly<Record<string, readonly string[]>>,
): BuiltPayment {
  const byTable: Record<Address, Address[]> = {};
  for (const [table, addresses] of Object.entries(tables)) byTable[address(table)] = addresses.map((a) => address(a));
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(p.customer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: lifetime.blockhash as Blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight },
        m,
      ),
    // Structurally kit's instruction shape; only the address brand differs.
    (m) => appendTransactionMessageInstructions(paymentInstructions(p) as never, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, byTable),
  );
  const compiled = compileTransaction(message as Parameters<typeof compileTransaction>[0]);
  const wire = new Uint8Array(getTransactionEncoder().encode(compiled));
  if (wire.length > PACKET_LIMIT) throw new Error(`the payment is ${wire.length} bytes, over the packet limit`);
  return { wire, message: new Uint8Array(compiled.messageBytes) };
}

export type Inspected = { ok: true } | { ok: false; reason: string };

/**
 * What the phone checks before handing a server-built payment to the wallet:
 * the customer pays the fee and is the only signer, and the till's reference
 * is on board, so the till will see the payment. The wallet simulates the rest
 * and shows the customer what leaves their account.
 */
export function inspectPayment(wire: Uint8Array, customer: string, reference: string): Inspected {
  let compiled: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
  try {
    const tx = getTransactionDecoder().decode(wire);
    compiled = getCompiledTransactionMessageDecoder().decode(new Uint8Array(tx.messageBytes));
  } catch {
    return { ok: false, reason: "Nelo's server sent something that is not a transaction" };
  }
  const accounts = compiled.staticAccounts as readonly string[];
  if (accounts[0] !== customer) return { ok: false, reason: "This payment would be paid for by someone else" };
  if (compiled.header.numSignerAccounts !== 1) return { ok: false, reason: "This payment asks for more than your signature" };
  if (!accounts.includes(reference)) return { ok: false, reason: "This payment does not name the shop's code, so the till would not see it" };
  return { ok: true };
}
