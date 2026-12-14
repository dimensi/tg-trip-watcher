import assert from 'node:assert/strict';
import test from 'node:test';
import { AttributedCandidateSchema, FamilyEstimateSchema, type DealScore, type FxProvenance, type Money } from '../../domain';
import {
  commercialSnapshot, compareItineraries, evaluateItinerary, rankItineraries,
  type Baggage, type Booking, type BookingBinding, type BoundQuote, type ExtraCost, type Itinerary,
  type ItineraryRequest, type PackageItinerary, type SeparateItinerary, type VerifiedItinerary,
} from './index';

const usd = (amount: string) => ({ amount, currency: 'USD' });
const request: ItineraryRequest = {
  profileId: 'break-week', party: { adults: 2, children: 1, roomOccupancies: ['2a1c-school-age'] },
  originMetro: 'Dublin', destinationMetro: 'Madrid', departureDate: '2027-02-03', returnDate: '2027-02-08',
  checkInDate: '2027-02-03', checkOutDate: '2027-02-08',
  checkedBags: 1, airportTransfers: true, asOf: '2026-12-10T17:00:00Z',
};
const futureFx: FxProvenance = { baseCurrency: 'EUR', quoteCurrency: 'USD', nominal: 1, rate: '1',
  source: 'fixture-bank', effectiveDate: '2026-12-12', observedAt: '2026-12-12T10:00:00Z' };
const timelyFx = { ...futureFx, effectiveDate: '2026-12-10', observedAt: request.asOf };

const booking = (id: string, amount: string, party = request.party): Booking => ({
  id, versionId: `${id}-v1`, party,
  availability: { status: 'available', observedAt: '2026-12-10T15:00:00Z' },
  fare: { kind: 'unrestricted' },
  price: { kind: 'all-in', amount: usd(amount), evidence: 'supplier checkout' },
});
const inBase = (bookingId: string): ExtraCost => ({ kind: 'in-base', bookingId, evidence: 'included in checkout' });
const separateCost = (chargeId: string, bookingId: string, amount: string, scopes: string[]): ExtraCost =>
  ({ kind: 'separate', bookingId, chargeId, amount: usd(amount), scopes, evidence: 'verified economic invoice line' });
const bag = (cost: ExtraCost, count = 1): Extract<Baggage, { kind: 'provided' }> => ({
  kind: 'provided', outbound: { count, cost, party: request.party }, returning: { count, cost, party: request.party },
});

function attachMatch(option: Itinerary, reasons: NonNullable<Itinerary['match']>['reasons'] = []) {
  option.match = { versionId: option.versionId!, profileId: request.profileId, matchId: `${option.id}-match`,
    status: 'eligible', reasons, estimate: { status: 'unknown', explanation: 'Full checkout checked separately' } };
}

function offers(): [PackageItinerary, SeparateItinerary] {
  const pkg: PackageItinerary = {
    kind: 'package', id: 'bundle', booking: booking('bundle', '650'), versionId: 'bundle-v1',
    flight: {
      direction: 'round-trip', originMetro: 'Dublin', destinationMetro: 'Madrid',
      originAirport: 'DUB', destinationAirport: 'MAD', returnOriginAirport: 'MAD', returnDestinationAirport: 'DUB',
      itineraryId: 'dub-mad-return', departureDate: request.departureDate, returnDate: request.returnDate,
      outboundArrivalDate: request.departureDate, returnArrivalDate: request.returnDate, stops: 0,
    },
    lodging: { checkInDate: request.checkInDate, checkOutDate: request.checkOutDate,
      propertyId: 'madrid-acacia', roomId: 'triple-deluxe', mealPlanId: 'room-only' },
    conditionsId: 'refund-48h',
    baggage: bag(inBase('bundle')),
    transfers: { kind: 'provided', coverage: 'round-trip', cost: inBase('bundle') },
  };
  const sep: SeparateItinerary = {
    ...structuredClone(pkg), kind: 'separate', id: 'independent', versionId: 'independent-composite-v1',
    flightBooking: booking('airline', '315', { ...request.party, roomOccupancies: [] }),
    lodgingBooking: booking('hotel', '305'),
    baggage: bag(inBase('airline')),
    transfers: { kind: 'provided', coverage: 'round-trip', cost: inBase('hotel') },
  };
  attachMatch(pkg);
  attachMatch(sep);
  return [pkg, sep];
}

type Kind = 'package' | 'flight' | 'hotel';
function source(book: Booking, kind: Kind, amount: Money, terms: Record<string, unknown> = {},
  uncertain = false, supplement = false) {
  const revision = { post: { source: `fixture-${book.id}`, peerId: '18', messageId: '117' }, contentHash: 'b'.repeat(64) };
  const observed = { state: 'observed', locators: [{ kind: 'structured', revision, field: 'checkout.total' }] };
  const basis = { kind: 'specified-party', adults: 2, children: 1 };
  return AttributedCandidateSchema.parse({
    ref: { revision, parserVersion: 'fixture-v2', candidateIndex: 3 },
    candidate: {
      terms: { ...terms, quote: { original: { kind: 'exact', amount }, certainty: 'observed', basis,
        eligibility: { kind: 'unrestricted' }, period: 'stay', feeCoverage: 'complete',
        flightDirection: kind === 'hotel' ? 'not-applicable' : 'round-trip',
        supplements: supplement ? [{ id: 'invoice-line-17', label: 'return-trip baggage',
          status: 'required', amount: { kind: 'exact', amount: usd('40') }, basis, period: 'stay' }] : [],
      } },
      sources: [{ revision, links: [] }],
      evidence: Object.fromEntries(Object.keys(terms).map((field) => [field, observed])),
      quoteEvidence: { original: observed, basis: observed, eligibility: observed, period: observed,
        feeCoverage: observed, flightDirection: uncertain ? { ...observed, state: 'uncertain', reason: 'Unclear direction' } : observed,
        supplements: supplement ? [{ id: 'invoice-line-17', amount: observed, status: observed, basis: observed, period: observed }] : [],
      },
    },
  });
}

