/**
 * Decimal strings to scaled integers, and back.
 *
 * CoinGecko returns prices as strings, and for the long tail they are tiny:
 * "0.000000412" or, just as often, "4.12e-7". Parsing either into a float and
 * multiplying by a token amount loses digits exactly where it matters, so
 * everything here is a bigint at a fixed scale.
 */

/** Prices are held at 18 decimal places: enough for a token worth a billionth of a cent. */
export const PRICE_SCALE = 18;

const pow10 = (n: number) => 10n ** BigInt(n);

/**
 * "1530.25", "0.000000412", "4.12e-7", "1E+3" → the value × 10^scale, rounded
 * down. Refuses anything that is not a plain non-negative number, including
 * "NaN", "Infinity", "", "-1" and "1,000".
 */
export function toScaled(text: string, scale: number = PRICE_SCALE): bigint | null {
  const m = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/.exec(text.trim());
  if (!m) return null;
  const whole = m[1]!;
  const fraction = m[2] ?? "";
  const exponent = Number(m[3] ?? "0");
  // digits × 10^(exponent − fraction length) × 10^scale
  const digits = BigInt(whole + fraction);
  const shift = exponent - fraction.length + scale;
  return shift >= 0 ? digits * pow10(shift) : digits / pow10(-shift);
}

/** The inverse, for display and for the wire: trailing zeros trimmed. */
export function fromScaled(value: bigint, scale: number = PRICE_SCALE): string {
  const negative = value < 0n;
  const v = negative ? -value : value;
  const whole = v / pow10(scale);
  const fraction = (v % pow10(scale)).toString().padStart(scale, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Token base units at `decimals` × a USD price at PRICE_SCALE → USD at PRICE_SCALE. */
export function usdValue(baseUnits: bigint, decimals: number, priceScaled: bigint): bigint {
  return (baseUnits * priceScaled) / pow10(decimals);
}

/** USDC base units (6 decimals) → USD at PRICE_SCALE. */
export function usdcToScaled(baseUnits: bigint): bigint {
  return baseUnits * pow10(PRICE_SCALE - 6);
}
