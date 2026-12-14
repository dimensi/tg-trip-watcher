// Decimal money is never converted to a floating-point number.
export function canonicalDecimal(value: string): string {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

export function scaled(value: string, places: number): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(places, '0'));
}

export function places(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}

export function format(value: bigint, scale: number): string {
  if (!scale) return value.toString();
  const digits = value.toString().padStart(scale + 1, '0');
  return canonicalDecimal(digits.slice(0, -scale) + '.' + digits.slice(-scale));
}

export function compare(a: bigint, b: bigint): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Percent display is truncated to hundredths. Policy thresholds use the exact ratio. */
export function displayPercent(numerator: bigint, denominator: bigint): string {
  return format(numerator * 10_000n / denominator, 2);
}
