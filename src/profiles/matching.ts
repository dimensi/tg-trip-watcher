import { OfferMatchSchema, type FamilyEstimate, type Money, type OfferMatch, type OfferVersion,
  type SearchProfile } from '../domain';
import { applicableFamilyEstimate, type ScopedFamilyEstimate } from './estimate';
import { compareGeo, validateGeo, type GeoPlace, type GeoResolver, type Outcome } from './geo';
import { stableMatchId, type Immutable, type MatchIdentity, type ProfileRevision } from './revisions';

type Criteria = Immutable<SearchProfile['hard']>;
type Reason = OfferMatch['reasons'][number];
type Result = Omit<Reason, 'constraint' | 'priority'>;
type EvidenceField = keyof OfferVersion['evidence'];

export interface MatchOptions {
  readonly geo: GeoResolver;
  readonly matchId?: MatchIdentity;
  readonly intentReasons?: Reason[];
}

export type EstimateForProfile = (revision: ProfileRevision, offer: OfferVersion) => ScopedFamilyEstimate | undefined;

function fact<K extends EvidenceField>(offer: OfferVersion, field: K): OfferVersion['terms'][K] | undefined {
  const state = offer.evidence[field]?.state;
  return state === 'observed' || state === 'derived' ? offer.terms[field] : undefined;
}

function result(outcome: Outcome, explanation: string): Result {
  return { outcome, explanation };
}

function compare<T extends string | number | boolean>(
  value: T | undefined, label: string, rule: string, accepts: (value: T) => boolean,
): Result {
  if (value === undefined) return result('unknown', `${label} is missing or uncertain.`);
  return result(accepts(value) ? 'met' : 'unmet', `${label} is ${value}; requested ${rule}.`);
}

function decimalOrder(a: string, b: string): number {
  const [wholeA, fractionA = ''] = a.split('.');
  const [wholeB, fractionB = ''] = b.split('.');
  if (wholeA.length !== wholeB.length) return wholeA.length - wholeB.length;
  if (wholeA !== wholeB) return wholeA < wholeB ? -1 : 1;
  const length = Math.max(fractionA.length, fractionB.length);
  const left = fractionA.padEnd(length, '0');
  const right = fractionB.padEnd(length, '0');
  return left === right ? 0 : left < right ? -1 : 1;
}

function budgetResult(estimate: FamilyEstimate, budget: Readonly<Money>): Result {
  if (estimate.status === 'unknown') return result('unknown', 'A comparable family total is unavailable.');
  const { total, status } = estimate;
  if (total.currency !== budget.currency) {
    return result('unknown', `Family estimate is in ${total.currency}; budget is in ${budget.currency}.`);
  }
  const limit = `${budget.amount} ${budget.currency}`;
  const amount = `${total.amount} ${total.currency}`;
  const exceeds = decimalOrder(total.amount, budget.amount) > 0;
  if (status === 'lower-bound') {
    return exceeds
      ? result('unmet', `The family total is at least ${amount}, above ${limit}.`)
      : result('unknown', `The family total is at least ${amount}; the estimate cannot establish a total within ${limit}.`);
  }
  return result(exceeds ? 'unmet' : 'met', `The exact family estimate is ${amount}; requested at most ${limit}.`);
}

function airport(iata: string | undefined): GeoPlace | undefined {
  return iata === undefined ? undefined : validateGeo({ kind: 'airport', iata });
}

function name(place: GeoPlace): string {
  if (place.kind === 'airport') return `airport ${place.iata}`;
  if (place.kind === 'country') return `country ${place.iso2}`;
  return `${place.kind} ${place.id}`;
}

function routeFacts(location: string | undefined, iata: string | undefined, resolver: GeoResolver) {
  const place = location === undefined ? undefined : validateGeo(resolver.resolve(location));
  const terminal = airport(iata);
  const conflict = place && terminal && (
    resolver.disjoint?.(place, terminal) === true
    || (place.kind === 'airport' && terminal.kind === 'airport' && place.iata !== terminal.iata)
  ) ? result('unknown', `Route evidence is inconsistent: ${name(place)} and ${name(terminal)} are disjoint.`) : undefined;
  return { conflict, places: [place, terminal].filter((item) => item !== undefined) };
}

