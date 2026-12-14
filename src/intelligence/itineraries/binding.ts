import { isDeepStrictEqual } from 'node:util';
import {
  AttributedCandidateSchema, FamilyEstimateSchema, MoneySchema, OfferMatchSchema, sameOriginalAmount,
  type FxProvenance, type Money,
} from '../../domain';
import { validRateAt } from './money';
import type {
  Booking, BookingBinding, CommercialSnapshot, Itinerary, ItineraryRequest, VerifiedItinerary,
} from './types';

export type BookingKind = 'package' | 'flight' | 'hotel';
export type Fee = BookingBinding['quotes'][number]['fees'][number];
export type AppliedFx = { componentId: string; rate: FxProvenance };

export function commercialSnapshot({ match, parserConfidence, ...snapshot }: Itinerary): CommercialSnapshot {
  void match;
  void parserConfidence;
  return snapshot;
}

export function itineraryBinding(candidate: Itinerary, request: ItineraryRequest): VerifiedItinerary | undefined {
  if (!candidate.versionId?.trim() || request.verification?.profile.id !== request.profileId) return;
  const binding = request.verification.itinerary(candidate.versionId);
  if (!binding?.provenance.trim() || !Array.isArray(binding.priceReasonConstraints) || !isDeepStrictEqual(binding.snapshot, commercialSnapshot(candidate))) return;
  const match = OfferMatchSchema.safeParse(candidate.match);
  if (!match.success || match.data.versionId !== candidate.versionId || match.data.profileId !== request.profileId
    || !isDeepStrictEqual(binding.match, candidate.match)) return;
  const versions = binding.bindings.map(({ versionId }) => versionId);
  if (candidate.kind === 'package') {
    if (versions.length !== 1 || versions[0] !== candidate.versionId || versions[0] !== candidate.booking.versionId) return;
  } else if (versions.length !== 2 || new Set([candidate.versionId, ...versions]).size !== 3
    || versions[0] !== candidate.flightBooking.versionId || versions[1] !== candidate.lodgingBooking.versionId) return;
  return binding;
}

interface BookingCost {
  amount?: Money;
  partial?: Money;
  issue?: string;
  fees?: Fee[];
  fx?: AppliedFx[];
}