function fixtureBinding(option: Itinerary, book: Booking, kind: Kind): BookingBinding {
  const base = (cost: ExtraCost | undefined) => cost?.kind === 'in-base' && cost.bookingId === book.id;
  const bags = option.baggage.kind === 'provided' ? option.baggage : undefined;
  const scopes = [
    ...(['outbound', 'returning'] as const).filter((leg) => base(bags?.[leg].cost)).map((leg) => `baggage:${leg}`),
    ...(['arrival', 'departure'] as const).filter((leg) => option.transfers.kind === 'provided'
      && base(option.transfers.cost) && ['round-trip', `${leg}-only`].includes(option.transfers.coverage))
      .map((leg) => `transfer:${leg}`),
    ...(option.positioning ?? []).filter(({ cost }) => base(cost)).map(({ gap }) => `positioning:${gap}`),
    ...(option.extras ?? []).filter(({ cost }) => base(cost)).map(({ serviceId }) => `extra:${serviceId}`),
  ];
  return {
    baseCoverage: { provenance: 'Complete checkout component ledger',
      charges: scopes.length ? [{ economicId: `${book.id}-base-line`, scopes }] : [] },
    versionId: book.versionId!, occupancyId: kind === 'flight' ? undefined : '2a1c-school-age',
    includedBags: { outbound: base(bags?.outbound.cost) ? bags!.outbound.count : 0,
      returning: base(bags?.returning.cost) ? bags!.returning.count : 0 },
    includedTransfers: option.transfers.kind === 'provided' && base(option.transfers.cost) ? option.transfers.coverage : 'none',
    quotes: book.price.kind === 'all-in' ? [{ source: source(book, kind, book.price.amount),
      normalization: 'Committed supplier request verified by C', fees: [] }] : [],
  };
}

function seal(options: Itinerary[], configure?: (binding: VerifiedItinerary, option: Itinerary) => void) {
  const saved = new Map(options.map((option) => {
    const bindings = option.kind === 'package' ? [fixtureBinding(option, option.booking, 'package')]
      : [fixtureBinding(option, option.flightBooking, 'flight'), fixtureBinding(option, option.lodgingBooking, 'hotel')];
    const verified = structuredClone({ provenance: 'Committed C checkout and match', snapshot: commercialSnapshot(option),
      match: option.match!, bindings, priceReasonConstraints: [] as string[],
      chronology: { outbound: 'Observed outbound schedule checked by C', returning: 'Observed return schedule checked by C' } });
    configure?.(verified, option);
    return [option.versionId!, verified];
  }));
  const context: NonNullable<ItineraryRequest['verification']> = {
    profile: { id: request.profileId },
    airport: (iata) => {
      const cities: Record<string, [string, string]> = {
        DUB: ['Dublin', 'Europe/Dublin'], MAD: ['Madrid', 'Europe/Madrid'],
        TOJ: ['Madrid', 'Europe/Madrid'], LHR: ['London', 'Europe/London'],
      };
      const entry = cities[iata];
      return entry && { metro: entry[0], timeZone: entry[1], provenance: 'C airport registry' };
    },
    itinerary: (id) => saved.get(id),
  };
  return { ...request, verification: context };
}

function estimateFor(pkg: PackageItinerary, {
  terms = {}, uncertain = false, fx, supplement = false,
}: { terms?: Record<string, unknown>; uncertain?: boolean; fx?: FxProvenance; supplement?: boolean } = {}): BoundQuote {
  const committed = source(pkg.booking, 'package', { currency: fx?.baseCurrency ?? 'USD', amount: '500' }, terms, uncertain, supplement);
  const estimate = FamilyEstimateSchema.parse({
    status: fx || supplement ? 'calculated' : 'confirmed', total: usd(supplement ? '540' : '500'),
    explanation: 'exact checkout for family', allocations: [{ id: 'family', adults: 2, children: 1, rooms: 1, nights: 5 }],
    inputs: [committed], components: [
      { allocationId: 'family', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: fx?.baseCurrency ?? 'USD', fx },
      ...(supplement ? [{ allocationId: 'family', quoteIndex: 0, quantity: 1, applicability: 'verified',
        currency: 'USD', supplementId: 'invoice-line-17' }] : []),
    ],
  });
  pkg.booking.price = { kind: 'estimate', estimate };
  return {
    source: committed, normalization: 'Verified complete C checkout details',
    allocation: { id: 'family', roomOccupancies: request.party.roomOccupancies },
    fees: supplement ? [{ supplementId: 'invoice-line-17', economicId: 'canonical-line-17',
      scopes: ['baggage:outbound', 'baggage:returning'] }] : [],
  };
}
const withQuote = (quote: BoundQuote) => (binding: VerifiedItinerary, option: Itinerary) => {
  if (option.kind !== 'package') return;
  const entry = binding.bindings[0];
  entry.quotes = [quote];
  const supplied = new Set(quote.fees.flatMap(({ scopes }) => scopes));
  entry.baseCoverage.charges = entry.baseCoverage.charges.map((charge) => ({
    ...charge, scopes: charge.scopes.filter((scope) => !supplied.has(scope)),
  })).filter(({ scopes }) => scopes.length);
};