function routeResult(ids: readonly string[], route: ReturnType<typeof routeFacts>, resolver: GeoResolver): Result {
  if (route.conflict) return route.conflict;
  const { places } = route;
  const requested = ids.map((id) => validateGeo(resolver.resolve(id)));
  if (places.length === 0) return result('unknown', 'No resolved location or known airport is available for this route.');

  const conflicts: string[] = [];
  let allExcluded = true;
  for (const target of requested) {
    if (!target) {
      allExcluded = false;
      continue;
    }
    const comparisons = places.map((place) => compareGeo(target, place, resolver));
    const support = comparisons.indexOf('met');
    const exclusion = comparisons.indexOf('unmet');
    if (support !== -1 && exclusion === -1) {
      return result('met', `${name(places[support])} matches the requested ${name(target)}.`);
    }
    if (support !== -1) {
      conflicts.push(`${name(places[support])} matches ${name(target)}, while ${name(places[exclusion])} rules it out.`);
    }
    if (!comparisons.every((outcome) => outcome === 'unmet')) allExcluded = false;
  }

  if (conflicts.length > 0) return result('unknown', `Route evidence conflicts. ${conflicts.join(' ')}`);
  const observed = places.map(name).join(', ');
  const targets = requested.map((place, i) => place ? name(place) : ids[i]).join(', ');
  if (allExcluded) return result('unmet', `${observed} conflicts with the requested route (${targets}).`);
  return result('unknown', `${observed} does not establish a consistent comparison with the requested route (${targets}).`);
}

function criteriaReasons(
  criteria: Criteria, priority: Reason['priority'], offer: OfferVersion,
  estimate: FamilyEstimate, geo: GeoResolver,
): Reason[] {
  const reasons: Reason[] = [];
  const add = (constraint: keyof Criteria, evaluation: Result) => reasons.push({ constraint, priority, ...evaluation });
  const tripType = fact(offer, 'tripType');
  const originAirport = fact(offer, 'originAirport');
  const destinationAirport = fact(offer, 'destinationAirport');
  const origin = routeFacts(fact(offer, 'originId'), originAirport, geo);
  const destination = routeFacts(fact(offer, 'destinationId'), destinationAirport, geo);
  const flightOnly = tripType === 'flight';
  const hotelOnly = tripType === 'hotel';
  const flightCriterion = (evaluation: Result) => hotelOnly
    ? result('unmet', 'The offer is lodging-only and has no applicable flight.') : evaluation;
  const hotelCriterion = (evaluation: Result) => flightOnly
    ? result('unmet', 'The offer is flight-only and has no applicable stay.') : evaluation;
  const option = (value: string | undefined, allowed: readonly string[], label: string) =>
    compare(value, label, allowed.join(' or '), (actual) => allowed.includes(actual));
  const minimum = (value: number | undefined, bound: number, label: string) =>
    compare(value, label, `at least ${bound}`, (actual) => actual >= bound);

  if (criteria.originIds) add('originIds', routeResult(criteria.originIds, origin, geo));
  if (criteria.destinationIds) add('destinationIds',
    routeResult(criteria.destinationIds, destination, geo));
  if (criteria.originAirports) add('originAirports',
    flightCriterion(origin.conflict ?? option(originAirport, criteria.originAirports, 'Origin airport')));
  if (criteria.destinationAirports) add('destinationAirports',
    flightCriterion(destination.conflict ?? option(destinationAirport, criteria.destinationAirports, 'Destination airport')));
  if (criteria.departureDates) {
    const { from, to } = criteria.departureDates;
    const window = [from && `from ${from}`, to && `through ${to}`].filter(Boolean).join(' ');
    const within = (actual: string) => (!from || actual >= from) && (!to || actual <= to);
    const departure = fact(offer, 'departureDate');
    const checkIn = fact(offer, 'checkInDate');
    const month = fact(offer, 'departureMonth');
    if (month && !departure && !hotelOnly && tripType !== undefined) {
      const first = month + '-01';
      const end = new Date(first);
      end.setUTCMonth(end.getUTCMonth() + 1, 0);
      const last = end.toISOString().slice(0, 10);
      add('departureDates', result(within(first) && within(last) ? 'met'
        : (from && last < from || to && first > to) ? 'unmet' : 'unknown', `Месяц вылета: ${month}, точный день не указан.`));
    } else if (tripType !== undefined) {
      add('departureDates', hotelOnly ? compare(checkIn, 'Check-in date', window, within)
        : compare(departure, 'Departure date', window, within));
    } else if (departure === undefined || checkIn === undefined) {
      add('departureDates', result('unknown', 'Trip type is uncertain and one or both possible starts lack usable evidence.'));
    } else {
      const explanation = `Trip type is uncertain. Departure is ${departure}, check-in is ${checkIn}; requested ${window}.`;
      const departureFits = within(departure);
      add('departureDates', result(departureFits !== within(checkIn) ? 'unknown'
        : departureFits ? 'met' : 'unmet', explanation));
    }
  }
  if (criteria.nights) {
    const { min, max } = criteria.nights;
    const range = [min !== undefined && `at least ${min}`, max !== undefined && `at most ${max}`]
      .filter(Boolean).join(' and ');
    add('nights', hotelCriterion(compare(fact(offer, 'nights'), 'Lodging nights', range,
      (actual) => (min === undefined || actual >= min) && (max === undefined || actual <= max))));
  }
  if (criteria.tripTypes) add('tripTypes', option(tripType, criteria.tripTypes, 'Trip type'));
  if (criteria.maxFlightStops !== undefined) {
    const maximum = criteria.maxFlightStops;
    add('maxFlightStops', flightCriterion(compare(fact(offer, 'flightStops'), 'Flight stops',
      `at most ${maximum}`, (actual) => actual <= maximum)));
  }
  if (criteria.hotelIds) add('hotelIds', hotelCriterion(option(fact(offer, 'propertyId'), criteria.hotelIds, 'Property')));
  if (criteria.minHotelStars !== undefined) add('minHotelStars',
    hotelCriterion(minimum(fact(offer, 'hotelStars'), criteria.minHotelStars, 'Hotel stars')));
  if (criteria.mealPlanIds) add('mealPlanIds',
    hotelCriterion(option(fact(offer, 'mealPlanId'), criteria.mealPlanIds, 'Meal plan')));
  if (criteria.minCheckedBags !== undefined) {
    const bags = criteria.minCheckedBags;
    const actual = fact(offer, 'checkedBags');
    add('minCheckedBags', flightCriterion(actual === undefined && bags === 0 && tripType !== undefined
      ? result('met', 'The flight criterion requires zero checked bags or more.')
      : minimum(actual, bags, 'Checked bags')));
  }
  if (criteria.transferIncluded !== undefined) add('transferIncluded',
    compare(fact(offer, 'transferIncluded'), 'Transfer inclusion', String(criteria.transferIncluded),
      (actual) => actual === criteria.transferIncluded));
  if (criteria.totalBudget) add('totalBudget', budgetResult(estimate, criteria.totalBudget));
  return reasons;
}

