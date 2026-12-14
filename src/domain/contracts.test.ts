import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { hasActiveFilters, matchesFilters } from '../filters/tourFilters';
import {
  AttributedCandidateSchema, candidateOfferKey, canCommitHistory, canWriteDelivery, DealScoreSchema, DeliveryLeaseSchema, DeliveryOutcomeSchema, deliveryDedupKey,
  FamilyEstimateSchema, HistoryCommitSchema, isUtf16Span, OfferCandidateSchema, OfferMatchSchema, OutboxItemSchema, ParseResultSchema,
  OfferVersionSchema, orderSourceRevisions, PriceObservationSchema, PriceQuoteSchema, RawSourceMessageSchema, resolvesEvidenceLocator, runStructuredLlm, SearchProfileSchema,
  sourceOfferKey, sourceRevisionKey, strongCrossSourceKey,
} from './index';

const now = '2026-12-14T12:00:00Z';
const later = '2026-12-14T12:00:01Z';
const post = { source: 'telegram.mtproto', peerId: '-1009007199254740993', messageId: '42' };
const revision = { post, contentHash: 'a'.repeat(64), editedAt: now };
const message = { revision, postedAt: now, observedAt: now, caption: '🌴 $200', links: [], entities: [
  { field: 'caption', kind: 'price', span: { start: 3, end: 7 } },
] };
const money = { currency: 'USD', amount: '200.00' };
const quote = {
  original: { kind: 'exact', amount: money },
  certainty: 'observed',
  basis: { kind: 'specified-party', adults: 2, children: 1 },
  eligibility: { kind: 'unrestricted' },
  period: 'stay',
  flightDirection: 'round-trip',
  feeCoverage: 'complete',
  supplements: [],
};

const observedPrice = { state: 'observed', locators: [
  { kind: 'text', revision, field: 'caption', span: { start: 3, end: 7 } },
] };
const derivedTerms = { state: 'derived', locators: [], reason: 'Validated fixture context' };
const coverageObservation = { state: 'observed', locators: [
  { kind: 'structured', revision, field: 'price.feeCoverage' },
] };
const quoteEvidence = {
  feeCoverage: coverageObservation,
  original: observedPrice, basis: derivedTerms, period: derivedTerms, flightDirection: derivedTerms, eligibility: derivedTerms,
};
const allocation = { id: 'family', adults: 2, children: 1, rooms: 1 };
const baseComponent = { allocationId: 'family', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'USD' };
function attributedQuote<T extends { feeCoverage: string; quotedParty?: object; supplements: { id: string; amount: { kind: string } }[] }>(input: T,
  feeAmountEvidence?: object) {
  return {
    ref: { revision, parserVersion: 'fixture-v1', candidateIndex: 0 },
    candidate: { terms: { quote: input }, evidence: {}, sources: [{ revision, links: [] }],
      quoteEvidence: { ...quoteEvidence, feeCoverage: input.feeCoverage === 'complete' ? coverageObservation : undefined,
        quotedParty: input.quotedParty ? derivedTerms : undefined,
        supplements: input.supplements.map(({ id, amount }) => ({
          id, status: observedPrice, basis: derivedTerms, period: derivedTerms,
          amount: feeAmountEvidence ?? (amount.kind === 'unknown'
            ? { state: 'unknown', locators: [], reason: 'Fee amount not given' } : observedPrice),
        })),
      },
    },
  };
}
const estimate = { total: { ...money, amount: '200' }, inputs: [attributedQuote(quote)], explanation: 'quoted party total',
  allocations: [allocation], components: [baseComponent] };

test('revision identity dedups replay across observation changes without collapsing conflicts, reverts or peers', () => {
  const live = RawSourceMessageSchema.parse(message);
  const replay = RawSourceMessageSchema.parse({ ...message, observedAt: later });
  assert.equal(sourceRevisionKey(live.revision), sourceRevisionKey(replay.revision));
  for (const conflict of [
    { ...revision, contentHash: 'b'.repeat(64) },
    { ...revision, editedAt: later },
    { ...revision, editSequence: '2', sequenceDomain: 'peer-revisions' },
    { ...revision, post: { ...post, peerId: '-1009007199254740994' } },
    { ...revision, post: { ...post, source: 'telegram.other' } },
  ]) assert.notEqual(sourceRevisionKey(revision), sourceRevisionKey(conflict));
  assert.equal(RawSourceMessageSchema.safeParse({
    ...message, revision: { ...revision, post: { ...post, messageId: 42 } },
  }).success, false);
});

test('UTF-16 spans index original caption and reject offsets bisecting emoji', () => {
  assert.equal(RawSourceMessageSchema.safeParse(message).success, true);
  assert.equal(message.caption.slice(3, 7), '$200');
  assert.equal(isUtf16Span(message.caption, { start: 0, end: 2 }), true);
  assert.equal(isUtf16Span(message.caption, { start: 1, end: 2 }), false);
  assert.equal(isUtf16Span(message.caption, { start: 0, end: 1 }), false);
  assert.equal(isUtf16Span(message.caption, { start: 3, end: 8 }), false);
  assert.equal(RawSourceMessageSchema.safeParse({ ...message, caption: undefined }).success, false);
});

