import assert from 'node:assert/strict';
import test from 'node:test';
import { AttributedCandidateSchema, type Money } from '../../domain';
import {
  commercialSnapshot, compareItineraries,
  type Baggage, type Booking, type BookingBinding, type ExtraCost, type Itinerary,
  type ItineraryRequest, type PackageItinerary, type SeparateItinerary, type VerifiedItinerary,
} from './index';

const usd = (amount: string) => ({ amount, currency: 'USD' });
const request: ItineraryRequest = {
  profileId: 'break-week', party: { adults: 2, children: 1, roomOccupancies: ['2a1c-school-age'] },
  originMetro: 'Dublin', destinationMetro: 'Madrid', departureDate: '2027-02-03', returnDate: '2027-02-08',
  checkInDate: '2027-02-03', checkOutDate: '2027-02-08',
  checkedBags: 1, airportTransfers: true, asOf: '2026-12-10T17:00:00Z',
};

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