test('true observed direct costs compare, including explicit round-trip bags and transfers', () => {
  const [pkg, sep] = offers();
  sep.baggage = bag(separateCost('round-bag', 'airline', '10.25', ['baggage:outbound', 'baggage:returning']));
  sep.transfers = { kind: 'provided', coverage: 'round-trip',
    cost: separateCost('airport-shuttle', 'hotel', '11.05', ['transfer:arrival', 'transfer:departure']) };
  const result = compareItineraries(seal([pkg, sep]), pkg, sep);
  assert.equal(result.alignment, 'like-for-like');
  assert.deepEqual(result.separate.price.total, usd('641.3'));
  assert.deepEqual(result.price, { status: 'compared', cheaper: 'separate', difference: usd('8.7') });
});

test('estimate requires exact committed source and verified normalization, with a valid bound positive control', () => {
  const [pkg, sep] = offers();
  const quote = estimateFor(pkg);
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).price.status, 'unresolved');
  const unrelated = structuredClone(quote);
  unrelated.source.ref.candidateIndex++;
  assert.equal(compareItineraries(seal([pkg, sep], withQuote(unrelated)), pkg, sep).price.status, 'unresolved');
  assert.equal(compareItineraries(seal([pkg, sep], withQuote({ ...quote, normalization: undefined })), pkg, sep).price.status, 'unresolved');
  assert.deepEqual(compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep).package.price.total, usd('500'));
  assert.equal(compareItineraries(seal([pkg, sep], withQuote({
    ...quote, allocation: { id: 'family', roomOccupancies: ['infant-instead-of-school-age'] },
  })), pkg, sep).price.status, 'unresolved');
});

test('verified C binding cannot overwrite contradictory source terms or uncertain round-trip scope', () => {
  const variants = [
    { terms: { itineraryId: 'via-fra', flightStops: 1 } },
    { terms: { occupancyId: 'infant-occupancy' } },
    { terms: { checkedBags: 0, transferIncluded: false } },
    { terms: { nights: 2 } }, { terms: { destinationId: 'Barcelona' } },
    { terms: { departureDate: '2027-02-04' } }, { uncertain: true },
  ];
  for (const variant of variants) {
    const [pkg, sep] = offers();
    const quote = estimateFor(pkg, variant);
    const result = compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep);
    assert.equal(result.price.status, 'unresolved', JSON.stringify(variant));
  }
});

test('direct amount must match the committed observed party quote', () => {
  const [pkg, sep] = offers();
  const req = seal([pkg, sep], (binding, option) => {
    if (option.kind === 'package') binding.bindings[0].quotes = [{
      source: source(pkg.booking, 'package', usd('620')), normalization: 'verified checkout', fees: [],
    }];
  });
  assert.equal(compareItineraries(req, pkg, sep).price.status, 'unresolved');
});

test('outbound-only and incorrectly scoped baggage cannot price the return leg', () => {
  const [pkg, sep] = offers();
  sep.baggage = bag(separateCost('outbound-bag', 'airline', '21', ['baggage:outbound']));
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).price.status, 'unresolved');
  sep.baggage.returning = { count: 0, party: request.party, cost: { kind: 'free', evidence: 'no return bags' } };
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).separate.status, 'ineligible');
  sep.baggage = bag(inBase('airline'));
  sep.baggage.returning.party = { ...request.party, children: 0 };
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).price.status, 'unresolved');
});

test('fee aliases and overlaps across bookings fail closed, reconciled distinct fees still add', () => {
  const [pkg, sep] = offers();
  const quote = estimateFor(pkg, { supplement: true });
  pkg.baggage = bag(separateCost('checkout-alias-17', 'bundle', '40', ['baggage:outbound', 'baggage:returning']));
  assert.equal(compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep).price.status, 'unresolved');
  pkg.baggage = bag(inBase('bundle'));
  pkg.extras = [{ serviceId: 'parking', cost: separateCost('parking-invoice', 'bundle', '15', ['extra:parking']) }];
  assert.deepEqual(evaluateItinerary(pkg, seal([pkg], withQuote(quote))).price.total, usd('555'));
  sep.baggage = bag(separateCost('air-checkout', 'airline', '40', ['baggage:outbound', 'baggage:returning', 'transfer:arrival']));
  sep.transfers = { kind: 'provided', coverage: 'round-trip',
    cost: separateCost('hotel-checkout', 'hotel', '20', ['transfer:arrival', 'transfer:departure']) };
  assert.equal(evaluateItinerary(sep, seal([sep])).price.total, undefined);
});

test('route geometry validates actual metros, positioning, and lodging within flight dates', () => {
  const [pkg, sep] = offers();
  sep.flight.returnOriginAirport = 'LHR';
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).separate.status, 'ineligible');
  sep.flight.returnOriginAirport = 'TOJ';
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).separate.status, 'ineligible');
  sep.positioning = [{ gap: 'destination', fromAirport: 'MAD', toAirport: 'TOJ',
    cost: separateCost('positioning', 'hotel', '7', ['positioning:destination']) }];
  sep.flight.itineraryId = 'dub-mad-toj-dub';
  sep.flight.stops = 1;
  const alternative = compareItineraries(seal([pkg, sep]), pkg, sep);
  assert.equal(alternative.alignment, 'route-alternative');
  assert.equal(alternative.separate.status, 'eligible');
  assert.deepEqual(alternative.separate.price.total, usd('627'));
  assert.equal(alternative.price.status, 'unresolved');
  sep.lodging.checkInDate = '2027-02-12';
  sep.lodging.checkOutDate = '2027-02-17';
  const req = { ...seal([pkg, sep]), checkInDate: '2027-02-12', checkOutDate: '2027-02-17' };
  assert.ok(evaluateItinerary(sep, req).issues.some(({ field, status }) => field === 'geometry' && status === 'ineligible'));
});