test('history restart requires current cursor and fence, incomplete pages must advance', () => {
  const commit = HistoryCommitSchema.parse({
    streamId: 'peer-history', expectedCursor: null, fenceToken: 'first',
    page: { messages: [message], nextCursor: 'opaque', complete: false },
  });
  const current = { streamId: 'peer-history', cursor: null, fenceToken: 'first', complete: false };
  assert.equal(canCommitHistory(current, commit), true);
  assert.equal(canCommitHistory({ ...current, fenceToken: 'restart' }, commit), false);
  assert.equal(canCommitHistory({ ...current, cursor: 'opaque' }, commit), false);
  assert.equal(canCommitHistory({ ...current, complete: true }, commit), false);
  assert.equal(canCommitHistory({ ...current, streamId: 'another-peer' }, commit), false);
  assert.equal(HistoryCommitSchema.safeParse({ ...commit, expectedCursor: 'opaque' }).success, false);
  assert.equal(HistoryCommitSchema.safeParse({ ...commit, page: { ...commit.page, nextCursor: null } }).success, false);
  assert.equal(HistoryCommitSchema.safeParse({
    ...commit, page: { messages: [], nextCursor: null, complete: true },
  }).success, true);
});

test('parser states keep empty success distinct and price edits or reordering preserve listing identity', () => {
  const base = { revision, parserVersion: 'v1' };
  assert.equal(ParseResultSchema.safeParse({ ...base, status: 'success', candidates: [] }).success, true);
  assert.equal(ParseResultSchema.safeParse({ ...base, status: 'partial', candidates: [], issues: [] }).success, false);
  assert.equal(ParseResultSchema.safeParse({ ...base, status: 'retryable-failure', reason: 'timeout' }).success, true);
  const listing = {
    identity: { post, anchor: 'hotel-a' },
    terms: { quote },
    evidence: {},
    quoteEvidence,
    sources: [{ revision, links: ['https://t.me/source/42'] }],
  };
  const other = { ...listing, identity: { post, anchor: 'hotel-b' } };
  const edited = { ...listing, terms: { quote: { ...quote, original: { kind: 'exact', amount: { ...money, amount: '250' } } } } };
  const parse = (candidates: unknown[]) => ParseResultSchema.parse({ ...base, status: 'success', candidates });
  const keys = (result: ReturnType<typeof parse>) => {
    assert.equal(result.status, 'success');
    return result.candidates.map(({ identity }) => {
      assert.ok(identity);
      return sourceOfferKey(identity);
    });
  };
  const before = keys(parse([listing, other]));
  const after = keys(parse([other, edited]));
  assert.notEqual(before[0], before[1]);
  assert.deepEqual(before, after.reverse());
  assert.equal(OfferCandidateSchema.safeParse({ ...listing, quoteEvidence: undefined }).success, false);
  assert.equal(OfferCandidateSchema.safeParse({
    ...listing, sources: [{ revision: { ...revision, editedAt: later }, links: [] }],
  }).success, false);
});

test('cross-source keys require resolved IDs and reject wildcard or unknown terms', () => {
  const resolved = (id: string) => ({ kind: 'resolved', id });
  const hotel = {
    tripType: 'hotel', destinationId: resolved('geo:city'), boardAndExtrasId: resolved('extras-none'),
    eligibility: { kind: 'unrestricted' },
    room: { propertyId: resolved('property'), roomId: resolved('room'), occupancyId: resolved('2a-1c'),
      mealPlanId: resolved('breakfast'), checkInDate: '2027-02-10', checkOutDate: '2027-02-17' },
  };
  assert.ok(strongCrossSourceKey(hotel));
  assert.equal(strongCrossSourceKey({ ...hotel, destinationId: 'geo:city' }), undefined);
  assert.equal(strongCrossSourceKey({ ...hotel, destinationId: 'any', boardAndExtrasId: 'any',
    room: { ...hotel.room, propertyId: 'any', roomId: 'any', occupancyId: 'any', mealPlanId: 'any' },
  }), undefined);
  for (const roomId of [undefined, resolved('unknown'), resolved('*'), resolved('room:any'), resolved('any')]) {
    assert.equal(strongCrossSourceKey({ ...hotel, room: { ...hotel.room, roomId } }), undefined);
  }
  assert.equal(strongCrossSourceKey({ ...hotel, tripType: 'package' }), undefined);
  assert.ok(strongCrossSourceKey({ ...hotel, tripType: 'package', flight: {
    originAirport: resolved('SVO'), destinationAirport: resolved('AYT'), itineraryId: resolved('route-1'),
    departureDate: '2027-02-10', direction: 'round-trip', returnDate: '2027-02-17',
  } }));
  assert.equal(strongCrossSourceKey({ ...hotel, eligibility: { kind: 'unknown' } }), undefined);
  const conditional = (conditionId: string) =>
    strongCrossSourceKey({ ...hotel, eligibility: { kind: 'conditional', conditionId: resolved(conditionId) } });
  assert.ok(conditional('members'));
  assert.notEqual(conditional('members'), conditional('residents'));
  assert.notEqual(conditional('members'), strongCrossSourceKey(hotel));
});

