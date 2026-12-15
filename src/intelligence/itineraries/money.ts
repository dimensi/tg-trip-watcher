import { FxProvenanceSchema, MoneySchema, type FxProvenance, type Money } from '../../domain';
import type { ItineraryPricing } from './types';

export interface CostComponent {
  id: string;
  amount: Money;
}

function decimal(value: string): [bigint, number] {
  const [whole, fraction = ''] = value.split('.');
  return [BigInt(whole + fraction), fraction.length];
}

function format(value: bigint, scale: number): string {
  if (!scale) return String(value);
  const digits = String(value).padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return fraction ? digits.slice(0, -scale) + '.' + fraction : digits.slice(0, -scale);
}

export function compareAmounts(a: Money, b: Money): bigint {
  const [left, leftScale] = decimal(a.amount);
  const [right, rightScale] = decimal(b.amount);
  const scale = Math.max(leftScale, rightScale);
  return left * 10n ** BigInt(scale - leftScale) - right * 10n ** BigInt(scale - rightScale);
}

export function absoluteDifference(a: Money, b: Money): Money {
  const difference = compareAmounts(a, b);
  const scale = Math.max(decimal(a.amount)[1], decimal(b.amount)[1]);
  return { currency: a.currency, amount: format(difference < 0n ? -difference : difference, scale) };
}

export function totalComponents(
  components: readonly CostComponent[], asOf: string, pricing?: ItineraryPricing,
): { total?: Money; fx: { componentId: string; rate: FxProvenance }[]; issues: string[] } {
  const currency = pricing?.currency ?? components[0]?.amount.currency;
  const issues: string[] = [];
  const fx: { componentId: string; rate: FxProvenance }[] = [];
  let sum = 0n;
  let sumScale = 0;
  let denominator = 1n;
  for (const { id, amount } of components) {
    let [value, scale] = decimal(amount.amount);
    let nominal = 1n;
    if (amount.currency !== currency) {
      const rate = currency && pricing?.rateFor(amount, currency);
      if (!rate || !validRateAt(rate, asOf)
        || rate.baseCurrency !== amount.currency || rate.quoteCurrency !== currency) {
        issues.push(`${id}: no valid attributed rate for ${amount.currency} to ${currency}`);
        continue;
      }
      fx.push({ componentId: id, rate });
      const [factor, rateScale] = decimal(rate.rate);
      scale += rateScale;
      value *= factor;
      nominal = BigInt(rate.nominal);
    }
    const commonScale = Math.max(scale, sumScale);
    sum = sum * nominal * 10n ** BigInt(commonScale - sumScale)
      + value * denominator * 10n ** BigInt(commonScale - scale);
    denominator *= nominal;
    sumScale = commonScale;
  }

  // A reduced denominator must divide a power of ten to have an exact decimal.
  let remaining = denominator;
  for (const factor of [2n, 5n]) {
    while (remaining % factor === 0n) remaining /= factor;
  }
  if (sum % remaining !== 0n) issues.push('Converted sum has no exact decimal representation');
  if (issues.length || !components.length || !currency) return { fx, issues };

  while (sum % denominator !== 0n) {
    sum *= 10n;
    sumScale++;
  }
  const total = MoneySchema.safeParse({ currency, amount: format(sum / denominator, sumScale) });
  return total.success ? { total: total.data, fx, issues } : { fx, issues: ['Invalid target currency'] };
}

export function validRateAt(rate: FxProvenance, asOf: string): boolean {
  const time = Date.parse(asOf);
  return FxProvenanceSchema.safeParse(rate).success && Number.isFinite(time)
    && rate.effectiveDate <= new Date(time).toISOString().slice(0, 10)
    && (rate.observedAt === undefined || Date.parse(rate.observedAt) <= time);
}