test('as-of clock blocks past travel, unresolved same-day times, expired and future observations', () => {
  const [pkg] = offers();
  assert.equal(evaluateItinerary(pkg, { ...seal([pkg]), asOf: '2027-02-09T10:00:00Z' }).status, 'ineligible');
  const sameDay = '2027-02-03T10:00:00Z';
  assert.equal(evaluateItinerary(pkg, { ...seal([pkg]), asOf: sameDay }).status, 'needs-evidence');
  pkg.flight.departureAt = '2027-02-03T11:00:00Z';
  assert.equal(evaluateItinerary(pkg, { ...seal([pkg]), asOf: sameDay }).status, 'eligible');
  pkg.booking.availability = { status: 'available', observedAt: sameDay, expiresAt: sameDay };
  assert.equal(evaluateItinerary(pkg, { ...seal([pkg]), asOf: sameDay }).status, 'needs-evidence');
  assert.equal(evaluateItinerary(pkg, seal([pkg])).status, 'needs-evidence');
});

test('future external and embedded FX are unresolved, timely rates retain provenance', () => {
  const [pkg, sep] = offers();
  pkg.booking.price = { kind: 'all-in', amount: { currency: 'EUR', amount: '650' }, evidence: 'committed checkout' };
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep, { currency: 'USD', rateFor: () => futureFx }).price.status, 'unresolved');
  const timely = compareItineraries(seal([pkg, sep]), pkg, sep, { currency: 'USD', rateFor: () => timelyFx });
  assert.equal(timely.price.status, 'compared');
  assert.deepEqual(timely.package.price.fx[0].rate, timelyFx);
  let quote = estimateFor(pkg, { fx: futureFx });
  assert.equal(evaluateItinerary(pkg, seal([pkg], withQuote(quote))).price.total, undefined);
  quote = estimateFor(pkg, { fx: timelyFx });
  const embedded = evaluateItinerary(pkg, seal([pkg], withQuote(quote)));
  assert.deepEqual(embedded.price.total, usd('500'));
  assert.deepEqual(embedded.price.fx[0].rate, timelyFx);
});

test('air-only match cannot certify a composite, and hard budget checks actual combined cost', () => {
  const [pkg, sep] = offers();
  let req = seal([pkg, sep]);
  sep.match = { ...sep.match!, versionId: sep.flightBooking.versionId!,
    reasons: [{ constraint: 'totalBudget', priority: 'hard', outcome: 'met', explanation: 'Air alone was under cap' }] };
  assert.equal(evaluateItinerary(sep, req).match, undefined);
  assert.equal(compareItineraries(req, pkg, sep).price.status, 'unresolved');
  assert.equal(evaluateItinerary(sep, seal([sep])).match, undefined);
  attachMatch(sep);
  req = seal([sep]);
  req.verification!.profile.hardTotalBudget = usd('500');
  assert.equal(evaluateItinerary(sep, req).status, 'ineligible');
  req.verification!.profile.hardTotalBudget = usd('620');
  assert.equal(evaluateItinerary(sep, req).status, 'eligible');
});

const scored = (score: number, fx: FxProvenance[] = []): DealScore =>
  ({ status: 'scored', score, fx, observationIds: ['obs1', 'obs2'], explanation: 'Below typical comparable checkout prices' });

test('18: sparse history or future-FX value cannot displace cheaper observed total', () => {
  const [pkg, sep] = offers();
  pkg.parserConfidence = 1;
  for (const score of [
    { status: 'sparse', observationIds: ['obs1'], explanation: 'One observed checkout' } as const,
    scored(100, [futureFx]),
  ]) {
    const req = seal([pkg, sep], (binding, option) => {
      binding.value = { asOf: request.asOf, total: usd(option.kind === 'package' ? '650' : '620'),
        score: option.kind === 'package' ? { ...score, observationIds: [...score.observationIds] } : scored(10) };
    });
    const [group] = rankItineraries(req, [pkg, sep]);
    assert.equal(group.entries[0].evaluation.candidate.id, sep.id);
    assert.ok(!group.entries[1].rationale.criteria.includes('deal-score'));
    assert.equal(group.entries[1].evaluation.dealScore?.status, score.status === 'sparse' ? 'sparse' : undefined);
  }
});

test('24: grounded price value and applicable fit reasons rank deterministically', () => {
  const [pkg, sep] = offers();
  attachMatch(pkg, [{ priority: 'preferred', constraint: 'local-support', outcome: 'met', explanation: 'Local support included' }]);
  attachMatch(sep, [{ priority: 'preferred', constraint: 'local-support', outcome: 'unmet', explanation: 'No local support' }]);
  const req = seal([pkg, sep], (binding, option) => {
    binding.value = { asOf: request.asOf, total: usd(option.kind === 'package' ? '650' : '620'),
      score: option.kind === 'package' ? scored(90, [timelyFx]) : scored(40) };
  });
  const [group] = rankItineraries(req, [sep, pkg]);
  assert.deepEqual(group.entries[0].rationale.reasons, ['met: Local support included', scored(90).explanation]);
  assert.equal(group.entries[0].evaluation.candidate.id, pkg.id);
  assert.deepEqual(rankItineraries(req, [pkg, sep]), rankItineraries(req, [sep, pkg]));
  assert.throws(() => rankItineraries(req, [pkg, pkg]), /unique/);
  pkg.match = { ...pkg.match!, reasons: [{ priority: 'preferred', constraint: 'local-support', outcome: 'met',
    explanation: 'Donated preference' }] };
  assert.equal(evaluateItinerary(pkg, req).match, undefined);
});

