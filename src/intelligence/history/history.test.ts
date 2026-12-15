import { isDeepStrictEqual } from 'node:util';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  DealScoreSchema, OfferVersionSchema, ParseResultSchema, PriceObservationSchema, RawSourceMessageSchema,
  type EvidenceLocator, type OfferCandidate, type PriceObservation, type PriceQuote, type RawSourceMessage,
} from '../../domain';
import { analyzePriceHistory, type CommittedObservationFacts, type HistoryAuthority } from './index';

type Terms = OfferCandidate['terms'];
type Fact = NonNullable<RawSourceMessage['structuredFacts']>[string];

function fixture() {
  const committed = new Map<string, CommittedObservationFacts>();
  const authority: HistoryAuthority = {
    committed: ({ id }) => committed.get(id),
    verifyClaim: ({ path, value, excerpts }) => excerpts.length === 1
      && typeof excerpts[0].value === 'string'
      && isDeepStrictEqual(JSON.parse(excerpts[0].value), value)
      && excerpts[0].locator.field === key(path),
    normalizeId: ({ path, value, excerpts }) => ({ kind: 'resolved', id: path === 'terms.baggageAllowance'
      ? String(excerpts[0].raw.structuredFacts?.baggage) : typeof value === 'string' ? value : 'resort-tax' }),
  };
  function key(path: string): string {
    return path.replace(/\["[a-z]+"\]/, '').replace(/[^a-zA-Z.]/g, '');
  }

  function add(id: string, amount: string, observedAt: string, options: {
    peer?: string; anchor?: string; changes?: Partial<Terms>; quote?: Partial<PriceQuote>; currency?: string;
    sequence?: string | null; sequenceDomain?: string; editedAt?: string; logicalId?: string; baggage?: string | null; normalizedProperty?: string; versionId?: string; syndicated?: PriceObservation;
    albumPrice?: boolean; albumSibling?: boolean; albumEditedAt?: string; primaryFrom?: PriceObservation;
    uncertainTerm?: { field: 'transferIncluded' | 'hotelStars' | 'flightStops' | 'checkedBags' | 'nights'; value: unknown };
    normalizedTransfer?: boolean; separateTransferFact?: boolean;
    wrongOriginal?: boolean; wrongRawRevision?: boolean; omitVersionMember?: boolean;
  } = {}): PriceObservation {
    const post = { source: 'telegram', peerId: options.peer ?? '1', messageId: '1' };
    const freshRevision = { post, contentHash: (committed.size + 1).toString(16).padStart(64, '0'),
      editSequence: options.sequence === null ? undefined : options.sequence ?? String(committed.size + 1),
      sequenceDomain: options.sequence === null ? undefined : options.sequenceDomain ?? 'sequence',
      editedAt: options.editedAt };
    const revision = options.primaryFrom?.source.ref.revision ?? freshRevision;
    const priceRevision = options.albumPrice ? { ...freshRevision, post: { ...post, messageId: '2' }, editedAt: options.albumEditedAt ?? freshRevision.editedAt } : revision;
    const additionalRevision = { ...freshRevision, post: { ...post, messageId: '3' } };
    const facts: Record<string, Fact> = {};
    const evidence = (path: string, value: unknown) => {
      facts[key(path)] = JSON.stringify(value);
      const locator: EvidenceLocator = { kind: 'structured', revision: path === 'quote.original' ? priceRevision : revision, field: key(path) };
      return { state: 'observed' as const, locators: [locator] };
    };
    const quote: PriceQuote = {
      original: { kind: 'exact', amount: { amount, currency: options.currency ?? 'EUR' } },
      certainty: 'observed', basis: { kind: 'specified-party', adults: 2, children: 0 }, period: 'stay',
      flightDirection: 'round-trip', eligibility: { kind: 'unrestricted' }, feeCoverage: 'complete',
      supplements: [], ...options.quote,
    };
    const { basis, period, flightDirection, eligibility, feeCoverage, quotedParty, supplements } = quote;
    const terms: Terms = { tripType: 'package', originId: 'london', destinationId: 'tenerife', originAirport: 'LGW',
      destinationAirport: 'TFS', itineraryId: 'london-tenerife-direct', boardAndExtrasId: 'standard',
      departureDate: '2027-01-15', returnDate: '2027-01-22', checkInDate: '2027-01-15', checkOutDate: '2027-01-22',
      nights: 7, propertyId: 'beach-hotel', roomId: 'double', occupancyId: 'two-adults',
      mealPlanId: 'breakfast', transferIncluded: false, ...options.changes };
    const termEvidence: OfferCandidate['evidence'] = Object.fromEntries(Object.entries(terms).filter(([, value]) => value !== undefined).map(([name, value]) =>
      [name, evidence(`terms.${name}`, value)]));
    if (options.baggage !== null) facts.baggage = options.baggage ?? 'carry-on-only';
    if (options.uncertainTerm) {
      const { field, value } = options.uncertainTerm;
      termEvidence[field] = { state: 'uncertain', reason: 'Ambiguous source wording',
        locators: evidence(`terms.${field}`, value).locators };
    }
    const versionEvidence = { ...termEvidence };
    if (options.normalizedTransfer !== undefined) {
      versionEvidence.transferIncluded = options.separateTransferFact
        ? evidence('terms.normalizedTransferIncluded', options.normalizedTransfer)
        : { state: 'observed', locators: termEvidence.transferIncluded!.locators };
    }
    if (options.normalizedProperty) {
      delete terms.propertyId;
      delete termEvidence.propertyId;
      versionEvidence.propertyId = evidence('terms.propertyId', options.normalizedProperty);
    }
    const candidate: OfferCandidate = {
      terms: { ...terms, quote }, evidence: termEvidence,
      identity: { post, anchor: options.anchor ?? 'same-title' },
      quoteEvidence: {
        original: evidence('quote.original', options.wrongOriginal ? 'unrelated raw fact' : quote.original),
        basis: evidence('quote.basis', basis),
        quotedParty: quotedParty && evidence('quote.quotedParty', quotedParty),
        period: evidence('quote.period', period), flightDirection: evidence('quote.flightDirection', flightDirection),
        eligibility: evidence('quote.eligibility', eligibility), feeCoverage: evidence('quote.feeCoverage', feeCoverage),
        supplements: supplements.map((fee) => {
          const path = `quote.supplements[${JSON.stringify(fee.id)}]`;
          const status = evidence(`${path}.status`, fee.status);
          const identityFact = JSON.stringify({ id: fee.id, label: fee.label });
          facts[key(`${path}.identity`)] = identityFact;
          status.locators.push({ kind: 'structured', revision, field: key(`${path}.identity`) });
          const amount = fee.amount.kind === 'unknown'
            ? { state: 'unknown' as const, reason: 'No separate amount stated', locators: [] }
            : evidence(`${path}.amount`, fee.amount);
          return { id: fee.id, status, basis: evidence(`${path}.basis`, fee.basis),
            period: evidence(`${path}.period`, fee.period), amount };
        }),
      },
      sources: options.albumPrice ? [{ revision, links: [], verifiedAlbumId: 'album' },
        { revision: priceRevision, links: [], verifiedAlbumId: 'album' },
        ...(options.albumSibling ? [{ revision: additionalRevision, links: [], verifiedAlbumId: 'album' }] : [])]
        : [{ revision, links: [] }],
    };
    const parserVersion = options.primaryFrom ? `album-${id}` : 'test';
    const parse = ParseResultSchema.parse({ revision, parserVersion, status: 'success', candidates: [candidate] });
    assert.equal(parse.status, 'success');
    const source = { ref: { revision, parserVersion, candidateIndex: 0 }, candidate };
    const versionId = options.versionId ?? `version-${id}`;
    const version = OfferVersionSchema.parse({ logicalOfferId: options.logicalId ?? 'listing', versionId,
      terms: { ...candidate.terms, ...(options.normalizedProperty ? { propertyId: options.normalizedProperty } : {}), transferIncluded: options.normalizedTransfer ?? candidate.terms.transferIncluded }, evidence: versionEvidence, quoteEvidence: candidate.quoteEvidence,
      contributions: [source] });
    if (options.omitVersionMember) version.contributions[0].ref.candidateIndex = 1;
    const raw = RawSourceMessageSchema.parse({ revision: options.wrongRawRevision
      ? { ...revision, contentHash: 'f'.repeat(64) } : revision,
    postedAt: options.editedAt ?? observedAt, observedAt, structuredFacts: facts, entities: [], links: [],
      albumId: options.albumPrice ? 'album' : undefined });
    const observation = PriceObservationSchema.parse({ id, versionId, observedAt, source });
    const primaryRaw = options.primaryFrom ? committed.get(options.primaryFrom.id)!.revisions[0] : raw;
    const origin = options.syndicated;
    const originSnapshot = origin?.source.candidate.sources.map(({ revision }) => revision) ?? [];
    const originRaw = origin ? committed.get(origin.id)!.revisions : [];
    const originPrice = origin?.source.candidate.quoteEvidence!.original.locators.map(({ revision }) => revision) ?? [];
    const localRaw = options.albumPrice ? [primaryRaw, { ...raw, revision: priceRevision },
      ...(options.albumSibling ? [{ ...raw, revision: additionalRevision }] : [])] : [primaryRaw];
    committed.set(id, { observation, parse, version, revisions: [...localRaw, ...originRaw],
      anchorVerified: true, logicalOfferVerified: Boolean(options.logicalId),
      syndicationOrigin: origin && { offer: origin.source.candidate.identity!, primary: origin.source.ref.revision,
        priceRevisions: originPrice, snapshotRevisions: originSnapshot, materialRevisions: [origin.source.ref.revision, ...originPrice] } });
    return observation;
  }
  const verifyClaim = authority.verifyClaim;

  authority.verifyClaim = (claim) => claim.path === 'terms.baggageAllowance'
    ? typeof claim.excerpts[0]?.raw.structuredFacts?.baggage === 'string'
    : claim.path.includes('quote.supplements[')
    ? claim.excerpts.some((excerpt) => excerpt.locator.field === key(claim.path)
      && typeof excerpt.value === 'string' && isDeepStrictEqual(JSON.parse(excerpt.value), claim.value))
    : verifyClaim(claim);
  return { add, authority, committed };
}

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T12:00:00Z`;

test('scenario 10: retains chronological updates and detects the drop against the latest comparable prior', () => {
  const { add, authority, committed } = fixture();
  const first = add('first', '200', day(1));
  const second = add('second', '100', day(2));
  const repeated = add('repeat', '100.00', day(3));
  const now = add('now', '90', day(4));
  const future = add('future', '40', day(5));
  const sameTick = add('same-tick', '3', '2026-12-04T15:00:00+03:00', { peer: '2' });
  const replay = { ...first, id: 'replayed-old-revision', observedAt: '2026-12-03T13:00:00Z' };
  committed.set(replay.id, committed.get(first.id)!);
  const result = analyzePriceHistory(now, [now, future, sameTick, repeated, second, replay, first], authority,
    { minimumDropPercent: 10 });
  assert.deepEqual(result.samples.map(({ id }) => id), ['first', 'second']);
  assert.equal(result.latestPrior?.id, 'second');
  assert.deepEqual(result.drop, { status: 'detected', percent: '10' });
  assert.deepEqual(analyzePriceHistory(now, [first, second], authority, { minimumDropPercent: 0 }).drop,
    { status: 'detected', percent: '10' });
  assert.deepEqual(analyzePriceHistory(now, [first, second], authority, { minimumDropPercent: 10.000001 }).drop,
    { status: 'below-threshold', percent: '10' });
  const reverted = add('reverted', '200.00', day(6));
  assert.deepEqual(analyzePriceHistory(reverted, [second, first], authority).samples.map(({ id }) => id),
    ['first', 'second']);
  assert.equal(analyzePriceHistory(reverted, [second, first], authority, { minimumDropPercent: 10 }).drop?.status,
    'no-drop');
  assert.equal(analyzePriceHistory(reverted, [second, first], authority, { minimumDropPercent: 0 }).drop?.status,
    'no-drop');
});

test('scenario 18: insufficient or zero historical prices never produce an invented discount', () => {
  const { add, authority } = fixture();
  const zero = add('zero', '0.00', day(1));
  const secondZero = add('second-zero', '0', day(2), { peer: '2' });
  const current = add('current', '1', day(3));
  const empty = analyzePriceHistory(current, [], authority, { minimumDropPercent: 10 });

  assert.equal(empty.score.status, 'sparse');
  assert.equal(empty.drop?.status, 'unavailable');
  const sparse = analyzePriceHistory(current, [zero], authority, { minimumDropPercent: 10 });
  assert.equal(sparse.score.status, 'sparse');
  assert.equal(sparse.median, undefined);
  assert.equal(sparse.belowMedianPercent, undefined);
  assert.equal(sparse.drop?.status, 'unavailable');
  const zeros = analyzePriceHistory(current, [secondZero, zero], authority, { minimumDropPercent: 10 });
  assert.deepEqual(zeros.median, { currency: 'EUR', amount: '0' });
  assert.equal(zeros.belowMedianPercent, undefined);
  assert.equal(zeros.drop?.status, 'unavailable');
});

test('scenario 24: explains good value from observed history with deterministic ties and equal-title distinct sources', () => {
  const { add, authority } = fixture();
  const a = add('a', '12.001', day(1), { peer: '1' });
  const b = add('b', '12.002', '2026-12-01T15:00:00+03:00', { peer: '2' });
  const current = add('current', '10', day(2), { peer: '3' });
  const policy = { minimumDropPercent: 15 };
  const result = analyzePriceHistory(current, [b, a, { ...b, observedAt: day(1) }], authority, policy);
  assert.equal(DealScoreSchema.safeParse(result.score).success, true);
  assert.equal(result.score.status, 'scored');
  assert.match(result.score.explanation, /Observed EUR 10; median EUR 12\.0015 across 2 earlier quotes/);
  assert.deepEqual(result.score.observationIds, ['current', 'a', 'b']);
  assert.equal(result.latestPrior?.id, 'b');
  assert.deepEqual(result.median, { currency: 'EUR', amount: '12.0015' });
  assert.equal(result.pricePercentile, 0);
  assert.equal(result.belowMedianPercent, '16.67');
  assert.deepEqual(result, analyzePriceHistory(current, [{ ...b, observedAt: day(1) }, a, b], authority, policy));
});

test('scenario 25: price units, terms, currencies and fee changes cannot enter a comparable cohort', () => {
  const { add, authority } = fixture();
  const fee: PriceQuote['supplements'][number] = { id: 'tax', label: 'Resort tax', status: 'required',
    amount: { kind: 'exact', amount: { currency: 'EUR', amount: '2' } }, basis: { kind: 'room' }, period: 'stay' };
  const current = add('current', '80', day(3), { sequence: '2', quote: { supplements: [fee] } });
  const prior = add('prior', '100', day(1), { sequence: '1', quote: { supplements: [fee] } });
  const mismatch = [
    add('basis', '120', day(2), { peer: '3', quote: { basis: { kind: 'adult' }, quotedParty: { adults: 2, children: 0 }, supplements: [fee] } }),
    add('party', '120', day(2), { peer: '4', quote: { basis: { kind: 'specified-party', adults: 2, children: 1 }, supplements: [fee] } }),
    add('currency', '120', day(2), { peer: '5', currency: 'USD' }),
    add('room', '120', day(2), { peer: '6', changes: { roomId: 'suite' }, quote: { supplements: [fee] } }),
    add('itinerary', '120', day(2), { peer: '7', changes: { itineraryId: 'connection' }, quote: { supplements: [fee] } }),
    add('date', '120', day(2), { peer: '8', changes: { departureDate: '2027-01-14' }, quote: { supplements: [fee] } }),
    add('period', '120', day(2), { peer: '9', quote: { period: 'night', supplements: [fee] } }),
    add('conditional', '120', day(2), { peer: '10', quote: { eligibility: { kind: 'conditional', conditionId: 'resident' }, supplements: [fee] } }),
    add('fee', '120', day(2), { peer: '11', quote: { supplements: [{ ...fee, amount: { kind: 'exact', amount: { currency: 'EUR', amount: '3' } } }] } }),
  ];
  const result = analyzePriceHistory(current, [...mismatch, prior], authority, { minimumDropPercent: 15 });
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  assert.equal(result.latestPrior?.id, 'prior');
  assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
  assert.equal(analyzePriceHistory(current, mismatch, authority).score.status, 'incomparable');
});

test('valid locator shape alone, wrong raw revision and absent committed membership fail verification', () => {
  const { add, authority, committed } = fixture();
  const valid = add('valid', '120', day(1));
  const wrongOriginal = add('wrong-original', '120', day(1), { wrongOriginal: true });
  const wrongRevision = add('wrong-revision', '120', day(1), { wrongRawRevision: true });
  const wrongMember = add('wrong-member', '120', day(1), { omitVersionMember: true });
  const wrongParse = add('wrong-parse', '120', day(1));
  const snapshot = committed.get(wrongParse.id)!;
  committed.set(wrongParse.id, { ...snapshot, parse: { ...snapshot.parse, candidates: [] } });
  const current = add('current', '70', day(2));
  const result = analyzePriceHistory(current, [wrongOriginal, wrongRevision, wrongMember, wrongParse, valid], authority);
  assert.deepEqual(result.samples.map(({ id }) => id), ['valid']);
  assert.equal(result.excluded.length, 4);
  assert.equal(analyzePriceHistory(current, [{ ...valid, id: current.id }], authority).score.status, 'sparse');
});

test('same-source same-tick conflicts cannot supply a drop baseline or be resolved by input order', () => {
  const { add, authority } = fixture();
  const earlier = add('earlier', '200', day(1));
  const a = add('a', '100', day(2));
  const b = add('b', '75', '2026-12-02T15:00:00+03:00');
  const current = add('current', '90', day(3));
  const options = { minimumDropPercent: 10, lookbackMs: 172_800_000 };
  const result = analyzePriceHistory(current, [a, earlier, b], authority, options);
  assert.deepEqual(result.samples.map(({ id }) => id), ['earlier']);
  assert.equal(result.drop?.status, 'unavailable');
  assert.deepEqual(result, analyzePriceHistory(current, [b, a, earlier], authority, options));
  assert.equal(analyzePriceHistory(current, [earlier], authority, { lookbackMs: 172_799_999 }).samples.length, 0);
});

test('dedup preserves unverified anchors, real reversions and exact decimals beyond number precision', () => {
  const { add, authority, committed } = fixture();
  const a = add('a', '9007199254740993.0000001', day(1));
  const b = add('b', '9007199254740993.000000100', day(2));
  const current = add('current', '9007199254740993.0000000', day(3));
  assert.equal(analyzePriceHistory(current, [b, a], authority).score.status, 'sparse');
  committed.set(b.id, { ...committed.get(b.id)!, anchorVerified: false });
  assert.deepEqual(analyzePriceHistory(current, [b, a], authority).median,
    { amount: '9007199254740993.0000001', currency: 'EUR' });
  const reverted = add('reverted', '9007199254740993.0000001', day(4));
  const next = add('next', '9007199254740994', day(5));
  assert.deepEqual(analyzePriceHistory(next, [reverted, a, current], authority).samples.map(({ id }) => id),
    ['a', 'current', 'reverted']);
});

test('scenario 10 review: a recent repeat refreshes drop lookback and unrelated offers cannot set the drop', () => {
  const { add, authority, committed } = fixture();
  const first = add('first', '100', day(1));
  const repeat = add('repeat', '100.00', day(3));
  const unrelated = add('unrelated', '200', '2026-12-03T13:00:00Z', { peer: '2' });
  const current = add('current', '90', day(4));
  const history = [unrelated, first, repeat];
  const policy = { minimumDropPercent: 5, lookbackMs: 86_400_000 };
  const result = analyzePriceHistory(current, history, authority, policy);
  assert.equal(result.dropPrior?.id, 'repeat');
  assert.deepEqual(result.drop, { status: 'detected', percent: '10' });
  assert.deepEqual(result.samples.map(({ id }) => id), ['unrelated']);
  assert.deepEqual(analyzePriceHistory(current, history, authority, { minimumDropPercent: 20 }).drop,
    { status: 'below-threshold', percent: '10' });
  assert.equal(analyzePriceHistory(current, [unrelated], authority, policy).drop?.status, 'unavailable');
  const freshSameCandidate = { ...first, id: 'repeat-same-candidate', observedAt: day(3) };
  committed.set(freshSameCandidate.id, { ...committed.get(first.id)!, observation: freshSameCandidate });
  assert.equal(analyzePriceHistory(current, [first, freshSameCandidate], authority, policy).dropPrior?.id,
    freshSameCandidate.id);
  const unchanged = add('unchanged', '90.00', day(5));
  assert.deepEqual(analyzePriceHistory(unchanged, [current, unrelated], authority, policy).drop, { status: 'no-drop' });
});

test('scenario 10 review: contradictory same-offer quotes at the current instant prevent a drop', () => {
  const { add, authority } = fixture();
  const prior = add('prior', '100', day(1));
  const current = add('current', '80', day(2));
  const conflict = add('conflict', '120', '2026-12-02T15:00:00+03:00');
  assert.equal(analyzePriceHistory(current, [prior, conflict], authority, { minimumDropPercent: 5 }).drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(current, [prior], authority, { minimumDropPercent: 5 }).drop,
    { status: 'detected', percent: '20' });
});

test('scenario 10 review: source order wins over a late backfill and mixed ordering fails closed', () => {
  const { add, authority } = fixture();
  const recent = add('two', '180', day(2), { sequence: '2' });
  const backfill = add('one', '260', day(3), { sequence: '1' });
  const current = add('three', '175', day(4), { sequence: '3' });
  const policy = { minimumDropPercent: 2 };
  const input = [backfill, recent];
  const result = analyzePriceHistory(current, input, authority, policy);
  assert.equal(result.dropPrior?.id, 'two');
  assert.deepEqual(result.drop, { status: 'detected', percent: '2.77' });
  assert.equal(analyzePriceHistory(current, input, authority, { ...policy, lookbackMs: 86_400_000 }).drop?.status,
    'unavailable');
  const mixed = add('mixed', '300', day(1), { sequenceDomain: 'other', sequence: '4' });
  assert.equal(analyzePriceHistory(current, [...input, mixed], authority, policy).drop?.status, 'unavailable');
  const timestampOnly = add('timestamp', '300', day(1), { sequence: null, editedAt: day(1) });
  assert.equal(analyzePriceHistory(current, [...input, timestampOnly], authority, policy).drop?.status, 'unavailable');
  const collision = add('collision', '300', day(1), { sequence: '2' });
  assert.equal(analyzePriceHistory(current, [...input, collision], authority, policy).drop?.status, 'unavailable');
});

test('scenario 18 review: authenticated unsupported prices retain their reference and IDs cannot be restamped', () => {
  const { add, authority, committed } = fixture();
  const current = add('current', '80', day(3));
  const from = add('from', '100', day(2), { quote: { original: { kind: 'from', minimum: { amount: '100', currency: 'EUR' } } } });
  const unsupported = analyzePriceHistory(from, [], authority);
  assert.equal(unsupported.score.status, 'incomparable');
  assert.deepEqual(unsupported.score.observationIds, ['from']);
  const restamped = { ...current, observedAt: day(1) };
  assert.deepEqual(analyzePriceHistory(restamped, [], authority).score.observationIds, []);
  const alias = { ...current, id: 'alias', observedAt: day(2) };
  assert.deepEqual(analyzePriceHistory(current, [alias], authority).samples, []);
  committed.set(alias.id, { ...committed.get(current.id)!, observation: alias });
  assert.deepEqual(analyzePriceHistory(current, [alias], authority).samples, []);
  assert.deepEqual(analyzePriceHistory({ ...current, observedAt: '2026-12-03T15:00:00+03:00' }, [], authority)
    .score.observationIds, ['current']);
});

test('scenario 24 review: verified syndicated copies count once and attributable normalized fields are allowed', () => {
  const { add, authority } = fixture();
  const a = add('a', '100', day(1), { peer: '2', versionId: 'syndicated' });
  const b = add('b', '100', day(2), { peer: '3', versionId: 'syndicated', syndicated: a });
  const unrelated = add('unrelated', '100', day(2), { peer: '4', versionId: 'syndicated', logicalId: 'unrelated-listing' });
  const current = add('current', '75', day(3), { normalizedProperty: 'beach-hotel' });
  const result = analyzePriceHistory(current, [b, unrelated, a], authority);
  assert.deepEqual(result.samples.map(({ id }) => id), ['a', 'unrelated']);
  assert.deepEqual(analyzePriceHistory(current, [a, unrelated, b], authority), result);
  const differentQuote = add('different-quote', '101', day(2), { peer: '5', versionId: 'syndicated' });
  assert.deepEqual(analyzePriceHistory(current, [b, differentQuote, a], authority).samples.map(({ id }) => id),
    ['a', 'different-quote']);
  assert.equal(result.score.status, 'scored');
  const denied = { ...authority, verifyClaim: (claim: Parameters<HistoryAuthority['verifyClaim']>[0]) =>
    claim.path !== 'terms.propertyId' && authority.verifyClaim(claim) };
  assert.equal(analyzePriceHistory(current, [a, b], denied).score.status, 'incomparable');
});

test('scenario 25 review: baggage allowance and fee applicability are independent comparison requirements', () => {
  const { add, authority } = fixture();
  const current = add('current', '75', day(3), { baggage: 'one-checked-23kg', sequence: '3' });
  const supported = add('supported', '100', day(1), { baggage: 'one-checked-23kg', sequence: '1' });
  const carryOn = add('carry-on', '100', day(2), { baggage: 'carry-on-only', sequence: '2' });
  const unresolved = add('unresolved', '110', day(2), { baggage: null, peer: '2' });
  assert.deepEqual(analyzePriceHistory(current, [supported, carryOn, unresolved], authority).samples.map(({ id }) => id),
    ['supported']);
  const flight: Partial<Terms> = { tripType: 'flight', checkInDate: undefined, checkOutDate: undefined,
    nights: undefined, propertyId: undefined, roomId: undefined, occupancyId: undefined, mealPlanId: undefined };
  const fee: PriceQuote['supplements'][number] = { id: 'tax', label: 'Tax', status: 'required',
    amount: { kind: 'exact', amount: { amount: '2', currency: 'EUR' } }, basis: { kind: 'room' }, period: 'stay' };
  const invalid = add('invalid', '70', day(3), { changes: flight, quote: { supplements: [fee] } });
  const valid = add('valid', '70', day(3), { changes: flight });
  assert.equal(analyzePriceHistory(invalid, [], authority).score.status, 'incomparable');
  assert.equal(analyzePriceHistory(valid, [], authority).score.status, 'sparse');
});

test('verified cross-post logical identity needs source chronology and current backfill cannot create a drop', () => {
  const { add, authority } = fixture();
  const first = add('first', '120', day(1), { logicalId: 'verified-listing', editedAt: day(1) });
  const other = add('other', '200', day(2), { peer: '3', logicalId: 'different-listing', editedAt: day(2) });
  const current = add('current', '90', day(3), { peer: '2', logicalId: 'verified-listing', editedAt: day(3) });
  const policy = { minimumDropPercent: 5 };
  assert.deepEqual(analyzePriceHistory(current, [other, first], authority, policy).drop,
    { status: 'detected', percent: '25' });
  const unresolved = add('unresolved', '100', day(2), { peer: '4', logicalId: 'verified-listing' });
  assert.equal(analyzePriceHistory(current, [first, unresolved], authority, policy).drop?.status, 'unavailable');
  const backfill = add('backfill', '100', day(4), { logicalId: 'verified-listing', editedAt: day(2) });
  assert.equal(analyzePriceHistory(backfill, [first, current], authority, policy).drop?.status, 'unavailable');
});

test('overlapping cross-post source positions have invariant ambiguous provenance even at an equal price', () => {
  const { add, authority } = fixture();
  const a1 = add('a1', '200', day(1), { logicalId: 'linked', sequence: '1', editedAt: day(1) });
  const a2 = add('a2', '100', '2026-12-01T13:00:00Z', { logicalId: 'linked', sequence: '2', editedAt: day(1) });
  const b = add('b', '100', '2026-12-01T14:00:00Z', { peer: '2', logicalId: 'linked', editedAt: day(1) });
  const now = add('now', '80', day(3), { peer: '3', logicalId: 'linked', editedAt: day(3) });
  const options = { minimumDropPercent: 10 };
  const expected = analyzePriceHistory(now, [a1, a2, b], authority, options);
  assert.equal(expected.drop?.status, 'unavailable');
  assert.equal(expected.dropPrior, undefined);
  for (const input of [[a1, b, a2], [a2, a1, b], [a2, b, a1], [b, a1, a2], [b, a2, a1]]) {
    assert.deepEqual(analyzePriceHistory(now, input, authority, options), expected);
  }
  assert.deepEqual(analyzePriceHistory(now, [a2, a1], authority, options).drop, { status: 'detected', percent: '20' });
  const proven = add('proven', '100', day(2), { peer: '4', logicalId: 'linked', editedAt: day(2) });
  assert.equal(analyzePriceHistory(now, [a1, proven, a2, b], authority, options).dropPrior?.id, 'proven');
});

test('the known raw head can supersede a current quote, and future mixed metadata is outside the query', () => {
  const { add, authority, committed } = fixture();
  const old = add('old', '100', day(1), { sequence: '1' });
  const current = add('current', '80', day(3), { sequence: '2' });
  const rawHead = add('raw-head', '120', day(2), { sequence: '3' });
  const mixed = add('future', '130', day(4), { sequence: null, editedAt: day(4) });
  const stored = committed.get(current.id)!;
  const revisions = [committed.get(rawHead.id)!.revisions[0], committed.get(mixed.id)!.revisions[0]];
  for (const raw of [revisions, [...revisions].reverse()]) {
    committed.set(current.id, { ...stored, revisions: [...stored.revisions, ...raw] });
    assert.equal(analyzePriceHistory(current, [old], authority, { minimumDropPercent: 10 }).drop?.status, 'unavailable');
  }
  committed.set(current.id, { ...stored, revisions: [...stored.revisions, revisions[1]] });
  assert.deepEqual(analyzePriceHistory(current, [old], authority, { minimumDropPercent: 10 }).drop,
    { status: 'detected', percent: '20' });
  assert.deepEqual(analyzePriceHistory(current, [mixed, old], authority, { minimumDropPercent: 10 }).drop,
    { status: 'detected', percent: '20' });
});

test('package transfer inclusion needs its own verified applicability and changes the cohort', () => {
  const { add, authority } = fixture();
  const old = add('old', '100', day(1));
  const shuttle = add('shuttle', '95', day(2), { changes: { transferIncluded: true } });
  const missing = add('missing', '70', day(3), { changes: { transferIncluded: undefined } });
  const current = add('current', '70', day(4));
  const options = { minimumDropPercent: 10 };
  assert.equal(analyzePriceHistory(missing, [old], authority, options).score.status, 'incomparable');
  assert.equal(analyzePriceHistory(current, [missing, shuttle], authority, options).drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(current, [old, shuttle, missing], authority, options).samples.map(({ id }) => id),
    ['old']);
  assert.deepEqual(analyzePriceHistory(current, [old], authority, options).drop, { status: 'detected', percent: '30' });
  const uncertain = { ...authority, verifyClaim: (claim: Parameters<HistoryAuthority['verifyClaim']>[0]) =>
    claim.path !== 'terms.transferIncluded' && authority.verifyClaim(claim) };
  assert.equal(analyzePriceHistory(current, [old], uncertain, options).drop?.status, 'unavailable');
});

test('invalid copies cannot mask persisted current-tick conflicts or valid earlier data', () => {
  const { add, authority } = fixture();
  const old = add('old', '100', day(1));
  const current = add('current', '80', day(2));
  const conflict = add('conflict', '120', '2026-12-02T15:00:00+03:00');
  const fake = { ...conflict, observedAt: day(1) };
  const fakePrior = { ...old, observedAt: day(2) };
  const options = { minimumDropPercent: 10 };
  const expected = analyzePriceHistory(current, [old, conflict, fake, fakePrior], authority, options);
  assert.equal(expected.drop?.status, 'unavailable');
  assert.equal(expected.score.status, 'incomparable');
  assert.deepEqual(analyzePriceHistory(current, [fakePrior, fake, conflict, old], authority, options), expected);
  const clean = analyzePriceHistory(current, [fakePrior, old, fake], authority, options);
  assert.deepEqual(clean.samples.map(({ id }) => id), ['old']);
  assert.deepEqual(clean.drop, { status: 'detected', percent: '20' });
});

test('alternate parsers and verified syndication do not emit a second drop for the same economic quote', () => {
  const { add, authority, committed } = fixture();
  const old = add('old', '100', day(1));
  const first = add('first', '80', day(2), { versionId: 'v80', editedAt: day(2) });
  const original = committed.get(first.id)!;
  const alternate = { ...first, id: 'alternate', observedAt: day(3),
    source: { ...first.source, ref: { ...first.source.ref, parserVersion: 'alternate-parser' } } };
  committed.set(alternate.id, { ...original, observation: alternate,
    parse: { ...original.parse, parserVersion: 'alternate-parser' },
    version: { ...original.version, contributions: [alternate.source] } });
  const copy = add('copy', '80', day(3), { peer: '2', versionId: 'v80', syndicated: first, sequence: '2', editedAt: day(3) });
  const copyPrior = add('copy-prior', '100', day(1), { peer: '2', sequence: '1', editedAt: day(1) });
  const options = { minimumDropPercent: 10 };
  assert.equal(analyzePriceHistory(alternate, [old, first], authority, options).drop?.status, 'unavailable');
  assert.equal(analyzePriceHistory(copy, [first, copyPrior], authority, options).drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(copy, [copyPrior], authority, options).drop, { status: 'detected', percent: '20' });
  const rise = add('rise', '100', day(4));
  // An actual source reversion remains a new economic event even when the published version returns.
  const revert = add('revert', '80', day(5), { versionId: 'v80' });
  assert.deepEqual(analyzePriceHistory(revert, [first, rise], authority, options).drop,
    { status: 'detected', percent: '20' });
});

test('market repeat reduction follows source revision chronology despite backfill order', () => {
  const { add, authority } = fixture();
  const first = add('first', '100', day(1), { sequence: '1' });
  const third = add('third', '200', day(2), { sequence: '3' });
  const second = add('second', '100', day(3), { sequence: '2' });
  const current = add('current', '150', day(4), { peer: '2' });
  const expected = analyzePriceHistory(current, [first, third, second], authority);
  assert.deepEqual(expected.samples.map(({ id }) => id), ['first', 'third']);
  assert.equal(expected.median?.amount, '150');
  for (const input of [[third, first, second], [third, second, first], [second, third, first]]) {
    assert.deepEqual(analyzePriceHistory(current, input, authority), expected);
  }
});

function disputedReversion() {
  const { add, authority, committed } = fixture();
  const initial = add('initial', '80', day(1), { sequence: '1' });
  // This edit was discovered after the reversion, but its source sequence is earlier.
  const disputed = add('disputed-100', '100', day(4), { sequence: '2' });
  const reversion = add('reversion', '80', day(3), { sequence: '3' });
  const repeat = add('repeat', '80.00', day(4), { sequence: '4' });
  const other = add('other', '140', day(4), { peer: '2' });
  const current = add('current', '90', day(5), { peer: '3' });
  const facts = committed.get(disputed.id)!;
  const candidate = structuredClone(disputed.source.candidate);
  const alternatePrice = { kind: 'exact' as const, amount: { amount: '120', currency: 'EUR' } };
  candidate.terms.quote!.original = alternatePrice;
  candidate.quoteEvidence!.original = { state: 'observed', locators: [{
    kind: 'structured', revision: disputed.source.ref.revision, field: 'quote.alternateOriginal',
  }] };
  const source = { candidate, ref: { ...disputed.source.ref, parserVersion: 'alternate' } };
  const conflict = { ...disputed, id: 'disputed-120', observedAt: day(2), source };
  const [raw] = facts.revisions;
  const revisions = [{ ...raw, observedAt: day(2), structuredFacts: { ...raw.structuredFacts,
    'quote.alternateOriginal': JSON.stringify(alternatePrice) } }];
  committed.set(disputed.id, { ...facts, revisions });
  committed.set(conflict.id, { ...facts, observation: conflict, revisions,
    parse: { ...facts.parse, parserVersion: source.ref.parserVersion, candidates: [candidate] },
    version: OfferVersionSchema.parse({ ...facts.version, terms: candidate.terms,
      quoteEvidence: candidate.quoteEvidence, contributions: [source] }) });
  const policy: HistoryAuthority = { ...authority, verifyClaim: (claim) =>
    claim.path === 'quote.original' && claim.excerpts[0]?.locator.field === 'quote.alternateOriginal'
      ? isDeepStrictEqual(JSON.parse(String(claim.excerpts[0].value)), claim.value)
      : authority.verifyClaim(claim) };
  return { initial, disputed, conflict, reversion, repeat, other, current, authority: policy, committed };
}

test('a disputed source position breaks market repeat suppression inside the lookback', () => {
  const { initial, disputed, conflict, reversion, repeat, other, current, authority } = disputedReversion();
  const options = { lookbackMs: 4 * 86_400_000 };
  const result = analyzePriceHistory(current, [repeat, disputed, reversion, initial, conflict], authority, options);
  assert.deepEqual(result.samples.map(({ id }) => id), ['initial', 'reversion']);
  assert.equal(result.score.status, 'scored');
  assert.equal(result.median?.amount, '80');
  for (const row of [disputed, conflict]) {
    assert.deepEqual(result.excluded.filter(({ observationId }) => observationId === row.id),
      [{ observationId: row.id, reason: 'Conflicting quotes at one source position' }]);
  }
  assert.ok(result.excluded.some(({ observationId, reason }) => observationId === repeat.id
    && reason === 'Repeated equal source observation'));

  const agreed = analyzePriceHistory(current, [other, initial, reversion, repeat], authority, options);
  assert.deepEqual(agreed.samples.map(({ id }) => id), ['initial', 'other']);
  const undisputed = analyzePriceHistory(current, [initial, conflict, reversion], authority, options);
  assert.deepEqual(undisputed.samples.map(({ id }) => id), ['initial', 'disputed-120', 'reversion']);
});

test('a reversion after a disputed position remains a market sample when the first price is outside lookback', () => {
  const { initial, disputed, conflict, reversion, repeat, other, current, authority, committed } = disputedReversion();
  const options = { lookbackMs: 2 * 86_400_000 };
  const input = [initial, disputed, conflict, reversion, repeat, other];
  const result = analyzePriceHistory(current, input, authority, options);
  assert.deepEqual(result.samples.map(({ id }) => id), ['reversion', 'other']);
  assert.equal(result.score.status, 'scored');
  assert.equal(result.median?.amount, '110');
  assert.equal(result.latestPrior?.id, 'other');
  const duplicate = { ...conflict, id: 'z-duplicate-conflict' };
  committed.set(duplicate.id, { ...committed.get(conflict.id)!, observation: duplicate });
  const reordered = analyzePriceHistory(current, [duplicate, ...[...input].reverse(), disputed, conflict], authority, options);
  assert.deepEqual({ ...reordered, excluded: reordered.excluded.filter(({ observationId }) => observationId !== duplicate.id) },
    result);

  const noDispute = analyzePriceHistory(current, [initial, reversion, repeat, other], authority, options);
  assert.deepEqual(noDispute.samples.map(({ id }) => id), ['other']);
  assert.equal(noDispute.score.status, 'sparse');
});

test('two authenticated exact quotes with unresolved fee coverage break market repeats inside lookback', () => {
  const { initial, disputed, conflict, reversion, repeat, current, authority } = disputedReversion();
  const unresolved: HistoryAuthority = { ...authority, verifyClaim: (claim) =>
    (claim.path !== 'quote.feeCoverage' || !claim.observation.id.startsWith('disputed-'))
    && authority.verifyClaim(claim) };
  const options = { lookbackMs: 4 * 86_400_000, minimumDropPercent: 5 };
  const result = analyzePriceHistory(current, [repeat, disputed, reversion, initial, conflict], unresolved, options);
  assert.deepEqual(result.samples.map(({ id }) => id), ['initial', 'reversion']);
  assert.equal(result.median?.amount, '80');
  assert.equal(result.belowMedianPercent, undefined);
  assert.equal(result.dropPrior, undefined);
  assert.equal(result.drop?.status, 'unavailable');
  for (const row of [disputed, conflict]) {
    assert.deepEqual(result.excluded.filter(({ observationId }) => observationId === row.id).map(({ reason }) => reason),
      ['Conflicting quotes at one source position', 'Unverified quote feeCoverage']);
  }
  const unresolvedCurrent = analyzePriceHistory(conflict, [initial], unresolved, options);
  assert.equal(unresolvedCurrent.score.status, 'incomparable');
  assert.equal(unresolvedCurrent.drop?.status, 'unavailable');
  assert.deepEqual(unresolvedCurrent.samples, []);
});

test('an unresolved exact-price dispute preserves the in-window reversion with reordered and duplicate claims', () => {
  const { initial, disputed, conflict, reversion, repeat, other, current, authority, committed } = disputedReversion();
  const unresolved: HistoryAuthority = { ...authority, verifyClaim: (claim) =>
    (claim.path !== 'quote.feeCoverage' || !claim.observation.id.startsWith('disputed-'))
    && authority.verifyClaim(claim) };
  const options = { lookbackMs: 2 * 86_400_000 };
  const history = [initial, disputed, conflict, reversion, repeat, other];
  const result = analyzePriceHistory(current, history, unresolved, options);
  assert.deepEqual(result.samples.map(({ id }) => id), ['reversion', 'other']);
  assert.equal(result.score.status, 'scored');
  assert.equal(result.median?.amount, '110');
  assert.deepEqual(analyzePriceHistory(current, [...history].reverse(), unresolved, options), result);

  const duplicate = { ...conflict, id: 'disputed-120-duplicate' };
  committed.set(duplicate.id, { ...committed.get(conflict.id)!, observation: duplicate });
  const repeated = analyzePriceHistory(current, [duplicate, ...history, disputed], unresolved, options);
  assert.deepEqual({ ...repeated, excluded: repeated.excluded.filter(({ observationId }) => observationId !== duplicate.id) },
    result);

  for (const single of [[disputed], [conflict], [conflict, duplicate]]) {
    const control = analyzePriceHistory(current, [initial, ...single, reversion, repeat, other], unresolved, options);
    assert.deepEqual(control.samples.map(({ id }) => id), ['other']);
    assert.equal(control.score.status, 'sparse');
    assert.ok(control.excluded.every(({ reason }) => reason !== 'Conflicting quotes at one source position'));
  }
  const sameOffer = analyzePriceHistory(reversion, [initial, conflict], unresolved, { minimumDropPercent: 5 });
  assert.deepEqual(sameOffer.samples.map(({ id }) => id), ['initial']);
  assert.notEqual(sameOffer.dropPrior?.id, conflict.id);
  assert.notEqual(sameOffer.drop?.status, 'detected');
});

test('as-of album reconciliation includes the exact pricing member and ignores unrelated members', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1), { albumPrice: true });
  const current = add('current', '80', day(3), { albumPrice: true });
  const stored = committed.get(current.id)!;
  const pricing = stored.revisions[1];
  const edited = { ...pricing, revision: { ...pricing.revision, contentHash: 'f'.repeat(64), editSequence: '3' } };
  const wrongOrder = { ...edited, revision: { ...edited.revision, sequenceDomain: 'incomparable' } };
  const unrelated = { ...edited, revision: { ...edited.revision, post: { ...edited.revision.post, messageId: '3' } } };
  const future = { ...wrongOrder, observedAt: day(4) };
  const older = { ...edited, revision: { ...edited.revision, editSequence: '0' } };
  const options = { minimumDropPercent: 10 };
  for (const threat of [edited, wrongOrder]) {
    committed.set(current.id, { ...stored, revisions: [threat, ...stored.revisions, unrelated] });
    assert.equal(analyzePriceHistory(current, [prior], authority, options).drop?.status, 'unavailable');
  }
  for (const control of [unrelated, future, older]) {
    committed.set(current.id, { ...stored, revisions: [...stored.revisions, control] });
    assert.deepEqual(analyzePriceHistory(current, [prior], authority, options).drop, { status: 'detected', percent: '20' });
  }
});

test('a lone market quote reconciles known unpriced revisions at the cutoff', () => {
  const { add, authority, committed } = fixture();
  const disputed = add('disputed', '100', day(1), { sequence: '1' });
  const other = add('other', '200', day(2), { peer: '2' });
  const current = add('current', '150', day(3), { peer: '3' });
  const stored = committed.get(disputed.id)!;
  const raw = stored.revisions[0];
  const unpriced = { ...raw, observedAt: day(2), revision: { ...raw.revision, contentHash: 'f'.repeat(64) } };
  committed.set(disputed.id, { ...stored, revisions: [raw, unpriced] });
  const expected = analyzePriceHistory(current, [disputed, other], authority);
  assert.deepEqual(expected.samples.map(({ id }) => id), ['other']);
  assert.equal(expected.score.status, 'sparse');
  assert.deepEqual(analyzePriceHistory(current, [other, disputed], authority), expected);
  committed.set(disputed.id, { ...stored, revisions: [raw, { ...unpriced, revision: { ...unpriced.revision, editSequence: '2' } }] });
  assert.equal(analyzePriceHistory(current, [disputed, other], authority).median?.amount, '150');
});

test('the current source event cannot enter its own market cohort through a different parser', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1));
  const original = add('original', '80', day(2));
  const stored = committed.get(original.id)!;
  const current = { ...original, id: 'alternate', observedAt: day(3),
    source: { ...original.source, ref: { ...original.source.ref, parserVersion: 'alternate' } } };
  committed.set(current.id, { ...stored, observation: current, parse: { ...stored.parse, parserVersion: 'alternate' },
    version: { ...stored.version, contributions: [current.source] } });
  const expected = analyzePriceHistory(current, [prior, original], authority);
  assert.equal(expected.score.status, 'sparse');
  assert.deepEqual(expected.samples.map(({ id }) => id), ['prior']);
  assert.deepEqual(analyzePriceHistory(current, [original, prior], authority), expected);
});

test('syndication excludes the current event without collapsing a later source reversion', () => {
  const { add, authority } = fixture();
  const first = add('first', '80', day(1), { versionId: 'v80', logicalId: 'linked' });
  const prior = add('prior', '100', day(2), { logicalId: 'linked' });
  const copy = add('copy', '80', day(3), { peer: '2', versionId: 'v80', logicalId: 'linked', syndicated: first });
  const revert = add('revert', '80', day(4), { versionId: 'v80', logicalId: 'linked' });
  const expected = analyzePriceHistory(copy, [first, prior], authority);
  assert.equal(expected.score.status, 'incomparable');
  assert.deepEqual(analyzePriceHistory(copy, [prior, first], authority), expected);
  const independent = add('independent', '100', day(2), { peer: '3' });
  const fresh = analyzePriceHistory(copy, [first, independent], authority);
  assert.equal(fresh.score.status, 'sparse');
  assert.deepEqual(fresh.samples.map(({ id }) => id), ['independent']);
  const options = { minimumDropPercent: 10 };
  const reversion = analyzePriceHistory(revert, [copy, prior, first], authority, options);
  assert.deepEqual(reversion.drop, { status: 'detected', percent: '20' });
  assert.deepEqual(analyzePriceHistory(revert, [first, copy, prior], authority, options), reversion);
});

test('issued album price edits can form a new quote while the primary post remains unchanged', () => {
  const { add, authority } = fixture();
  const first = add('first', '80', day(1), { albumPrice: true, versionId: 'v80', logicalId: 'album-offer' });
  const prior = add('prior', '100', day(2), { albumPrice: true, primaryFrom: first, logicalId: 'album-offer' });
  const copy = add('copy', '80', day(3), { peer: '2', versionId: 'v80', logicalId: 'album-offer', syndicated: first });
  const current = add('current', '80', day(4),
    { albumPrice: true, primaryFrom: first, versionId: 'v80', logicalId: 'album-offer' });
  const options = { minimumDropPercent: 10 };
  const result = analyzePriceHistory(current, [copy, first, prior], authority, options);
  assert.equal(result.dropPrior?.id, 'prior', JSON.stringify(result.drop));
  assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
  assert.deepEqual(analyzePriceHistory(current, [prior, first, copy], authority, options), result);
});

test('cross-post drop chronology uses the latest material album event time', () => {
  const { add, authority } = fixture();
  const late = add('late', '100', day(4), { logicalId: 'linked', albumPrice: true, editedAt: day(1), albumEditedAt: day(4) });
  const noClock = add('no-clock', '100', day(4), { peer: '3', logicalId: 'linked', albumPrice: true });
  const prior = add('prior', '100', day(2), { peer: '4', logicalId: 'linked', albumPrice: true, editedAt: day(1), albumEditedAt: day(2) });
  const current = add('current', '80', day(5), { peer: '2', logicalId: 'linked', editedAt: day(3) });
  const options = { minimumDropPercent: 10 };
  assert.equal(analyzePriceHistory(current, [late], authority, options).drop?.status, 'unavailable');
  assert.equal(analyzePriceHistory(current, [noClock], authority, options).drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(current, [prior], authority, options).drop, { status: 'detected', percent: '20' });
});

test('copy availability may refresh an origin without moving its source time', () => {
  const { add, authority, committed } = fixture();
  const origin = add('origin', '100', day(1), { logicalId: 'linked', versionId: 'v100', editedAt: day(1) });
  const prior = add('prior', '80', day(2), { peer: '2', logicalId: 'linked', editedAt: day(2) });
  const copy = add('copy', '100', day(3), { peer: '3', logicalId: 'linked', versionId: 'v100', editedAt: day(3), syndicated: origin });
  const now = add('now', '75', day(4), { peer: '2', logicalId: 'linked', editedAt: day(4) });
  const options = { minimumDropPercent: 10, lookbackMs: 172_800_000 };
  const result = analyzePriceHistory(now, [prior, copy], authority, options);
  assert.equal(result.dropPrior?.id, 'prior');
  assert.deepEqual(result.drop, { status: 'below-threshold', percent: '6.25' });
  assert.deepEqual(analyzePriceHistory(now, [copy, prior], authority, options), result);
  assert.equal(analyzePriceHistory(now, [copy], authority, options).dropPrior?.id, 'copy');
  const stored = committed.get(copy.id)!;
  committed.set(copy.id, { ...stored, revisions: stored.revisions.slice(0, 1) });
  assert.equal(analyzePriceHistory(now, [prior, copy], authority, options).drop?.status, 'unavailable');
});

test('market reconciles material album revisions, including singleton conflicts and ordered price edits', () => {
  const { add, authority, committed } = fixture();
  const old = add('old', '100', day(1), { albumPrice: true });
  const later = add('later', '120', day(2), { albumPrice: true, primaryFrom: old });
  const independent = add('independent', '200', day(2), { peer: '2' });
  const current = add('current', '75', day(4), { peer: '3' });
  assert.equal(analyzePriceHistory(current, [later, old], authority).median?.amount, '110');
  const stored = committed.get(old.id)!;
  const raw = stored.revisions[1];
  committed.set(old.id, { ...stored, revisions: [...stored.revisions, { ...raw, observedAt: day(3),
    revision: { ...raw.revision, contentHash: 'f'.repeat(64) } }] });
  const result = analyzePriceHistory(current, [old, independent], authority);
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['independent']);
});

test('a verified reparse of an unchanged album is the same event despite a different true price locator', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1), { albumPrice: true });
  const first = add('first', '80', day(2), { albumPrice: true });
  const stored = committed.get(first.id)!;
  const candidate = structuredClone(first.source.candidate);
  const locator = candidate.quoteEvidence!.original.locators[0];
  locator.revision = first.source.ref.revision;
  const source = { candidate, ref: { ...first.source.ref, parserVersion: 'alternate-location' } };
  const current = { ...first, id: 'current', observedAt: day(3), source };
  committed.set(current.id, { ...stored, observation: current,
    parse: { ...stored.parse, parserVersion: source.ref.parserVersion, candidates: [candidate] },
    version: { ...stored.version, contributions: [source] } });
  const result = analyzePriceHistory(current, [prior, first], authority, { minimumDropPercent: 10 });
  assert.equal(result.drop?.status, 'unavailable');
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  assert.deepEqual(analyzePriceHistory(current, [first, prior], authority, { minimumDropPercent: 10 }), result);
  committed.set(current.id, { ...committed.get(current.id)!, anchorVerified: false });
  committed.set(first.id, { ...stored, anchorVerified: false });
  assert.equal(analyzePriceHistory(current, [prior, first], authority).score.status, 'scored');
});

test('a verified linked unpriced head supersedes a delayed quote only as of its observation', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1), { logicalId: 'linked', editedAt: day(1) });
  const current = add('current', '80', day(4), { logicalId: 'linked', peer: '2', editedAt: day(2) });
  const unrelated = add('unrelated', '90', day(2), { logicalId: 'unrelated', peer: '3', editedAt: day(1) });
  const options = { minimumDropPercent: 10 };
  const stored = committed.get(current.id)!;
  const raw = committed.get(prior.id)!.revisions[0];
  const head = { ...raw, observedAt: day(3), revision: { ...raw.revision, contentHash: 'f'.repeat(64),
    editSequence: '3', editedAt: day(3) } };
  const expected = { status: 'detected', percent: '20' };
  for (const revision of [head, { ...head, revision: { ...head.revision, editedAt: undefined } }]) {
    committed.set(current.id, { ...stored, revisions: [...stored.revisions, revision] });
    assert.equal(analyzePriceHistory(current, [prior, unrelated], authority, options).drop?.status, 'unavailable');
    assert.equal(analyzePriceHistory(current, [unrelated, prior], authority, options).drop?.status, 'unavailable');
  }
  for (const revision of [{ ...head, observedAt: day(5) },
    { ...head, revision: { ...head.revision, editedAt: '2026-12-01T13:00:00Z' } },
    { ...head, revision: { ...head.revision, post: unrelated.source.ref.revision.post } }]) {
    committed.set(current.id, { ...stored, revisions: [...stored.revisions, revision] });
    assert.deepEqual(analyzePriceHistory(current, [prior, unrelated], authority, options).drop, expected);
  }
});

test('an attested copy with conflicting own material revisions neither refreshes nor enters the market', () => {
  const { add, authority, committed } = fixture();
  const origin = add('origin', '100', day(1), { logicalId: 'linked', versionId: 'v100', editedAt: day(1) });
  const copy = add('copy', '100', day(3), { logicalId: 'linked', peer: '3', versionId: 'v100', albumPrice: true,
    editedAt: day(3), syndicated: origin });
  const independent = add('independent', '200', day(3), { peer: '4' });
  const current = add('current', '80', day(4), { logicalId: 'linked', editedAt: day(4) });
  const options = { minimumDropPercent: 10, lookbackMs: 86_400_000 };
  const stored = committed.get(copy.id)!;
  const member = stored.revisions[1];
  const conflict = { ...member, revision: { ...member.revision, contentHash: 'f'.repeat(64) } };
  const control = analyzePriceHistory(current, [origin, independent, copy], authority, options);
  assert.equal(control.score.status, 'scored');
  assert.deepEqual(control.drop, { status: 'detected', percent: '20' });
  committed.set(copy.id, { ...stored, revisions: [...stored.revisions, conflict] });
  const result = analyzePriceHistory(current, [origin, independent, copy], authority, options);
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['independent']);
  assert.equal(result.drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(current, [copy, independent, origin], authority, options), result);
});

test('a non-material album sibling edit neither repeats a drop nor contributes its own event to market history', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1));
  const first = add('first', '80', day(2), { albumPrice: true });
  const saved = committed.get(first.id)!;
  const material = saved.revisions[1];
  const sibling = { ...material, revision: { ...material.revision,
    post: { ...material.revision.post, messageId: '3' } } };
  const editedSibling = { ...sibling, observedAt: day(3), revision: { ...sibling.revision, contentHash: 'f'.repeat(64),
    editSequence: '3' } };
  const withSibling = (id: string, observedAt: string, raw: typeof sibling) => {
    const candidate = structuredClone(first.source.candidate);
    candidate.sources.push({ revision: raw.revision, verifiedAlbumId: 'album', links: [] });
    const source = { candidate, ref: { ...first.source.ref, parserVersion: id } };
    const observation = { ...first, id, source, observedAt };
    committed.set(id, { ...saved, observation, parse: { ...saved.parse, parserVersion: id, candidates: [candidate] },
      version: { ...saved.version, contributions: [source] }, revisions: [...saved.revisions, raw] });
    return observation;
  };
  const original = withSibling('original', day(2), sibling);
  const current = withSibling('current', day(3), editedSibling);
  const options = { minimumDropPercent: 10 };
  assert.deepEqual(analyzePriceHistory(original, [prior], authority, options).drop, { status: 'detected', percent: '20' });
  const result = analyzePriceHistory(current, [prior, original], authority, options);
  assert.equal(result.drop?.status, 'unavailable');
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  assert.deepEqual(analyzePriceHistory(current, [original, prior], authority, options), result);
  const currentFacts = committed.get(current.id)!;
  committed.set(current.id, { ...currentFacts, economicRevisions: [editedSibling.revision] });
  assert.equal(analyzePriceHistory(current, [original, prior], authority, options).score.status, 'scored');
});

function albumReplayFixture(quote?: Partial<PriceQuote>) {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1), { quote });
  const first = add('first', '80', day(2), { quote, albumPrice: true, versionId: 'v80' });
  const saved = committed.get(first.id)!;
  const sibling = { ...saved.revisions[1], revision: { ...saved.revisions[1].revision,
    post: { ...saved.revisions[1].revision.post, messageId: '3' } } };
  const edited = { ...sibling, observedAt: day(4), revision: { ...sibling.revision,
    contentHash: 'e'.repeat(64), editSequence: '4' } };
  function reparse(id: string, observedAt: string, raw: typeof sibling, usePrimary: boolean) {
    const candidate = structuredClone(first.source.candidate);
    candidate.sources.push({ revision: raw.revision, links: [], verifiedAlbumId: 'album' });
    if (usePrimary) candidate.quoteEvidence!.original.locators[0].revision = first.source.ref.revision;
    const source = { candidate, ref: { ...first.source.ref, parserVersion: id } };
    const observation = { ...first, id, source, observedAt };
    committed.set(id, { ...saved, observation, parse: { ...saved.parse, parserVersion: id, candidates: [candidate] },
      version: { ...saved.version, contributions: [source] }, revisions: [...saved.revisions, raw] });
    return observation;
  }
  return { add, authority, committed, prior, original: reparse('original', day(2), sibling, false),
    edited, reparse };
}

test('an exact old syndicated origin remains a replay across an incidental album edit', () => {
  const { add, authority, committed, prior, original, edited, reparse } = albumReplayFixture();
  const copy = add('copy', '80', day(3), { peer: '2', versionId: 'v80', syndicated: original });
  const current = reparse('current', day(4), edited, false);
  const options = { minimumDropPercent: 10 };
  for (const history of [[copy, prior], [prior, copy], [original, prior, copy], [copy, prior, original]]) {
    const result = analyzePriceHistory(current, history, authority, options);
    assert.equal(result.drop?.status, 'unavailable');
    assert.equal(result.score.status, 'sparse');
    assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  }
  const saved = committed.get(copy.id)!;
  const invalid = { ...saved.syndicationOrigin!, offer: { ...saved.syndicationOrigin!.offer, anchor: 'different-offer' } };
  committed.set(copy.id, { ...saved, syndicationOrigin: invalid });
  const distinct = analyzePriceHistory(current, [prior, copy], authority, options);
  assert.equal(distinct.drop?.status, 'detected');
  assert.equal(distinct.score.status, 'scored');
});

test('alternate true locator and incidental sibling edit only replay when all material posts agree', () => {
  const { authority, committed, prior, original, edited, reparse } = albumReplayFixture();
  const current = reparse('current', day(4), edited, true);
  const options = { minimumDropPercent: 10 };
  const duplicateOrigin = { ...original, id: 'original-alias' };
  committed.set(duplicateOrigin.id, { ...committed.get(original.id)!, observation: duplicateOrigin });
  for (const history of [[prior, original, duplicateOrigin], [duplicateOrigin, original, prior]]) {
    const result = analyzePriceHistory(current, history, authority, options);
    assert.equal(result.drop?.status, 'unavailable');
    assert.equal(result.score.status, 'sparse');
    assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  }
  const control = committed.get(current.id)!;
  committed.set(current.id, { ...control, economicRevisions: [edited.revision] });
  const genuine = analyzePriceHistory(current, [prior, original], authority, options);
  assert.equal(genuine.score.status, 'scored');
  assert.deepEqual(genuine.drop, { status: 'no-drop' });
});

test('current local pricing conflicts invalidate score and drop but future raw does not', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(1));
  const independent = add('independent', '120', day(2), { peer: '2' });
  const current = add('current', '80', day(3), { albumPrice: true });
  const saved = committed.get(current.id)!;
  const member = saved.revisions[1];
  const conflict = { ...member, revision: { ...member.revision, contentHash: 'f'.repeat(64) } };
  const options = { minimumDropPercent: 10 };
  committed.set(current.id, { ...saved, revisions: [...saved.revisions, conflict] });
  const rejected = analyzePriceHistory(current, [prior, independent], authority, options);
  assert.equal(rejected.score.status, 'incomparable');
  assert.deepEqual(rejected.score.observationIds, ['current']);
  assert.equal(rejected.drop?.status, 'unavailable');
  assert.deepEqual(rejected.samples, []);
  committed.set(current.id, { ...saved, revisions: [...saved.revisions, { ...conflict, observedAt: day(4) }] });
  const valid = analyzePriceHistory(current, [independent, prior], authority, options);
  assert.equal(valid.score.status, 'scored');
  assert.equal(valid.median?.amount, '110');
  assert.deepEqual(valid.drop, { status: 'detected', percent: '20' });
});

test('unresolved hotel transfer evidence blocks savings even when both normalized values are absent', () => {
  const { add, authority } = fixture();
  const hotel: Partial<Terms> = { tripType: 'hotel', originId: undefined, originAirport: undefined,
    destinationAirport: undefined, itineraryId: undefined, departureDate: undefined, returnDate: undefined,
    transferIncluded: undefined };
  const options = { minimumDropPercent: 10 };
  const prior = add('prior', '100', day(1), { changes: hotel, quote: { flightDirection: 'not-applicable' },
    uncertainTerm: { field: 'transferIncluded', value: 'Airport shuttle may be included' } });
  const independent = add('independent', '120', day(2), { peer: '2', changes: hotel,
    quote: { flightDirection: 'not-applicable' } });
  const current = add('current', '80', day(3), { changes: hotel, quote: { flightDirection: 'not-applicable' },
    uncertainTerm: { field: 'transferIncluded', value: 'Airport pickup may cost extra' } });
  const result = analyzePriceHistory(current, [prior, independent], authority, options);
  assert.equal(result.score.status, 'incomparable');
  assert.deepEqual(result.score.observationIds, ['current']);
  assert.equal(result.median, undefined);
  assert.equal(result.pricePercentile, undefined);
  assert.equal(result.belowMedianPercent, undefined);
  assert.equal(result.drop?.status, 'unavailable');

  const knownCurrent = add('known-current', '80', day(4), { sequence: '20', changes: hotel, quote: { flightDirection: 'not-applicable' } });
  const knownPrior = add('known-prior', '100', '2026-12-01T13:00:00Z', { changes: hotel, quote: { flightDirection: 'not-applicable' } });
  const known = analyzePriceHistory(knownCurrent, [knownPrior, independent, prior], authority, options);
  assert.deepEqual(known.samples.map(({ id }) => id), ['known-prior', 'independent']);
  assert.deepEqual(known.drop, { status: 'detected', percent: '20' });
});

test('hotel transfers match verified equal values and an attributable published claim can resolve uncertainty', () => {
  const { add, authority } = fixture();
  const hotel: Partial<Terms> = { tripType: 'hotel', originId: undefined, originAirport: undefined,
    destinationAirport: undefined, itineraryId: undefined, departureDate: undefined, returnDate: undefined,
    transferIncluded: undefined };
  const quote = { flightDirection: 'not-applicable' } as const;
  const options = { minimumDropPercent: 10 };
  for (const included of [true, false]) {
    const prior = add(`prior-${included}`, '100', day(1), { changes: { ...hotel, transferIncluded: included }, quote });
    const current = add(`current-${included}`, '80', day(3), { changes: hotel, quote, normalizedTransfer: included,
      uncertainTerm: { field: 'transferIncluded', value: included } });
    const different = add(`different-${included}`, '120', day(2), { peer: '2',
      changes: { ...hotel, transferIncluded: !included }, quote });
    assert.deepEqual(analyzePriceHistory(current, [different, prior], authority, options).drop,
      { status: 'detected', percent: '20' });
    assert.equal(analyzePriceHistory(current, [different], authority, options).drop?.status, 'unavailable');
  }
  const unresolved = add('unresolved', '80', day(3), { changes: hotel, quote, normalizedTransfer: false,
    uncertainTerm: { field: 'transferIncluded', value: 'Shuttle inclusion remains unclear' } });
  assert.equal(analyzePriceHistory(unresolved, [], authority, options).score.status, 'incomparable');
  const separateFactAuthority: HistoryAuthority = { ...authority, verifyClaim: (claim) =>
    claim.path === 'terms.transferIncluded'
      ? claim.excerpts.every(({ value }) => typeof value === 'string' && JSON.parse(value) === claim.value)
      : authority.verifyClaim(claim) };
  const contradictory = add('contradictory', '80', day(3), { changes: hotel, quote, normalizedTransfer: false,
    separateTransferFact: true, uncertainTerm: { field: 'transferIncluded', value: true } });
  assert.equal(analyzePriceHistory(contradictory, [], separateFactAuthority, options).score.status, 'incomparable');
  const corroborated = add('corroborated', '80', day(3), { changes: hotel, quote, normalizedTransfer: false,
    separateTransferFact: true, uncertainTerm: { field: 'transferIncluded', value: false } });
  assert.equal(analyzePriceHistory(corroborated, [], separateFactAuthority, options).score.status, 'sparse');
});

test('attributable unresolved flight and room optional terms cannot be hidden by generic extras', () => {
  const { add, authority } = fixture();
  const earlier = add('earlier', '100', day(1));
  const independent = add('independent', '120', day(2), { peer: '2' });
  const options = { minimumDropPercent: 10 };
  for (const field of ['hotelStars', 'flightStops', 'checkedBags', 'nights'] as const) {
    const unresolved = add(field, '80', day(3), { changes: { [field]: undefined },
      uncertainTerm: { field, value: 'Unresolved explicitly mentioned term' } });
    const result = analyzePriceHistory(unresolved, [earlier, independent], authority, options);
    assert.equal(result.score.status, 'incomparable', field);
    assert.equal(result.drop?.status, 'unavailable', field);
  }
});

test('published album transfer evidence must reconcile even when the primary parser claim verifies', () => {
  const { add, authority, committed } = fixture();
  const initial = add('initial', '100', day(1));
  const independent = add('independent', '120', day(2), { peer: '2' });
  const current = add('current', '80', day(3), { albumPrice: true });
  const other = add('other', '80', day(3), { peer: '3', changes: { transferIncluded: true } });
  const facts = committed.get(current.id)!;
  const otherFacts = committed.get(other.id)!;
  const primary = current.source.candidate.evidence.transferIncluded!.locators[0];
  const secondary: EvidenceLocator = { kind: 'structured', revision: facts.revisions[1].revision,
    field: 'terms.transferIncluded' };
  const foreign = other.source.candidate.evidence.transferIncluded!.locators[0];
  const options = { minimumDropPercent: 10 };
  const semanticAuthority: HistoryAuthority = { ...authority, verifyClaim: (claim) => claim.path === 'terms.transferIncluded'
    ? claim.excerpts.every(({ value }) => typeof value === 'string' && JSON.parse(value) === claim.value)
    : authority.verifyClaim(claim) };
  function publish(locator: EvidenceLocator, memberValue: boolean, foreignContribution = false, foreignOnly = false) {
    const transferIncluded = foreignOnly ? { state: 'observed', locators: [locator] }
      : { state: 'uncertain', reason: 'Multiple excerpts', locators: [primary, locator] };
    const version = OfferVersionSchema.parse({ ...facts.version,
      terms: { ...facts.version.terms, transferIncluded: foreignOnly ? true : undefined },
      evidence: { ...facts.version.evidence, transferIncluded },
      contributions: foreignContribution ? [...facts.version.contributions, other.source] : facts.version.contributions });
    const member = { ...facts.revisions[1], structuredFacts: { ...facts.revisions[1].structuredFacts,
      'terms.transferIncluded': JSON.stringify(memberValue) } };
    committed.set(current.id, { ...facts, version, revisions: [facts.revisions[0], member, ...otherFacts.revisions] });
  }

  publish(secondary, true);
  const conflict = analyzePriceHistory(current, [initial, independent], semanticAuthority, options);
  assert.equal(conflict.score.status, 'incomparable');
  assert.deepEqual(conflict.score.observationIds, ['current']);
  assert.equal(conflict.median, undefined);
  assert.equal(conflict.pricePercentile, undefined);
  assert.equal(conflict.drop?.status, 'unavailable');
  for (const [locator, memberValue, foreignContribution, foreignOnly] of [
    [secondary, false, false, false], [foreign, true, true, false], [foreign, true, true, true],
  ] as const) {
    publish(locator, memberValue, foreignContribution, foreignOnly);
    const verified = analyzePriceHistory(current, [independent, initial], semanticAuthority, options);
    assert.deepEqual(verified.samples.map(({ id }) => id), ['initial', 'independent']);
    assert.deepEqual(verified.drop, { status: 'detected', percent: '20' });
    assert.equal(verified.score.status, 'scored');
  }
});

test('required itinerary and date claims also reconcile attributable published alternatives', () => {
  const { add, authority, committed } = fixture();
  const current = add('current', '80', day(3), { albumPrice: true });
  const facts = committed.get(current.id)!;
  const semanticAuthority: HistoryAuthority = { ...authority, verifyClaim: (claim) =>
    claim.path === 'terms.itineraryId' || claim.path === 'terms.departureDate'
      ? claim.excerpts.every(({ value }) => typeof value === 'string' && JSON.parse(value) === claim.value)
      : authority.verifyClaim(claim) };
  for (const [field, conflicting, corroborated] of [
    ['itineraryId', 'different-itinerary', 'london-tenerife-direct'],
    ['departureDate', '2027-01-16', '2027-01-15'],
  ] as const) {
    const primary = current.source.candidate.evidence[field]!.locators[0];
    const secondary: EvidenceLocator = { kind: 'structured', revision: facts.revisions[1].revision, field: `terms.${field}` };
    const version = OfferVersionSchema.parse({ ...facts.version, terms: { ...facts.version.terms, [field]: undefined },
      evidence: { ...facts.version.evidence, [field]: { state: 'uncertain', reason: 'Multiple excerpts',
        locators: [primary, secondary] } } });
    for (const [rawValue, expected] of [[conflicting, 'incomparable'], [corroborated, 'sparse']] as const) {
      const member = { ...facts.revisions[1], structuredFacts: { ...facts.revisions[1].structuredFacts,
        [secondary.field]: JSON.stringify(rawValue) } };
      committed.set(current.id, { ...facts, version, revisions: [facts.revisions[0], member] });
      assert.equal(analyzePriceHistory(current, [], semanticAuthority).score.status, expected, field);
    }
  }
});

test('an unresolved attributable return leg cannot turn a conflicted quote into a one-way deal', () => {
  const { add, authority, committed } = fixture();
  const oneWay = { changes: { returnDate: undefined }, quote: { flightDirection: 'one-way' as const } };
  const prior = add('prior', '100', day(1), oneWay);
  const independent = add('independent', '120', day(2), { ...oneWay, peer: '2' });
  const current = add('current', '80', day(3), { ...oneWay, albumPrice: true });
  const foreign = add('foreign', '80', day(3), { peer: '3' });
  const facts = committed.get(current.id)!;
  const foreignFacts = committed.get(foreign.id)!;
  const secondary = facts.revisions[1];
  const options = { minimumDropPercent: 10 };
  const verify: HistoryAuthority = { ...authority, verifyClaim: (claim) => {
    if (claim.path === 'quote.flightDirection') return claim.excerpts.every(({ value }) => JSON.parse(String(value)) === claim.value);
    if (claim.path === 'terms.returnDate' && claim.value === undefined) {
      return claim.excerpts.every(({ value }) => JSON.parse(String(value)) === 'no return leg');
    }
    return authority.verifyClaim(claim);
  } };
  const returns = { kind: 'structured' as const, revision: secondary.revision, field: 'terms.returnDate' };
  const direction = { ...returns, field: 'quote.flightDirection' };
  function publish(mode: 'conflict' | 'date-only' | 'verified' | 'foreign') {
    const unrelated = mode === 'foreign';
    const disputedReturn = unrelated ? foreign.source.candidate.evidence.returnDate!.locators[0] : returns;
    const disputedDirection = unrelated ? foreign.source.candidate.quoteEvidence!.flightDirection!.locators[0] : direction;
    const state = { state: 'uncertain' as const, reason: 'Return leg interpretation' };
    const version = OfferVersionSchema.parse({
      ...facts.version,
      terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote, flightDirection: 'unknown' } },
      evidence: { ...facts.version.evidence, returnDate: { ...state, locators: [disputedReturn] } },
      quoteEvidence: { ...facts.version.quoteEvidence,
        flightDirection: mode === 'date-only' ? undefined : { ...state, locators: [disputedDirection] } },
      contributions: unrelated ? [...facts.version.contributions, foreign.source] : facts.version.contributions,
    });
    const member = { ...secondary, structuredFacts: { ...secondary.structuredFacts,
      'quote.flightDirection': JSON.stringify(mode === 'verified' ? 'one-way' : 'round-trip'),
      'terms.returnDate': JSON.stringify(mode === 'verified' ? 'no return leg' : 'fare includes return') } };
    committed.set(current.id, { ...facts, version, revisions: [facts.revisions[0], member, ...foreignFacts.revisions] });
  }
  assert.deepEqual(analyzePriceHistory(current, [prior, independent], verify, options).drop,
    { status: 'detected', percent: '20' });
  for (const mode of ['conflict', 'date-only'] as const) {
    publish(mode);
    const rejected = analyzePriceHistory(current, [prior, independent], verify, options);
    assert.equal(rejected.score.status, 'incomparable');
    assert.deepEqual(rejected.score.observationIds, ['current']);
    assert.equal(rejected.median, undefined);
    assert.equal(rejected.drop?.status, 'unavailable');
  }
  for (const mode of ['verified', 'foreign'] as const) {
    publish(mode);
    const result = analyzePriceHistory(current, [independent, prior], verify, options);
    assert.equal(result.score.status, 'scored');
    assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
  }

  const roundTrip = add('round-trip', '80', day(4), { albumPrice: true, peer: '4' });
  const roundTripPrior = add('round-trip-prior', '100', day(1), { peer: '4', sequence: '1' });
  assert.deepEqual(analyzePriceHistory(roundTrip, [roundTripPrior], verify, options).drop,
    { status: 'detected', percent: '20' });
  const unsetReturn = add('unset-return', '75', day(5), { changes: { returnDate: undefined }, peer: '4' });
  assert.equal(analyzePriceHistory(unsetReturn, [roundTrip, roundTripPrior], verify, options).score.status, 'incomparable');
});

test('attributable commercial and fee excerpts constrain the exact candidate quote without replacing its currency', () => {
  const { add, authority, committed } = fixture();
  const fee: PriceQuote['supplements'][number] = { id: 'tax', label: 'Tax', status: 'required',
    amount: { kind: 'exact', amount: { amount: '2', currency: 'EUR' } }, basis: { kind: 'room' }, period: 'stay' };
  const quote: Partial<PriceQuote> = { quotedParty: { adults: 2, children: 0 }, supplements: [fee] };
  const prior = add('prior', '100', day(1), { quote });
  const other = add('other', '120', day(2), { quote, peer: '2' });
  const current = add('current', '80', day(3), { quote, albumPrice: true });
  const facts = committed.get(current.id)!;
  const secondary = facts.revisions[1];
  const candidateQuote = current.source.candidate.terms.quote!;
  const options = { minimumDropPercent: 10 };
  const policy: HistoryAuthority = { ...authority, verifyClaim: (claim) => {
    if (!claim.excerpts.some(({ locator }) => locator.field.endsWith('.extra')) || claim.path.endsWith('.identity')) {
      return authority.verifyClaim(claim);
    }
    return claim.excerpts.every(({ locator, value }) => locator.field.endsWith('.extra')
      ? isDeepStrictEqual(JSON.parse(String(value)), claim.value) : true);
  } };

  for (const [field, otherValue] of [
    ['basis', { kind: 'adult' }], ['period', 'night'], ['quotedParty', { adults: 1, children: 0 }],
    ['eligibility', { kind: 'conditional', conditionId: 'resident' }], ['feeCoverage', 'unknown'],
  ] as const) {
    const locator = { kind: 'structured' as const, revision: secondary.revision, field: `quote.${field}.extra` };
    const version = OfferVersionSchema.parse({ ...facts.version,
      terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote,
        original: { kind: 'exact', amount: { amount: '700', currency: 'USD' } }, certainty: 'derived' } },
      quoteEvidence: { ...facts.version.quoteEvidence, [field]: { state: 'observed', locators: [locator] },
        original: { ...facts.version.quoteEvidence!.original, state: 'derived', reason: 'Converted display quote' } } });
    for (const [rawValue, expected] of [[otherValue, 'incomparable'], [candidateQuote[field], 'scored']] as const) {
      const member = { ...secondary, structuredFacts: { ...secondary.structuredFacts, [locator.field]: JSON.stringify(rawValue) } };
      committed.set(current.id, { ...facts, version, revisions: [facts.revisions[0], member] });
      const result = analyzePriceHistory(current, [prior, other], policy, options);
      assert.equal(result.score.status, expected, field);
      if (expected === 'scored') {
        assert.deepEqual(result.median, { currency: 'EUR', amount: '110' });
        assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
      } else assert.equal(result.drop?.status, 'unavailable');
    }
  }

  const feeLocator = { kind: 'structured' as const, revision: secondary.revision, field: 'quote.tax.status.extra' };
  const feeEvidence = facts.version.quoteEvidence!.supplements![0];
  const version = OfferVersionSchema.parse({ ...facts.version,
    quoteEvidence: { ...facts.version.quoteEvidence, supplements: [
      { ...feeEvidence, status: { state: 'uncertain', reason: 'May be included', locators: [...feeEvidence.status!.locators, feeLocator] } },
    ] } });
  for (const [raw, expected] of [['included', 'incomparable'], ['required', 'scored']] as const) {
    const member = { ...secondary, structuredFacts: { ...secondary.structuredFacts, [feeLocator.field]: JSON.stringify(raw) } };
    committed.set(current.id, { ...facts, version, revisions: [facts.revisions[0], member] });
    assert.equal(analyzePriceHistory(current, [prior, other], policy, options).score.status, expected);
  }
});

test('canonical fee matching checks renamed attributable charges independently of inventory coverage', () => {
  const { add, authority, committed } = fixture();
  const tax: PriceQuote['supplements'][number] = { id: 'tax', label: 'Resort tax', status: 'required',
    amount: { kind: 'exact', amount: { amount: '2', currency: 'EUR' } }, basis: { kind: 'room' }, period: 'stay' };
  const quote = { supplements: [tax] };
  const prior = add('prior', '100', day(1), { quote });
  const independent = add('independent', '120', day(2), { quote, peer: '2' });
  const current = add('current', '80', day(3), { quote, albumPrice: true });
  const foreign = add('foreign', '80', day(3), { quote, peer: '3' });
  const facts = committed.get(current.id)!;
  const foreignFacts = committed.get(foreign.id)!;
  const options = { minimumDropPercent: 10 };
  let resolveOutsideScope = false;
  const policy: HistoryAuthority = { ...authority,
    verifyClaim: (claim) => {
      const published = claim.excerpts.filter(({ locator }) => locator.field.startsWith('published.'));
      if (published.length === 0) return authority.verifyClaim(claim);
      if (claim.path === 'quote.feeCoverage') return claim.value === 'complete';
      if (claim.path.endsWith('.applicability')) return resolveOutsideScope && claim.value === undefined;
      if (claim.path.endsWith('.identity')) {
        return published.some(({ locator, value }) => locator.field === 'published.identity'
          && isDeepStrictEqual(JSON.parse(String(value)), claim.value));
      }
      const field = claim.path.split('.').at(-1);
      return published.some(({ locator }) => locator.field === `published.${field}`)
        && published.every(({ locator, value }) => locator.field === 'published.identity'
          || (locator.field === `published.${field}` && isDeepStrictEqual(JSON.parse(String(value)), claim.value)));
    },
    normalizeId: (claim) => claim.path.endsWith('.identity')
      && claim.excerpts.some(({ locator }) => locator.field === 'published.identity')
      ? (claim.excerpts[0].raw.structuredFacts?.['published.canonical'] === 'ambiguous' ? undefined
        : { kind: 'resolved', id: String(claim.excerpts[0].raw.structuredFacts?.['published.canonical']) })
      : authority.normalizeId(claim),
  };
  function publish(changes: Partial<typeof tax> = {}, canonical = 'resort-tax', unrelated = false) {
    const fee = { ...tax, id: 'levy', label: 'Municipal accommodation charge', ...changes };
    const raw = unrelated ? foreignFacts.revisions[0] : facts.revisions[1];
    const field = (key: string) => ({ state: 'observed' as const, locators: [
      { kind: 'structured' as const, revision: raw.revision, field: `published.${key}` },
    ] });
    const status = field('status');
    status.locators.push(...field('identity').locators);
    const version = OfferVersionSchema.parse({ ...facts.version,
      contributions: unrelated ? [...facts.version.contributions, foreign.source] : facts.version.contributions,
      terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote, supplements: [fee] } },
      quoteEvidence: { ...facts.version.quoteEvidence, supplements: [
        { id: fee.id, status, basis: field('basis'), period: field('period'), amount: field('amount') },
      ] } });
    const publisher = { ...raw, structuredFacts: { ...raw.structuredFacts, 'published.canonical': canonical,
      'published.identity': JSON.stringify({ id: fee.id, label: fee.label }),
      'published.status': JSON.stringify(fee.status), 'published.basis': JSON.stringify(fee.basis),
      'published.period': JSON.stringify(fee.period), 'published.amount': JSON.stringify(fee.amount) } };
    committed.set(current.id, { ...facts, version, revisions: unrelated ? [...facts.revisions, publisher]
      : [facts.revisions[0], publisher] });
  }
  const differentAmount = { kind: 'exact', amount: { amount: '12', currency: 'EUR' } } as const;
  for (const change of [{ amount: differentAmount }, { status: 'included' }, { basis: { kind: 'adult' } },
    { period: 'night' }, { amount: { kind: 'exact', amount: { amount: '2', currency: 'USD' } } }] as const) {
    publish(change);
    const result = analyzePriceHistory(current, [prior, independent], policy, options);
    assert.equal(result.score.status, 'incomparable');
    assert.equal(result.median, undefined);
    assert.equal(result.drop?.status, 'unavailable');
  }
  for (const canonical of ['parking-charge', 'ambiguous']) {
    publish({}, canonical);
    assert.equal(analyzePriceHistory(current, [prior, independent], policy, options).score.status, 'incomparable');
  }
  resolveOutsideScope = true;
  publish({}, 'parking-charge');
  assert.equal(analyzePriceHistory(current, [prior, independent], policy, options).score.status, 'scored');
  resolveOutsideScope = false;
  for (const unrelated of [false, true]) {
    publish(unrelated ? { amount: differentAmount } : {}, 'resort-tax', unrelated);
    const result = analyzePriceHistory(current, [independent, prior], policy, options);
    assert.equal(result.score.status, 'scored');
    assert.deepEqual(result.median, { amount: '110', currency: 'EUR' });
    assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
  }
});

test('a verified included charge can still have an unknown standalone amount', () => {
  const { add, authority } = fixture();
  const included: PriceQuote['supplements'][number] = {
    id: 'tax', label: 'Resort tax', status: 'included', basis: { kind: 'room' }, period: 'stay',
    amount: { kind: 'unknown' },
  };
  const quote = { supplements: [included] };
  const prior = add('prior', '100', day(1), { quote });
  const independent = add('independent', '120', day(2), { quote, peer: '2' });
  const current = add('current', '80', day(3), { quote });
  const result = analyzePriceHistory(current, [prior, independent], authority, { minimumDropPercent: 10 });
  assert.equal(result.score.status, 'scored');
  assert.deepEqual(result.drop, { status: 'detected', percent: '20' });
});

test('canonical fee groups reconcile active and redundant citations independently of array order', () => {
  const { add, authority, committed } = fixture();
  const tax: PriceQuote['supplements'][number] = { id: 'tax', label: 'Resort tax', status: 'required',
    amount: { kind: 'exact', amount: { amount: '2', currency: 'EUR' } }, basis: { kind: 'room' }, period: 'stay' };
  const quote = { supplements: [tax] };
  const prior = add('prior', '100', day(1), { quote });
  const independent = add('independent', '120', day(2), { quote, peer: '2' });
  const current = add('current', '80', day(3), { quote, albumPrice: true });
  const facts = committed.get(current.id)!;
  const member = facts.revisions[1];
  const options = { minimumDropPercent: 10 };
  const calls: string[] = [];
  let allowOmission = true;
  let verifyCorrection = false;
  let correction = 'split';
  const foreign = add('foreign', '80', day(3), { quote, peer: '3' });
  const foreignFacts = committed.get(foreign.id)!;
  const policy: HistoryAuthority = { ...authority,
    normalizeId: (claim) => correction === 'collision' && claim.path === 'quote.supplements["alias"].identity'
      ? { kind: 'resolved', id: 'other-billing-scope' } : authority.normalizeId(claim),
    verifyClaim: (claim) => {
    const excerpts = claim.excerpts.filter(({ locator }) => locator.field.startsWith('citation.'));
    if (!excerpts.length) return authority.verifyClaim(claim);
    calls.push(JSON.stringify([claim.path, excerpts.map(({ locator }) => locator.field)]));
    if (claim.path.endsWith('.identity')) return true;
    if (claim.path.endsWith('.applicability')) {
      return allowOmission && (excerpts.every(({ locator }) => locator.field.startsWith('citation.alias.'))
        && excerpts[0].raw.structuredFacts?.['citation.alias.redundant'] === true
        || excerpts.every(({ locator }) => locator.field.startsWith('citation.redundant.'))
        && excerpts[0].raw.structuredFacts?.['citation.redundant.confirmed'] === true);
    }
    const field = claim.path.split('.').at(-1);
    if (verifyCorrection && field === 'status' && excerpts.some(({ locator }) => locator.field === 'citation.active.status')) {
      const original = excerpts.find(({ locator }) => locator.field === 'citation.active.status');
      const corrected = excerpts.find(({ locator }) => locator.field === 'citation.alias.status');
      return excerpts.length === 2 && original?.raw.structuredFacts?.['citation.alias.corrects'] === 'active'
        && JSON.parse(String(original.value)) === 'optional' && JSON.parse(String(corrected?.value ?? 'null')) === claim.value;
    }
    if (verifyCorrection && field === 'amount' && excerpts.some(({ locator }) => locator.field === 'citation.active.amount')) {
      const original = excerpts.find(({ locator }) => locator.field === 'citation.active.amount');
      const corrected = excerpts.find(({ locator }) => locator.field === 'citation.alias.amount');
      return original !== undefined && corrected !== undefined
        && original.raw.structuredFacts?.['citation.alias.corrects'] === 'active'
        && isDeepStrictEqual(JSON.parse(String(original.value)), { kind: 'exact', amount: { amount: '12', currency: 'EUR' } })
        && isDeepStrictEqual(JSON.parse(String(corrected.value)), claim.value);
    }
    return excerpts.every(({ locator, value }) => locator.field.endsWith(`.${field}`)
      && isDeepStrictEqual(JSON.parse(String(value)), claim.value));
  } };
  function run(reverseQuote: boolean, reverseEvidence: boolean, amount: string, redundant: boolean, included = false) {
    const active: typeof tax = { ...tax, id: 'active', status: verifyCorrection ? 'optional' : 'required',
      amount: verifyCorrection ? { kind: 'exact', amount: { currency: 'EUR', amount: '12' } } : tax.amount };
    const alias: typeof tax = { ...tax, id: 'alias', status: included ? 'included' : 'required',
      amount: { kind: 'exact', amount: { amount, currency: 'EUR' } } };
    const rawFacts = { ...member.structuredFacts, 'citation.alias.redundant': redundant,
      'citation.alias.corrects': verifyCorrection ? 'active' : 'none',
      'citation.redundant.confirmed': correction === 'with-redundant' };
    const inputFees = [active, alias];
    if (correction === 'with-redundant') inputFees.push({ ...tax, id: 'redundant', status: 'included' });
    const published = inputFees.map((fee) => {
      const evidence = (field: 'status' | 'basis' | 'period' | 'amount') => {
        const key = `citation.${fee.id}.${field}`;
        Object.assign(rawFacts, { [key]: JSON.stringify(fee[field]) });
        const revision = correction === 'foreign' && fee.id === 'alias'
          ? foreignFacts.revisions[0].revision : member.revision;
        return { state: 'observed' as const, locators: [{ kind: 'structured' as const, revision, field: key }] };
      };
      return { id: fee.id, status: evidence('status'), basis: evidence('basis'), period: evidence('period'),
        amount: evidence('amount') };
    });
    const supplements = reverseQuote ? [...inputFees].reverse() : inputFees;
    if (correction === 'consolidated') {
      supplements.splice(0, 2, alias);
      const [schedule, corrected] = published;
      for (const field of ['amount', 'status', 'basis', 'period'] as const) {
        corrected[field].locators.unshift(...schedule[field].locators);
      }
      published.splice(0, 2, corrected);
    }
    const version = OfferVersionSchema.parse({ ...facts.version,
      contributions: correction === 'foreign' ? [...facts.version.contributions, foreign.source] : facts.version.contributions,
      terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote, supplements } },
      quoteEvidence: { ...facts.version.quoteEvidence, supplements: reverseEvidence ? published.reverse() : published } });
    const revisions = [facts.revisions[0], { ...member, structuredFacts: rawFacts }];
    if (correction === 'foreign') revisions.push({ ...foreignFacts.revisions[0], structuredFacts: rawFacts });
    committed.set(current.id, { ...facts, version, revisions });
    calls.length = 0;
    const output = analyzePriceHistory(current, [prior, independent], policy, options);
    return { output, calls: [...calls] };
  }

  function permutations(amount: string, redundant: boolean, status: 'scored' | 'incomparable', included = false) {
    const expected = run(false, false, amount, redundant, included);
    assert.equal(expected.output.score.status, status);
    assert.deepEqual(expected.output.drop?.status, status === 'scored' ? 'detected' : 'unavailable');
    for (const [quoteOrder, evidenceOrder] of [[true, false], [false, true], [true, true]]) {
      assert.deepEqual(run(quoteOrder, evidenceOrder, amount, redundant, included), expected);
    }
    return expected;
  }
  const redundant = permutations('2', true, 'scored', true);
  assert.deepEqual(redundant.output.drop, { status: 'detected', percent: '20' });
  assert.equal(redundant.calls.some((call) => JSON.parse(call)[0] === 'quote.supplements["active"].applicability'), false);
  permutations('2', false, 'scored');
  permutations('12', false, 'incomparable');
  permutations('2', false, 'incomparable', true);
  allowOmission = false;
  permutations('2', true, 'incomparable', true);

  verifyCorrection = true;
  correction = 'consolidated';
  const consolidated = permutations('2', false, 'scored');
  correction = 'split';
  const split = permutations('2', false, 'scored');
  assert.deepEqual(split.output, consolidated.output);
  assert.deepEqual(split.output.drop, { status: 'detected', percent: '20' });
  assert.equal(split.calls.some((call) => JSON.parse(call)[0].endsWith('.applicability')), false);
  correction = 'with-redundant';
  allowOmission = true;
  assert.deepEqual(permutations('2', false, 'scored').output, consolidated.output);
  allowOmission = false;
  permutations('2', false, 'incomparable');
  for (const mode of ['foreign', 'collision']) {
    correction = mode;
    permutations('2', false, 'incomparable');
  }
});

test('mixed out-of-scope parking excerpts do not make an unchanged album quote a new event', () => {
  const { add, authority, committed, prior, original, edited, reparse } = albumReplayFixture();
  const current = reparse('current', day(4), edited, false);
  const policy: HistoryAuthority = { ...authority,
    verifyClaim(claim) {
      if (claim.path === 'quote.feeCoverage') {
        return claim.value === 'complete' && claim.excerpts.every(({ value }) => JSON.parse(String(value)) === 'complete');
      }
      if (claim.path === 'quote.supplements["parking"].identity') {
        return claim.excerpts.some(({ locator }) => locator.field === 'parking.amount');
      }
      if (claim.path === 'quote.supplements["parking"].applicability') {
        return claim.value === undefined
          && claim.excerpts.some(({ locator, value }) => locator.field === 'terms.propertyId' && value === '"beach-hotel"')
          && claim.excerpts.some(({ locator, value }) => locator.field === 'parking.property' && value === '"other-hotel"');
      }
      if (claim.path === 'terms.transferIncluded') {
        return claim.excerpts.every(({ value }) => JSON.parse(String(value)) === claim.value);
      }
      return authority.verifyClaim(claim);
    },
    normalizeId: (claim) => claim.path === 'quote.supplements["parking"].identity'
      ? { kind: 'resolved', id: 'other-property-parking' } : authority.normalizeId(claim),
  };
  function publish(observation: PriceObservation, amount: string, transferMaterial = false) {
    const facts = committed.get(observation.id)!;
    const primary = facts.revisions[0];
    const member = facts.revisions.at(-1)!;
    const locator = (raw: RawSourceMessage, field: string) =>
      ({ kind: 'structured' as const, revision: raw.revision, field });
    const money = { kind: 'exact' as const, amount: { currency: 'EUR', amount } };
    const quote = facts.version.terms.quote!;
    const priceFields = facts.version.quoteEvidence!;
    const version = OfferVersionSchema.parse({ ...facts.version,
      terms: { ...facts.version.terms, quote: { ...quote, supplements: [
        { id: 'parking', label: 'Parking at another property', status: 'optional',
          amount: money, basis: { kind: 'room' }, period: 'stay' },
      ] } },
      evidence: { ...facts.version.evidence, ...(transferMaterial && { transferIncluded: { state: 'observed',
        locators: [locator(member, 'explicit.transfer')] } }) },
      quoteEvidence: { ...priceFields, feeCoverage: { state: 'observed',
        locators: [...priceFields.feeCoverage!.locators, locator(member, 'parking.inventory')] },
      supplements: [{ id: 'parking', amount: { state: 'observed', locators: [locator(member, 'parking.amount')] },
        status: { state: 'observed', locators: [locator(primary, 'terms.propertyId'), locator(member, 'parking.property')] },
        basis: { state: 'observed', locators: [locator(member, 'parking.basis')] },
        period: { state: 'observed', locators: [locator(member, 'parking.period')] } }] } });
    committed.set(observation.id, { ...facts, version, revisions: [...facts.revisions.slice(0, -1),
      { ...member, structuredFacts: { ...member.structuredFacts, 'parking.amount': JSON.stringify(money),
        'parking.property': '"other-hotel"', 'parking.inventory': '"complete"', 'parking.basis': '{"kind":"room"}',
        'parking.period': '"stay"', 'explicit.transfer': JSON.stringify(observation.source.candidate.terms.transferIncluded) } }] });
  }

  publish(original, '10');
  publish(current, '20');
  const options = { minimumDropPercent: 10 };
  const independent = add('parking-independent', '120', day(1), { peer: '2' });
  const captured = committed.get(original.id)!;
  const parking = captured.revisions.at(-1)!;
  const baseline = analyzePriceHistory(original, [prior, independent], policy, options);
  assert.equal(baseline.score.status, 'scored');
  assert.deepEqual(baseline.drop, { status: 'detected', percent: '20' });
  const requiredParking = { ...parking, observedAt: '2026-12-02T11:00:00Z',
    revision: { ...parking.revision, contentHash: 'f'.repeat(64), editSequence: '3' },
    structuredFacts: { ...parking.structuredFacts, 'parking.property': '"beach-hotel"',
      'parking.amount': '{"kind":"exact","amount":{"currency":"EUR","amount":"35"}}',
      'parking.status': '"required"' } };
  for (const raw of [requiredParking,
    { ...requiredParking, revision: { ...requiredParking.revision, editSequence: parking.revision.editSequence } }]) {
    committed.set(original.id, { ...captured, revisions: [...captured.revisions, raw] });
    const rejected = analyzePriceHistory(original, [prior, independent], policy, options);
    assert.equal(rejected.score.status, 'incomparable');
    assert.deepEqual(rejected.score.observationIds, ['original']);
    assert.equal(rejected.median, undefined);
    assert.equal(rejected.drop?.status, 'unavailable');
  }
  committed.set(original.id, captured);

  const copy = add('parking-copy', '80', day(3), { peer: '4', versionId: original.versionId, syndicated: original });
  const copyFacts = committed.get(copy.id)!;
  const origin = { ...copyFacts.syndicationOrigin!, integrityRevisions: [parking.revision] };
  committed.set(copy.id, { ...copyFacts, syndicationOrigin: origin });
  assert.equal(analyzePriceHistory(copy, [prior, independent], policy).score.status, 'scored');
  committed.set(copy.id, { ...copyFacts, syndicationOrigin: origin, revisions: [...copyFacts.revisions, requiredParking] });
  assert.equal(analyzePriceHistory(copy, [prior, independent], policy).score.status, 'incomparable');

  const coverageOnly = OfferVersionSchema.parse({ ...captured.version,
    terms: { ...captured.version.terms, quote: { ...captured.version.terms.quote, supplements: [] } },
    quoteEvidence: { ...captured.version.quoteEvidence, supplements: [] } });
  committed.set(original.id, { ...captured, version: coverageOnly, revisions: [...captured.revisions, requiredParking] });
  assert.equal(analyzePriceHistory(original, [prior, independent], policy, options).score.status, 'incomparable');

  committed.set(original.id, { ...captured, revisions: [...captured.revisions, { ...requiredParking, observedAt: day(3) }] });
  assert.deepEqual(analyzePriceHistory(original, [prior, independent], policy, options), baseline);
  // C later verifies the newest sibling is once again out of scope. The old as-of quote still identifies the replay.
  const replay = analyzePriceHistory(current, [prior, original], policy, options);
  assert.equal(replay.score.status, 'sparse');
  assert.deepEqual(replay.samples.map(({ id }) => id), ['prior']);
  assert.equal(replay.median, undefined);
  assert.equal(replay.drop?.status, 'unavailable');
  assert.deepEqual(analyzePriceHistory(current, [original, prior], policy, options), replay);
  assert.deepEqual(analyzePriceHistory(current, [prior], policy, options).drop, { status: 'detected', percent: '20' });
  const staleCopy = add('stale-parking-copy', '80', '2026-12-03T13:00:00Z',
    { peer: '5', versionId: original.versionId, syndicated: original });
  const staleFacts = committed.get(staleCopy.id)!;
  committed.set(staleCopy.id, { ...staleFacts, syndicationOrigin: { ...staleFacts.syndicationOrigin!,
    integrityRevisions: [parking.revision] } });
  const baselineOnly = add('baseline-only', '75', day(5), { peer: '6' });
  const staleSamples = analyzePriceHistory(baselineOnly, [prior, staleCopy], policy);
  assert.equal(staleSamples.score.status, 'sparse');
  assert.deepEqual(staleSamples.samples.map(({ id }) => id), ['prior']);
  for (const history of [[prior, staleCopy], [staleCopy, prior], [prior, original, staleCopy], [staleCopy, original, prior]]) {
    const replayWithCopy = analyzePriceHistory(current, history, policy, options);
    assert.equal(replayWithCopy.drop?.status, 'unavailable');
    assert.deepEqual(replayWithCopy.samples.map(({ id }) => id), ['prior']);
  }
  // An unresolvable origin assertion has no replay authority.
  const staleWithOrigin = committed.get(staleCopy.id)!;
  committed.set(staleCopy.id, { ...staleWithOrigin, syndicationOrigin: { ...staleWithOrigin.syndicationOrigin!,
    snapshotRevisions: [staleCopy.source.ref.revision] } });
  assert.equal(analyzePriceHistory(current, [prior, staleCopy], policy, options).drop?.status, 'detected');

  committed.set(original.id, captured);
  // The same sibling is material when its newly verified transfer excerpt substantiates this quote.
  publish(original, '10', true);
  publish(current, '20', true);
  const changed = analyzePriceHistory(current, [original, prior], policy, options);
  assert.equal(changed.score.status, 'scored');
  assert.deepEqual(changed.median, { currency: 'EUR', amount: '90' });
  assert.deepEqual(changed.drop, { status: 'no-drop' });

  const transferPrior = add('transfer-prior', '100', day(1), { sequence: '1', changes: { transferIncluded: true } });
  const revisedMember = { ...edited, observedAt: day(5),
    revision: { ...edited.revision, editSequence: '5', contentHash: 'd'.repeat(64) } };
  const revised = reparse('revised', day(5), revisedMember, false);
  const saved = committed.get(revised.id)!;
  const candidate = structuredClone(revised.source.candidate);
  candidate.terms.transferIncluded = true;
  candidate.evidence.transferIncluded = { state: 'observed', locators: [
    { kind: 'structured', revision: revisedMember.revision, field: 'explicit.transfer' },
  ] };
  const source = { ...revised.source, candidate };
  const updated = { ...revised, source };
  committed.set(updated.id, { ...saved, observation: updated, parse: { ...saved.parse, candidates: [candidate] },
    version: { ...saved.version, terms: { ...saved.version.terms, transferIncluded: true }, contributions: [source] } });
  publish(updated, '20', true);
  const newTerms = analyzePriceHistory(updated, [original, transferPrior], policy, options);
  assert.deepEqual(newTerms.samples.map(({ id }) => id), ['transfer-prior']);
  assert.deepEqual(newTerms.drop, { status: 'detected', percent: '20' });
});

test('discarded fee probes do not retain revisions from partially verified fields', () => {
  const fee: PriceQuote['supplements'][number] = { id: 'tax', label: 'Resort tax', status: 'required',
    amount: { kind: 'exact', amount: { amount: '2', currency: 'EUR' } }, basis: { kind: 'room' }, period: 'stay' };
  const { authority, committed, prior, original, edited, reparse } = albumReplayFixture({ supplements: [fee] });
  const current = reparse('current', day(4), edited, false);
  const policy: HistoryAuthority = { ...authority, verifyClaim(claim) {
    const redundant = claim.excerpts.filter(({ locator }) => locator.field.startsWith('redundant.'));
    if (!redundant.length) return authority.verifyClaim(claim);
    if (claim.path.endsWith('.identity')) return true;
    if (claim.path.endsWith('.applicability')) {
      return redundant.some(({ raw }) => raw.structuredFacts?.['redundant.scope'] === 'other-stay');
    }
    return redundant.every(({ value }) => isDeepStrictEqual(JSON.parse(String(value)), claim.value));
  } };
  for (const [observation, amount] of [[original, '10'], [current, '20']] as const) {
    const facts = committed.get(observation.id)!;
    const sibling = facts.revisions.at(-1)!;
    const feeAlias = { ...fee, id: 'alias', amount: { kind: 'exact' as const, amount: { currency: 'EUR', amount } } };
    const rawFacts = { ...sibling.structuredFacts, 'redundant.scope': 'other-stay' };
    const evidence = (field: 'status' | 'basis' | 'period' | 'amount') => {
      const key = `redundant.${field}`;
      Object.assign(rawFacts, { [key]: JSON.stringify(feeAlias[field]) });
      return { state: 'observed' as const, locators: [
        { kind: 'structured' as const, revision: sibling.revision, field: key },
      ] };
    };
    const version = OfferVersionSchema.parse({ ...facts.version,
      terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote, supplements: [feeAlias] } },
      quoteEvidence: { ...facts.version.quoteEvidence, supplements: [
        { id: feeAlias.id, status: evidence('status'), basis: evidence('basis'),
          period: evidence('period'), amount: evidence('amount') },
      ] } });
    committed.set(observation.id, { ...facts, version, revisions: [...facts.revisions.slice(0, -1),
      { ...sibling, structuredFacts: rawFacts }] });
  }
  const result = analyzePriceHistory(current, [original, prior], policy, { minimumDropPercent: 10 });
  assert.equal(result.score.status, 'sparse');
  assert.deepEqual(result.samples.map(({ id }) => id), ['prior']);
  assert.equal(result.drop?.status, 'unavailable');
});

test('a stale historical exclusion cannot establish a baseline even when its raw also proves transfer', () => {
  const { add, authority, committed } = fixture();
  const prior = add('prior', '100', day(2), { albumPrice: true, sequence: '1' });
  const current = add('current', '80', day(4), { albumPrice: true, sequence: '3' });
  const peer = add('peer', '120', day(1), { peer: '2' });
  const facts = committed.get(prior.id)!;
  const member = facts.revisions[1];
  const loc = (field: string) => ({ kind: 'structured' as const, revision: member.revision, field });
  const money = { kind: 'exact', amount: { currency: 'EUR', amount: '10' } } as const;
  const version = OfferVersionSchema.parse({ ...facts.version,
    terms: { ...facts.version.terms, quote: { ...facts.version.terms.quote, supplements: [
      { id: 'parking', label: 'Other hotel parking', amount: money, status: 'optional', basis: { kind: 'room' }, period: 'stay' },
    ] } },
    evidence: { ...facts.version.evidence, transferIncluded: { state: 'observed', locators: [loc('transfer.term')] } },
    quoteEvidence: { ...facts.version.quoteEvidence, supplements: [
      { id: 'parking', status: { state: 'observed', locators: [loc('parking.scope')] },
        amount: { state: 'observed', locators: [loc('parking.amount')] },
        basis: { state: 'observed', locators: [loc('parking.basis')] }, period: { state: 'observed', locators: [loc('parking.period')] } },
    ] } });
  const captured = { ...member, structuredFacts: { ...member.structuredFacts, 'transfer.term': 'false',
    'parking.scope': '"other-hotel"', 'parking.amount': JSON.stringify(money), 'parking.basis': '{"kind":"room"}', 'parking.period': '"stay"' } };
  const successor = { ...captured, observedAt: day(1), revision: { ...member.revision,
    editSequence: '2', contentHash: 'f'.repeat(64) }, structuredFacts: { ...captured.structuredFacts,
    'parking.scope': '"beach-hotel"', 'parking.amount': '{"kind":"exact","amount":{"currency":"EUR","amount":"35"}}' } };
  const policy: HistoryAuthority = { ...authority, verifyClaim(claim) {
    if (claim.path === 'terms.transferIncluded') return claim.excerpts.every(({ value }) => JSON.parse(String(value)) === claim.value);
    if (claim.path === 'quote.supplements["parking"].identity') return true;
    if (claim.path === 'quote.supplements["parking"].applicability') {
      return claim.excerpts.some(({ locator, value }) => locator.field === 'parking.scope' && value === '"other-hotel"');
    }
    return authority.verifyClaim(claim);
  } };
  const options = { minimumDropPercent: 10 };
  for (const raw of [successor, { ...successor, revision: { ...successor.revision, editSequence: '1' } }]) {
    committed.set(prior.id, { ...facts, version, revisions: [facts.revisions[0], captured, raw] });
    const result = analyzePriceHistory(current, [prior, peer], policy, options);
    if (raw.revision.editSequence === member.revision.editSequence) assert.equal(result.score.status, 'incomparable');
    else assert.deepEqual(result.samples.map(({ id }) => id), ['peer']);
    assert.equal(result.drop?.status, 'unavailable');
  }
  for (const observedAt of [day(3), day(5)]) {
    committed.set(prior.id, { ...facts, version, revisions: [facts.revisions[0], captured, { ...successor, observedAt }] });
    const historical = analyzePriceHistory(current, [peer, prior], policy, options);
    assert.deepEqual(historical.median, { currency: 'EUR', amount: '110' });
    assert.deepEqual(historical.drop, { status: 'detected', percent: '20' });
  }
});

test('a linked newer source event supersedes a delayed quote even when its captured price scope is stale', () => {
  const { add, authority, committed } = fixture();
  const linked = { logicalId: 'linked-supersession' };
  const prior = add('t1', '100', day(1), { ...linked, editedAt: day(1) });
  const current = add('t2', '80', day(5), { ...linked, peer: '2', editedAt: day(2) });
  const newer = add('t3', '60', day(4), { ...linked, peer: '3', albumPrice: true, albumSibling: true, editedAt: day(3) });
  const older = add('older', '60', day(4), { ...linked, peer: '4', albumPrice: true, albumSibling: true, editedAt: '2026-11-30T12:00:00Z' });
  const future = add('future', '60', day(6), { ...linked, peer: '5', albumPrice: true, albumSibling: true, editedAt: day(3) });
  const unresolved = add('unresolved', '60', day(4), { ...linked, peer: '6', editedAt: day(3),
    changes: { transferIncluded: undefined } });
  const options = { minimumDropPercent: 10 };
  const policy: HistoryAuthority = { ...authority,
    verifyClaim(claim) {
      return claim.path === 'quote.feeCoverage'
        ? claim.value === 'complete' && claim.excerpts.every(({ value }) => value === '"complete"')
        : authority.verifyClaim(claim);
    },
  };
  function publishScope(observation: PriceObservation, stale: boolean, logicalOfferVerified = true) {
    const facts = committed.get(observation.id)!;
    const member = { ...facts.revisions[2], structuredFacts: { ...facts.revisions[2].structuredFacts,
      'parking.inventory': '"complete"' } };
    const coverage = facts.version.quoteEvidence!.feeCoverage!;
    const version = OfferVersionSchema.parse({ ...facts.version, quoteEvidence: { ...facts.version.quoteEvidence,
      feeCoverage: { ...coverage, locators: [...coverage.locators,
        { kind: 'structured', revision: member.revision, field: 'parking.inventory' }] } } });
    const successor = { ...member, observedAt: '2026-12-04T11:00:00Z',
      revision: { ...member.revision, contentHash: 'f'.repeat(64), editSequence: '100',
        editedAt: '2026-12-03T13:00:00Z' },
      structuredFacts: { ...member.structuredFacts, 'parking.inventory': '"required EUR 35 parking"' } };
    committed.set(observation.id, { ...facts, version, logicalOfferVerified,
      revisions: [...facts.revisions.slice(0, 2), member, ...(stale ? [successor] : [])] });
  }

  publishScope(newer, true);
  const result = analyzePriceHistory(current, [prior, newer], policy, options);
  assert.equal(result.drop?.status, 'unavailable');
  assert.equal(result.dropPrior, undefined);
  assert.deepEqual(result.samples.map(({ id }) => id), ['t1']);
  assert.deepEqual(analyzePriceHistory(current, [newer, prior], policy, options), result);

  publishScope(older, true);
  publishScope(future, true);
  for (const observation of [older, future]) {
    const allowed = analyzePriceHistory(current, [prior, observation], policy, options);
    assert.deepEqual(allowed.drop, { status: 'detected', percent: '20' });
    assert.equal(allowed.dropPrior?.id, 't1');
  }
  publishScope(newer, true, false);
  assert.deepEqual(analyzePriceHistory(current, [newer, prior], policy, options).drop,
    { status: 'detected', percent: '20' });

  publishScope(newer, false);
  const fresh = analyzePriceHistory(current, [prior, newer], policy, options);
  assert.equal(fresh.drop?.status, 'unavailable');
  assert.deepEqual(fresh.samples.map(({ id }) => id), ['t1', 't3']);
  assert.equal(analyzePriceHistory(current, [prior, unresolved], policy, options).drop?.status, 'unavailable');
});

test('authenticated same-position price and term conflicts survive stale scope filtering', () => {
  const { add, authority, committed } = fixture();
  const linked = { logicalId: 'same-position-offer', albumPrice: true, albumSibling: true };
  const prior = add('prior', '100', day(1), linked);
  const other = add('other', '120', day(2), { peer: '2' });
  const captured = add('current', '80', day(3), linked);
  const current = { ...captured, observedAt: day(5) };
  committed.set(current.id, { ...committed.get(current.id)!, observation: current });
  const policy: HistoryAuthority = { ...authority, verifyClaim(claim) {
    if (claim.path === 'quote.feeCoverage' || claim.path === 'quote.original' || claim.path === 'terms.transferIncluded') {
      return claim.excerpts.every(({ value }) => isDeepStrictEqual(JSON.parse(String(value)), claim.value));
    }
    return authority.verifyClaim(claim);
  } };
  const options = { minimumDropPercent: 10 };
  function alternative(
    id: string, original: PriceObservation, amount: string, observedAt: string,
    { stale = true, linked = true, transfer = false }: { stale?: boolean; linked?: boolean; transfer?: boolean } = {},
  ) {
    const facts = committed.get(original.id)!;
    const [primary, pricing, scope] = facts.revisions;
    const primaryFacts = { ...primary.structuredFacts, 'terms.alternateTransferTrue': 'true', 'terms.alternateTransferFalse': 'false' };
    const pricingFacts = { ...pricing.structuredFacts, ...Object.fromEntries(['60', '80', '99', '100'].map((value) =>
      [`quote.alternateOriginal${value}`, JSON.stringify({ kind: 'exact', amount: { currency: 'EUR', amount: value } })])) };
    const raw = [{ ...primary, structuredFacts: primaryFacts }, { ...pricing, structuredFacts: pricingFacts }];
    committed.set(original.id, { ...facts, revisions: [...raw, scope] });
    const alternateAmount = { kind: 'exact' as const, amount: { currency: 'EUR', amount } };
    const candidate = structuredClone(original.source.candidate);
    candidate.terms.quote!.original = alternateAmount;
    candidate.terms.transferIncluded = transfer;
    candidate.evidence.transferIncluded = { state: 'observed', locators: [
      { kind: 'structured', revision: primary.revision, field: transfer ? 'terms.alternateTransferTrue' : 'terms.alternateTransferFalse' },
    ] };
    candidate.quoteEvidence!.original = { state: 'observed', locators: [
      { kind: 'structured', revision: pricing.revision, field: `quote.alternateOriginal${amount}` },
    ] };
    candidate.quoteEvidence!.feeCoverage!.locators.push({ kind: 'structured', revision: scope.revision, field: 'scope.coverage' });
    if (!linked) candidate.identity = { ...candidate.identity!, anchor: 'other-offer-in-same-post' };
    const source = { candidate, ref: { ...original.source.ref, parserVersion: id } };
    const observation = { ...original, id, observedAt, source };
    const version = OfferVersionSchema.parse({ ...facts.version, terms: candidate.terms, evidence: candidate.evidence,
      quoteEvidence: candidate.quoteEvidence, contributions: [source] });
    const scopeRaw = { ...scope, structuredFacts: { ...scope.structuredFacts, 'scope.coverage': '"complete"' } };
    const changedScope = { ...scopeRaw, observedAt: new Date(Date.parse(observedAt) - 1000).toISOString(),
      revision: { ...scope.revision, editSequence: '90', contentHash: 'f'.repeat(64) } };
    committed.set(id, { ...facts, observation, version, logicalOfferVerified: linked,
      parse: { ...facts.parse, parserVersion: id, candidates: [candidate] },
      revisions: [...raw, scopeRaw, ...(stale ? [changedScope] : [])] });
    return observation;
  }

  for (const row of [
    alternative('stale-current-price', current, '60', day(4)),
    alternative('fresh-current-price', current, '60', day(4), { stale: false }),
    alternative('stale-current-terms', current, '80', day(4), { transfer: true }),
  ]) {
    const result = analyzePriceHistory(current, [prior, row, other], policy, options);
    assert.equal(result.drop?.status, 'unavailable');
    assert.equal(result.score.status, 'incomparable');
    assert.equal(result.median, undefined);
    assert.deepEqual(analyzePriceHistory(current, [other, row, prior], policy, options), result);
  }

  const future = alternative('future-current-price', current, '60', day(6));
  const unrelated = alternative('unrelated-current-price', current, '60', day(4), { linked: false });
  const invalid = { ...alternative('invalid-current-price', current, '60', day(4)), observedAt: day(3) };
  const older = add('older-position', '60', day(2), { ...linked, sequence: '0' });
  const olderStale = alternative('older-stale-price', older, '60', day(4));
  const control = analyzePriceHistory(current, [prior, other, future, unrelated, invalid, olderStale], policy, options);
  assert.equal(control.score.status, 'scored');
  assert.deepEqual(control.samples.map(({ id }) => id), ['prior', 'other']);
  assert.deepEqual(control.drop, { status: 'detected', percent: '20' });

  for (const stale of [true, false]) {
    const disputed = alternative(`disputed-prior-${stale}`, prior, '99', day(3), { stale });
    const result = analyzePriceHistory(current, [other, prior, disputed], policy, options);
    assert.equal(result.drop?.status, 'unavailable');
    assert.deepEqual(result.samples.map(({ id }) => id), ['other']);
  }
  const equal = alternative('equal-stale-prior', prior, '100', day(3));
  const agreed = analyzePriceHistory(current, [equal, other, prior], policy, options);
  assert.equal(agreed.dropPrior?.id, 'prior');
  assert.deepEqual(agreed.drop, { status: 'detected', percent: '20' });
  assert.deepEqual(agreed.samples.map(({ id }) => id), ['prior', 'other']);

  const copy = add('fresh-copy', '100', day(2),
    { peer: '3', logicalId: linked.logicalId, versionId: prior.versionId, syndicated: prior });
  const refreshed = analyzePriceHistory(current, [equal, copy, other, prior], policy,
    { ...options, lookbackMs: 259_200_000 });
  assert.equal(refreshed.dropPrior?.id, 'fresh-copy');
  assert.deepEqual(refreshed.drop, { status: 'detected', percent: '20' });
  assert.deepEqual(refreshed.samples.map(({ id }) => id), ['fresh-copy', 'other']);
});
