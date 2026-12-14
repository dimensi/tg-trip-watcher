import { z } from 'zod';
import { count, id, positiveCount } from './common';
import { FxProvenanceSchema, MoneySchema, PriceQuoteSchema } from './price';
import { AttributedCandidateSchema } from './parsing';
import { ReviewedQuoteSchema, applyReviewedQuote } from './reviewedQuote';

const allocation = z.strictObject({
  id,
  adults: count,
  children: count,
  rooms: count,
  nights: positiveCount.optional(),
  roomParties: z.array(z.strictObject({ adults: count, children: count })).max(6).optional(),
  verifiedConditionId: id.optional(),
}).refine(({ adults, children, rooms }) => (adults > 0 || children > 0)
  && (rooms <= adults || rooms - adults <= children), 'An occupied allocation cannot have more rooms than travelers')
  .refine(({ adults, children, rooms, roomParties }) => !roomParties || (roomParties.length === rooms
    && roomParties.every(room => room.adults || room.children)
    && roomParties.reduce((n, room) => n + room.adults, 0) === adults
    && roomParties.reduce((n, room) => n + room.children, 0) === children));

const component = z.strictObject({
  allocationId: id,
  quoteIndex: count,
  supplementId: id.optional(),
  quantity: positiveCount,
  applicability: z.literal('verified'),
  currency: MoneySchema.shape.currency,
  fx: FxProvenanceSchema.optional(),
});

const estimate = {
  total: MoneySchema,
  inputs: z.array(AttributedCandidateSchema).min(1),
  quoteReview: ReviewedQuoteSchema.optional(),
  allocations: z.array(allocation).min(1),
  components: z.array(component).min(1),
  explanation: id,
};

type Allocation = z.infer<typeof allocation>;
type Quote = z.infer<typeof PriceQuoteSchema>;
type Basis = Quote['basis'];

function quantity(basis: Basis, period: Quote['period'], a: Allocation): bigint {
  const { adults, children, rooms, nights } = a;
  const partySize = BigInt(adults) + BigInt(children);
  const units = { person: 0n, adult: BigInt(adults), child: BigInt(children), pair: partySize / 2n, room: BigInt(rooms),
    group: 1n, unknown: 0n, 'specified-party': 1n };
  if (basis.kind === 'specified-party' && (basis.adults !== adults || basis.children !== children)) return 0n;
  if (basis.kind === 'pair' && partySize % 2n !== 0n) return 0n;
  return units[basis.kind] * BigInt(period === 'night' ? nights ?? 0 : period === 'stay' ? 1 : 0);
}

function decimalParts(value: string): [bigint, bigint] {
  const [whole, fraction = ''] = value.split('.');
  return [BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
}

export const FamilyEstimateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['confirmed', 'calculated', 'lower-bound']), ...estimate }),
  z.strictObject({ status: z.literal('unknown'), explanation: id }),
]).refine((value) => {
  if (value.status === 'unknown') return true;
  const { total, allocations, components, inputs: originals, quoteReview, status } = value;
  const reviewed = quoteReview && originals.length === 1 ? applyReviewedQuote(originals[0], quoteReview) : undefined;
  if (quoteReview && !reviewed) return false;
  const inputs = reviewed ? [reviewed] : originals;
  const exact = status !== 'lower-bound';
  const allocationsById = new Map(allocations.map((a) => [a.id, a]));
  if (allocationsById.size !== allocations.length) return false;
  const bases = new Map<string, number>();
  const fees = new Set<string>();
  const quotes = inputs.map(({ candidate }) => candidate.terms.quote);
  let numerator = 0n;
  let denominator = 1n;
  for (const part of components) {
    const a = allocationsById.get(part.allocationId);
    const quote = quotes[part.quoteIndex];
    const evidence = inputs[part.quoteIndex]?.candidate.quoteEvidence;
    if (!a || !quote || quote.certainty !== 'observed' || quote.eligibility.kind === 'unknown'
      || evidence?.original.state !== 'observed'
      || (exact && (quote.feeCoverage !== 'complete' || evidence.feeCoverage?.state !== 'observed'))
      || quote.flightDirection === 'unknown'
      || (quote.eligibility.kind === 'conditional' && a.verifiedConditionId !== quote.eligibility.conditionId)) return false;
    if (quote.quotedParty && (quote.quotedParty.adults !== a.adults || quote.quotedParty.children !== a.children)) return false;

    const supplement = quote.supplements.find((fee) => fee.id === part.supplementId);
    if (part.supplementId !== undefined) {
      const key = JSON.stringify([a.id, part.quoteIndex, part.supplementId]);
      const feeEvidence = evidence.supplements?.find((fee) => fee.id === part.supplementId);
      if (!supplement || supplement.status === 'included' || supplement.status === 'unknown'
        || feeEvidence?.amount.state !== 'observed' || feeEvidence.status?.state !== 'observed'
        || fees.has(key) || (!exact && supplement.status === 'optional')) return false;
      fees.add(key);
    } else {
      if (bases.has(a.id) || (quote.basis.kind === 'group' && !quote.quotedParty)) return false;
      if (exact && ((quote.basis.kind === 'adult' && a.children > 0)
        || (quote.basis.kind === 'child' && a.adults > 0))) return false;
      bases.set(a.id, part.quoteIndex);
    }

    const basis = supplement?.basis ?? quote.basis;
    const period = supplement?.period ?? quote.period;
    const price = supplement?.amount ?? quote.original;
    if (price.kind === 'unknown' || (exact && price.kind !== 'exact')
      || quantity(basis, period, a) !== BigInt(part.quantity)) return false;
    const money = price.kind === 'exact' ? price.amount : price.minimum;
    if (money.currency !== part.currency || !MoneySchema.safeParse(money).success) return false;
    let [n, d] = decimalParts(money.amount);
    if (money.currency !== total.currency) {
      if (!part.fx || part.fx.baseCurrency !== money.currency || part.fx.quoteCurrency !== total.currency
        || !FxProvenanceSchema.safeParse(part.fx).success) return false;
      const [rate, scale] = decimalParts(part.fx.rate);
      n *= rate;
      d *= scale * BigInt(part.fx.nominal);
    } else if (part.fx) return false;
    numerator = numerator * d + n * BigInt(part.quantity) * denominator;
    denominator *= d;
  }
  if (bases.size !== allocations.length || components.some((part) => bases.get(part.allocationId) !== part.quoteIndex)) return false;
  if (new Set(bases.values()).size !== inputs.length) return false;
  if (exact && [...bases].some(([allocationId, quoteIndex]) => {
    const feeEvidence = inputs[quoteIndex].candidate.quoteEvidence?.supplements;
    return quotes[quoteIndex]?.supplements.some((fee) => fee.status === 'unknown'
      || feeEvidence?.find(({ id }) => id === fee.id)?.status?.state !== 'observed'
      || (fee.status === 'required' && !fees.has(JSON.stringify([allocationId, quoteIndex, fee.id]))));
  })) return false;
  if (status === 'confirmed') {
    const quote = quotes[components[0].quoteIndex];
    if (components.length !== 1 || components[0].fx || !quote || quote.period !== 'stay'
      || (quote.basis.kind !== 'specified-party' && !(quote.basis.kind === 'group' && quote.quotedParty))) return false;
  }
  if (!MoneySchema.safeParse(total).success) return false;
  const [amount, scale] = decimalParts(total.amount);
  return numerator * scale === amount * denominator;
}, 'Estimate total, component applicability or allocation coverage is inconsistent');
export type FamilyEstimate = z.infer<typeof FamilyEstimateSchema>;