test('quote rejects contradictory certainty, malformed money and invalid ranges or party counts', () => {
  assert.equal(PriceQuoteSchema.safeParse({ ...quote, period: 'night', flightDirection: 'one-way' }).success, true);
  for (const amount of ['1e3', ' 2', '-1', '1,00', '1.', '00']) {
    assert.equal(PriceQuoteSchema.safeParse({ ...quote, original: { kind: 'exact', amount: { ...money, amount } } }).success, false);
  }
  for (const invalid of [
    { certainty: 'unknown' },
    { original: { kind: 'unknown' } },
    { original: { kind: 'range', minimum: money, maximum: { ...money, amount: '200' } } },
    { original: { kind: 'range', minimum: money, maximum: { ...money, currency: 'EUR', amount: '300' } } },
    { basis: { kind: 'specified-party', adults: 0, children: 0 } },
    { basis: { kind: 'pair', adults: 2 } },
    { fx: { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1.10', source: 'feed', asOf: now } },
  ]) assert.equal(PriceQuoteSchema.safeParse({ ...quote, ...invalid }).success, false);
});

test('estimates and scores preserve lower-bound, unknown and incomparable states', () => {
  const from = { ...quote, original: { kind: 'from', minimum: money } };
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'confirmed' }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'confirmed', inputs: [attributedQuote({ ...quote, period: 'night' })] }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'calculated', inputs: [attributedQuote(from)] }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'lower-bound', inputs: [attributedQuote(from)] }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({
    ...estimate, status: 'calculated', total: { ...money, currency: 'EUR' },
  }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'unknown' }).success, false);
  assert.equal(PriceObservationSchema.safeParse({
    id: 'obs', versionId: 'version', observedAt: now, revision,
    quote: { ...quote, original: { kind: 'unknown' }, certainty: 'unknown' },
  }).success, false);
  assert.equal(DealScoreSchema.safeParse({ status: 'incomparable', observationIds: [], explanation: 'different basis' }).success, true);
  assert.equal(DealScoreSchema.safeParse({ status: 'scored', score: 0, observationIds: [], explanation: 'none', fx: [] }).success, false);
  const match = {
    matchId: 'match', profileId: 'profile', versionId: 'version', estimate: { status: 'unknown', explanation: 'room unknown' },
    reasons: [{ constraint: 'rooms', priority: 'hard', outcome: 'unknown', explanation: 'room unknown' }],
  };
  assert.equal(OfferMatchSchema.safeParse({ ...match, status: 'needs-evidence' }).success, true);
  assert.equal(OfferMatchSchema.safeParse({ ...match, status: 'eligible' }).success, false);
});

test('profiles preserve zero and enforce real dates, room coverage and notification bounds', () => {
  const profile = {
    id: 'profile', hard: { maxFlightStops: 0, transferIncluded: false }, preferred: {},
    travelers: [{ id: 'adult', role: 'adult', age: { kind: 'dob', dateOfBirth: '1990-01-01' } },
      { id: 'infant', role: 'child', age: { kind: 'age', years: 0, asOf: '2026-12-14' } }],
    rooms: [{ id: 'room', travelerIds: ['adult', 'infant'] }],
    notifications: { timeZone: 'Europe/Moscow', mode: { kind: 'digest', localTime: '09:30' },
      quietHours: { start: '22:00', end: '07:00' } },
  };
  assert.equal(SearchProfileSchema.parse(profile).hard.maxFlightStops, 0);
  assert.equal(SearchProfileSchema.parse(profile).preferred.maxFlightStops, undefined);
  for (const invalid of [
    { hard: { departureDates: { from: '2027-02-29' } } },
    { hard: { nights: { min: 8, max: 7 } } },
    { rooms: [{ id: 'room', travelerIds: ['adult'] }] },
    { rooms: [{ id: 'room', travelerIds: ['infant', 'stranger'] }] },
    { rooms: [...profile.rooms, { id: 'room2', travelerIds: ['infant'] }] },
    { notifications: { ...profile.notifications, quietHours: { start: '24:00', end: '07:00' } } },
  ]) assert.equal(SearchProfileSchema.safeParse({ ...profile, ...invalid }).success, false);
});

