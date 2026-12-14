import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { RawSourceMessage } from '../domain';
import { matchesFilters } from '../filters/tourFilters';
import type { FamilyPricingOperand } from '../pricing';
import type { EvaluationInput, ReadyParse } from '../services/travelPorts';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import type { ParsedTour, TourFilters } from '../types/tour';
import { migrateLegacyFilters, updateLegacyProfile } from './matching';
import { fixture, profile } from './matchingTestFixtures';
import { readLegacyTour } from './productionEvidence';

function checkout(message: RawSourceMessage, amount = '120', children?: number): ReadyParse {
  const result = parsed(message, amount);
  const candidate = result.candidates[0];
  candidate.terms.destinationId = 'phuket';
  const quote = candidate.terms.quote!;
  quote.eligibility = { kind: 'unrestricted' };
  if (children !== undefined) {
    const adults = message.revision.post.peerId === '4' ? 4 : 2;
    quote.basis = { kind: 'specified-party', adults, children };
    candidate.terms.occupancyId = `occupancy-${adults}a${children}c`;
  }
  return result;
}

function hotelPricing(input: Readonly<EvaluationInput>): Omit<FamilyPricingOperand, 'profile' | 'rateDate'> | undefined {
  if (input.profile.kind !== 'native') return;
  const { profile } = input.profile;
  const { terms } = input.offer;
  if (!terms.checkInDate || !terms.checkOutDate || !terms.occupancyId) return;
  const ids = profile.travelers.map(({ id }) => id);
  const freeChild = terms.quote?.supplements.some(({ id }) => id === 'child-rate');
  return {
    inputs: [input.offer.contributions[0]], currency: 'EUR',
    trip: { tripType: 'hotel', destinationId: 'phuket', boardAndExtrasId: 'room-only-no-extras',
      lodging: { checkInDate: terms.checkInDate, checkOutDate: terms.checkOutDate } },
    jointAvailabilityEvidenceId: 'checkout-party-availability',
    allocations: [{
      id: 'full-party', quoteIndex: 0, travelerIds: ids, bookingUnitId: 'room', quoteScopeId: 'single-stay',
      applicabilityEvidenceId: 'room-checkout', supplements: freeChild
        ? [{ id: 'child-rate', selection: 'apply', evidenceId: 'free-child-tariff' }] : [],
      rooms: [{ profileRoomId: 'family', propertyId: 'property-1', roomId: 'double', occupancyId: terms.occupancyId,
        mealPlanId: 'room-only', evidenceId: 'room-register',
        capacity: { kind: 'limits', maxAdults: 4, maxGuests: 5, maxChildren: 1 } }],
      ageCategories: profile.travelers.flatMap(({ id, role }) => (['check-in', 'check-out'] as const)
        .map((checkpoint) => ({ checkpoint, travelerId: id, categoryId: role, evidenceId: 'age-tariff',
          rule: { kind: 'years' as const, min: role === 'adult' ? 18 : 5, max: role === 'adult' ? 100 : 11 } }))),
    }],
  };
}

