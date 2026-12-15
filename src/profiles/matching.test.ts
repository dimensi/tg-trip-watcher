import assert from 'node:assert/strict';
import test from 'node:test';
import { AttributedCandidateSchema, candidateOfferKey, FamilyEstimateSchema, OfferVersionSchema,
  type FamilyEstimate, type OfferVersion, type PriceQuote, type SearchProfile } from '../domain';
import { createProfileRevision, evaluateProfile, updateProfileRevision,
  type GeoPlace, type GeoResolver, type ProfileRevision, type ScopedFamilyEstimate } from './index';

const sourceRevision = { post: { source: 'fixture', peerId: '1', messageId: '2' }, contentHash: 'a'.repeat(64) };
const ref = { revision: sourceRevision, parserVersion: 'fixture-v1', candidateIndex: 0 };
const observed = { state: 'observed' as const, locators: [
  { kind: 'structured' as const, revision: sourceRevision, field: 'fixture.fact' },
] };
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