test('legacy filter activation, city matching and inclusive boundaries remain intact', () => {
  assert.equal(hasActiveFilters({ departureCities: [], arrivalCities: [] }), false);
  assert.equal(hasActiveFilters({ departureCities: [], arrivalCities: [], maxPrice: 0 }), true);
  assert.equal(matchesFilters({
    departureCities: ['Москва'], destination: '  Турция, АНТАЛЬЯ ', dateStart: '2027-02-01',
    dateEnd: '2027-02-08', nights: 7, price: 200, confidence: 1,
  }, {
    departureCities: ['москва'], arrivalCities: [' Анталья '], dateFrom: '2027-02-01',
    dateTo: '2027-02-08', minNights: 7, maxNights: 7, maxPrice: 200,
  }), true);
});

test('outbox dedups matching profiles against a captured recipient, and expiry or replacement fences writes', () => {
  const item = OutboxItemSchema.parse({
    id: 'item', recipient: { chatId: '-1009007199254740993' }, semanticOfferVersionId: 'v1',
    matches: [{ profileId: 'first', matchId: 'm1', versionId: 'v1' }], availableAt: now,
  });
  assert.equal(deliveryDedupKey(item), deliveryDedupKey({ ...item, id: 'other', matches: [{ profileId: 'second', matchId: 'm2', versionId: 'v1' }] }));
  assert.notEqual(deliveryDedupKey(item), deliveryDedupKey({ ...item, recipient: { chatId: '7' } }));
  assert.notEqual(deliveryDedupKey(item), deliveryDedupKey({ ...item, semanticOfferVersionId: 'v2' }));
  assert.equal(OutboxItemSchema.safeParse({ ...item, recipient: undefined }).success, false);
  const lease = DeliveryLeaseSchema.parse({ itemId: item.id, token: 'original', expiresAt: later });
  assert.equal(canWriteDelivery(lease, lease, now), true);
  assert.equal(canWriteDelivery(null, lease, now), false);
  assert.equal(canWriteDelivery(lease, lease, '2026-12-14T12:00:00.0001Z'), false);
  assert.equal(OutboxItemSchema.safeParse({ ...item, semanticOfferVersionId: 'different' }).success, false);
  assert.equal(DeliveryOutcomeSchema.safeParse({ status: 'terminal', reason: 'exhausted', acceptance: 'unknown' }).success, true);
  assert.equal(DeliveryOutcomeSchema.safeParse({ status: 'terminal', reason: 'exhausted' }).success, false);
  assert.equal(canWriteDelivery(lease, lease, later), false);
  assert.equal(canWriteDelivery({ ...lease, token: 'restarted' }, lease, now), false);
  assert.equal(canWriteDelivery(lease, { ...lease, itemId: 'other' }, now), false);
  assert.equal(DeliveryOutcomeSchema.safeParse({ status: 'retry', reason: 'timeout', acceptance: 'unknown', availableAt: later }).success, true);
});

test('structured LLM validates output and gates aborted or unfunded calls', async () => {
  const abort = new AbortController();
  const request = {
    purpose: { caller: 'A', useCase: 'parse-offer' } as const,
    budget: { reservationId: 'reserved', maxInputTokens: 10, maxOutputTokens: 10 },
    input: 'a post', signal: abort.signal,
  };
  let calls = 0;
  const llm = { async generate() {
    calls++;
    return { status: 'output', value: { amount: 'not a number' } } as const;
  } };
  const schema = z.strictObject({ amount: z.number() });
  assert.equal((await runStructuredLlm(llm, request, schema)).status, 'invalid-output');
  assert.equal((await runStructuredLlm(llm, { ...request, budget: { ...request.budget, maxOutputTokens: 0 } }, schema)).status, 'budget-rejected');
  let authorizationAttempts = 0;
  let providerSpend = 0;
  const deniedAdapter = { async generate() {
    const authorized = () => { authorizationAttempts++; return false; };
    if (!authorized()) return { status: 'budget-rejected' } as const;
    providerSpend++;
    return { status: 'output', value: { amount: 200 } } as const;
  } };
  assert.deepEqual(await runStructuredLlm(deniedAdapter, request, schema), { status: 'budget-rejected' });
  assert.equal(authorizationAttempts, 1);
  assert.equal(providerSpend, 0);
  abort.abort();
  assert.equal((await runStructuredLlm(llm, request, schema)).status, 'aborted');
  assert.equal(calls, 1);
});

