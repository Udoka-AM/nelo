import { test } from "node:test";
import assert from "node:assert/strict";
import { fromScaled, toScaled, usdcToScaled, usdValue } from "../src/decimal.ts";

test("refuses what is not a plain non-negative number", () => {
  for (const bad of ["", "-1", "NaN", "Infinity", "1,000", "0x10", "1.2.3", "e5", " "]) {
    assert.equal(toScaled(bad), null, bad);
  }
});

test("reads plain decimals and the exponent form CoinGecko uses for tiny prices", () => {
  assert.equal(toScaled("1530.25", 2), 153_025n);
  assert.equal(toScaled("0.000000412"), 412_000_000_000n);
  assert.equal(toScaled("4.12e-7"), 412_000_000_000n);
  assert.equal(toScaled("1E+3", 0), 1_000n);
  assert.equal(fromScaled(toScaled("0.0000215")!), "0.0000215");
});

test("rounds down rather than inventing digits past the scale", () => {
  assert.equal(toScaled("0.129", 2), 12n);
  assert.equal(toScaled("1e-20"), 0n);
});

test("values tokens in USD at a fixed scale, with no float", () => {
  // 1,000,000 BONK at $0.0000215 is $21.50; BONK has 5 decimals.
  const value = usdValue(1_000_000n * 100_000n, 5, toScaled("0.0000215")!);
  assert.equal(fromScaled(value), "21.5");
  assert.equal(fromScaled(usdcToScaled(2_500_000n)), "2.5");
});