test('25: absent or contradictory explicit terms never imply a confirmed booking opportunity', () => {
  const variants: ((sep: SeparateItinerary) => void)[] = [
    (sep) => { delete sep.flight.returnDate; },
    (sep) => { sep.flight.direction = 'one-way'; },
    (sep) => { delete sep.flight.returnOriginAirport; },
    (sep) => { delete sep.conditionsId; },
    (sep) => { delete sep.lodgingBooking.party; },
    (sep) => { sep.flightBooking.availability = { status: 'unknown' }; },
    (sep) => { sep.flightBooking.availability = { status: 'unavailable', observedAt: request.asOf }; },
    (sep) => { sep.flightBooking.fare = { kind: 'conditional', conditionId: 'resident', eligibility: 'unknown' }; },
    (sep) => { sep.lodgingBooking.price = { kind: 'partial', amount: usd('300'), reason: 'Taxes unknown' }; },
    (sep) => { sep.baggage = { kind: 'unknown' }; },
    (sep) => { sep.transfers = { kind: 'provided', coverage: 'arrival-only', cost: { kind: 'free', evidence: 'Free inbound shuttle' } }; },
  ];
  for (const change of variants) {
    const [pkg, sep] = offers();
    change(sep);
    const result = compareItineraries(seal([pkg, sep]), pkg, sep);
    assert.equal(result.price.status, 'unresolved', change.toString());
    assert.notEqual(result.separate.status, 'eligible', change.toString());
  }
});

test('uncertain direct quote premises and possibly mandatory optional tax withhold exact price', () => {
  for (const field of ['basis', 'period', 'eligibility', 'quotedParty', 'optional-tax'] as const) {
    const [pkg, sep] = offers();
    const req = seal([pkg, sep], (binding, option) => {
      if (option !== pkg) return;
      const quote = source(pkg.booking, 'package', usd('650'), {}, false, field === 'optional-tax');
      const { terms, quoteEvidence } = quote.candidate;
      const observed = quoteEvidence!.original;
      const uncertain = { state: 'uncertain' as const, locators: observed.locators, reason: 'Supplier text is ambiguous' };
      if (field === 'optional-tax') {
        terms.quote!.supplements[0].status = 'optional';
        quoteEvidence!.supplements![0].status = uncertain;
      } else {
        if (field === 'quotedParty') terms.quote!.quotedParty = { adults: 2, children: 1 };
        quoteEvidence![field] = uncertain;
      }
      binding.bindings[0].quotes = [{ source: quote, normalization: 'Verified itinerary and room', fees: [],
        commercialEvidence: { basis: { value: terms.quote!.basis, provenance: 'Even an independent record cannot mask uncertainty' } } }];
    });
    const result = compareItineraries(req, pkg, sep);
    assert.equal(result.price.status, 'unresolved', field);
    assert.equal(result.package.status, 'needs-evidence', field);
  }
});

test('only field-specific commercial attestation resolves an unobserved basis and an observed optional fee can be omitted', () => {
  const [pkg, sep] = offers();
  const configure = (withAttestation: boolean) => (binding: VerifiedItinerary, option: Itinerary) => {
    if (option !== pkg) return;
    const quote = source(pkg.booking, 'package', usd('650'), {}, false, true);
    quote.candidate.terms.quote!.supplements[0].status = 'optional';
    quote.candidate.quoteEvidence!.basis = { state: 'derived', locators: [], reason: 'Basis normalized separately' };
    binding.bindings[0].quotes = [{
      source: quote, normalization: 'Verified itinerary scope', fees: [],
      commercialEvidence: withAttestation ? {
        basis: { value: quote.candidate.terms.quote!.basis, provenance: 'Observed party basis in committed checkout request' },
      } : undefined,
    }];
  };
  assert.equal(compareItineraries(seal([pkg, sep], configure(false)), pkg, sep).price.status, 'unresolved');
  assert.equal(compareItineraries(seal([pkg, sep], configure(true)), pkg, sep).price.status, 'compared');
});

test('exact estimates cannot use uncertain base or supplemental billing basis, period, status or eligibility', () => {
  for (const field of ['basis', 'period', 'eligibility', 'fee-basis', 'fee-period'] as const) {
    const [pkg, sep] = offers();
    const quote = estimateFor(pkg, { supplement: field.startsWith('fee-') });
    const evidence = quote.source.candidate.quoteEvidence!;
    const uncertain = { state: 'uncertain' as const, locators: evidence.original.locators, reason: 'Billing scope uncertain' };
    if (field === 'fee-basis') evidence.supplements![0].basis = uncertain;
    else if (field === 'fee-period') evidence.supplements![0].period = uncertain;
    else evidence[field] = uncertain;
    if (pkg.booking.price.kind !== 'estimate' || pkg.booking.price.estimate.status === 'unknown') throw new Error('expected estimate');
    pkg.booking.price.estimate.inputs[0] = quote.source;
    assert.equal(FamilyEstimateSchema.safeParse(pkg.booking.price.estimate).success, true, field);
    assert.equal(compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep).price.status, 'unresolved', field);
  }
});