test('revision policy is permutation independent and retains delayed originals and resolvable reverts', () => {
  const sequence = (editSequence: string, editedAt: string) => ({ ...revision, editSequence, editedAt, sequenceDomain: 'peer' });
  const first = sequence('1', '2026-12-14T12:00:03Z');
  const second = sequence('2', now);
  const mixed = { ...revision, editedAt: later };
  for (const permutation of [
    [first, second, mixed], [first, mixed, second], [mixed, first, second],
    [mixed, second, first], [second, mixed, first], [second, first, mixed],
  ]) assert.deepEqual(orderSourceRevisions(permutation), { status: 'requires-reconciliation', reason: 'mixed-metadata' });
  const original = { post, contentHash: revision.contentHash };
  const revert = { ...second, editSequence: '3' };
  const different = { ...first, contentHash: 'b'.repeat(64) };
  assert.deepEqual(orderSourceRevisions([revert, second, original, different, second]), {
    status: 'ordered', revisions: [original, different, second, revert],
  });
  assert.deepEqual(orderSourceRevisions([revision, { ...revision, contentHash: 'c'.repeat(64) }, original]), {
    status: 'requires-reconciliation', reason: 'conflicting-revisions',
  });
  assert.deepEqual(orderSourceRevisions([mixed, original, revision]), { status: 'ordered', revisions: [original, revision, mixed] });
  assert.equal(RawSourceMessageSchema.safeParse({ ...message, observedAt: '2026-12-14T12:00:00.0001Z' }).success, false);
});

test('exact estimates validate real totals, quantities, fee coverage and conditional applicability', () => {
  const usd = (amount: string) => ({ ...money, amount });
  const confirmed = { ...estimate, status: 'confirmed' };
  const calculated = { ...estimate, status: 'calculated' };
  assert.equal(FamilyEstimateSchema.safeParse(confirmed).success, true);
  const unknownCoverage = [attributedQuote({ ...quote, feeCoverage: 'unknown' })];
  assert.equal(FamilyEstimateSchema.safeParse({ ...confirmed, inputs: unknownCoverage }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: unknownCoverage }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...confirmed, status: 'lower-bound', inputs: unknownCoverage }).success, true);
  const perRoom = [attributedQuote({ ...quote, basis: { kind: 'room' } })];
  const oneGuest = { ...allocation, adults: 1, children: 0, rooms: 1 };
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: perRoom, allocations: [oneGuest] }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: perRoom,
    total: usd('400'), allocations: [{ ...oneGuest, rooms: 2 }], components: [{ ...baseComponent, quantity: 2 }],
  }).success, false);
  for (const amount of ['0', '201', '1e2']) {
    assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, total: usd(amount) }).success, false);
  }
  const nightly = { ...quote, basis: { kind: 'room' }, period: 'night', quotedParty: { adults: 2, children: 1 } };
  assert.equal(PriceQuoteSchema.safeParse(nightly).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated,
    total: usd('600.00'), inputs: [attributedQuote(nightly)], allocations: [{ ...allocation, nights: 3 }],
    components: [{ ...baseComponent, quantity: 3 }],
  }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: [attributedQuote({ ...quote, basis: { kind: 'unknown' } })] }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, total: usd('0'),
    inputs: [attributedQuote({ ...quote, original: { kind: 'exact', amount: usd('0.00') } })],
  }).success, true);
  const conditional = { ...quote, eligibility: { kind: 'conditional', conditionId: 'members' } };
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: [attributedQuote(conditional)] }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs: [attributedQuote(conditional)],
    allocations: [{ ...allocation, verifiedConditionId: 'members' }],
  }).success, true);
  const fee = { id: 'tax', label: 'City tax', basis: { kind: 'room' }, period: 'stay', amount: { kind: 'unknown' } };
  for (const status of ['required', 'unknown']) {
    const inputs = [attributedQuote({ ...quote, supplements: [{ ...fee, status }] })];
    assert.equal(FamilyEstimateSchema.safeParse({ ...confirmed, inputs }).success, false);
    assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs }).success, false);
    assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, status: 'lower-bound', inputs }).success, true);
  }
  assert.equal(FamilyEstimateSchema.safeParse({
    ...confirmed, inputs: [attributedQuote({ ...quote, supplements: [{ ...fee, status: 'included' }] })],
  }).success, true);

  const charged = { ...quote, supplements: [{ ...fee, status: 'required',
    amount: { kind: 'exact', amount: { currency: 'EUR', amount: '10.00' } } }] };
  const inputs = [attributedQuote(charged)];
  const fx = { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '12', nominal: 10,
    effectiveDate: '2026-12-14', observedAt: now, source: 'fixture' };
  const supplement = { ...baseComponent, supplementId: 'tax', currency: 'EUR', fx };
  assert.equal(FamilyEstimateSchema.safeParse({ ...calculated, inputs }).success, false);
  const withFx = { ...calculated, total: usd('212'), inputs, components: [baseComponent, supplement] };
  assert.equal(FamilyEstimateSchema.safeParse(withFx).success, true);
  const uncertainFees = [attributedQuote(charged, { ...observedPrice, state: 'uncertain', reason: 'Unclear fee' })];
  assert.equal(AttributedCandidateSchema.safeParse(uncertainFees[0]).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...withFx, inputs: uncertainFees }).success, false);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'lower-bound', inputs: uncertainFees }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...withFx, components: [baseComponent, supplement, supplement] }).success, false);
  for (const invalid of [{ ...supplement, fx: undefined }, { ...supplement, fx: { ...fx, nominal: 0 } },
    { ...supplement, fx: { ...fx, baseCurrency: 'USD', quoteCurrency: 'EUR' } }, { ...supplement, quantity: 2 }]) {
    assert.equal(FamilyEstimateSchema.safeParse({ ...withFx, components: [baseComponent, invalid] }).success, false);
  }
});

