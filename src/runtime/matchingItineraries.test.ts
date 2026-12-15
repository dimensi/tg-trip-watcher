import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AttributedCandidate, FamilyEstimate, FxProvenance, RawSourceMessage } from '../domain';
import {
  commercialSnapshot, type Booking, type BookingBinding, type Itinerary, type ItineraryRequest,
  type PackageItinerary, type SeparateItinerary,
} from '../intelligence/itineraries';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import { matchingId } from './matching';
import { createMatchingItineraries, separateItineraryVersion } from './matchingItineraries';
import { fixture, geo, profile } from './matchingTestFixtures';

const request: Omit<ItineraryRequest, 'verification'> = {
  profileId: 'compare', party: { adults: 2, children: 1, roomOccupancies: ['2a1c'] },
  originMetro: 'dublin', destinationMetro: 'madrid', departureDate: '2026-11-01', returnDate: '2026-11-05',
  checkInDate: '2026-11-01', checkOutDate: '2026-11-05', checkedBags: 0, airportTransfers: false,
  asOf: iso(now + 86_400_000),
};
const flight = {
  direction: 'round-trip' as const, originMetro: 'dublin', destinationMetro: 'madrid',
  originAirport: 'DUB', destinationAirport: 'MAD', returnOriginAirport: 'MAD', returnDestinationAirport: 'DUB',
  itineraryId: 'dub-mad', departureDate: request.departureDate, returnDate: request.returnDate,
  outboundArrivalDate: request.departureDate, returnArrivalDate: request.returnDate, stops: 0,
};
const lodging = {
  checkInDate: request.checkInDate, checkOutDate: request.checkOutDate,
  propertyId: 'acacia', roomId: 'triple', mealPlanId: 'room-only',
};

function confirmedCheckout(source: AttributedCandidate): FamilyEstimate {
  return {
    status: 'confirmed', total: { amount: '650', currency: 'USD' }, explanation: 'Committed full-party checkout',
    inputs: [source], allocations: [{ id: 'party', adults: 2, children: 1, rooms: 1 }],
    components: [{ allocationId: 'party', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'USD' }],
  };
}

function sale(message: RawSourceMessage) {
  const peer = message.revision.post.peerId;
  const kind = peer === '3' ? 'flight' : peer === '4' || peer === '5' ? 'hotel' : 'package';
  const isPackage = kind === 'package';
  const amount = isPackage ? '650'
    : peer === '3' ? (message.revision.editedAt ? '325' : '315') : '305';
  const result = parsed(message, amount);
  const candidate = result.candidates[0];
  candidate.terms = {
    tripType: kind, destinationId: 'madrid', boardAndExtrasId: 'basic', transferIncluded: false,
    ...(kind !== 'flight' && { ...lodging, occupancyId: '2a1c', hotelStars: isPackage ? 4 : 3,
      ...(peer === '5' && { propertyId: 'unrelated-property' }) }),
    ...(kind !== 'hotel' && { originId: 'dublin', originAirport: 'DUB', destinationAirport: 'MAD',
      itineraryId: flight.itineraryId, flightStops: 0, departureDate: flight.departureDate, returnDate: flight.returnDate,
      checkedBags: 0 }),
    quote: { original: { kind: 'exact', amount: { currency: peer === '1' || peer === '2' ? 'EUR' : 'USD', amount } },
      certainty: 'observed', basis: { kind: 'specified-party', adults: 2, children: 1 },
      period: 'stay', flightDirection: kind === 'hotel' ? 'not-applicable' : 'round-trip',
      eligibility: { kind: 'unrestricted' }, feeCoverage: 'complete', supplements: [] },
  };
  const observed = candidate.evidence.tripType!;
  candidate.evidence = Object.fromEntries(Object.keys(candidate.terms).filter((key) => key !== 'quote')
    .map((key) => [key, observed]));
  if (peer === '2') candidate.evidence.hotelStars = {
    state: 'uncertain', locators: observed.locators, reason: 'Stars lack independent confirmation',
  };
  return result;
}