test('reserved seats already in the base and a cross-booking base shuttle cannot be charged again', () => {
  const [pkg, sep] = offers();
  pkg.extras = [{ serviceId: 'seats', cost: separateCost('seat-alias', 'bundle', '35', ['extra:seats']) }];
  sep.extras = [{ serviceId: 'seats', cost: inBase('airline') }];
  const seats = seal([pkg, sep], (binding, option) => {
    if (option === pkg) binding.bindings[0].baseCoverage.charges = [
      ...binding.bindings[0].baseCoverage.charges, { economicId: 'seat-original', scopes: ['extra:seats'] },
    ];
  });
  assert.equal(compareItineraries(seats, pkg, sep).price.status, 'unresolved');

  const input = source(sep.flightBooking, 'flight', usd('315'), {}, false, true);
  sep.flightBooking.price = { kind: 'estimate', estimate: FamilyEstimateSchema.parse({
    status: 'calculated', total: usd('355'), explanation: 'Airline plus shuttle', inputs: [input],
    allocations: [{ id: 'flight-party', adults: 2, children: 1, rooms: 0 }],
    components: [{ allocationId: 'flight-party', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'USD' },
      { allocationId: 'flight-party', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'USD',
        supplementId: 'invoice-line-17' }],
  }) };
  const checkout = (scope: string[]) => seal([sep], (binding) => {
    binding.bindings[0].quotes = [{ source: input, normalization: 'Committed flight checkout',
      allocation: { id: 'flight-party', roomOccupancies: [] },
      fees: [{ supplementId: 'invoice-line-17', economicId: 'partner-shuttle', scopes: scope }] }];
  });
  assert.equal(evaluateItinerary(sep, checkout(['transfer:arrival', 'transfer:departure'])).price.total, undefined);
  assert.deepEqual(evaluateItinerary(sep, checkout(['extra:lounge'])).price.total, usd('660'));
});

test('authority for each leg is required and a date-line arrival uses positive UTC elapsed time', () => {
  const [pkg] = offers();
  pkg.flight.returnArrivalDate = '2027-01-13';
  assert.equal(evaluateItinerary(pkg, seal([pkg])).status, 'ineligible');
  pkg.flight.returnArrivalDate = request.returnDate;
  assert.equal(evaluateItinerary(pkg, seal([pkg], (binding) => { delete binding.chronology; })).status, 'needs-evidence');

  pkg.flight = { ...pkg.flight, originMetro: 'Honolulu', destinationMetro: 'Tokyo',
    originAirport: 'HNL', destinationAirport: 'NRT', returnOriginAirport: 'NRT', returnDestinationAirport: 'HNL',
    departureAt: '2027-02-03T20:00:00Z', outboundArrivalDate: '2027-02-04', outboundArrivalAt: '2027-02-04T05:00:00Z',
    returnDepartureAt: '2027-02-07T15:30:00Z', returnArrivalDate: '2027-02-07', returnArrivalAt: '2027-02-08T00:30:00Z',
  };
  pkg.lodging.checkInDate = '2027-02-04';
  const dateLine = () => {
    const req = seal([pkg], (binding) => { delete binding.chronology; });
    req.verification!.airport = (iata) => iata === 'HNL'
      ? { metro: 'Honolulu', timeZone: 'Pacific/Honolulu', provenance: 'C registry' }
      : { metro: 'Tokyo', timeZone: 'Asia/Tokyo', provenance: 'C registry' };
    return { ...req, originMetro: 'Honolulu', destinationMetro: 'Tokyo', checkInDate: '2027-02-04' };
  };
  assert.equal(evaluateItinerary(pkg, dateLine()).status, 'eligible');
  pkg.flight.returnArrivalAt = '2027-02-07T13:00:00Z';
  assert.equal(evaluateItinerary(pkg, dateLine()).status, 'ineligible');
});

test('authenticated stale or future FX match reasons never supply current price fit', () => {
  const [pkg, sep] = offers();
  pkg.booking.price = { kind: 'all-in', amount: { currency: 'EUR', amount: '650' }, evidence: 'Committed checkout' };
  const oldTotalFit = { priority: 'preferred', outcome: 'met', constraint: 'totalBudget', explanation: 'Old FX says under budget' } as const;
  const priceReason = { priority: 'preferred', outcome: 'met', constraint: 'promo-value', explanation: 'Old FX says strong value' } as const;
  const support = { priority: 'preferred', outcome: 'met', constraint: 'local-support', explanation: 'Verified local support' } as const;
  for (const rate of [timelyFx, futureFx]) {
    attachMatch(pkg, [oldTotalFit, priceReason, support]);
    const historical = structuredClone(pkg);
    estimateFor(historical, { fx: rate });
    if (historical.booking.price.kind !== 'estimate') throw new Error('expected estimate');
    pkg.match!.estimate = historical.booking.price.estimate;
    attachMatch(sep, [support]);
    const req = seal([pkg, sep], (binding) => { binding.priceReasonConstraints = ['promo-value']; });
    const pricing = { currency: 'USD', rateFor: () => timelyFx };
    const [unproven] = rankItineraries(req, [pkg, sep], pricing);
    assert.equal(unproven.entries[0].evaluation.candidate.id, sep.id);
    assert.ok(unproven.entries.flatMap(({ rationale }) => rationale.reasons).every((reason) => !reason.includes('Old FX')));
    assert.equal(evaluateItinerary(pkg, req, pricing).match?.reasons[0].outcome, 'unknown');

    req.verification!.profile.preferredTotalBudget = usd('635');
    assert.equal(evaluateItinerary(pkg, req, pricing).match?.reasons[0].outcome, 'unmet');
    assert.equal(rankItineraries(req, [pkg, sep], pricing)[0].entries[0].evaluation.candidate.id, sep.id);
    req.verification!.profile.preferredTotalBudget = usd('650');
    assert.equal(evaluateItinerary(pkg, req, pricing).match?.reasons[0].outcome, 'met');
  }
});