test('committed parse references scope anchorless offers and preserve observed source quotes', () => {
  const ref = { revision, parserVersion: 'mapper-v1', candidateIndex: 0 };
  const otherRevision = { ...revision, post: { ...post, messageId: '43' } };
  const candidate = {
    terms: { tripType: 'hotel', quote },
    evidence: { tripType: { state: 'observed', locators: [{ kind: 'structured', revision, field: 'trip.type' }] } },
    quoteEvidence,
    sources: [{ revision, links: ['https://example.test/offers/42'] }],
  };
  const verifiedAlbum = [
    { ...candidate.sources[0], verifiedAlbumId: 'album' },
    { revision: otherRevision, verifiedAlbumId: 'album', links: [] },
  ];
  const parseBase = { revision, parserVersion: ref.parserVersion, status: 'success' };
  const anchored = { ...candidate, identity: { post, anchor: 'stable' } };
  assert.equal(ParseResultSchema.safeParse({ ...parseBase, candidates: [anchored, anchored] }).success, false);
  const bOnly = { terms: {}, evidence: {}, sources: [{ revision: otherRevision, links: [] }] };
  assert.equal(ParseResultSchema.safeParse({ ...parseBase, candidates: [bOnly] }).success, false);
  assert.equal(ParseResultSchema.safeParse({ ...parseBase, candidates: [{ ...candidate,
    sources: [candidate.sources[0], bOnly.sources[0]],
  }] }).success, false);
  assert.equal(ParseResultSchema.safeParse({ ...parseBase, candidates: [{ ...candidate, sources: verifiedAlbum }] }).success, true);

  const attribution = AttributedCandidateSchema.parse({ ref, candidate });
  const laterParser = AttributedCandidateSchema.parse({ ref: { ...ref, parserVersion: 'mapper-v2' }, candidate });
  assert.notEqual(candidateOfferKey(attribution), candidateOfferKey(laterParser));
  const version = OfferVersionSchema.parse({
    logicalOfferId: candidateOfferKey(attribution), versionId: 'v1', terms: candidate.terms,
    evidence: candidate.evidence, quoteEvidence: candidate.quoteEvidence, contributions: [attribution],
  });
  assert.equal(OfferVersionSchema.safeParse({ ...version, contributions: [attribution, laterParser] }).success, false);
  const attributedAnchor = AttributedCandidateSchema.parse({ ref, candidate: anchored });
  const partner = { ...revision, post: { source: 'structured.partner', peerId: '1', messageId: '3' } };
  const partnerPrice = { state: 'observed', locators: [{ kind: 'structured', revision: partner, field: 'price.amount' }] };
  const nextAnchored = AttributedCandidateSchema.parse({ ref: { ...ref, revision: partner, parserVersion: 'mapper-v2' },
    candidate: { ...anchored, identity: { post: partner.post, anchor: 'partner-listing' }, evidence: { tripType: derivedTerms },
      sources: [{ revision: partner, links: ['https://partner.example/offers/3'] }],
      quoteEvidence: { ...quoteEvidence, original: partnerPrice,
        feeCoverage: { state: 'observed', locators: [{ kind: 'structured', revision: partner, field: 'price.feeCoverage' }] },
      }, terms: { ...candidate.terms,
      quote: { ...quote, original: { kind: 'exact', amount: { ...money, amount: '250' } } },
    } },
  });
  const linked = OfferVersionSchema.parse({ ...version, logicalOfferId: candidateOfferKey(attributedAnchor),
    contributions: [attributedAnchor, nextAnchored],
  });
  assert.notDeepEqual(linked.contributions[0].candidate.terms.quote, linked.contributions[1].candidate.terms.quote);
  assert.equal(linked.contributions[1].candidate.sources[0].revision.post.source, 'structured.partner');
  assert.equal(version.contributions[0].candidate.terms.quote?.original.kind, 'exact');
  assert.deepEqual(version.contributions[0].candidate.sources[0].links, candidate.sources[0].links);
  const observation = { id: 'obs', versionId: version.versionId, observedAt: now, source: attribution };
  assert.equal(PriceObservationSchema.safeParse(observation).success, true);
  const derived = { ...candidate, quoteEvidence: { ...quoteEvidence,
    original: { state: 'derived', locators: [], reason: 'conversion' },
  } };
  assert.equal(PriceObservationSchema.safeParse({ ...observation, source: { ref, candidate: derived } }).success, false);
  assert.equal(PriceObservationSchema.safeParse({ ...observation, source: { ref, candidate: {
    ...derived, terms: { ...derived.terms, quote: { ...quote, certainty: 'derived' } },
  } } }).success, false);
  const match = OfferMatchSchema.parse({ matchId: 'm', profileId: 'p', versionId: version.versionId,
    status: 'eligible', reasons: [], estimate: { status: 'unknown', explanation: 'coverage uncertain' },
  });
  const { matchId, profileId, versionId } = match;
  assert.equal(OutboxItemSchema.safeParse({ id: 'out', recipient: { chatId: '41' }, availableAt: now,
    semanticOfferVersionId: versionId, matches: [{ matchId, profileId, versionId }],
  }).success, true);
});

