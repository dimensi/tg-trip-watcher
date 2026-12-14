import { DealScoreSchema, MoneySchema, ResolvedCanonicalIdSchema } from '../../domain';
import { bookingCost, commercialSnapshot, itineraryBinding, type AppliedFx } from './binding';
import { checkGeometry, positioningEndpoints } from './geometry';
import { date, instant } from '../../domain/common';
import { compareAmounts, type CostComponent, totalComponents, validRateAt } from './money';
import type { Booking, EconomicCoverage, ExtraCost, Itinerary, ItineraryPricing, ItineraryRequest, Party } from './types';

type Status = 'eligible' | 'needs-evidence' | 'ineligible';
type DimensionValue = string | number | boolean;
export interface Dimension {
  name: string;
  value?: DimensionValue;
  route: boolean;
}

export interface ItineraryIssue {
  field: string;
  status: Exclude<Status, 'eligible'>;
  reason: string;
}

const identifier = (id: string | undefined) =>
  ResolvedCanonicalIdSchema.safeParse({ kind: 'resolved', id }).success ? id : undefined;
const airport = (id: string | undefined) => id && /^[A-Z]{3}$/.test(id) ? id : undefined;
const calendar = (value: string | undefined) => date.safeParse(value).success ? value : undefined;
const count = (value: number | undefined) => Number.isSafeInteger(value) && value! >= 0 ? value : undefined;

const extraScope = 'extra:';
// Both return-leg spellings identify the same coverage in existing C records.
const canonicalScope = (scope: string) => scope === 'baggage:return' ? 'baggage:returning' : scope;
const isMonetaryScope = (scope: string) => /^(fee|tax):/.test(scope);
const hasKnownScope = (scope: string) => scope.startsWith(extraScope) || isMonetaryScope(scope)
  || /^(baggage:(outbound|returning)|transfer:(arrival|departure)|positioning:(origin|destination))$/.test(scope);

function partyKey(party?: Party): string | undefined {
  if (!party || count(party.adults) === undefined || count(party.children) === undefined) return;
  const people = party.adults + party.children;
  if (!Number.isSafeInteger(people) || people === 0 || party.roomOccupancies.length > people
    || party.roomOccupancies.some((room) => !identifier(room))) return;
  return JSON.stringify([party.adults, party.children, [...party.roomOccupancies].sort()]);
}