test('ledger-only lounge coverage differentiates exact standalone prices and ranking groups', () => {
  for (const mode of ['base', 'billed supplement'] as const) {
    const [pkg, sep] = offers();
    const scope = 'extra:full-party-airport-lounge';
    const quote = mode === 'billed supplement' ? estimateFor(pkg, { supplement: true }) : undefined;
    if (quote) quote.fees = [{ supplementId: 'invoice-line-17', economicId: 'lounge-checkout-line', scopes: [scope] }];
    const req = seal([pkg, sep], (binding, option) => {
      if (option !== pkg) return;
      if (quote) withQuote(quote)(binding, pkg);
      else binding.bindings[0].baseCoverage.charges = [
        ...binding.bindings[0].baseCoverage.charges, { economicId: 'lounge-checkout-line', scopes: [scope] },
      ];
    });
    const result = compareItineraries(req, pkg, sep);
    assert.equal(result.alignment, 'incompatible', mode);
    assert.equal(result.price.status, 'unresolved');
    assert.deepEqual(result.package.price.total, usd(quote ? '540' : '650'));
    assert.deepEqual(result.separate.price.total, usd('620'));
    assert.equal(result.package.status, 'eligible');
    assert.equal(result.separate.status, 'eligible');
    assert.deepEqual(rankItineraries(req, [pkg, sep]).map(({ entries }) => entries.length), [1, 1]);
  }
});

test('the same verified service compares across bundling, and a declared included extra is counted once', () => {
  const [pkg, sep] = offers();
  const serviceId = 'full-party-airport-lounge';
  const scope = `extra:${serviceId}`;
  pkg.extras = [{ serviceId, cost: inBase('bundle') }];
  sep.extras = [{ serviceId, cost: separateCost('standalone-lounge', 'airline', '30', [scope]) }];
  const req = seal([pkg, sep]);
  const result = compareItineraries(req, pkg, sep);
  assert.equal(result.alignment, 'like-for-like');
  assert.deepEqual(result.price, { status: 'compared', cheaper: 'neither', difference: usd('0') });
  assert.equal(result.package.dimensions.find(({ name }) => name === 'otherServices')?.value, JSON.stringify([serviceId]));
  assert.deepEqual(rankItineraries(req, [pkg, sep]), rankItineraries(req, [sep, pkg]));
  assert.equal(rankItineraries(req, [pkg, sep])[0].entries.length, 2);

  sep.extras = [{ serviceId: 'one-person-airport-lounge',
    cost: separateCost('solo-lounge', 'airline', '30', ['extra:one-person-airport-lounge']) }];
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).alignment, 'incompatible');
});

test('monetary-only tax does not add a service, but unclassified entitlement withholds comparability', () => {
  const [pkg, sep] = offers();
  const quote = estimateFor(pkg, { supplement: true });
  quote.fees = [{ supplementId: 'invoice-line-17', economicId: 'checkout-assessment', scopes: ['tax:city-occupancy'] }];
  const control = compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep);
  assert.equal(control.alignment, 'like-for-like');
  assert.deepEqual(control.price, { status: 'compared', cheaper: 'package', difference: usd('80') });
  quote.fees = [{ ...quote.fees[0], scopes: ['unclassified:possible-lounge-voucher'] }];
  const unresolved = compareItineraries(seal([pkg, sep], withQuote(quote)), pkg, sep);
  assert.equal(unresolved.alignment, 'unresolved');
  assert.equal(unresolved.package.status, 'needs-evidence');
  assert.equal(unresolved.price.status, 'unresolved');
});

test('case 25: committed per-leg benefits cannot be erased by optional unavailable declarations', () => {
  for (const scope of ['baggage:outbound', 'baggage:return', 'transfer:arrival', 'transfer:departure']) {
    for (const path of ['base', 'billed supplement'] as const) {
      const [pkg, sep] = offers();
      const bag = scope.startsWith('baggage:');
      if (bag) pkg.baggage = sep.baggage = { kind: 'unavailable' };
      else pkg.transfers = sep.transfers = { kind: 'unavailable' };
      const coverage = { economicId: 'committed-per-leg-benefit', scopes: [scope] };
      const quote = path === 'billed supplement' ? estimateFor(pkg, { supplement: true }) : undefined;
      if (quote) quote.fees = [{ ...coverage, supplementId: 'invoice-line-17' }];
      const req = { ...seal([pkg, sep], (binding, option) => {
        if (option !== pkg) return;
        const entry = binding.bindings[0];
        if (bag) delete entry.includedBags;
        else delete entry.includedTransfers;
        if (quote) withQuote(quote)(binding, option);
        else entry.baseCoverage.charges = [...entry.baseCoverage.charges, coverage];
      }), checkedBags: 0, airportTransfers: false };
      const result = compareItineraries(req, pkg, sep);
      assert.equal(result.alignment, 'unresolved', `${path} ${scope}`);
      assert.equal(result.price.status, 'unresolved');
      assert.equal(result.package.status, 'needs-evidence');
      assert.ok(result.package.issues.some(({ reason }) => reason.includes('absence contradicts committed coverage')));
      assert.equal(result.separate.status, 'eligible');
      assert.deepEqual(result.separate.price.total, usd('620'));
      assert.ok(rankItineraries(req, [pkg, sep]).every(({ entries }) => entries.length === 1));
    }
  }
});