test('structured terms keep city-only routes and independently observed lodging dates', () => {
  const terms = { tripType: 'package', originId: 'geo:moscow', departureDate: '2027-01-02', returnDate: '2027-01-09',
    checkInDate: '2027-01-03', checkOutDate: '2027-01-08' };
  const evidence = Object.fromEntries(Object.keys(terms).map((field) => [field,
    { state: 'observed', locators: [{ kind: 'structured', field, revision }] }]));
  const candidate = { terms, evidence, sources: [{ revision, links: [] }] };
  assert.equal(OfferCandidateSchema.parse(candidate).terms.nights, undefined);
  assert.equal(OfferCandidateSchema.parse(candidate).terms.originAirport, undefined);
  assert.equal(OfferCandidateSchema.safeParse({ ...candidate, terms: { ...terms, returnDate: '2027-01-01' } }).success, false);
  assert.equal(OfferCandidateSchema.safeParse({ ...candidate, terms: { ...terms, checkOutDate: '2027-01-02' } }).success, false);
});

test('flight-only profiles reject duplicate types and allow birth on the last departure date', () => {
  const profile = {
    id: 'p', hard: { tripTypes: ['flight'], departureDates: { to: '2027-01-02' }, originIds: ['geo:moscow'] },
    preferred: {}, rooms: [], notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
  };
  const travelers = (dateOfBirth: string) => [{ id: 'child', role: 'child', age: { kind: 'dob', dateOfBirth } }];
  assert.equal(SearchProfileSchema.safeParse({ ...profile, travelers: travelers('2027-01-02') }).success, true);
  assert.equal(SearchProfileSchema.safeParse({ ...profile, travelers: travelers('2027-01-03') }).success, false);
  assert.equal(SearchProfileSchema.safeParse({ ...profile, hard: { ...profile.hard, tripTypes: ['flight', 'flight'] },
    travelers: travelers('2027-01-02'),
  }).success, false);
});

test('normalized observed original requires the same attributed source amount and locator', () => {
  const source = AttributedCandidateSchema.parse(attributedQuote(quote));
  const version = {
    logicalOfferId: candidateOfferKey(source), versionId: 'v1', evidence: {}, quoteEvidence,
    terms: { tripType: 'hotel', quote }, contributions: [source],
  };
  const withAmount = (amount: string, currency = 'USD') => ({
    ...version, terms: { ...version.terms, quote: { ...quote, original: { kind: 'exact', amount: { amount, currency } } } },
  });
  const withTripEvidence = { tripType: derivedTerms };
  assert.equal(OfferVersionSchema.safeParse({ ...withAmount('999'), evidence: withTripEvidence }).success, false);
  assert.equal(OfferVersionSchema.safeParse({ ...withAmount('200', 'EUR'), evidence: withTripEvidence }).success, false);
  assert.equal(OfferVersionSchema.safeParse({ ...withAmount('200'), evidence: withTripEvidence }).success, true);
  assert.equal(OfferVersionSchema.safeParse({ ...withAmount('200'), evidence: withTripEvidence,
    quoteEvidence: { ...quoteEvidence, original: coverageObservation },
  }).success, false);
  const transformed = withAmount('999');
  const derivedVersion = { ...transformed, evidence: withTripEvidence,
    terms: { ...transformed.terms, quote: { ...transformed.terms.quote, certainty: 'derived' } },
    quoteEvidence: { ...quoteEvidence, original: { ...observedPrice, state: 'derived', reason: 'Source amount transformed' } },
  };
  assert.equal(OfferVersionSchema.safeParse(derivedVersion).success, true);
  const requestMessage = RawSourceMessageSchema.parse({ ...message, caption: 'Quote on request', entities: [] });
  const requestLocator = { kind: 'text', revision, field: 'caption', span: { start: 0, end: 16 } } as const;
  assert.equal(resolvesEvidenceLocator(requestLocator, requestMessage), true);
  const onRequest = AttributedCandidateSchema.parse({
    ...source,
    candidate: {
      ...source.candidate,
      terms: { quote: { ...quote, original: { kind: 'unknown' }, certainty: 'unknown' } },
      quoteEvidence: { ...quoteEvidence, original: { state: 'unknown', locators: [requestLocator], reason: 'Quote on request' } },
    },
  });
  assert.equal(OfferVersionSchema.safeParse({
    ...derivedVersion,
    contributions: [onRequest],
    quoteEvidence: { ...quoteEvidence, original: { ...derivedVersion.quoteEvidence.original, locators: [requestLocator] } },
  }).success, false);

  const range = (minimum: string, maximum: string) => ({ ...quote, original: {
    kind: 'range', minimum: { ...money, amount: minimum }, maximum: { ...money, amount: maximum },
  } });
  const rangeSource = AttributedCandidateSchema.parse(attributedQuote(range('200', '300.00')));
  const withRange = (minimum: string, maximum: string) => ({
    ...version, evidence: withTripEvidence, terms: { ...version.terms, quote: range(minimum, maximum) },
    contributions: [rangeSource],
  });
  assert.equal(OfferVersionSchema.safeParse(withRange('200.00', '300')).success, true);
  assert.equal(OfferVersionSchema.safeParse(withRange('201', '300')).success, false);
  assert.equal(OfferVersionSchema.safeParse(withRange('200', '301')).success, false);
});

