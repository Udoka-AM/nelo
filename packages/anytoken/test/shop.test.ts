import { test } from "node:test";
import assert from "node:assert/strict";
import { choices, readShopCode, SOL_RESERVE, type Holding } from "../src/shop.ts";
import { BONK, key, USDC, WSOL } from "./fixtures.ts";

const merchant = key();
const reference = key();
const code = (q: string) => `solana:${merchant}?${q}`;

test("a till's mainnet code is read: price, reference and the naira label", () => {
  const r = readShopCode(code(`amount=10.5&spl-token=${USDC}&reference=${reference}&label=Nelo&message=%E2%82%A615%2C225.00`), USDC);
  assert.deepEqual(r, { ok: true, merchant, amount: 10_500_000n, reference, label: "Nelo", message: "₦15,225.00" });
});

test("codes that cannot be paid with a swap are refused, with the reason", () => {
  const devnet = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
  const cases: [string, RegExp][] = [
    ["https://example.com", /not a shop/],
    [`solana:nope?amount=1&spl-token=${USDC}&reference=${reference}`, /address/],
    [code(`amount=1&reference=${reference}`), /SOL/],
    [code(`amount=1&spl-token=${devnet}&reference=${reference}`), /mainnet USDC/],
    [code(`spl-token=${USDC}&reference=${reference}`), /price/],
    [code(`amount=1.1234567&spl-token=${USDC}&reference=${reference}`), /price/],
    [code(`amount=0&spl-token=${USDC}&reference=${reference}`), /nothing/],
    [code(`amount=1&amount=2&spl-token=${USDC}&reference=${reference}`), /ambiguous/],
    [code(`amount=1&spl-token=${USDC}`), /reference/],
    [code(`amount=1&spl-token=${USDC}&reference=${reference}&reference=${key()}`), /reference/],
    [code(`amount=1&spl-token=${USDC}&reference=${reference}&label=%E0%A4%A`), /damaged/],
  ];
  for (const [text, reason] of cases) {
    const r = readShopCode(text, USDC);
    assert.equal(r.ok, false, text);
    if (!r.ok) assert.match(r.reason, reason, text);
  }
});

test("choices: enough of a deep token can pay; thin, unpriced or short ones say why", () => {
  const THIN = key();
  const UNPRICED = key();
  const holdings: Holding[] = [
    { mint: USDC, decimals: 6, balance: 5_000_000n },
    { mint: BONK, decimals: 5, balance: 200_000_00000n }, // 200,000 BONK: $4
    { mint: THIN, decimals: 6, balance: 1_000_000_000n },
    { mint: UNPRICED, decimals: 6, balance: 1_000_000n },
    { mint: WSOL, decimals: 9, balance: 1_000_000_000n },
  ];
  const offers = [
    { mint: BONK, usable: true, usd: "0.00002" },
    { mint: THIN, usable: false, reason: "Too little trading", usd: "5" },
    { mint: WSOL, usable: true, usd: "150" },
  ];
  const list = choices(holdings, offers, 10_000_000n, USDC);
  assert.deepEqual(
    list.map((c) => [c.mint, c.canPay, c.usdHeld]),
    [
      [WSOL, true, "150.00"],
      [THIN, false, "5000.00"],
      [BONK, false, "4.00"],
      [UNPRICED, false, null],
    ],
  );
  assert.equal(list.find((c) => c.mint === BONK)!.reason, "Not enough to cover the price");
  assert.equal(list.find((c) => c.mint === THIN)!.reason, "Too little trading");
  assert.ok(!list.some((c) => c.mint === USDC), "USDC pays the code directly, not through a swap");
});

test("choices keep SOL back for the fee", () => {
  // $10.30 of SOL at $150 is 0.06867 SOL: just short once the reserve is kept back.
  const balance = 68_670_000n + SOL_RESERVE - 1_000_000n;
  const [c] = choices([{ mint: WSOL, decimals: 9, balance }], [{ mint: WSOL, usable: true, usd: "150" }], 10_000_000n, USDC);
  assert.equal(c!.canPay, false);
  assert.match(c!.reason!, /fee/);
  const [d] = choices([{ mint: WSOL, decimals: 9, balance: balance + 2_000_000n }], [{ mint: WSOL, usable: true, usd: "150" }], 10_000_000n, USDC);
  assert.equal(d!.canPay, true);
});