test('4–7 and 25 SQLite evaluates geography and independent scoped family quotes', async (t) => {
  const f = fixture(t, (message) => {
    const peer = message.revision.post.peerId;
    const result = checkout(message, peer === '4' ? '480' : String(240 + Number(peer)), peer === '2' ? 0 : 1);
    const { terms, evidence } = result.candidates[0];
    if (peer === '3') terms.quote!.basis = { kind: 'adult' };
    if (peer === '5') { delete terms.checkOutDate; delete evidence.checkOutDate; }
    if (peer === '6') terms.quote!.feeCoverage = 'unknown';
    if (peer === '7') terms.quote!.eligibility = { kind: 'unknown' };
    if (peer === '9') {
      terms.quote!.supplements = [{ id: 'child-rate', label: 'Child stays free', status: 'required',
        amount: { kind: 'exact', amount: { amount: '0', currency: 'EUR' } }, basis: { kind: 'child' }, period: 'stay' }];
      const observed = { state: 'observed' as const, locators: [{
        kind: 'text' as const, revision: message.revision, field: 'text' as const, span: { start: 11, end: 27 },
      }] };
      result.candidates[0].quoteEvidence!.supplements = [
        { id: 'child-rate', amount: observed, basis: observed, period: observed, status: observed },
      ];
    }
    return result;
  }, { pricingFor: (input) => input.offer.contributions[0].ref.revision.post.peerId === '8' ? undefined : hotelPricing(input) });
  f.add(profile('small'));
  f.add(profile('large', 4));
  for (const id of ['2', '3', '1', '4', '5', '6', '7', '8', '9']) {
    const message = raw(id);
    f.runtime.pipeline.acceptMessage(id === '9' ? { ...message, text: 'Room only. Child stays free.' } : message);
  }
  await f.flush();
  assert.equal(f.parses, 9);
  const byPeer = (peer: string, id = 'small') => f.evaluations.find(({ input }) =>
    input.profileId === id && input.offer.contributions[0].ref.revision.post.peerId === peer)!.result.match;
  assert.equal(byPeer('1').reasons[0].outcome, 'met');
  assert.match(byPeer('1').reasons[0].explanation, /phuket.*TH/);
  assert.equal(byPeer('2').estimate.status, 'unknown');
  assert.equal(byPeer('3').estimate.status, 'lower-bound');
  assert.equal(byPeer('1').estimate.status, 'confirmed');
  assert.equal(byPeer('4', 'large').estimate.status, 'confirmed');
  assert.equal(byPeer('4').estimate.status, 'unknown');
  assert.equal(byPeer('1', 'large').estimate.status, 'unknown');
  const zero = byPeer('9').estimate;
  assert.equal(zero.status, 'calculated');
  assert.equal(zero.total.amount, '249');
  assert.ok(zero.components.some(({ supplementId }) => supplementId === 'child-rate'));
  for (const [peer, status] of [['5', 'unknown'], ['6', 'lower-bound'], ['7', 'unknown'], ['8', 'unknown']]) {
    assert.equal(byPeer(peer).estimate.status, status);
  }
  assert.equal(f.runtime.storage.listMatches('owner').length, 18);
});

test('SQLite family budget uses a timely injected FX rate and reevaluates when the authority lacks one', async (t) => {
  let future = false;
  const f = fixture(t, (message) => checkout(message, '120', 1), {
    pricingFor(input) {
      const evidence = hotelPricing(input);
      return evidence && { ...evidence, currency: 'USD' };
    },
    rateFor({ baseCurrency, quoteCurrency }) {
      return { baseCurrency, quoteCurrency, nominal: 1, rate: '1.25', effectiveDate: '2026-10-01',
        observedAt: iso(future ? now + 86_400_000 : now), source: 'fixture-bank' };
    },
  });
  const a = profile('budget');
  a.hard.totalBudget = { amount: '150', currency: 'USD' };
  assert.ok(f.add(a));
  f.runtime.pipeline.acceptMessage(raw());
  await f.flush();
  const first = f.runtime.storage.listMatches('owner')[0].match;
  assert.equal(first.status, 'eligible');
  assert.equal(first.estimate.status, 'calculated');
  assert.deepEqual(first.estimate.total, a.hard.totalBudget);
  assert.equal(first.estimate.components[0].fx?.source, 'fixture-bank');
  future = true;
  assert.ok(f.add({ ...a, hard: { ...a.hard, totalBudget: { amount: '151', currency: 'USD' } } }, 1));
  await f.flush();
  const second = f.runtime.storage.listMatches('owner')[0].match;
  assert.equal(second.status, 'needs-evidence');
  assert.equal(second.estimate.status, 'unknown');
  assert.equal(f.parses, 1);
});

