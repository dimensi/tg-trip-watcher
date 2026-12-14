import assert from 'node:assert/strict';
import test from 'node:test';
import { AttributedCandidateSchema, candidateOfferKey, FamilyEstimateSchema, OfferVersionSchema,
  type FamilyEstimate, type OfferVersion, type PriceQuote, type SearchProfile } from '../domain';
import { createProfileRevision, evaluateAllProfiles, evaluateProfile, stableMatchId, updateProfileRevision,
  type GeoPlace, type GeoResolver, type ProfileRevision, type ScopedFamilyEstimate } from './index';

const sourceRevision = { post: { source: 'fixture', peerId: '1', messageId: '2' }, contentHash: 'a'.repeat(64) };
const ref = { revision: sourceRevision, parserVersion: 'fixture-v1', candidateIndex: 0 };
const observed = { state: 'observed' as const, locators: [
  { kind: 'structured' as const, revision: sourceRevision, field: 'fixture.fact' },
] };
const uncertain = { ...observed, state: 'uncertain' as const, reason: 'Unverified fixture term' };
const phuket: GeoPlace = { kind: 'city', id: 'phuket' };
const thailand: GeoPlace = { kind: 'country', iso2: 'TH' };
const phuketMetro: GeoPlace = { kind: 'metro', id: 'phuket-metro' };
const hkt: GeoPlace = { kind: 'airport', iata: 'HKT' };
const geoFacts = new Map<string, GeoPlace>([
  ['phuket', phuket], ['Thailand', thailand], ['TH', thailand], ['metro:HKT', phuketMetro], ['airport:HKT', hkt],
  ['other-country', { kind: 'country', iso2: 'VN' }],
]);
const geo: GeoResolver = {
  resolve: (id) => geoFacts.get(id),
  disjoint: (a, b) => [a, b].includes(phuket) && [a, b].some((place) =>
    place.kind === 'country' && place.iso2 === 'VN') ? true : undefined,
  contains: (area, place) => {
    if (area === thailand && place === phuket) return true;
    if (area === geoFacts.get('other-country') && place === phuket) return false;
    if (area === phuketMetro && place.kind === 'airport' && place.iata === 'HKT') return true;
    return undefined;
  },
};

const money = (amount: string, currency = 'USD') => ({ amount, currency });
function scoped(revision: ProfileRevision, offer: OfferVersion, estimate: FamilyEstimate): ScopedFamilyEstimate {
  return { profileId: revision.profile.id, profileRevision: revision.revision,
    logicalOfferId: offer.logicalOfferId, versionId: offer.versionId, estimate };
}
const unknown: FamilyEstimate = { status: 'unknown', explanation: 'Child fare was not provided.' };

function profile(id: string, adults = 2): SearchProfile {
  const travelers: SearchProfile['travelers'] = [
    ...Array.from({ length: adults }, (_, i) => ({
      id: `adult-${i}`, role: 'adult' as const, age: { kind: 'age' as const, years: 34, asOf: '2027-01-01' },
    })),
    { id: 'child', role: 'child', age: { kind: 'dob', dateOfBirth: '2019-01-02' } },
  ];
  return { id, hard: {}, preferred: {}, travelers, rooms: [{ id: 'r', travelerIds: travelers.map(({ id }) => id) }],
    notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } };
}

function offer(
  terms: OfferVersion['terms'], patch: OfferVersion['evidence'] = {}, quote?: PriceQuote, parserVersion = ref.parserVersion,
): OfferVersion {
  const evidence = { ...Object.fromEntries(Object.entries(terms).filter(([key, value]) => key !== 'quote' && value !== undefined)
    .map(([field]) => [field, observed])), ...patch };
  const quoteEvidence = quote && {
    original: observed, basis: observed, period: observed, flightDirection: observed, eligibility: observed,
    feeCoverage: quote.feeCoverage === 'complete' ? observed : undefined,
  };
  const candidate = AttributedCandidateSchema.parse({ ref: { ...ref, parserVersion }, candidate: {
    terms: { ...terms, quote }, evidence, quoteEvidence, sources: [{ revision: sourceRevision, links: [] }],
  } });
  return OfferVersionSchema.parse({ logicalOfferId: candidateOfferKey(candidate), versionId: 'semantic-1',
    terms: { ...terms, quote }, evidence, quoteEvidence, contributions: [candidate] });
}

