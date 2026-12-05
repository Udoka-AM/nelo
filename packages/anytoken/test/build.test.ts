import { test } from "node:test";
import assert from "node:assert/strict";
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ID, AccountRole } from "@nelo/redeem";
import { decodeBase58 } from "@nelo/voucher";
import { buildPayment, inspectPayment, lookupTableAddresses, merchantUsdcAccount, paymentInstructions } from "../src/build.ts";
import { parseSwapInstructions } from "../src/jupiter.ts";
import { key, swapResponse, tableAccount, USDC } from "./fixtures.ts";

const lifetime = { blockhash: key(), lastValidBlockHeight: 300_000_000n };

function parts() {
  const customer = key();
  const merchant = key();
  const reference = key();
  const table = key();
  const route = Array.from({ length: 30 }, key);
  return { customer, merchant, reference, table, route, swap: parseSwapInstructions(swapResponse(customer, route, table)), usdcMint: USDC };
}

test("a lookup table that is not one is refused", () => {
  assert.throws(() => lookupTableAddresses(new Uint8Array(40)));
  assert.throws(() => lookupTableAddresses(new Uint8Array(56 + 31)));
});

test("reads a lookup table's addresses after its 56-byte header", () => {
  const addresses = [key(), key()];
  assert.deepEqual(lookupTableAddresses(tableAccount(addresses, decodeBase58)), addresses);
});

test("the reference rides read-only on the merchant's account opening, before the swap", () => {
  const p = parts();
  const ixs = paymentInstructions(p);
  const open = ixs.findIndex((i) => i.programAddress === ASSOCIATED_TOKEN_PROGRAM_ID);
  const swap = ixs.indexOf(p.swap.swap);
  assert.ok(open > 0 && open < swap, "compute budget, then open, then swap");
  const accounts = ixs[open]!.accounts;
  assert.equal(accounts[1]!.address, merchantUsdcAccount(p.merchant, USDC));
  assert.equal(accounts[0]!.address, p.customer, "the customer pays the account's rent");
  assert.deepEqual(accounts.at(-1), { address: p.reference, role: AccountRole.READONLY });
});

test("thirty route accounts fit one transaction through the lookup table, and not without it", () => {
  const p = parts();
  assert.throws(() => buildPayment(p, lifetime, {}), /over the packet limit/);
  const built = buildPayment(p, lifetime, { [p.table]: p.route });
  const tx = getTransactionDecoder().decode(built.wire);
  const message = getCompiledTransactionMessageDecoder().decode(new Uint8Array(tx.messageBytes));
  assert.equal(message.version, 0);
  assert.equal((message.staticAccounts as string[])[0], p.customer);
  for (const a of p.route) assert.equal((message.staticAccounts as string[]).includes(a), false, "route accounts come from the table");
  assert.deepEqual(inspectPayment(built.wire, p.customer, p.reference), { ok: true });
});

test("the phone refuses a payment someone else pays for, or one the till could not see", () => {
  const p = parts();
  const built = buildPayment(p, lifetime, { [p.table]: p.route });
  assert.equal(inspectPayment(built.wire, key(), p.reference).ok, false);
  assert.equal(inspectPayment(built.wire, p.customer, key()).ok, false);
  assert.equal(inspectPayment(new Uint8Array(10), p.customer, p.reference).ok, false);
});