test('8, 9 and 19 SQLite shares parsing, fences old revisions and coalesces replay and channel copies', async (t) => {
  const f = fixture(t, (message) => checkout(message, '120', 1), { pricingFor: hotelPricing });
  f.runtime.pipeline.acceptMessage(raw());
  await f.reopen();
  await f.flush();
  assert.equal(f.parses, 1);
  assert.equal(f.evaluations.length, 0);
  const a = profile('a');
  const b = profile('b', 4);
  assert.equal(f.add(a), true);
  assert.equal(f.add(b), true);
  f.runtime.pipeline.bindRecipient('owner', '-10');
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].cards[0].matches.map(({ profileId }) => profileId).sort(), ['a', 'b']);
  const first = f.runtime.storage.listMatches('owner').find(({ match }) => match.profileId === 'a')!.match;
  const old = f.open();
  const edit = { ...a, hard: { ...a.hard, totalBudget: { amount: '100', currency: 'EUR' } } };
  try {
    assert.equal(f.add({ ...a, preferred: { minHotelStars: 3 } }, 1), true);
    const stale = old.store.claimWork({ kind: 'evaluate', now: f.time(), leaseMs: 1000 });
    assert.equal(stale?.kind, 'evaluate');
    assert.equal(stale.input.profileRevision, 2);
    assert.equal(f.add(edit, 2), true);
    assert.equal(old.pipeline.changeProfile('owner', { kind: 'upsert', profile: a, expectedRevision: 1 }), false);
    assert.equal(await old.store.settleWork(stale, {
      status: 'evaluated', evaluation: { match: first,
        score: { status: 'sparse', explanation: 'Old claim', observationIds: [] } },
    }, f.time()), false);
    await Promise.all([f.flush(), old.pipeline.tick()]);
  } finally { await old.pipeline.stop(); old.storage.close(); }
  assert.equal(f.parses, 1);
  assert.equal(f.evaluations.filter(({ input }) => input.profileId === 'a' && input.profileRevision === 3).length, 1);
  const revised = f.runtime.storage.listMatches('owner').find(({ match }) => match.profileId === 'a')!.match;
  assert.notEqual(revised.matchId, first.matchId);
  assert.equal(revised.status, 'ineligible');
  assert.equal(f.runtime.pipeline.queries.listOffers('owner', { profileId: 'a', order: 'best' }).offers.length, 0);
  await f.reopen();
  f.runtime.pipeline.acceptMessage(raw());
  f.runtime.pipeline.acceptMessage(raw('2'));
  await f.flush();
  assert.equal(f.parses, 2);
  assert.equal(f.sends.length, 1);
  const [offer] = f.runtime.pipeline.queries.listOffers('owner', { profileId: 'b' }).offers;
  assert.equal(offer.appearanceLinks.length, 2);
  assert.equal(f.runtime.pipeline.queries.priceHistory('owner', offer.offer.logicalOfferId).observations.length, 2);
  assert.equal(f.runtime.pipeline.queries.getOffer('other', offer.offer.logicalOfferId), undefined);
  assert.ok(f.runtime.pipeline.queries.setPreference('owner', offer.offer.logicalOfferId, { favorite: true }, 'b'));
  assert.equal(f.runtime.pipeline.queries.listOffers('owner', { favoritesOnly: true }).offers.length, 1);
  assert.ok(f.runtime.pipeline.queries.setPreference('owner', offer.offer.logicalOfferId, { dismissed: true }, 'b'));
  assert.equal(f.runtime.pipeline.queries.listOffers('owner', { profileId: 'b' }).offers.length, 0);
});

test('9 weak channel copies remain distinct and C suppresses an exact recipient replay', async (t) => {
  const f = fixture(t, (message) => {
    const result = checkout(message, message.revision.editedAt ? '95' : '120');
    const { evidence } = result.candidates[0];
    evidence.propertyId = { state: 'uncertain', reason: 'Unresolved property identity', locators: evidence.propertyId!.locators };
    return result;
  });
  f.add(profile('a'));
  f.runtime.pipeline.bindRecipient('owner', '-10');
  f.runtime.pipeline.acceptMessage(raw());
  f.runtime.pipeline.acceptMessage(raw('2'));
  await f.flush();
  assert.equal(f.runtime.storage.listPublished().length, 2);
  assert.equal(f.sends.length, 1);
  await f.reopen();
  f.runtime.pipeline.acceptMessage(raw());
  await f.flush();
  assert.equal(f.parses, 2);
  assert.equal(f.sends.length, 1);
  f.runtime.pipeline.acceptMessage(raw('2', iso(f.time())));
  await f.flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].cards[0].priority, 'instant');
});