test('verified absence aligns without ledger and an independently verified return bag remains a route alternative', () => {
  const [pkg, sep] = offers();
  pkg.baggage = sep.baggage = { kind: 'unavailable' };
  pkg.transfers = sep.transfers = { kind: 'unavailable' };
  const optional = { checkedBags: 0, airportTransfers: false };
  const absent = compareItineraries({ ...seal([pkg, sep]), ...optional }, pkg, sep);
  assert.equal(absent.alignment, 'like-for-like');
  assert.equal(absent.price.status, 'compared');

  pkg.baggage = { ...bag(inBase('bundle')),
    outbound: { count: 0, party: request.party, cost: { kind: 'free', evidence: 'No outbound bag' } } };
  const bindAlias = (binding: VerifiedItinerary, option: Itinerary) => {
    if (option !== pkg) return;
    const entry = binding.bindings[0];
    entry.baseCoverage.charges = entry.baseCoverage.charges.map((charge) => ({ ...charge,
      scopes: charge.scopes.map((scope) => scope === 'baggage:returning' ? 'baggage:return' : scope),
    }));
  };
  const valid = compareItineraries({ ...seal([pkg, sep], bindAlias), ...optional }, pkg, sep);
  assert.equal(valid.alignment, 'route-alternative');
  assert.equal(valid.price.status, 'unresolved');
  assert.deepEqual(valid.package.price.total, usd('650'));
  assert.equal(valid.package.status, 'eligible');
  assert.equal(valid.package.dimensions.find(({ name }) => name === 'baggage:outbound')?.value, 0);
  assert.equal(valid.package.dimensions.find(({ name }) => name === 'baggage:returning')?.value, 1);

  const unsupported = compareItineraries({ ...seal([pkg, sep], (binding, option) => {
    bindAlias(binding, option);
    if (option === pkg) delete binding.bindings[0].includedBags;
  }), ...optional }, pkg, sep);
  assert.equal(unsupported.alignment, 'unresolved');
  assert.equal(unsupported.package.status, 'needs-evidence');

  const duplicate = compareItineraries({ ...seal([pkg, sep], (binding, option) => {
    if (option === pkg) binding.bindings[0].baseCoverage.charges = [
      ...binding.bindings[0].baseCoverage.charges,
      { economicId: 'alias-of-return-bag', scopes: ['baggage:return'] },
    ];
  }), ...optional }, pkg, sep);
  assert.equal(duplicate.package.price.total, undefined);
  assert.ok(duplicate.package.price.issues.some((issue) => issue.includes('overlapping')));
});

test('case 25: committed positioning needs the exact disclosed leg, even with another valid positioning leg', () => {
  for (const [gap, path] of [
    ['origin', 'base'], ['destination', 'base'],
    ['origin', 'supplement'], ['destination', 'supplement'], ['origin', 'with-destination'],
  ] as const) {
    const [pkg, sep] = offers();
    if (path === 'with-destination') {
      for (const item of [pkg, sep]) {
        item.flight.returnOriginAirport = 'TOJ';
        item.flight.itineraryId = 'dub-mad-toj-dub';
        const owner = item.kind === 'package' ? 'bundle' : 'hotel';
        item.positioning = [{ gap: 'destination', fromAirport: 'MAD', toAirport: 'TOJ',
          cost: separateCost(`${owner}-position`, owner, '7', ['positioning:destination']) }];
      }
    }
    const coverage = { economicId: 'committed-airport-movement', scopes: [`positioning:${gap}`] };
    const quote = path === 'supplement' ? estimateFor(pkg, { supplement: true }) : undefined;
    if (quote) quote.fees = [{ ...coverage, supplementId: 'invoice-line-17' }];
    const req = seal([pkg, sep], (binding, option) => {
      if (option !== pkg) return;
      if (quote) withQuote(quote)(binding, option);
      else binding.bindings[0].baseCoverage.charges = [...binding.bindings[0].baseCoverage.charges, coverage];
    });
    const result = compareItineraries(req, pkg, sep);
    assert.equal(result.alignment, 'unresolved', `${gap} ${path}`);
    assert.equal(result.price.status, 'unresolved');
    assert.equal(result.package.status, 'needs-evidence');
    assert.equal(result.package.dimensions.find(({ name }) => name === `positioning:${gap}`)?.value, undefined);
    assert.equal(result.separate.status, 'eligible');
    assert.deepEqual(result.separate.price.total, usd(path === 'with-destination' ? '627' : '620'));
    assert.ok(rankItineraries(req, [pkg, sep]).every(({ entries }) => entries.length === 1));
  }
});

test('closed airport gaps and verified no-gap pricing remain comparable', () => {
  const [pkg, sep] = offers();
  assert.equal(compareItineraries(seal([pkg, sep]), pkg, sep).price.status, 'compared');
  for (const item of [pkg, sep]) {
    item.flight.returnOriginAirport = 'TOJ';
    item.flight.itineraryId = 'dub-mad-toj-dub';
    item.positioning = [{ gap: 'destination', fromAirport: 'MAD', toAirport: 'TOJ',
      cost: inBase(item.kind === 'package' ? 'bundle' : 'hotel') }];
  }
  const positioned = compareItineraries(seal([pkg, sep]), pkg, sep);
  assert.equal(positioned.alignment, 'like-for-like');
  assert.deepEqual(positioned.price, { status: 'compared', cheaper: 'separate', difference: usd('30') });

  const misplaced = seal([pkg, sep], (binding, option) => {
    if (option !== sep) return;
    const [flight, lodging] = binding.bindings;
    const scope = 'positioning:destination';
    lodging.baseCoverage.charges = lodging.baseCoverage.charges.map((charge) => ({
      ...charge, scopes: charge.scopes.filter((item) => item !== scope),
    })).filter(({ scopes }) => scopes.length);
    flight.baseCoverage.charges = [...flight.baseCoverage.charges, { economicId: 'wrong-owner', scopes: [scope] }];
  });
  assert.equal(compareItineraries(misplaced, pkg, sep).price.status, 'unresolved');
  assert.equal(evaluateItinerary(sep, misplaced).status, 'needs-evidence');

  sep.positioning = [{ gap: 'destination', fromAirport: 'TOJ', toAirport: 'MAD', cost: inBase('hotel') }];
  assert.equal(evaluateItinerary(sep, seal([sep])).status, 'ineligible');
});
