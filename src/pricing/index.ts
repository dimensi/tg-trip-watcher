import { z } from 'zod';
import {
  AttributedCandidateSchema, FamilyEstimateSchema, FxProvenanceSchema, MoneySchema,
  SearchProfileSchema, candidateOfferKey, sameOriginalAmount, sourceRevisionKey,
  type AttributedCandidate, type EvidenceLocator, type FamilyEstimate, type FxProvenance, type Money, type PriceQuote, type SearchProfile,
} from '../domain';
import { date, id } from '../domain/common';
import { PricingAllocationSchema, PricingTripSchema, lodgingNights, verifyOccupancy,
  type PricingAllocation, type PricingTrip } from './occupancy';
import { PricingSum } from './money';
import { ReviewedQuoteSchema, applyReviewedQuote } from '../domain/reviewedQuote';

export { ageIntervalAt, PricingAllocationSchema, PricingTripSchema } from './occupancy';
export type { AgeInterval, PricingAllocation, PricingCheckpoint, PricingTrip } from './occupancy';

export const FamilyPricingOperandSchema = z.strictObject({
  inputs: z.array(AttributedCandidateSchema).min(1),
  quoteReview: ReviewedQuoteSchema.optional(),
  profile: SearchProfileSchema,
  trip: PricingTripSchema,
  allocations: z.array(PricingAllocationSchema).min(1),
  jointAvailabilityEvidenceId: id,
  currency: MoneySchema.shape.currency,
  rateDate: date,
});
export type FamilyPricingOperand = z.infer<typeof FamilyPricingOperandSchema>;

export interface PricingPolicy {
  /** Synchronous lookup in an injected snapshot of E's accepted rates. */
  rateFor?: (request: { baseCurrency: string; quoteCurrency: string; asOf: string }) => FxProvenance | undefined;
  verifyCondition?: (request: { conditionId: string; source: AttributedCandidate; profile: SearchProfile;
    trip: PricingTrip; allocation: PricingAllocation }) => boolean;
}

type Priced = Exclude<FamilyEstimate, { status: 'unknown' }>;
type Allocation = Priced['allocations'][number];
type Component = Priced['components'][number];
type Fee = PriceQuote['supplements'][number];
type Charge = Pick<PriceQuote, 'basis' | 'period'>;
type Line = { component: Component; money: Money; isExact: boolean; optional: boolean };
type ChargeUse = Charge & {
  keys: string[];
  plan: PricingAllocation;
  fee?: Fee;
  amount: PriceQuote['original'];
  repeatabilityId?: string;
  billingScopeId?: string;
  tariffObserved?: boolean;
  state: 'charge' | 'inactive' | 'unresolved';
};
const unknown = (explanation: string): FamilyEstimate => ({ status: 'unknown', explanation });

export function getExactFamilyTotal(estimate: FamilyEstimate): Money | undefined {
  return estimate.status === 'confirmed' || estimate.status === 'calculated' ? estimate.total : undefined;
}

function matchesTrip(source: AttributedCandidate, trip: PricingTrip, plan: PricingAllocation): boolean {
  const terms = source.candidate.terms;
  const pairs = [
    [terms.tripType, trip.tripType], [terms.originId, trip.originId], [terms.destinationId, trip.destinationId],
    [terms.departureDate, trip.flight?.departureDate], [terms.returnDate, trip.flight?.returnDate],
    [terms.itineraryId, trip.flight?.itineraryId], [terms.originAirport, trip.flight?.originAirport],
    [terms.destinationAirport, trip.flight?.destinationAirport], [terms.checkInDate, trip.lodging?.checkInDate],
    [terms.checkOutDate, trip.lodging?.checkOutDate], [terms.nights, trip.lodging && lodgingNights(trip.lodging)],
  ];
  return pairs.every(([original, normalized]) => original === undefined || original === normalized)
    && (trip.lodging !== undefined || (terms.propertyId === undefined && terms.roomId === undefined
      && terms.occupancyId === undefined && terms.mealPlanId === undefined))
    && plan.rooms.every((room) =>
      (['propertyId', 'roomId', 'occupancyId', 'mealPlanId'] as const).every((field) =>
        terms[field] === undefined || terms[field] === room[field]))
    && terms.quote?.flightDirection === (trip.flight?.direction ?? 'not-applicable');
}