test('SQLite best uses evidenced hotel preferences while recent remains chronological', async (t) => {
  const f = fixture(t, (message) => {
    const result = checkout(message);
    const candidate = result.candidates[0];
    candidate.terms.hotelStars = message.revision.post.peerId === '1' ? 5 : 3;
    candidate.evidence.hotelStars = candidate.evidence.tripType;
    return result;
  });
  assert.ok(f.add({ ...profile('hotel'), preferred: { minHotelStars: 5 } }));
  f.runtime.pipeline.acceptMessage(raw('1'));
  await f.flush();
  f.runtime.pipeline.acceptMessage(raw('2'));
  await f.flush();
  const stars = (order: 'recent' | 'best') => f.runtime.pipeline.queries
    .listOffers('owner', { profileId: 'hotel', order }).offers.map(({ offer }) => offer.terms.hotelStars);
  assert.deepEqual(stars('recent'), [3, 5]);
  assert.deepEqual(stars('best'), [5, 3]);
});

function historySale(peer: string, editedAt?: string): RawSourceMessage {
  const message = raw(peer, editedAt);
  const terms = checkout(message, editedAt ? '90' : '120', 1).candidates[0].terms;
  Object.assign(terms, {
    tripType: 'package', originId: 'moscow', originAirport: 'SVO', destinationAirport: 'HKT',
    itineraryId: 'moscow-phuket-roundtrip', departureDate: '2026-11-01', returnDate: '2026-11-05',
    boardAndExtrasId: `flight-hotel-${peer}`,
  });
  if (peer !== '1') terms.transferIncluded = false;
  const quote = terms.quote!;
  quote.flightDirection = 'round-trip';
  if (peer === '3' && editedAt) quote.feeCoverage = 'unknown';
  if (peer === '2') quote.supplements = [{
    id: 'hotel-fee', label: 'Included hotel fee', status: 'included', basis: { kind: 'room' }, period: 'stay',
    amount: { kind: 'exact', amount: { currency: 'EUR', amount: '40' } },
  }];
  const text = JSON.stringify({ terms, baggageAllowance: 'one-8kg-carry-on-no-checked-bags', anchor: 'hotel-1' });
  return { ...message, text, revision: { ...message.revision, contentHash: createHash('sha256').update(text).digest('hex') } };
}

