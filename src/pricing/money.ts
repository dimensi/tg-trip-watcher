import type { FxProvenance } from '../domain';

type Fraction = { numerator: bigint; denominator: bigint };

function decimal(value: string): Fraction {
  const [whole, fraction = ''] = value.split('.');
  return { numerator: BigInt(whole + fraction), denominator: 10n ** BigInt(fraction.length) };
}

function reduce(numerator: bigint, denominator: bigint): Fraction {
  let a = numerator;
  let b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  return { numerator: numerator / a, denominator: denominator / a };
}

export class PricingSum {
  private value: Fraction = { numerator: 0n, denominator: 1n };

  add(amount: string, quantity: number, fx?: FxProvenance): void {
    let { numerator, denominator } = decimal(amount);
    numerator *= BigInt(quantity);
    if (fx) {
      const rate = decimal(fx.rate);
      numerator *= rate.numerator;
      denominator *= rate.denominator * BigInt(fx.nominal);
    }
    this.value = reduce(this.value.numerator * denominator + numerator * this.value.denominator,
      this.value.denominator * denominator);
  }

  amount(): string | undefined {
    const { numerator, denominator } = this.value;
    let remainder = denominator;
    let twos = 0;
    let fives = 0;
    while (remainder % 2n === 0n) { remainder /= 2n; twos++; }
    while (remainder % 5n === 0n) { remainder /= 5n; fives++; }
    if (remainder !== 1n) return;
    const places = Math.max(twos, fives);
    if (places === 0) return numerator.toString();
    const digits = (numerator * 10n ** BigInt(places) / denominator).toString().padStart(places + 1, '0');
    return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  }
}