function compatibleMaterialTerms(input: FamilyPricingOperand): boolean {
  const { trip } = input;
  const common = [
    ['flightStops', trip.flight?.stops], ['checkedBags', trip.flight?.checkedBags],
    ['hotelStars', trip.lodging?.hotelStars], ['transferIncluded', trip.transferIncluded],
    ['boardAndExtrasId', trip.boardAndExtrasId],
  ] as const;
  return common.every(([field, normalized]) => {
    const known = [normalized, ...input.inputs.map(({ candidate }) => candidate.terms[field])]
      .filter((value) => value !== undefined);
    return new Set(known).size <= 1;
  }) && input.inputs.every(({ candidate: { terms } }) =>
    (trip.flight || (terms.flightStops === undefined && terms.checkedBags === undefined))
    && (trip.lodging || terms.hotelStars === undefined));
}

function locatorKey(locator: EvidenceLocator): string {
  return JSON.stringify(['locator', sourceRevisionKey(locator.revision), locator.kind, locator.field,
    ...(locator.kind === 'text' ? [locator.span.start, locator.span.end] : [])]);
}

function unitsOf({ basis, period }: Charge, a: Allocation, repeatable: boolean, partyVerified: boolean): number {
  const size = a.adults + a.children;
  const units = {
    adult: a.adults, child: a.children, person: 0, room: a.rooms, pair: size % 2 ? 0 : size / 2,
    group: Number(partyVerified), unknown: 0,
    'specified-party': Number(basis.kind === 'specified-party' && basis.adults === a.adults && basis.children === a.children),
  }[basis.kind];
  if (units > 1 && (basis.kind === 'room' || basis.kind === 'pair') && !repeatable) return 0;
  return units * (period === 'night' ? a.nights ?? 0 : Number(period === 'stay'));
}

function duplicate(keys: readonly string[]): boolean {
  return new Set(keys).size !== keys.length;
}

function chargeUses(input: FamilyPricingOperand): ChargeUse[] | undefined {
  const uses: ChargeUse[] = [];
  for (const plan of input.allocations) {
    const source = input.inputs[plan.quoteIndex];
    const quote = source?.candidate.terms.quote;
    const evidence = source?.candidate.quoteEvidence;
    if (!quote || !evidence) return;
    const offer = candidateOfferKey(source);
    const reference = [sourceRevisionKey(source.ref.revision), source.ref.parserVersion, source.ref.candidateIndex];
    uses.push({
      plan, basis: quote.basis, period: quote.period, amount: quote.original,
      repeatabilityId: plan.baseRepeatabilityEvidenceId,
      state: evidence.original.state === 'observed' ? 'charge' : 'unresolved',
      keys: [
        JSON.stringify(['billing', plan.quoteScopeId]), JSON.stringify(['offer', offer]),
        JSON.stringify(['reference', reference]), ...evidence.original.locators.map(locatorKey),
      ],
    });
    const selections = new Map(plan.supplements.map((selection) => [selection.id, selection]));
    const fees = new Map(quote.supplements.map((fee) => [fee.id, fee]));
    const scopes = new Map(plan.supplementScopes?.map((scope) => [scope.id, scope.billingScopeId]));
    if (scopes.size !== (plan.supplementScopes?.length ?? 0) || [...scopes].some(([id, scope]) => {
      const declared = selections.get(id)?.billingScopeId;
      return !fees.has(id) || (declared !== undefined && declared !== scope);
    })) return;
    const evidenceByFee = new Map(evidence.supplements?.map((entry) => [entry.id, entry]));
    if (selections.size !== plan.supplements.length || plan.supplements.some(({ id, selection }) => {
      const fee = fees.get(id);
      return !fee || fee.status === 'included' || (fee.status === 'required' && selection === 'decline');
    })) return;

    for (const fee of quote.supplements) {
      const selection = selections.get(fee.id);
      const observed = evidenceByFee.get(fee.id);
      const statusKnown = observed?.status?.state === 'observed';
      const tariffObserved = statusKnown && observed.amount.state === 'observed'
        && observed.basis?.state === 'observed' && observed.period?.state === 'observed';
      const billingScopeId = scopes.get(fee.id) ?? selection?.billingScopeId;
      const inactive = statusKnown && (fee.status === 'included'
        || (fee.status === 'optional' && selection?.selection === 'decline'));
      const charged = tariffObserved && (fee.status === 'required' || fee.status === 'optional')
        && selection?.selection === 'apply';
      uses.push({
        plan, fee, basis: fee.basis, period: fee.period, amount: fee.amount,
        repeatabilityId: selection?.repeatabilityEvidenceId, billingScopeId, tariffObserved,
        state: inactive ? 'inactive' : charged ? 'charge' : 'unresolved',
        keys: [
          JSON.stringify(['offer-fee', offer, fee.id]), JSON.stringify(['reference-fee', reference, fee.id]),
          JSON.stringify(['scope-fee', plan.quoteScopeId, fee.id]),
          ...observed?.amount.locators.map(locatorKey) ?? [],
          ...(billingScopeId ? [JSON.stringify(['billing', billingScopeId])] : []),
        ],
      });
    }
  }
  return uses;
}

