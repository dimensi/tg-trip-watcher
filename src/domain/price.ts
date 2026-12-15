import { z } from 'zod';
import { count, date, instant, id, positiveCount, comparableId } from './common';

const currency = z.string().regex(/^[A-Z]{3}$/);
const decimal = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/);

export function compareDecimal(a: string, b: string): number {
  const [wholeA, fractionA = ''] = a.split('.');
  const [wholeB, fractionB = ''] = b.split('.');
  if (wholeA.length !== wholeB.length) return wholeA.length - wholeB.length;
  if (wholeA !== wholeB) return wholeA < wholeB ? -1 : 1;
  const length = Math.max(fractionA.length, fractionB.length);
  const left = fractionA.padEnd(length, '0');
  const right = fractionB.padEnd(length, '0');
  return left === right ? 0 : left < right ? -1 : 1;
}

export const MoneySchema = z.strictObject({ currency, amount: decimal });
export type Money = z.infer<typeof MoneySchema>;

const amount = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('exact'), amount: MoneySchema }),
  z.strictObject({ kind: z.literal('from'), minimum: MoneySchema }),
  z.strictObject({ kind: z.literal('range'), minimum: MoneySchema, maximum: MoneySchema }).refine(
    ({ minimum, maximum }) => minimum.currency === maximum.currency
      && compareDecimal(minimum.amount, maximum.amount) < 0,
    { message: 'A range needs increasing bounds in one currency' },
  ),
  z.strictObject({ kind: z.literal('unknown') }),
]);

const party = z.strictObject({ adults: count, children: count })
  .refine(({ adults, children }) => adults > 0 || children > 0);
const basis = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['adult', 'child', 'person', 'pair', 'room', 'group', 'unknown']) }),
  z.strictObject({ kind: z.literal('specified-party'), ...party.shape })
    .refine(({ adults, children }) => adults > 0 || children > 0),
]);
export const QuoteEligibilitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['unrestricted', 'unknown']) }),
  z.strictObject({ kind: z.literal('conditional'), conditionId: comparableId }),
]);

export const FxProvenanceSchema = z.strictObject({
  baseCurrency: currency,
  quoteCurrency: currency,
  rate: decimal.refine((value) => compareDecimal(value, '0') > 0),
  nominal: positiveCount,
  source: id,
  effectiveDate: date,
  observedAt: instant.optional(),
}).refine(({ baseCurrency, quoteCurrency }) => baseCurrency !== quoteCurrency);
export type FxProvenance = z.infer<typeof FxProvenanceSchema>;

const period = z.enum(['stay', 'night', 'unknown']);
export const PriceQuoteSchema = z.strictObject({
  original: amount,
  certainty: z.enum(['observed', 'uncertain', 'derived', 'unknown']),
  basis,
  quotedParty: party.optional(),
  eligibility: QuoteEligibilitySchema,
  period,
  flightDirection: z.enum(['one-way', 'round-trip', 'not-applicable', 'unknown']),
  feeCoverage: z.enum(['complete', 'unknown']),
  supplements: z.array(z.strictObject({
    id,
    label: id,
    status: z.enum(['included', 'required', 'optional', 'unknown']),
    amount,
    basis,
    period,
  })),
}).superRefine(({ original, certainty, basis, quotedParty, supplements }, ctx) => {
  if ((original.kind === 'unknown') !== (certainty === 'unknown')) {
    ctx.addIssue({ code: 'custom', path: ['certainty'], message: 'Certainty must agree with original quote availability' });
  }
  if (basis.kind === 'specified-party' && quotedParty
    && (basis.adults !== quotedParty.adults || basis.children !== quotedParty.children)) {
    ctx.addIssue({ code: 'custom', path: ['quotedParty'], message: 'Quoted party contradicts amount basis' });
  }
  if (new Set(supplements.map((fee) => fee.id)).size !== supplements.length) {
    ctx.addIssue({ code: 'custom', path: ['supplements'], message: 'Supplement IDs must be unique within a quote' });
  }
});
export type PriceQuote = z.infer<typeof PriceQuoteSchema>;

export function sameOriginalAmount(a: PriceQuote['original'], b: PriceQuote['original']): boolean {
  const sameMoney = (a: Money, b: Money) => a.currency === b.currency && compareDecimal(a.amount, b.amount) === 0;
  if (a.kind === 'exact') return b.kind === 'exact' && sameMoney(a.amount, b.amount);
  if (a.kind === 'from') return b.kind === 'from' && sameMoney(a.minimum, b.minimum);
  if (a.kind === 'range') {
    return b.kind === 'range' && sameMoney(a.minimum, b.minimum) && sameMoney(a.maximum, b.maximum);
  }
  return b.kind === 'unknown';
}