test('structured mapping resolves only own captured facts on the exact revision', () => {
  const snapshot = RawSourceMessageSchema.parse({
    revision, postedAt: now, observedAt: now, entities: [], links: [],
    structuredFacts: { 'price.amount': '200.00', 'price.feeCoverage': true },
  });
  const priceLocator = { kind: 'structured', revision, field: 'price.amount' } as const;
  const attribution = attributedQuote(quote);
  const candidate = { ...attribution.candidate, quoteEvidence: { ...quoteEvidence,
    original: { state: 'observed', locators: [priceLocator] },
  } };
  assert.equal(ParseResultSchema.safeParse({ revision, parserVersion: 'structured-v1',
    status: 'success', candidates: [candidate],
  }).success, true);
  assert.equal(resolvesEvidenceLocator(priceLocator, snapshot), true);
  assert.equal(resolvesEvidenceLocator({ ...priceLocator, field: 'price.feeCoverage' }, snapshot), true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'confirmed',
    inputs: [{ ...attribution, candidate }],
  }).success, true);
  assert.equal(FamilyEstimateSchema.safeParse({ ...estimate, status: 'confirmed',
    inputs: [{ ...attribution, candidate: { ...candidate, quoteEvidence: { ...candidate.quoteEvidence, feeCoverage: undefined } } }],
  }).success, false);
  assert.equal(resolvesEvidenceLocator({ ...priceLocator, field: 'price.nonexistent' }, snapshot), false);
  assert.equal(resolvesEvidenceLocator({ ...priceLocator, field: 'constructor' }, snapshot), false);
  const inherited = Object.create({ 'price.amount': '200' }) as Record<string, string>;
  assert.equal(resolvesEvidenceLocator(priceLocator, { ...snapshot, structuredFacts: inherited }), false);
  assert.equal(resolvesEvidenceLocator(priceLocator, RawSourceMessageSchema.parse({
    ...snapshot, structuredFacts: inherited,
  })), false);
  assert.equal(resolvesEvidenceLocator({ ...priceLocator, revision: { ...revision, editedAt: later } }, snapshot), false);
  const caption = RawSourceMessageSchema.parse(message);
  assert.equal(resolvesEvidenceLocator({ kind: 'text', revision, field: 'caption', span: { start: 3, end: 7 } }, caption), true);
  assert.equal(resolvesEvidenceLocator({ kind: 'text', revision, field: 'caption', span: { start: 1, end: 2 } }, caption), false);
});

test('normalized lodging nights use calendar days while contradictory candidates retain evidence', () => {
  const dates = { tripType: 'package', departureDate: '2027-01-02', returnDate: '2027-01-09',
    checkInDate: '2027-01-03', checkOutDate: '2027-01-08' };
  const candidate = { terms: { ...dates, nights: 1 },
    evidence: Object.fromEntries([...Object.keys(dates), 'nights'].map((key) => [key, derivedTerms])),
    sources: [{ revision, links: [] }],
  };
  const source = AttributedCandidateSchema.parse({ ref: { revision, parserVersion: 'mapper', candidateIndex: 0 }, candidate });
  const version = { logicalOfferId: candidateOfferKey(source), versionId: 'v1', contributions: [source] };
  assert.equal(OfferVersionSchema.safeParse({ ...version, terms: candidate.terms, evidence: candidate.evidence }).success, false);
  assert.equal(OfferVersionSchema.safeParse({ ...version, terms: { ...dates, nights: 5 }, evidence: candidate.evidence }).success, true);
  assert.equal(OfferVersionSchema.safeParse({ ...version, terms: dates,
    evidence: Object.fromEntries(Object.keys(dates).map((key) => [key, derivedTerms])),
  }).success, true);
  assert.equal(OfferVersionSchema.safeParse({ ...version, evidence: candidate.evidence, terms: {
    ...dates, departureDate: '2027-03-13', returnDate: '2027-03-15',
    checkInDate: '2027-03-13', checkOutDate: '2027-03-15', nights: 2,
  } }).success, true);
});