function quotedOffer(amount: string, kind: 'exact' | 'from', currency = 'USD', parserVersion?: string) {
  return offer({ tripType: 'package', destinationId: 'phuket' }, {}, {
    original: kind === 'exact' ? { kind, amount: money(amount, currency) } : { kind, minimum: money(amount, currency) },
    certainty: 'observed', basis: { kind: 'specified-party', adults: 2, children: 1 },
    eligibility: { kind: 'unrestricted' }, period: 'stay', flightDirection: 'round-trip',
    feeCoverage: kind === 'exact' ? 'complete' : 'unknown', supplements: [],
  }, parserVersion);
}

function familyTotal(version: OfferVersion, amount: string, status: 'confirmed' | 'calculated' | 'lower-bound', currency = 'USD') {
  return FamilyEstimateSchema.parse({
    status, total: money(amount, currency), inputs: version.contributions, explanation: 'Applicable party quote.',
    allocations: [{ id: 'family', adults: 2, children: 1, rooms: 1 }],
    components: [{ allocationId: 'family', quoteIndex: 0, quantity: 1, applicability: 'verified', currency }],
  });
}

test('Phuket country alias uses verified membership and unknown differs from contradiction', () => {
  const input = profile('family');
  const version = offer({ tripType: 'package', destinationId: 'phuket' });
  for (const [destinationIds, expected] of [
    [['Thailand'], 'eligible'],
    [['other-country'], 'ineligible'],
    [['unrecognized'], 'needs-evidence'],
    [['other-country', 'unrecognized'], 'needs-evidence'],
    [['other-country', 'TH'], 'eligible'],
  ] as const) {
    const match = evaluateProfile(createProfileRevision({ ...input, hard: { destinationIds } }), version, undefined, { geo });
    assert.equal(match.status, expected);
    if (expected === 'eligible') assert.match(match.reasons[0].explanation, /city phuket.*country TH/);
  }
  const unverified = offer({ tripType: 'package', destinationId: 'phuket' }, { destinationId: uncertain });
  assert.equal(evaluateProfile(createProfileRevision({ ...input, hard: { destinationIds: ['TH'] } }),
    unverified, undefined, { geo }).status, 'needs-evidence');
});

test('metro membership differs from airport identity and broad evidence cannot establish a narrower route', () => {
  const input = profile('family');
  const actualAirport = offer({ tripType: 'flight', destinationAirport: 'HKT' });
  const actualMetro = offer({ tripType: 'flight', destinationId: 'metro:HKT' });
  function match(hard: SearchProfile['hard'], version: OfferVersion) {
    return evaluateProfile(createProfileRevision({ ...input, hard }), version, undefined, { geo }).status;
  }
  assert.equal(match({ destinationIds: ['metro:HKT'] }, actualAirport), 'eligible');
  assert.equal(match({ destinationIds: ['airport:HKT'] }, actualMetro), 'needs-evidence');
  assert.equal(match({ destinationAirports: ['HKT'] }, actualMetro), 'needs-evidence');
  assert.equal(match({ destinationAirports: ['BKK'] }, actualAirport), 'ineligible');
  assert.equal(match({ destinationAirports: ['HKT'] }, actualAirport), 'eligible');
  assert.equal(evaluateProfile(createProfileRevision({ ...input, hard: { destinationIds: ['metro:HKT'] } }),
    actualAirport, undefined, { geo: { ...geo, contains: () => undefined } }).status, 'needs-evidence');
});