function connectedCharges(uses: readonly ChargeUse[]): ChargeUse[][] {
  const byKey = new Map<string, ChargeUse[]>();
  for (const use of uses) {
    for (const key of use.keys) {
      const members = byKey.get(key) ?? [];
      members.push(use);
      byKey.set(key, members);
    }
  }
  const groups: ChargeUse[][] = [];
  const remaining = new Set(uses);
  for (const first of uses) {
    if (!remaining.delete(first)) continue;
    const group = [first];
    for (const use of group) {
      for (const key of use.keys) {
        for (const member of byKey.get(key) ?? []) {
          if (remaining.delete(member)) group.push(member);
        }
        byKey.delete(key);
      }
    }
    groups.push(group);
  }
  return groups;
}

function sameTariff(first: ChargeUse, second: ChargeUse): boolean {
  return second.fee?.status === first.fee?.status && second.period === first.period
    && second.basis.kind === first.basis.kind
    && (second.basis.kind !== 'specified-party' || (first.basis.kind === 'specified-party'
      && second.basis.adults === first.basis.adults && second.basis.children === first.basis.children))
    && sameOriginalAmount(second.amount, first.amount);
}

function verifiedRepeat(group: readonly ChargeUse[]): boolean {
  const [first] = group;
  const scopes = group.flatMap(({ billingScopeId }) => billingScopeId ? [billingScopeId] : []);
  const mixedDisposition = group.some(({ state }) => state !== 'charge');
  return Boolean(first.repeatabilityId) && !duplicate(group.map(({ plan }) => plan.bookingUnitId))
    && !duplicate(scopes) && (!mixedDisposition || scopes.length === group.length)
    && group.every((use) => (use.state === 'charge' || (use.state === 'inactive'
      && use.fee?.status === 'optional' && use.tariffObserved)) && use.repeatabilityId === first.repeatabilityId
      && sameTariff(first, use));
}