export function evaluateProfile(
  revision: ProfileRevision, offer: OfferVersion, scopedEstimate: ScopedFamilyEstimate | undefined, options: MatchOptions,
): OfferMatch {
  const { profile } = revision;
  const estimate = applicableFamilyEstimate(revision, offer, scopedEstimate);
  const hard = criteriaReasons(profile.hard, 'hard', offer, estimate, options.geo);
  if (profile.intent) {
    // Provider routing IDs are coarse hints, not the requested place of stay.
    const routing = hard.findIndex(r => r.constraint === 'destinationIds');
    if (profile.intent.places.length && routing !== -1) hard.splice(routing, 1);
    const reasons = options.intentReasons;
    if (reasons?.some(r => r.priority === 'hard' && r.constraint === 'searchIntent')) {
      hard.push(...reasons.filter(r => r.priority === 'hard'));
    } else hard.push({ constraint: 'searchIntent', priority: 'hard', outcome: 'unknown',
      explanation: 'Условия поиска не подтверждены.' });
  }
  const status = hard.some(({ outcome }) => outcome === 'unmet') ? 'ineligible'
    : hard.some(({ outcome }) => outcome === 'unknown') ? 'needs-evidence' : 'eligible';
  return OfferMatchSchema.parse({
    matchId: (options.matchId ?? stableMatchId)(revision, offer.versionId),
    profileId: profile.id,
    versionId: offer.versionId,
    status,
    reasons: [...hard, ...criteriaReasons(profile.preferred, 'preferred', offer, estimate, options.geo),
      ...(options.intentReasons ?? []).filter(r => r.priority === 'preferred')],
    estimate,
  });
}

export function evaluateAllProfiles(
  revisions: readonly ProfileRevision[], offer: OfferVersion, estimateFor: EstimateForProfile, options: MatchOptions,
): OfferMatch[] {
  const ids = revisions.map(({ profile }) => profile.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate profile ID');
  const ordered = [...revisions].sort((a, b) => a.profile.id < b.profile.id ? -1 : a.profile.id > b.profile.id ? 1 : 0);
  return ordered.map((revision) => evaluateProfile(revision, offer, estimateFor(revision, offer), options));
}
