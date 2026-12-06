export function parseDecimal(value: string) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) throw new Error(`Invalid decimal value: ${value}`);

  const fraction = match[3] ?? "";
  const absolute = BigInt(`${String(match[2])}${fraction}`);
  return {
    scale: fraction.length,
    units: match[1] === "-" ? -absolute : absolute,
  };
}

export function divideRoundHalfAwayFromZero(
  numerator: bigint,
  denominator: bigint
): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;

  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  if (absoluteRemainder * 2n < denominator) return quotient;
  return quotient + (numerator < 0n ? -1n : 1n);
}

export function formatDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const padded = absolute.toString().padStart(scale + 1, "0");
  const whole = scale === 0 ? padded : padded.slice(0, -scale);
  const fraction = scale === 0 ? "" : padded.slice(-scale).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