test('same offer evaluates two adults plus a child and four adults plus a child independently', () => {
  const two = createProfileRevision({ ...profile('two'), hard: { destinationIds: ['TH'], totalBudget: money('200.00') } });
  const four = createProfileRevision({ ...profile('four', 4), hard: { totalBudget: money('400') } }, 3);
  const version = quotedOffer('200', 'exact');
  const exact = familyTotal(version, '200', 'confirmed');
  const estimateFor = (revision: ProfileRevision) =>
    scoped(revision, version, revision.profile.id === 'two' ? exact : unknown);
  const matches = evaluateAllProfiles([two, four], version, estimateFor, { geo });
  assert.deepEqual(matches.map(({ profileId, status }) => [profileId, status]), [
    ['four', 'needs-evidence'], ['two', 'eligible'],
  ]);
  assert.deepEqual(matches, evaluateAllProfiles([four, two], version, estimateFor, { geo }));
  assert.deepEqual(matches[0].estimate, unknown);
  assert.equal(matches[0].matchId, stableMatchId(four, version.versionId));
  assert.match(matches[1].reasons[1].explanation, /exact family estimate is 200 USD/);
  assert.ok(!JSON.stringify(matches).includes('2019-01-02'));
  assert.throws(() => evaluateAllProfiles([four, four], version, () => {
    throw new Error('Should reject duplicates before asking for an estimate');
  }, { geo }), /Duplicate profile ID/);
});

test('total budget preserves zero, exact decimal precision, currency and lower-bound implications', () => {
  const cases = [
    ['0.00', '0', 'exact', 'USD', 'eligible'],
    ['0.00', '0', 'from', 'USD', 'needs-evidence'],
    ['10.00', '10.00000000000000001', 'from', 'USD', 'ineligible'],
    ['10.00', '10.0', 'from', 'USD', 'needs-evidence'],
    ['10.00', '9.99', 'from', 'USD', 'needs-evidence'],
    ['10.00', '0', 'exact', 'EUR', 'needs-evidence'],
  ] as const;
  for (const [budget, amount, kind, currency, expected] of cases) {
    const revision = createProfileRevision({ ...profile('budget'), hard: { totalBudget: money(budget) } });
    const version = quotedOffer(amount, kind, currency);
    const estimate = familyTotal(version, amount, kind === 'exact' ? 'calculated' : 'lower-bound', currency);
    assert.equal(evaluateProfile(revision, version, scoped(revision, version, estimate), { geo }).status, expected);
  }
});