test('10 SQLite history rejects a package with unknown transfers and detects a flight quote drop with a fixed included hotel fee', async (t) => {
  const decode = (text: string) => JSON.parse(text) as {
    terms: ReturnType<typeof checkout>['candidates'][number]['terms']; baggageAllowance: string; anchor: string;
  };
  const f = fixture(t, (message) => {
    const result = parsed(message);
    const { terms } = decode(message.text!);
    const candidate = result.candidates[0];
    candidate.terms = terms;
    const observed = { state: 'observed' as const, locators: [{ kind: 'text' as const, revision: message.revision,
      field: 'text' as const, span: { start: 0, end: message.text!.length } }] };
    candidate.evidence = Object.fromEntries(Object.keys(terms).filter((key) => key !== 'quote').map((key) => [key, observed]));
    candidate.quoteEvidence = { original: observed, basis: observed, eligibility: observed, period: observed,
      flightDirection: observed, feeCoverage: observed,
      supplements: terms.quote!.supplements.map(({ id }) => ({ id, amount: observed, status: observed, basis: observed, period: observed })) };
    return result;
  }, { historyEvidence: {
    attest(facts) {
      const anchor = facts.observation.source.candidate.identity?.anchor;
      return { anchorVerified: Boolean(anchor && facts.revisions.some(({ text }) => text && decode(text).anchor === anchor)) };
    },
    verifyClaim({ path, value, excerpts }) {
      return excerpts.every(({ value: captured }) => {
        const { terms, baggageAllowance } = decode(String(captured));
        if (path === 'terms.baggageAllowance') return Boolean(baggageAllowance);
        const fee = /^quote\.supplements\[(".*")\]\.(\w+)$/.exec(path);
        if (fee) {
          const charge = terms.quote!.supplements.find(({ id }) => id === JSON.parse(fee[1]));
          return charge !== undefined && isDeepStrictEqual(value, fee[2] === 'identity'
            ? { id: charge.id, label: charge.label } : charge[fee[2] as keyof typeof charge]);
        }
        const [scope, field] = path.split('.');
        const fields = (scope === 'quote' ? terms.quote : terms) as Record<string, unknown>;
        return isDeepStrictEqual(value, fields[field]);
      });
    },
    normalizeId({ path, value, excerpts }) {
      if (path === 'terms.baggageAllowance') {
        const allowances = new Set(excerpts.map(({ value }) => decode(String(value)).baggageAllowance));
        if (allowances.size === 1) return { kind: 'resolved', id: [...allowances][0] };
      }
      if (typeof value === 'string') return { kind: 'resolved', id: value };
      if (path.endsWith('.identity')) return { kind: 'resolved', id: 'included-hotel-fee-per-room-stay' };
      return undefined;
    },
  } });
  assert.ok(f.add(profile('a')));
  f.runtime.pipeline.bindRecipient('owner', '-10');
  for (const peer of ['1', '2', '3']) f.runtime.pipeline.acceptMessage(historySale(peer));
  await f.flush();
  const editedAt = iso(f.time());
  for (const peer of ['1', '2', '3']) f.runtime.pipeline.acceptMessage(historySale(peer, editedAt));
  await f.flush();

  const edited = (peer: string) => f.evaluations.find(({ input }) => {
    const { revision } = input.offer.contributions[0].ref;
    return revision.post.peerId === peer && Boolean(revision.editedAt);
  })!;
  assert.deepEqual(edited('1').result.drop, { status: 'incomparable' });
  assert.match(edited('1').result.score.explanation, /transfer/);
  assert.deepEqual(edited('2').result.drop, { status: 'detected', percent: '25' });
  assert.deepEqual(edited('3').result.drop, { status: 'incomparable' });
  assert.deepEqual(f.runtime.pipeline.queries.priceHistory('owner', edited('2').input.offer.logicalOfferId).observations
    .map(({ source }) => source.candidate.terms.quote!.original), [
    { kind: 'exact', amount: { currency: 'EUR', amount: '90' } },
    { kind: 'exact', amount: { currency: 'EUR', amount: '120' } },
  ]);
  assert.deepEqual(f.sends.flatMap(({ cards }) => cards).filter(({ priority }) => priority === 'urgent')
    .map(({ offer }) => offer.versionId), [edited('2').input.offer.versionId]);
});

test('legacy migration preserves filter parity, fails closed on missing evidence and fences native promotion', async (t) => {
  const original: ParsedTour = {
    destination: 'Пхукет', departureCities: ['Москва'], nights: 4, dateStart: '2026-11-01', price: 100, confidence: 1,
  };
  const filters: TourFilters = { arrivalCities: ['Пхукет'], departureCities: ['Москва'], maxPrice: 100, minNights: 4 };
  const f = fixture(t, (message) => checkout(message, String(120 + Number(message.revision.post.peerId))),
    { readLegacyTour: ({ offer }) =>
    offer.contributions[0].ref.revision.post.peerId === '1' ? original
      : offer.contributions[0].ref.revision.post.peerId === '2' ? { ...original, price: 101 } : undefined });
  assert.ok(migrateLegacyFilters(f.runtime.storage, 'owner', filters));
  assert.ok(migrateLegacyFilters(f.runtime.storage, 'disabled', { arrivalCities: [], departureCities: [] }));
  assert.ok(f.runtime.pipeline.changeProfile('native', { kind: 'upsert', profile: profile('legacy'), expectedRevision: null }));
  assert.equal(migrateLegacyFilters(f.runtime.storage, 'native', filters), null);
  for (const peer of ['1', '2', '3']) f.runtime.pipeline.acceptMessage(raw(peer));
  await f.flush();
  assert.deepEqual(f.runtime.storage.listMatches('owner').map(({ match }) => match.status).sort(),
    ['eligible', 'ineligible', 'needs-evidence']);
  for (const { input, result } of f.evaluations) {
    if (input.ownerId !== 'owner') continue;
    const source = input.legacySource;
    assert.equal(result.match.status, source?.status === 'original'
      ? (matchesFilters(source.tour, filters) ? 'eligible' : 'ineligible') : 'needs-evidence');
  }
  assert.ok(f.runtime.storage.listMatches('disabled').every(({ match }) => match.status === 'ineligible'));
  assert.equal(f.runtime.storage.listMatches('disabled').length, 3);
  assert.ok(updateLegacyProfile(f.runtime.store, 'owner', profile('legacy'), 1, f.time()));
  assert.equal(updateLegacyProfile(f.runtime.store, 'owner', profile('legacy'), 1, f.time()), false);
  assert.equal(updateLegacyProfile(f.runtime.store, 'owner', profile('legacy'), 2, f.time()), false);
  assert.equal(migrateLegacyFilters(f.runtime.storage, 'owner', filters), null);
  await f.flush();
  assert.equal(f.parses, 3);
  assert.equal(f.runtime.store.listProfiles('owner')[0].revision, 2);
});

