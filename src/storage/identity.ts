import { createHash } from 'node:crypto';
import type { AttributedCandidate, OfferVersion } from '../domain';
import { strongCrossSourceKey } from '../domain';

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) => {
    if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) return nested;
    return Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

// A policy entry independent of manifest candidate digests.
export const indicativePricingPolicyKey = key('automatic-indicative-pricing-policy');

export function familyCandidateDigest(source: AttributedCandidate): string {
  return key('family-candidate-v1', source);
}

export function key(...parts: unknown[]): string {
  return createHash('sha256').update(stableJson(parts)).digest('hex');
}

export function materialOfferKey(terms: OfferVersion['terms']): string {
  const quote = terms.quote;
  if (!quote) return key(terms);
  const normalizeAmount = (amount: typeof quote.original) => {
    const money = ({ currency, amount }: { currency: string; amount: string }) => ({
      currency, amount: amount.includes('.') ? amount.replace(/0+$/, '').replace(/\.$/, '') : amount,
    });
    if (amount.kind === 'unknown') return amount;
    if (amount.kind === 'exact') return { kind: amount.kind, amount: money(amount.amount) };
    const minimum = money(amount.minimum);
    return amount.kind === 'from' ? { kind: amount.kind, minimum }
      : { kind: amount.kind, minimum, maximum: money(amount.maximum) };
  };
  const { supplements } = quote;
  return key({ ...terms, quote: {
    original: normalizeAmount(quote.original),
    basis: quote.basis,
    quotedParty: quote.quotedParty,
    eligibility: quote.eligibility,
    period: quote.period,
    flightDirection: quote.flightDirection,
    feeCoverage: quote.feeCoverage,
    supplements: supplements.map(({ id, amount, status, basis, period }) => ({
      id, status, basis, period, amount: normalizeAmount(amount),
    }))
      .sort((a, b) => a.id < b.id ? -1 : 1),
  } });
}

export function validateStrongKey(input: string, { terms }: OfferVersion): string {
  const [tag, tripType, destinationId, room, flight, boardAndExtrasId, eligibility] = JSON.parse(input) as [
    string, string, { id: string }, Record<string, unknown> | null, Record<string, unknown> | null,
    { id: string }, Record<string, unknown>,
  ];
  const verified = strongCrossSourceKey({
    tripType, destinationId, room: room ?? undefined, flight: flight ?? undefined, boardAndExtrasId, eligibility,
  });
  if (tag !== 'trip-v3' || !verified || tripType !== terms.tripType || destinationId.id !== terms.destinationId
    || boardAndExtrasId.id !== terms.boardAndExtrasId || stableJson(eligibility) !== stableJson(terms.quote?.eligibility
      && (terms.quote.eligibility.kind === 'conditional'
        ? { kind: 'conditional', conditionId: { kind: 'resolved', id: terms.quote.eligibility.conditionId } }
        : terms.quote.eligibility))) throw new Error('Strong key contradicts normalized terms');
  const check = (fields: Record<string, unknown> | null, mapping: Record<string, keyof typeof terms>) => {
    if (!fields) return;
    for (const [field, target] of Object.entries(mapping)) {
      const value = fields[field];
      const normalized = value !== null && typeof value === 'object' ? (value as { id: string }).id : value;
      if (normalized !== terms[target]) throw new Error('Strong key contradicts normalized terms');
    }
  };
  check(room, { propertyId: 'propertyId', roomId: 'roomId', occupancyId: 'occupancyId',
    mealPlanId: 'mealPlanId', checkInDate: 'checkInDate', checkOutDate: 'checkOutDate' });
  check(flight, { originAirport: 'originAirport', destinationAirport: 'destinationAirport',
    itineraryId: 'itineraryId', departureDate: 'departureDate', returnDate: 'returnDate' });
  if (flight && terms.quote?.flightDirection !== flight.direction) throw new Error('Strong key contradicts flight direction');
  return verified;
}