test('18, 24 and 25 SQLite-backed itinerary comparison uses active commitments, verified fit and timely FX', async (t) => {
  const f = fixture(t, sale);
  const p = { ...profile('compare'), hard: {}, notifications: { timeZone: 'UTC', mode: { kind: 'off' as const } } };
  assert.ok(f.add(p));
  for (const peer of ['1', '2', '3', '4', '5', '6']) f.runtime.pipeline.acceptMessage(raw(peer));
  await f.flush();
  await f.reopen();
  assert.equal(f.parses, 6);
  const captures = new Map(f.runtime.storage.listPublished().flatMap(({ variants }) => variants).map((offer) =>
    [offer.contributions[0].ref.revision.post.peerId, offer]));
  const base = { flight, lodging, conditionsId: 'refundable', baggage: { kind: 'unavailable' as const },
    transfers: { kind: 'unavailable' as const } };
  const booking = (peer: string): Booking => {
    const offer = captures.get(peer)!;
    const original = offer.terms.quote!.original;
    assert.equal(original.kind, 'exact');
    return {
      id: `booking-${peer}`, versionId: offer.versionId,
      party: { ...request.party, roomOccupancies: peer === '3' ? [] : request.party.roomOccupancies },
      availability: { status: 'available', observedAt: iso(now) }, fare: { kind: 'unrestricted' },
      price: { kind: 'all-in', evidence: 'supplier checkout', amount: original.amount },
    };
  };
  const pkg: PackageItinerary = { ...base, kind: 'package', id: 'bundle', versionId: captures.get('1')!.versionId,
    booking: booking('1'), parserConfidence: 1 };
  const alternative: PackageItinerary = { ...pkg, id: 'unavailable-alternative', versionId: captures.get('2')!.versionId,
    booking: { ...booking('2'), availability: { status: 'unavailable', observedAt: iso(now) } } };
  const usdPackage: PackageItinerary = { ...pkg, id: 'usd-bundle', versionId: captures.get('6')!.versionId, booking: booking('6') };
  const sep: SeparateItinerary = { ...base, kind: 'separate', id: 'components', versionId: separateItineraryVersion(captures.get('3')!.versionId, captures.get('4')!.versionId),
    flightBooking: booking('3'), lodgingBooking: booking('4') };
  const binding = (peer: string): BookingBinding => ({
    versionId: captures.get(peer)!.versionId,
    quotes: [{ source: captures.get(peer)!.contributions[0], normalization: 'Verified checkout dates and party', fees: [] }],
    occupancyId: peer === '3' ? undefined : '2a1c', boardAndExtrasId: 'basic',
    baseCoverage: { provenance: 'Complete supplier invoice', charges: [] },
    includedBags: { outbound: 0, returning: 0 }, includedTransfers: 'none',
  });
  let rate: FxProvenance = { source: 'fixture-bank', nominal: 1, effectiveDate: '2026-10-01',
    observedAt: iso(now), baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1' };
  const timely = rate;
  let staleRevision = false;
  let fabricatedQuote: AttributedCandidate | undefined;
  let tamperScore = false;
  let candidates: readonly Itinerary[] = [pkg, sep];
  let borrowedMatch = false;
  let foreignScope = false;
  let borrowVariant = false;
  const service = createMatchingItineraries(f.runtime.storage, {
    geo, rateFor: () => rate, matchDatabasePath: f.path,
    airport: (iata) => iata === 'DUB' ? { metro: 'dublin', timeZone: 'Europe/Dublin', provenance: 'Airport registry' }
      : iata === 'MAD' ? { metro: 'madrid', timeZone: 'Europe/Madrid', provenance: 'Airport registry' } : undefined,
    verify(scope, option) {
      const versionId = option.versionId!;
      if (staleRevision && scope.profileRevision !== 1) return undefined;
      const evaluated = (version: string) => [...f.evaluations].reverse().find(({ input }) => input.ownerId === scope.ownerId
        && input.profileId === scope.profileId && input.profileRevision === scope.profileRevision
        && input.offer.versionId === version)?.result.match;
      const pkgMatch = evaluated(option.kind === 'package' ? versionId : pkg.versionId!);
      const hotelMatch = evaluated(borrowedMatch ? captures.get('5')!.versionId : sep.lodgingBooking.versionId!);
      if (!pkgMatch || !hotelMatch) return undefined;
      const bindings = option.kind === 'package' ? [binding(option.booking.id.split('-').at(-1)!)] : [binding('3'), binding('4')];
      if (fabricatedQuote && option.kind === 'package') bindings[0].quotes = [{ ...bindings[0].quotes[0], source: fabricatedQuote }];
      // The composed evaluation attests the requested route and stay. The sole configured
      // preference, when present, is sourced from this exact lodging leg.
      const checkoutMatch = option.id === usdPackage.id
        ? { ...pkgMatch, status: 'eligible' as const, estimate: confirmedCheckout(captures.get('6')!.contributions[0]),
          reasons: [] }
        : pkgMatch;
      const match = option.kind === 'package' ? checkoutMatch : borrowedMatch ? { ...hotelMatch, versionId } : {
        profileId: scope.profileId, versionId, matchId: matchingId(scope.ownerId, scope.profileId, scope.profileRevision, versionId),
        status: 'eligible' as const, reasons: hotelMatch.reasons.filter(({ constraint }) => constraint === 'minHotelStars'),
        estimate: { status: 'unknown' as const, explanation: 'Full checkout verified separately' },
      };
      const score = tamperScore && option.kind === 'package'
        ? { status: 'scored' as const, score: 100, observationIds: ['a', 'b'], explanation: 'Fabricated observations',
          fx: [rate] }
        : { status: 'sparse' as const, observationIds: [], explanation: 'No comparable historical checkout' };
      return {
        scope: foreignScope ? { ...scope, ownerId: 'other' } : scope,
        provenance: 'Prepared checkout and profile fit from both bound legs',
        snapshot: commercialSnapshot(borrowVariant && option.id === alternative.id ? pkg : option), bindings,
        match, chronology: { outbound: 'Verified elapsed schedule', returning: 'Verified elapsed schedule' },
        priceReasonConstraints: [],
        value: { asOf: scope.asOf, total: { currency: 'USD', amount: option.kind === 'package' ? '650' : '620' }, score },
      };
    },
  });
  assert.equal(service.compare('other', request, 'USD', pkg, sep), undefined);
  const compared = service.compare('owner', request, 'USD', pkg, sep)!;
  assert.equal(compared.alignment, 'like-for-like');
  assert.deepEqual(compared.price, { status: 'compared', cheaper: 'separate', difference: { currency: 'USD', amount: '30' } });
  assert.deepEqual(compared.package.price.fx[0].rate, timely);
  const rank = () => service.rank('owner', request, 'USD', candidates)!;
  const [group] = rank();
  assert.equal(group.entries[0].evaluation.candidate.id, sep.id);
  assert.equal(group.entries[0].evaluation.dealScore, undefined);
  assert.equal(f.runtime.storage.getCurrentOffer(sep.versionId!), undefined);
  borrowedMatch = true;
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.separate.match, undefined);
  borrowedMatch = false;
  foreignScope = true;
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.price.status, 'unresolved');
  foreignScope = false;
  assert.equal(group.entries[1].evaluation.dealScore, undefined);
  assert.ok(!group.entries[0].rationale.criteria.includes('deal-score'));
  assert.deepEqual(rank(), service.rank('owner', request, 'USD', [sep, pkg]));

  tamperScore = true;
  assert.equal(f.runtime.storage.listMatches('owner').find(({ match }) => match.versionId === pkg.versionId)?.score?.status, 'incomparable');
  assert.deepEqual(f.runtime.storage.listPriceHistory(captures.get('1')!.logicalOfferId)
    .filter(({ id }) => id === 'a' || id === 'b'), []);
  assert.equal(rank()[0].entries[0].evaluation.candidate.id, sep.id);
  assert.equal(rank()[0].entries[1].evaluation.dealScore, undefined);
  tamperScore = false;
  rate = { ...timely, effectiveDate: '2026-10-04', observedAt: iso(now + 3 * 86_400_000) };
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.price.status, 'unresolved');
  rate = timely;

  assert.ok(f.add({ ...p, preferred: { minHotelStars: 4 } }, 1));
  await f.flush();
  assert.equal(f.parses, 6);
  staleRevision = true;
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.price.status, 'unresolved');
  staleRevision = false;
  const [preferred] = rank();
  assert.equal(preferred.entries[0].evaluation.candidate.id, pkg.id);
  assert.ok(preferred.entries[0].rationale.criteria.includes('observed-preferences'));
  assert.ok(preferred.entries[0].rationale.reasons.some((reason) => reason.includes('Hotel stars is 4')));

  const variantRank = (options: readonly Itinerary[]) => service.rank('owner', request, 'USD', options)!;
  assert.equal(pkg.versionId, alternative.versionId);
  assert.equal(f.runtime.storage.getCurrentOffer(pkg.versionId!)?.variants.length, 2);
  const variants = variantRank([pkg, alternative]);
  assert.equal(variants[0].entries[0].evaluation.candidate.id, pkg.id);
  assert.equal(variants[1].entries[0].evaluation.candidate.id, alternative.id);
  assert.equal(variants[1].status, 'ineligible');
  assert.equal(variants[0].entries[0].evaluation.match?.reasons[0].outcome, 'met');
  assert.equal(variants[1].entries[0].evaluation.match?.reasons[0].outcome, 'unknown');
  assert.deepEqual(variants, variantRank([alternative, pkg]));
  borrowVariant = true;
  const borrowed = variantRank([pkg, alternative]);
  assert.equal(borrowed[1].entries[0].evaluation.match, undefined);
  assert.deepEqual(borrowed, variantRank([alternative, pkg]));
  borrowVariant = false;

  const budget = { ...p, hard: { totalBudget: { amount: '900', currency: 'USD' } },
    preferred: { totalBudget: { amount: '640', currency: 'USD' } } };
  assert.ok(f.add(budget, 2));
  await f.flush();
  const savedBudget = f.runtime.storage.listMatches('owner').find(({ match }) => match.versionId === usdPackage.versionId)!.match;
  assert.equal(savedBudget.status, 'needs-evidence');
  assert.equal(savedBudget.estimate.status, 'unknown');
  assert.equal(savedBudget.reasons.find(({ priority }) => priority === 'hard')?.outcome, 'unknown');
  const checked = (option: PackageItinerary) => service.compare('owner', request, 'USD', option, sep)!.package;
  const resolved = checked(usdPackage);
  assert.equal(resolved.status, 'eligible');
  assert.deepEqual(resolved.price.total, { amount: '650', currency: 'USD' });
  assert.deepEqual(resolved.match?.reasons.map(({ outcome }) => outcome), ['met', 'unmet']);
  const partial: PackageItinerary = { ...usdPackage, booking: {
    ...usdPackage.booking, price: { kind: 'partial', reason: 'Fees missing', amount: { currency: 'USD', amount: '650' } },
  } };
  assert.equal(checked(partial).status, 'needs-evidence');
  assert.equal(checked(partial).match?.reasons[0].outcome, 'unknown');
  foreignScope = true;
  assert.equal(checked(usdPackage).match, undefined);
  foreignScope = false;
  fabricatedQuote = structuredClone(captures.get('6')!.contributions[0]);
  fabricatedQuote.ref.candidateIndex++;
  assert.equal(checked(usdPackage).price.total, undefined);
  fabricatedQuote = undefined;
  staleRevision = true;
  assert.equal(checked(usdPackage).match, undefined);
  staleRevision = false;
  assert.ok(f.add({ ...budget, hard: { totalBudget: { amount: '600', currency: 'USD' } } }, 3));
  await f.flush();
  assert.equal(checked(usdPackage).status, 'ineligible');
  assert.ok(f.add({ ...p, preferred: { minHotelStars: 4 } }, 4));
  await f.flush();

  for (let i = 0; i < 86; i++) {
    assert.ok(f.add({ ...p, id: `aaa-other-${i}` }));
  }
  await f.flush(460);
  assert.ok(f.evaluations.filter(({ input }) => input.profileId.startsWith('aaa-other-')).length > 250);
  const ownerWide = f.runtime.storage.listMatches('owner', 'recent', 250);
  assert.equal(ownerWide.length, 250);
  assert.ok(!ownerWide.some(({ match }) => match.profileId === request.profileId && match.versionId === pkg.versionId));
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.price.status, 'compared');

  fabricatedQuote = structuredClone(captures.get('1')!.contributions[0]);
  fabricatedQuote.ref.candidateIndex++;
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.package.price.total, undefined);
  fabricatedQuote = undefined;
  const unavailable = { ...pkg, booking: { ...pkg.booking, availability: { status: 'unknown' as const } } };
  candidates = [unavailable, sep];
  assert.equal(service.compare('owner', request, 'USD', unavailable, sep)!.price.status, 'unresolved');
  candidates = [pkg, sep];
  f.runtime.pipeline.acceptMessage(raw('3', iso(f.time())));
  await f.flush();
  assert.ok(f.runtime.storage.getOffer(sep.flightBooking.versionId!));
  assert.equal(f.runtime.storage.getCurrentOffer(sep.flightBooking.versionId!), undefined);
  assert.equal(service.compare('owner', request, 'USD', pkg, sep)!.separate.price.total, undefined);
});