test('all fit criteria, preferred outcomes, lodging start and hard contradiction precedence', () => {
  const version = offer({
    tripType: 'package', originId: 'Thailand', originAirport: 'HKT', destinationId: 'phuket',
    destinationAirport: 'BKK', departureDate: '2027-02-01', returnDate: '2027-02-11',
    checkInDate: '2027-02-02', checkOutDate: '2027-02-09', nights: 7, flightStops: 0,
    propertyId: 'resort', hotelStars: 4, mealPlanId: 'breakfast', checkedBags: 0, transferIncluded: false,
  });
  const hard: SearchProfile['hard'] = {
    originIds: ['TH'], destinationIds: ['phuket'], originAirports: ['HKT'], destinationAirports: ['BKK'],
    departureDates: { from: '2027-02-01', to: '2027-02-01' }, nights: { min: 7, max: 7 },
    tripTypes: ['package'], maxFlightStops: 0, hotelIds: ['resort'], minHotelStars: 4,
    mealPlanIds: ['breakfast'], minCheckedBags: 0, transferIncluded: false,
  };
  const preferred = { minHotelStars: 5, minCheckedBags: 0, totalBudget: money('500') };
  const matched = evaluateProfile(createProfileRevision({ ...profile('fit'), hard, preferred }), version, undefined, { geo });
  assert.equal(matched.status, 'eligible');
  assert.deepEqual(new Set(matched.reasons.filter(({ priority }) => priority === 'hard').map(({ constraint }) => constraint)),
    new Set(Object.keys(hard)));
  assert.deepEqual(matched.reasons.filter(({ priority }) => priority === 'preferred').map(({ outcome }) => outcome),
    ['unmet', 'met', 'unknown']);
  const hotel = offer({ tripType: 'hotel', checkInDate: '2027-02-01', checkOutDate: '2027-02-08', nights: 7 });
  const hotelHard = { departureDates: hard.departureDates, nights: hard.nights };
  assert.equal(evaluateProfile(createProfileRevision({ ...profile('stay'), hard: hotelHard }), hotel, undefined, { geo }).status,
    'eligible');
  const uncertainHotel = offer(hotel.terms, { nights: uncertain });
  assert.equal(evaluateProfile(createProfileRevision({ ...profile('stay'), hard: hotelHard }),
    uncertainHotel, undefined, { geo }).status, 'needs-evidence');
  const rejected = evaluateProfile(createProfileRevision({ ...profile('stay'), hard: { ...hotelHard, maxFlightStops: 1 } }),
    uncertainHotel, undefined, { geo });
  assert.equal(rejected.status, 'ineligible');
  assert.deepEqual(rejected.reasons.map(({ outcome }) => outcome), ['met', 'unknown', 'unmet']);
});

test('profile revisions are immutable, replayable and monotone with compare/update', () => {
  const input = profile('persisted');
  const first = createProfileRevision(input);
  input.rooms[0].travelerIds.reverse();
  assert.deepEqual(first.profile.rooms[0].travelerIds, ['adult-0', 'adult-1', 'child']);
  assert.ok(Object.isFrozen(first.profile.rooms[0].travelerIds));
  const replay = createProfileRevision(JSON.parse(JSON.stringify(first.profile)), first.revision);
  assert.equal(updateProfileRevision(first, 1, replay.profile), first);
  assert.equal(updateProfileRevision(first, 1, { ...replay.profile, hard: { minCheckedBags: undefined } }), first);
  const changed = updateProfileRevision(first, 1, { ...first.profile, hard: { minCheckedBags: 0 } });
  assert.equal(changed.revision, 2);
  const revert = updateProfileRevision(changed, 2, first.profile);
  assert.equal(revert.revision, 3);
  assert.throws(() => updateProfileRevision(changed, 1, first.profile), /Stale/);
  assert.throws(() => updateProfileRevision(changed, 2, profile('different')), /ID cannot change/);
  assert.equal(stableMatchId(first, 'v'), stableMatchId(replay, 'v'));
  assert.notEqual(stableMatchId(first, 'v'), stableMatchId(revert, 'v'));
  assert.notEqual(stableMatchId(first, 'v'), stableMatchId(first, 'other'));
  assert.equal(evaluateProfile(first, offer({ tripType: 'hotel' }), undefined,
    { geo, matchId: () => 'injected' }).matchId, 'injected');
});

test('disjoint route observations stay unresolved even when each matches a permitted country', () => {
  const narita: GeoPlace = { kind: 'airport', iata: 'NRT' };
  const japan: GeoPlace = { kind: 'country', iso2: 'JP' };
  const routeGeo: GeoResolver = {
    resolve: (id) => id === 'JP' ? japan : geo.resolve(id),
    contains: (area, place) => area === japan && place.kind === 'airport' && place.iata === 'NRT'
      ? true : geo.contains(area, place),
    disjoint: (a, b) => [a, b].includes(phuket) && [a, b].some((place) =>
      place.kind === 'airport' && place.iata === narita.iata) || undefined,
  };
  const revision = createProfileRevision({ ...profile('route'), hard: {
    destinationIds: ['TH', 'JP'], destinationAirports: ['NRT'],
  } });
  const version = offer({ tripType: 'flight', destinationId: 'phuket', destinationAirport: 'NRT' });
  const match = evaluateProfile(revision, version, undefined, { geo: routeGeo });
  assert.equal(match.status, 'needs-evidence');
  assert.deepEqual(match.reasons.map(({ outcome }) => outcome), ['unknown', 'unknown']);
  assert.match(match.reasons[0].explanation, /inconsistent.*city phuket.*airport NRT.*disjoint/);
});