test('legacy evaluation uses an admitted unpriced candidate and checks departure bounds and evidenced returns', async t => {
  const cases = [
    ['1', '2026-11-03', undefined, false, 'eligible'],
    ['2', '2026-11-03', undefined, true, 'eligible'],
    ['3', '2026-11-01', undefined, false, 'ineligible'],
    ['4', '2026-11-09', undefined, false, 'ineligible'],
    ['5', '2026-11-03', '2026-11-09', true, 'ineligible'],
    ['6', '2026-11-03', '2026-11-06', true, 'eligible'],
  ] as const;
  const f = fixture(t, message => {
    const [, departureDate, returnDate, priced] = cases.find(([peer]) => peer === message.revision.post.peerId)!;
    const result = parsed(message);
    const candidate = result.candidates[0];
    const seen = (value: string) => {
      const start = message.text!.indexOf(value);
      assert.ok(start >= 0);
      return { state: 'observed' as const, locators: [{ kind: 'text' as const, field: 'text' as const,
        revision: message.revision, span: { start, end: start + value.length } }] };
    };
    const quote: typeof candidate.terms.quote = priced ? {
      original: { kind: 'exact', amount: { amount: '100', currency: 'RUB' } },
      certainty: 'observed', basis: { kind: 'unknown' }, period: 'unknown',
      flightDirection: 'unknown', eligibility: { kind: 'unknown' }, feeCoverage: 'unknown', supplements: [],
    } : undefined;
    const propertyId = 'hotel-' + message.revision.post.peerId;
    candidate.terms = { tripType: 'package', originId: 'MOW', destinationId: 'HKT', propertyId, departureDate, returnDate, quote };
    candidate.evidence = { tripType: seen('Тур'), originId: seen('Москва'), destinationId: seen('Пхукет'),
      propertyId: seen(propertyId), departureDate: seen(departureDate), ...(returnDate ? { returnDate: seen(returnDate) } : {}) };
    candidate.quoteEvidence = quote ? { original: seen('100 ₽') } : undefined;
    return result;
  }, { readLegacyTour });
  const filters = { departureCities: ['Москва'], arrivalCities: ['Пхукет'], dateFrom: '2026-11-02', dateTo: '2026-11-07' };
  assert.ok(migrateLegacyFilters(f.runtime.storage, 'owner', filters));
  assert.ok(migrateLegacyFilters(f.runtime.storage, 'capped', { ...filters, maxPrice: 110 }));
  for (const [peer, departure, end, priced] of cases) {
    f.runtime.pipeline.acceptMessage({ ...raw(peer), text: ['Тур Пхукет', 'Москва', 'hotel-' + peer, departure, end,
      priced ? '100 ₽' : undefined].filter(Boolean).join('\n') });
  }
  await f.flush();
  for (const [peer, , , priced, status] of cases) {
    for (const owner of ['owner', 'capped']) {
      const evaluation = f.evaluations.find(({ input }) => input.ownerId === owner &&
        input.offer.contributions[0].ref.revision.post.peerId === peer);
      assert.ok(evaluation, owner + ' ' + peer);
      assert.equal(evaluation.input.observations.length, Number(priced));
      assert.equal(evaluation.result.match.status, owner === 'capped' && !priced ? 'needs-evidence' : status);
    }
  }
});