export function evaluateItinerary(candidate: Itinerary, request: ItineraryRequest, pricing?: ItineraryPricing) {
  const { flight, lodging, baggage, transfers } = candidate;
  const requestParty = partyKey(request.party);
  const requestDates = [request.departureDate, request.returnDate, request.checkInDate, request.checkOutDate];
  if (!requestParty || !request.party.roomOccupancies.length || !identifier(request.profileId)
    || !identifier(request.originMetro) || !identifier(request.destinationMetro)
    || requestDates.some((value) => !calendar(value)) || request.departureDate > request.returnDate
    || request.checkInDate >= request.checkOutDate || count(request.checkedBags) === undefined
    || !instant.safeParse(request.asOf).success) throw new TypeError('Invalid itinerary request');
  const bookings: [kind: 'package' | 'flight' | 'hotel', booking: Booking][] = candidate.kind === 'package'
    ? [['package', candidate.booking]] : [['flight', candidate.flightBooking], ['hotel', candidate.lodgingBooking]];
  const binding = itineraryBinding(candidate, request);
  const match = binding?.match;
  const internalFx: AppliedFx[] = [];
  const committedScopes = new Map<string, string>();
  const includedScopeClaims = new Set<string>();
  let knownOtherServices = Boolean(binding);
  const otherServices = new Set<string>();
  const scopedIds = new Set<string>();
  const issues: ItineraryIssue[] = [];
  const dimensions: Dimension[] = [];
  const known: CostComponent[] = [];
  const partial: CostComponent[] = [];
  const priceIssues: string[] = [];
  const charged = new Set<string>();
  const fail = (field: string, reason: string) => issues.push({ field, reason, status: 'ineligible' });
  const unknown = (field: string, reason: string) => issues.push({ field, reason, status: 'needs-evidence' });
  const term = (name: string, value?: DimensionValue, expected?: DimensionValue, route = false) => {
    dimensions.push({ name, value, route });
    if (value === undefined) unknown(name, `${name} is unknown`);
    else if (expected !== undefined && value !== expected) fail(name, `${name} differs from the request`);
  };

  if (!match) unknown('match', 'Missing verified full-itinerary match, committed version or commercial scope');
  checkGeometry(candidate, request, binding?.chronology, fail, unknown);
  term('outboundArrivalDate', calendar(flight.outboundArrivalDate));
  term('returnArrivalDate', calendar(flight.returnArrivalDate));
  term('departureDate', calendar(flight.departureDate), request.departureDate);
  term('returnDate', calendar(flight.returnDate), request.returnDate);
  term('checkInDate', calendar(lodging.checkInDate), request.checkInDate);
  term('checkOutDate', calendar(lodging.checkOutDate), request.checkOutDate);
  term('originMetro', identifier(flight.originMetro), request.originMetro);
  term('destinationMetro', identifier(flight.destinationMetro), request.destinationMetro);
  term('direction', flight.direction, 'round-trip');
  term('originAirport', airport(flight.originAirport), undefined, true);
  term('destinationAirport', airport(flight.destinationAirport), undefined, true);
  term('returnOriginAirport', airport(flight.returnOriginAirport), undefined, true);
  term('returnDestinationAirport', airport(flight.returnDestinationAirport), undefined, true);
  term('itineraryId', identifier(flight.itineraryId), undefined, true);
  term('stops', count(flight.stops), undefined, true);
  term('propertyId', identifier(lodging.propertyId));
  term('roomId', identifier(lodging.roomId));
  term('mealPlanId', identifier(lodging.mealPlanId));
  term('conditionsId', identifier(candidate.conditionsId));

  const fareConditions = new Set<string>();
  const bookingIds = new Set<string>();
  let knownFares = true;
  const bookedParties = new Set<string>();
  let knownParties = true;
  for (const [index, [kind, booking]] of bookings.entries()) {
    if (!booking.id.trim() || bookingIds.has(booking.id)) throw new TypeError('Booking IDs must be nonempty and unique within an itinerary');
    bookingIds.add(booking.id);
    const bookedParty = partyKey(booking.party);
    if (!bookedParty) {
      knownParties = false;
      unknown(kind + '.party', 'Booking party or room applicability is unknown');
    } else {
      const party = booking.party!;
      if (kind === 'flight') {
        if (party.adults !== request.party.adults || party.children !== request.party.children) {
          bookedParties.add(JSON.stringify([party.adults, party.children]));
          fail(kind + '.party', 'Flight party differs from the request');
        }
      } else {
        bookedParties.add(bookedParty);
        if (bookedParty !== requestParty) fail(kind + '.party', 'Booking party or room allocation differs from the request');
      }
    }

    const { fare, availability } = booking;
    if (fare.kind === 'unknown' || (fare.kind === 'conditional'
      && (!identifier(fare.conditionId) || fare.eligibility === 'unknown'))) {
      knownFares = false;
      unknown(kind + '.fare', 'Fare eligibility is unknown');
    } else if (fare.kind === 'conditional') {
      fareConditions.add(fare.conditionId);
      if (fare.eligibility === 'ineligible') fail(kind + '.fare', 'Traveler does not qualify for the fare');
    }

    const asOf = Date.parse(request.asOf);
    if (availability.status === 'unknown' || !instant.safeParse(availability.observedAt).success
      || Date.parse(availability.observedAt) > asOf
      || (availability.expiresAt !== undefined && !instant.safeParse(availability.expiresAt).success)) {
      unknown(kind + '.availability', 'No valid availability observation as of the comparison time');
    } else if (availability.expiresAt !== undefined && Date.parse(availability.expiresAt) <= asOf) {
      unknown(kind + '.availability', 'Availability observation or quote expired');
    } else if (availability.status === 'unavailable') {
      fail(kind + '.availability', 'Booking was observed unavailable');
    }

    const { amount, partial: bound, issue, fees, fx } = bookingCost(kind, booking, candidate, request, binding?.bindings[index]);
    internalFx.push(...(fx ?? []));
    const entry = binding?.bindings[index];
    const coverage: EconomicCoverage[] = [...(entry?.baseCoverage?.charges ?? []), ...(fees ?? [])]
      .map((charge) => ({ ...charge, scopes: charge.scopes.map(canonicalScope) }));
    for (const { economicId, scopes } of coverage) {
      if (scopes.some((scope) => !identifier(scope) || !hasKnownScope(scope))) {
        knownOtherServices = false;
      }
      if (!identifier(economicId) || !scopes.length || scopedIds.has(economicId)
        || new Set(scopes).size !== scopes.length
        || scopes.some((scope) => !identifier(scope) || committedScopes.has(scope))) {
        priceIssues.push(`${kind}: committed charges have duplicated or overlapping economic identities/scopes`);
      }
      scopedIds.add(economicId);
      for (const scope of scopes) {
        committedScopes.set(scope, booking.id);
        if (scope.startsWith(extraScope)) otherServices.add(scope.slice(extraScope.length));
      }
    }
    const includedScopes = [
      ...(['outbound', 'returning'] as const).filter((leg) => (entry?.includedBags?.[leg] ?? 0) > 0)
        .map((leg) => `baggage:${leg}`),
      ...(['arrival', 'departure'] as const).filter((leg) =>
        entry?.includedTransfers === 'round-trip' || entry?.includedTransfers === `${leg}-only`)
        .map((leg) => `transfer:${leg}`),
    ];
    for (const scope of includedScopes) includedScopeClaims.add(scope);
    if (includedScopes.some((scope) => !coverage.some(({ scopes }) => scopes.includes(scope)))) {
      priceIssues.push(`${kind}: verified included bags or transfers lack canonical charge coverage`);
    }
    if (issue !== undefined) priceIssues.push(`${kind}: ${issue}`);
    const amountId = JSON.stringify(['base', booking.id]);
    if (amount) known.push({ id: amountId, amount });
    if (bound) partial.push({ id: amountId, amount: bound });
  }
  dimensions.push({ name: 'bookingParties', value: knownParties ? JSON.stringify([...bookedParties].sort()) : undefined, route: false });
  term('fareConditions', knownFares ? JSON.stringify([...fareConditions].sort()) : undefined);

  const chargeContext = (cost: Extract<ExtraCost, { kind: 'separate' }>) =>
    JSON.stringify([cost.bookingId, cost.scopes.map(canonicalScope).sort()]);
  const addedScopes = new Map<string, string>();
  const chargeScopes = new Map<string, string>();
  const addExtra = (name: string, cost: ExtraCost, includedBy: (entry: NonNullable<typeof binding>['bindings'][number]) => boolean = () => true) => {
    if (cost.kind === 'unknown') {
      priceIssues.push(`${name}: ${cost.reason}`);
      return;
    }
    if (!cost.evidence.trim()) {
      priceIssues.push(`${name}: missing cost evidence`);
      return;
    }
    if (cost.kind === 'free') {
      if (committedScopes.has(name)) priceIssues.push(`${name}: free service overlaps a committed charge`);
      return;
    }
    const bookingIndex = bookings.findIndex(([, option]) => cost.bookingId === option.id);
    const chargeBinding = binding?.bindings[bookingIndex];
    if (cost.kind === 'in-base') {
      if (!chargeBinding || committedScopes.get(name) !== cost.bookingId || !includedBy(chargeBinding)) priceIssues.push(`${name}: coverage in base price is unverified`);
      return;
    }
    const charge = JSON.stringify(['extra', cost.chargeId]);
    const scopes = Array.isArray(cost.scopes) ? cost.scopes.map(canonicalScope) : [];
    if (!chargeBinding || !identifier(cost.chargeId) || !MoneySchema.safeParse(cost.amount).success
      || !scopes.includes(name) || new Set(scopes).size !== scopes.length
      || scopes.some((scope) => !identifier(scope))) {
      priceIssues.push(`${name}: invalid separate charge, scope or booking reference`);
    } else if (scopedIds.has(cost.chargeId) || scopes.some((scope) =>
      committedScopes.has(scope) || (addedScopes.has(scope) && addedScopes.get(scope) !== cost.chargeId))) {
      priceIssues.push(`${name}: separate charge overlaps a committed or selected fee`);
    } else if (charged.has(charge)) {
      const existing = known.find(({ id }) => id === charge)?.amount;
      if (existing?.currency !== cost.amount.currency || compareAmounts(existing, cost.amount) !== 0n
        || chargeScopes.get(charge) !== chargeContext(cost)) {
        priceIssues.push(`${name}: conflicting observations for a shared charge`);
      }
    } else {
      charged.add(charge);
      chargeScopes.set(charge, chargeContext(cost));
      for (const scope of scopes) addedScopes.set(scope, cost.chargeId);
      known.push({ id: charge, amount: cost.amount });
    }
  };

  const selectedScopes = new Set<string>();
  const includedServices = new Set<string>();
  const addService = (name: string, cost: ExtraCost, includedBy?: Parameters<typeof addExtra>[2]) => {
    selectedScopes.add(name);
    if (cost.kind === 'in-base' || cost.kind === 'free') includedServices.add(name);
    addExtra(name, cost, includedBy);
  };
  const reconcilesDedicatedScope = (
    scope: string, disclosed: boolean | undefined, cost: ExtraCost | undefined,
    applicable: NonNullable<Parameters<typeof addExtra>[2]>,
  ) => {
    const owner = committedScopes.get(scope);
    if (owner === undefined && cost?.kind !== 'in-base' && !includedScopeClaims.has(scope)) return true;
    if (disclosed && owner !== undefined && cost?.kind === 'in-base' && cost.bookingId === owner
      && binding?.bindings.some((entry, index) => bookings[index][1].id === owner && applicable(entry))) return true;
    unknown(scope, owner !== undefined && disclosed === false
      ? 'Declared service absence contradicts committed coverage'
      : 'Committed charge and applicable service coverage cannot be reconciled');
    return false;
  };
  for (const leg of ['outbound', 'returning'] as const) {
    const bag = baggage.kind === 'provided' ? baggage[leg] : undefined;
    const bags = bag ? count(bag.count) : baggage.kind === 'unavailable' ? 0 : undefined;
    const field = `baggage:${leg}`;
    const applicable: NonNullable<Parameters<typeof addExtra>[2]> = (entry) =>
      entry.includedBags?.[leg] === bags && bag !== undefined && partyKey(bag.party) === requestParty;
    const reconciled = reconcilesDedicatedScope(field, bags === undefined ? undefined : bags > 0,
      bags ? bag?.cost : undefined, applicable);
    if (reconciled) term(field, bags, undefined, true);
    else dimensions.push({ name: field, route: true });
    if (bags === undefined) priceIssues.push(`${field}: coverage is unresolved`);
    else if (bags < request.checkedBags) fail(field, 'Requested baggage is unavailable on this leg');
    if (bags === 0 && binding?.bindings.some((entry) => (entry.includedBags?.[leg] ?? 0) > 0)) {
      priceIssues.push(`${field}: declared absence conflicts with verified included baggage`);
    }
    if (bag) {
      if (partyKey(bag.party) !== requestParty) {
        priceIssues.push(`${field}: priced baggage party differs from the requested party`);
      } else if (bags) addService(field, bag.cost, applicable);
    }
  }

  const transfer = transfers.kind === 'provided' ? transfers.coverage
    : transfers.kind === 'unavailable' ? 'none' : undefined;
  if (transfer !== undefined && request.airportTransfers && transfer !== 'round-trip') {
    fail('airportTransfers', 'Requested airport transfers are unavailable in both directions');
  }
  let reconciledTransfers = true;
  for (const leg of ['arrival', 'departure'] as const) {
    const scope = `transfer:${leg}`;
    const disclosed = transfer === undefined ? undefined : transfer === 'round-trip' || transfer === `${leg}-only`;
    const cost = disclosed && transfers.kind === 'provided' ? transfers.cost : undefined;
    const applicable: NonNullable<Parameters<typeof addExtra>[2]> = (entry) =>
      entry.includedTransfers === 'round-trip' || entry.includedTransfers === `${leg}-only`;
    if (!reconcilesDedicatedScope(scope, disclosed, cost, applicable)) reconciledTransfers = false;
    if (cost) addService(scope, cost, applicable);
  }
  if (reconciledTransfers) term('airportTransfers', transfer, undefined, true);
  else dimensions.push({ name: 'airportTransfers', route: true });
  const extras = new Set<string>();
  for (const { serviceId, cost } of candidate.extras ?? []) {
    if (!identifier(serviceId) || extras.has(serviceId)) throw new TypeError('Extra service IDs must be resolved and unique');
    extras.add(serviceId);
    const priorIssues = priceIssues.length;
    addService(extraScope + serviceId, cost);
    if (priceIssues.length === priorIssues) otherServices.add(serviceId);
    else if (!otherServices.has(serviceId)) knownOtherServices = false;
  }
  for (const [gap, from, to] of positioningEndpoints(flight)) {
    const scope = `positioning:${gap}`;
    const legs = (candidate.positioning ?? []).filter((leg) => leg.gap === gap);
    const leg = legs[0];
    const hasGap = Boolean(airport(from) && airport(to) && from !== to);
    const noGap = Boolean(airport(from) && from === to);
    const matchesGap = hasGap && legs.length === 1 && leg?.fromAirport === from && leg?.toAirport === to;
    // C authenticates the exact leg in the sale snapshot, including its party and
    // timing relative to the flights and stay. A ledger scope alone cannot do so.
    const provenLeg = matchesGap && Boolean(binding);
    const reconciled = reconcilesDedicatedScope(scope, provenLeg ? true : noGap && !leg ? false : undefined,
      leg?.cost, () => provenLeg);
    const priorIssues = priceIssues.length;
    if (provenLeg) addService(scope, leg.cost);
    if (!reconciled || priceIssues.length !== priorIssues) dimensions.push({ name: scope, route: true });
    else if (noGap && !leg) term(scope, 'none', undefined, true);
    else term(scope, provenLeg ? JSON.stringify([from, to]) : undefined, undefined, true);
  }
  for (const scope of addedScopes.keys()) {
    if (!hasKnownScope(scope)) knownOtherServices = false;
    if ((!selectedScopes.has(scope) && !isMonetaryScope(scope)) || includedServices.has(scope)) {
      priceIssues.push(`${scope}: separate charge overlaps included coverage or has no selected service`);
    }
  }
  term('otherServices', knownOtherServices ? JSON.stringify([...otherServices].sort()) : undefined);
  if (transfer !== undefined && binding?.bindings.some(({ includedTransfers }) =>
    (includedTransfers === 'round-trip' && transfer !== 'round-trip')
    || (includedTransfers === 'arrival-only' && transfer !== 'arrival-only' && transfer !== 'round-trip')
    || (includedTransfers === 'departure-only' && transfer !== 'departure-only' && transfer !== 'round-trip'))) {
    priceIssues.push('Declared transfer coverage conflicts with verified included transfers');
  }
  if (transfer === undefined) priceIssues.push('Transfer coverage or charge is unresolved');

  if (dimensions.some(({ value }) => value === undefined)
    || issues.some(({ field, status }) => field === 'geometry' || field.endsWith('.party')
      || (status === 'ineligible' && ['direction', 'departureDate', 'returnDate', 'checkInDate', 'checkOutDate',
        'originMetro', 'destinationMetro'].includes(field)))) {
    priceIssues.push('Exact whole-itinerary scope is unresolved or incompatible');
  }
  const arithmetic = totalComponents(known, request.asOf, pricing);
  priceIssues.push(...arithmetic.issues);
  if (priceIssues.length) unknown('price', 'Complete itinerary cost is unresolved');
  const total = priceIssues.length ? undefined : arithmetic.total;
  const budget = request.verification?.profile.hardTotalBudget;
  const preferredBudget = request.verification?.profile.preferredTotalBudget;
  const normalized = (constraint: string) => constraint.toLowerCase().replace(/[^a-z]/g, '');
  const isBudget = (constraint: string) => ['budget', 'totalbudget', 'hardtotalbudget', 'preferredtotalbudget']
    .includes(normalized(constraint));
  const budgetReason = (constraint: string, priority: 'hard' | 'preferred') => {
    const cap = priority === 'hard' ? budget : preferredBudget;
    if (!cap || !MoneySchema.safeParse(cap).success || !total || total.currency !== cap.currency) return {
      constraint, priority, outcome: 'unknown' as const,
      explanation: 'Current whole-party total and applicable budget are not comparable',
    };
    const met = compareAmounts(total, cap) <= 0n;
    return { constraint, priority, outcome: met ? 'met' as const : 'unmet' as const,
      explanation: `Current whole-party total ${total.currency} ${total.amount} ${met ? 'meets' : 'exceeds'} the ${priority} budget of ${cap.amount}` };
  };
  const reasons = (match?.reasons ?? []).map((reason) => {
    if (isBudget(reason.constraint)) return budgetReason(reason.constraint, reason.priority);
    if (binding?.priceReasonConstraints.includes(reason.constraint)) return {
      ...reason, outcome: 'unknown' as const, explanation: 'Price-dependent fit has not been verified for the current whole-party total',
    };
    return reason;
  });
  if (budget && !reasons.some(({ constraint, priority }) => priority === 'hard' && isBudget(constraint))) {
    reasons.push(budgetReason('totalBudget', 'hard'));
  }
  if (preferredBudget && !reasons.some(({ constraint, priority }) => priority === 'preferred' && isBudget(constraint))) {
    reasons.push(budgetReason('totalBudget', 'preferred'));
  }
  for (const reason of reasons) {
    if (reason.priority !== 'hard') continue;
    if (reason.outcome === 'unmet') fail(reason.constraint, reason.explanation);
    if (reason.outcome === 'unknown') unknown(reason.constraint, reason.explanation);
  }
  const status: Status = issues.some((issue) => issue.status === 'ineligible') ? 'ineligible'
    : issues.length ? 'needs-evidence' : 'eligible';
  const value = binding?.value;
  const checkedScore = DealScoreSchema.safeParse(value?.score);
  const validValue = status === 'eligible' && value && value.asOf === request.asOf && total
    && MoneySchema.safeParse(value.total).success && total.currency === value.total.currency
    && compareAmounts(total, value.total) === 0n && checkedScore.success
    && (checkedScore.data.status !== 'scored' || checkedScore.data.fx.every((rate) => validRateAt(rate, request.asOf)));
  return {
    candidate: { ...commercialSnapshot(candidate), parserConfidence: candidate.parserConfidence }, status, dimensions, issues,
    match: match && { matchId: match.matchId, profileId: match.profileId, versionId: match.versionId, reasons },
    verification: binding?.provenance,
    dealScore: validValue ? checkedScore.data : undefined,
    valueIssue: value && !validValue ? 'Deal evidence does not apply to this verified itinerary, price or comparison time' : undefined,
    price: { known, partial, fx: [...internalFx, ...arithmetic.fx], issues: priceIssues, total },
  };
}

export type EvaluatedItinerary = ReturnType<typeof evaluateItinerary>;