test('cross-border metro stays unresolved for a country without explicit disjointness', () => {
  const basel: GeoPlace = { kind: 'metro', id: 'basel' };
  const switzerland: GeoPlace = { kind: 'country', iso2: 'CH' };
  const revision = createProfileRevision({ ...profile('route'), hard: { destinationIds: ['CH'] } });
  const version = offer({ tripType: 'flight', destinationId: 'basel' });
  const routeGeo: GeoResolver = {
    resolve: (id) => id === 'CH' ? switzerland : basel,
    contains: (area, place) => area === switzerland && place === basel ? false : undefined,
  };
  assert.equal(evaluateProfile(revision, version, undefined, { geo: routeGeo }).status, 'needs-evidence');
  assert.equal(evaluateProfile(revision, version, undefined,
    { geo: { ...routeGeo, contains: () => undefined } }).status, 'needs-evidence');
  assert.equal(evaluateProfile(revision, version, undefined,
    { geo: { ...routeGeo, disjoint: () => true } }).status, 'ineligible');
});

test('uncertain trip type uses a common date outcome only when both plausible starts are evidenced', () => {
  const revision = createProfileRevision({ ...profile('dates'), hard: {
    departureDates: { from: '2027-03-13', to: '2027-03-14' },
  } });
  const assess = (departureDate?: string, checkInDate?: string, fieldEvidence: OfferVersion['evidence'] = {}) =>
    evaluateProfile(revision, offer({ tripType: 'package', departureDate, checkInDate },
      { tripType: uncertain, ...fieldEvidence }), undefined, { geo });
  const pass = assess('2027-03-13', '2027-03-14');
  assert.equal(pass.status, 'eligible');
  assert.match(pass.reasons[0].explanation, /Departure is 2027-03-13, check-in is 2027-03-14/);
  assert.equal(assess('2027-03-12', '2027-03-15').status, 'ineligible');
  assert.equal(assess('2027-03-13', '2027-03-15').status, 'needs-evidence');
  assert.equal(assess(undefined, '2027-03-13').status, 'needs-evidence');
  assert.equal(assess('2027-03-13', '2027-03-14', { checkInDate: uncertain }).status, 'needs-evidence');
});