function makeLine(
  input: FamilyPricingOperand, policy: PricingPolicy, a: Allocation, plan: PricingAllocation,
  quote: PriceQuote, use: ChargeUse,
): Line | undefined {
  const { fee, amount: original } = use;
  const quantity = unitsOf(use, a, Boolean(use.repeatabilityId), Boolean(fee || quote.quotedParty));
  if (original.kind === 'unknown' || !Number.isSafeInteger(quantity) || quantity <= 0) return;
  const money = original.kind === 'exact' ? original.amount : original.minimum;
  const component: Component = {
    allocationId: a.id, quoteIndex: plan.quoteIndex, quantity, applicability: 'verified', currency: money.currency,
  };
  if (fee) component.supplementId = fee.id;
  if (money.currency !== input.currency) {
    const fx = FxProvenanceSchema.safeParse(policy.rateFor?.({
      baseCurrency: money.currency, quoteCurrency: input.currency, asOf: input.rateDate,
    }));
    if (!fx.success || fx.data.baseCurrency !== money.currency || fx.data.quoteCurrency !== input.currency
      || fx.data.effectiveDate > input.rateDate) return;
    component.fx = { ...fx.data };
  }
  return { component, money, isExact: original.kind === 'exact', optional: fee?.status === 'optional' };
}

function priceAllocation(input: FamilyPricingOperand, plan: PricingAllocation, policy: PricingPolicy):
  { allocation: Allocation; quote: PriceQuote; covered: boolean } | undefined {
  const source = input.inputs[plan.quoteIndex];
  const { quoteEvidence, terms: { quote } } = source.candidate;
  if (!quote || quoteEvidence?.original.state !== 'observed' || quoteEvidence.basis?.state !== 'observed'
    || quoteEvidence.period?.state !== 'observed' || quoteEvidence.flightDirection?.state !== 'observed'
    || quoteEvidence.eligibility?.state !== 'observed' || quote.eligibility.kind === 'unknown'
    || (quote.quotedParty && quoteEvidence.quotedParty?.state !== 'observed')
    || !matchesTrip(source, input.trip, plan)) return;

  const party = new Set(plan.travelerIds);
  const adults = input.profile.travelers.filter(({ id, role }) => party.has(id) && role === 'adult').length;
  const children = party.size - adults;
  const allocation: Allocation = { id: plan.id, adults, children, rooms: plan.rooms.length };
  if (input.trip.lodging) {
    allocation.nights = lodgingNights(input.trip.lodging);
    if (input.quoteReview) allocation.roomParties = plan.rooms.map(({ profileRoomId }) => {
      const room = input.profile.rooms.find(({ id }) => id === profileRoomId)!;
      const adults = input.profile.travelers.filter(({ role, id }) => role === 'adult' && room.travelerIds.includes(id)).length;
      return { adults, children: room.travelerIds.length - adults };
    });
  }
  if (quote.quotedParty && (quote.quotedParty.adults !== adults || quote.quotedParty.children !== children)) return;
  if (quote.eligibility.kind === 'conditional') {
    const { conditionId } = quote.eligibility;
    const request = structuredClone({ conditionId, source, profile: input.profile, trip: input.trip, allocation: plan });
    if (policy.verifyCondition?.(request) !== true) return;
    allocation.verifiedConditionId = conditionId;
  }

  const covered = quote.feeCoverage === 'complete' && quoteEvidence.feeCoverage?.state === 'observed'
    && !(quote.basis.kind === 'adult' && children > 0) && !(quote.basis.kind === 'child' && adults > 0);
  return { allocation, quote, covered };
}