export function bookingCost(
  kind: BookingKind, booking: Booking, option: Itinerary, request: ItineraryRequest, binding?: BookingBinding,
): BookingCost {
  const { price, party, fare } = booking;
  if (price.kind === 'unknown') return { issue: price.reason };
  if (price.kind === 'partial') return { partial: MoneySchema.safeParse(price.amount).data, issue: price.reason };
  const estimate = price.kind === 'estimate' ? FamilyEstimateSchema.safeParse(price.estimate).data : undefined;
  if (price.kind === 'estimate' && !estimate) return { issue: 'Invalid family estimate' };
  if (estimate?.status === 'unknown') return { issue: estimate.explanation };
  const amount = estimate?.total ?? (price.kind === 'all-in' ? MoneySchema.safeParse(price.amount).data : undefined);
  const fx = estimate?.components.flatMap((component) => component.fx ? [{
    componentId: JSON.stringify(['estimate', booking.id, component.allocationId, component.quoteIndex, component.supplementId]),
    rate: component.fx,
  }] : []);
  const unresolved = (issue: string): BookingCost => ({ partial: amount, issue, fx });
  if (estimate?.status === 'lower-bound') return unresolved(estimate.explanation);
  if (!binding?.quotes.length || !party || !amount) return unresolved('Missing verified committed quote or booking scope');
  if (fx?.some(({ rate }) => !validRateAt(rate, request.asOf))) return unresolved('Estimate uses invalid or future FX');

  const { flight, lodging } = option;
  const nights = (Date.parse(request.checkOutDate) - Date.parse(request.checkInDate)) / 86_400_000;
  const sourceTerms = {
    tripType: kind,
    destinationId: flight.destinationMetro,
    boardAndExtrasId: binding.boardAndExtrasId,
    transferIncluded: binding.includedTransfers === undefined ? undefined : binding.includedTransfers === 'round-trip',
    ...(kind !== 'hotel' && {
      originId: flight.originMetro, originAirport: flight.originAirport, destinationAirport: flight.destinationAirport,
      departureDate: flight.departureDate, returnDate: flight.returnDate, itineraryId: flight.itineraryId,
      flightStops: flight.stops,
      checkedBags: binding.includedBags && Math.min(binding.includedBags.outbound, binding.includedBags.returning),
    }),
    ...(kind !== 'flight' && { checkInDate: lodging.checkInDate, checkOutDate: lodging.checkOutDate,
      propertyId: lodging.propertyId, roomId: lodging.roomId, mealPlanId: lodging.mealPlanId,
      occupancyId: binding.occupancyId, nights }),
  };
  if (!binding.baseCoverage?.provenance.trim()) return unresolved('Committed base charge coverage is missing');
  const sources = binding.quotes.map(({ source }) => source);
  const direction = kind === 'hotel' ? 'not-applicable' : 'round-trip';
  const seen = new Set<string>();
  for (const [index, { source, normalization, commercialEvidence }] of binding.quotes.entries()) {
    if (!AttributedCandidateSchema.safeParse(source).success) return unresolved('Invalid committed source attribution');
    const { terms, quoteEvidence } = source.candidate;
    const { quote } = terms;
    const ref = JSON.stringify(source.ref);
    if (seen.has(ref)) return unresolved('Duplicate committed quote');
    seen.add(ref);
    if (!quote || quote.flightDirection !== direction || quoteEvidence?.flightDirection?.state === 'uncertain'
      || Object.entries(sourceTerms).some(([key, value]) => {
        const captured = terms[key as keyof typeof sourceTerms];
        return captured !== undefined && (captured !== value
          || source.candidate.evidence[key as keyof typeof sourceTerms]?.state === 'uncertain');
      })) return unresolved('Source contradicts the verified booking terms or direction is uncertain');
    if (!normalization?.trim() && (quoteEvidence?.flightDirection?.state !== 'observed'
      || Object.entries(sourceTerms).some(([key, value]) => value !== undefined
        && (terms[key as keyof typeof sourceTerms] === undefined
          || source.candidate.evidence[key as keyof typeof sourceTerms]?.state !== 'observed')))) {
      return unresolved('Missing observed source terms or attributed C normalization');
    }
    const supports = (key: string, value: unknown, state?: string) => {
      const attested = commercialEvidence?.[key];
      return state === 'observed' || (state !== 'uncertain' && Boolean(attested?.provenance.trim())
        && isDeepStrictEqual(attested?.value, value));
    };
    if (quoteEvidence?.original.state !== 'observed' || quote.feeCoverage !== 'complete'
      || quoteEvidence.feeCoverage?.state !== 'observed'
      || !supports('basis', quote.basis, quoteEvidence.basis?.state)
      || (quote.quotedParty && !supports('quotedParty', quote.quotedParty, quoteEvidence.quotedParty?.state))
      || !supports('period', quote.period, quoteEvidence.period?.state)
      || !supports('eligibility', quote.eligibility, quoteEvidence.eligibility?.state)) {
      return unresolved('Quote amount, party basis, period, eligibility or fee coverage lacks verified commercial evidence');
    }
    for (const fee of quote.supplements) {
      const evidence = quoteEvidence.supplements?.find(({ id }) => id === fee.id);
      const key = (field: string) => JSON.stringify(['supplement', fee.id, field]);
      const charged = estimate?.components.some(({ quoteIndex, supplementId }) => quoteIndex === index && supplementId === fee.id);
      if (fee.status === 'unknown' || !supports(key('status'), fee.status, evidence?.status?.state)
        || (charged && evidence?.amount.state !== 'observed')
        || ((charged || fee.status === 'included') && (
          (fee.basis.kind !== 'unknown' && !supports(key('basis'), fee.basis, evidence?.basis?.state))
          || (fee.period !== 'unknown' && !supports(key('period'), fee.period, evidence?.period?.state))))) {
        return unresolved('Supplement charging status or billed basis, period or amount lacks verified commercial evidence');
      }
    }
    if (fare.kind === 'unknown' || quote.eligibility.kind === 'unknown'
      || (quote.eligibility.kind === 'conditional' && (fare.kind !== 'conditional'
        || fare.eligibility !== 'eligible' || fare.conditionId !== quote.eligibility.conditionId))) {
      return unresolved('Quote fare eligibility is unresolved or contradictory');
    }
  }

  if (estimate) {
    if (!isDeepStrictEqual(estimate.inputs, sources)) return unresolved('Estimate inputs do not match the exact committed quotes');
    const allocations = new Map(estimate.allocations.map((allocation) => [allocation.id, allocation]));
    const rooms: string[] = [];
    let adults = 0;
    let children = 0;
    for (const [index, { allocation }] of binding.quotes.entries()) {
      const base = estimate.components.find((component) => component.quoteIndex === index && component.supplementId === undefined);
      const covered = allocation && allocations.get(allocation.id);
      if (!covered || !allocation || !base || base.allocationId !== allocation.id
        || allocation.roomOccupancies.length !== covered.rooms
        || (covered.nights !== undefined && (kind === 'flight' || covered.nights !== nights))) {
        return unresolved('Estimate allocation does not match the verified occupancy or stay');
      }
      allocations.delete(allocation.id);
      rooms.push(...allocation.roomOccupancies);
      adults += covered.adults;
      children += covered.children;
    }
    if (allocations.size || !isDeepStrictEqual(rooms.sort(), [...party.roomOccupancies].sort())
      || adults !== party.adults || children !== party.children) {
      return unresolved('Estimate allocations do not cover the verified booking party and rooms');
    }
  } else {
    const quote = sources[0]?.candidate.terms.quote;
    const partyBasis = quote?.basis.kind === 'specified-party' ? quote.basis
      : quote?.basis.kind === 'group' ? quote.quotedParty : undefined;
    if (price.kind !== 'all-in' || !price.evidence.trim() || sources.length !== 1 || !quote
      || quote.certainty !== 'observed' || quote.feeCoverage !== 'complete' || quote.period !== 'stay'
      || partyBasis?.adults !== party.adults || partyBasis.children !== party.children
      || !sameOriginalAmount(quote.original, { kind: 'exact', amount })
      || quote.supplements.some(({ status }) => status === 'required' || status === 'unknown')) {
      return unresolved('Direct amount lacks an exact observed all-in quote for this party and scope');
    }
  }

  const fees: Fee[] = [];
  for (const [index, { source, fees: identities }] of binding.quotes.entries()) {
    const supplements = source.candidate.terms.quote!.supplements;
    const covered = supplements.filter(({ id, status }) => status === 'included'
      || estimate?.components.some(({ quoteIndex, supplementId }) => quoteIndex === index && supplementId === id));
    // This package accepts single allocation per committed input. Split-charge reconciliation belongs to C.
    if (covered.length !== identities.length || covered.some(({ id }) =>
      identities.filter(({ supplementId }) => supplementId === id).length !== 1)) {
      return unresolved('Priced or included supplements lack reconciled economic identities and fee scopes');
    }
    fees.push(...identities);
  }
  return { amount, fees, fx };
}