test('estimate binding rejects stale scope, wrong party, wrong rooms and altered or unrelated contributions', () => {
  const two = createProfileRevision({ ...profile('party'), hard: { totalBudget: money('100') } });
  const four = createProfileRevision({ ...profile('large', 4), hard: two.profile.hard });
  const twoRooms = createProfileRevision({ ...two.profile, rooms: [
    { id: 'first', travelerIds: ['adult-0', 'child'] }, { id: 'second', travelerIds: ['adult-1'] },
  ] });
  const exact = quotedOffer('70', 'exact');
  const total = familyTotal(exact, '70', 'confirmed');
  const updated = updateProfileRevision(two, 1, { ...two.profile, hard: { totalBudget: money('80') } });
  const unrelated = quotedOffer('70', 'exact', 'USD', 'other-parser');
  const unrelatedTotal = familyTotal(unrelated, '70', 'confirmed');
  const altered = structuredClone(exact);
  altered.contributions[0].candidate.sources[0].links.push('https://example.test/other');
  const match = (revision: ProfileRevision, estimate: ScopedFamilyEstimate | undefined, version = exact) =>
    evaluateProfile(revision, version, estimate, { geo });
  function unresolved(result: ReturnType<typeof match>, message: RegExp) {
    assert.equal(result.status, 'needs-evidence');
    assert.equal(result.estimate.status, 'unknown');
    assert.match(result.estimate.explanation, message);
  }
  assert.equal(match(two, scoped(two, exact, total)).status, 'eligible');
  assert.equal(match(two, scoped(two, exact, JSON.parse(JSON.stringify(total)))).status, 'eligible');
  unresolved(match(four, scoped(four, exact, total)), /party/);
  unresolved(match(twoRooms, scoped(twoRooms, exact, total)), /rooms/);
  unresolved(match(updated, scoped(two, exact, total)), /scoped/);
  unresolved(match(two, scoped(two, exact, total), { ...exact, versionId: 'later' }), /scoped/);
  unresolved(match(two, scoped(two, exact, total), { ...exact, logicalOfferId: 'other' }), /scoped/);
  unresolved(match(two, scoped(two, exact, unrelatedTotal)), /outside the committed offer contributions/);
  unresolved(match(two, total as unknown as ScopedFamilyEstimate), /scoped/);
  unresolved(match(two, scoped(two, exact, total), altered), /outside the committed offer contributions/);
  assert.equal(match(two, undefined).status, 'needs-evidence');
  const lower = quotedOffer('120', 'from');
  const lowerBound = familyTotal(lower, '120', 'lower-bound');
  assert.equal(match(two, scoped(two, lower, lowerBound), lower).status, 'ineligible');
  unresolved(match(four, scoped(four, lower, lowerBound), lower), /party/);
  const booking = match(two, scoped(two, exact, total));
  assert.deepEqual(Object.keys(booking).sort(), ['estimate', 'matchId', 'profileId', 'reasons', 'status', 'versionId']);
  assert.ok(!booking.reasons.some(({ explanation }) => /bookable|booking confirmed/i.test(explanation)));
});

test('route alternatives retain reciprocal exclusions without direct city-airport disjointness', () => {
  const japan: GeoPlace = { kind: 'country', iso2: 'JP' };
  const sharedMetro: GeoPlace = { kind: 'metro', id: 'shared' };
  const other: GeoPlace = { kind: 'country', iso2: 'VN' };
  const alternativesById = new Map<string, GeoPlace>([['JP', japan], ['shared', sharedMetro], ['VN', other]] as const);
  const byCountry: GeoResolver = {
    resolve: (id) => alternativesById.get(id) ?? geo.resolve(id),
    contains: (area, place) => area === sharedMetro || (area === japan && place.kind === 'airport')
      ? true : geo.contains(area, place),
    disjoint: (area, place) => area === other || (area === japan && place === phuket)
      || (area === thailand && place.kind === 'airport') ? true : undefined,
  };
  const version = offer({ tripType: 'flight', destinationId: 'phuket', destinationAirport: 'NRT' });
  function match(destinationIds: string[], resolver = byCountry) {
    const revision = createProfileRevision({ ...profile('reciprocal'), hard: { destinationIds } });
    return evaluateProfile(revision, version, undefined, { geo: resolver });
  }
  for (const alternatives of [['TH', 'JP'], ['JP', 'TH'], ['TH', 'unrecognized-alias', 'JP']]) {
    const actual = match(alternatives);
    assert.equal(actual.status, 'needs-evidence');
    assert.equal(actual.reasons[0].outcome, 'unknown');
    assert.match(actual.reasons[0].explanation, /city phuket matches country TH, while airport NRT rules it out/);
    assert.match(actual.reasons[0].explanation, /airport NRT matches country JP, while city phuket rules it out/);
  }
  assert.equal(match(['TH', 'JP', 'shared']).status, 'eligible');
  assert.equal(match(['VN']).status, 'ineligible');
  assert.equal(match(['VN', 'unrecognized-alias']).status, 'needs-evidence');
  assert.equal(match(['unrecognized-alias', 'TH'], { ...byCountry, disjoint: () => undefined }).status, 'eligible');
});