export function estimateFamilyPrice(operand: FamilyPricingOperand, policy: PricingPolicy = {}): FamilyEstimate {
  const parsed = FamilyPricingOperandSchema.safeParse(operand);
  if (!parsed.success) return unknown('Invalid profile, trip facts, quote inputs or pricing evidence.');
  const { inputs: originals, quoteReview } = parsed.data;
  const reviewed = quoteReview && originals.length === 1 ? applyReviewedQuote(originals[0], quoteReview) : undefined;
  if (quoteReview && !reviewed) return unknown('The reviewed quote conflicts with committed evidence.');
  const input = reviewed ? { ...parsed.data, inputs: [reviewed] } : parsed.data;
  const { profile, trip, allocations, inputs } = input;
  if ((profile.hard.tripTypes && !profile.hard.tripTypes.includes(trip.tripType))
    || duplicate(allocations.map(({ id }) => id)) || duplicate(allocations.map(({ bookingUnitId }) => bookingUnitId))
    || new Set(allocations.flatMap(({ rooms }) => rooms.map(({ propertyId }) => propertyId))).size > 1
    || new Set(allocations.map(({ quoteIndex }) => quoteIndex)).size !== inputs.length
    || !compatibleMaterialTerms(input) || !verifyOccupancy(profile, trip, allocations)) {
    return unknown('The allocations do not establish one compatible, available booking for the full party.');
  }

  try {
    const uses = chargeUses(input);
    if (!uses) return unknown('The quote or declared fee selections are inconsistent.');
    const groups = connectedCharges(uses);
    const priced = allocations.map((plan) => priceAllocation(input, plan, policy));
    if (priced.some((part) => part === undefined)) return unknown('An applicable base price could not be established for every allocation.');
    const supported = priced.filter((part) => part !== undefined);
    const byAllocation = new Map(supported.map((part) => [part.allocation.id, part]));
    let exact = supported.every(({ covered }) => covered);
    const quotedLines: Line[] = [];
    for (const group of groups) {
      const bases = group.filter(({ fee }) => !fee);
      if (bases.length > 0 && bases.length !== group.length) {
        return unknown('A base price and a fee share unresolved charge identity.');
      }
      if (bases.length > 1 && !verifiedRepeat(group)) {
        return unknown('The allocation bases share unresolved price evidence.');
      }
      const fees = bases.length === 0 ? group : [];
      const observedTariffs = fees.filter(({ tariffObserved }) => tariffObserved);
      const noCharge = fees.every(({ state, fee }) => state === 'inactive' && fee?.status === fees[0]?.fee?.status)
        && observedTariffs.every((use) => sameTariff(observedTariffs[0], use));
      const resolved = noCharge || (fees.length === 1 ? fees[0].state === 'charge' : verifiedRepeat(fees));
      if (!resolved) exact = false;
      const billable = resolved ? fees.filter(({ state }) => state === 'charge') : [];

      const convert = (use: ChargeUse) => {
        if (use.state !== 'charge') return;
        const part = byAllocation.get(use.plan.id);
        return part && makeLine(input, policy, part.allocation, use.plan, part.quote, use);
      };
      const baseLines = bases.map(convert).filter((line) => line !== undefined);
      if (baseLines.length !== bases.length) return unknown('An applicable base price could not be established for every allocation.');
      const feeLines = billable.map(convert).filter((line) => line !== undefined);
      if (feeLines.length !== billable.length) exact = false;
      quotedLines.push(...baseLines);
      if (feeLines.length === billable.length) quotedLines.push(...feeLines);
    }
    exact = exact && quotedLines.every(({ isExact }) => isExact);
    const lines = quotedLines.filter(({ optional }) => exact || !optional);
    const sum = new PricingSum();
    for (const { component, money } of lines) sum.add(money.amount, component.quantity, component.fx);
    const amount = sum.amount();
    if (amount === undefined) return unknown('The total cannot be represented as an exact decimal under the supplied rates.');
    if (!exact && amount === '0') return unknown('The zero-priced components do not establish the full party price.');

    const base = lines[0].component;
    const quote = inputs[base.quoteIndex].candidate.terms.quote;
    const direct = lines.length === 1 && base.quantity === 1 && !base.fx && quote?.period === 'stay'
      && (quote.basis.kind === 'specified-party' || (quote.basis.kind === 'group' && quote.quotedParty));
    const result: Priced = {
      status: exact ? (direct ? 'confirmed' : 'calculated') : 'lower-bound',
      explanation: exact ? 'Applicable observed prices and fees cover the full party.'
        : 'Supported minimum only. One or more prices or charges remain unresolved.',
      total: { amount, currency: input.currency },
      inputs: originals, ...(quoteReview && { quoteReview }),
      allocations: supported.map(({ allocation }) => allocation),
      components: lines.map(({ component }) => component),
    };
    return FamilyEstimateSchema.safeParse(result).success ? result : unknown('The price does not satisfy the family estimate contract.');
  } catch {
    return unknown('The supplied pricing policy or arithmetic could not establish a total.');
  }
}
