import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AttributedCandidateSchema, FamilyEstimateSchema,
  type AttributedCandidate, type PriceQuote, type SearchProfile,
} from '../domain';
import {
  ageIntervalAt, estimateFamilyPrice, getExactFamilyTotal,
  type FamilyPricingOperand, type PricingAllocation, type PricingCheckpoint, type PricingTrip,
} from './index';

const exact = (amount: string, currency = 'USD'): PriceQuote['original'] =>
  ({ kind: 'exact', amount: { amount, currency } });

const quote = (changes: Partial<PriceQuote> = {}): PriceQuote => ({
  original: exact('100'),
  certainty: 'observed',
  basis: { kind: 'specified-party', adults: 2, children: 1 },
  eligibility: { kind: 'unrestricted' },
  period: 'stay',
  flightDirection: 'round-trip',
  feeCoverage: 'complete',
  supplements: [],
  ...changes,
});

function source(termsQuote: PriceQuote, index = 0): AttributedCandidate {
  const revision = { post: { source: 'test', peerId: '1', messageId: String(index + 1) }, contentHash: 'a'.repeat(64) };
  const observed = {
    state: 'observed' as const,
    locators: [{ kind: 'structured' as const, field: 'price', revision }],
  };
  return AttributedCandidateSchema.parse({
    ref: { revision, parserVersion: 'fixture', candidateIndex: 0 },
    candidate: {
      terms: { quote: termsQuote }, evidence: {}, sources: [{ revision, links: [] }],
      quoteEvidence: { original: observed, basis: observed, period: observed, eligibility: observed,
        flightDirection: observed, quotedParty: observed, feeCoverage: observed,
        supplements: termsQuote.supplements.map((fee) => ({
          id: fee.id, amount: fee.amount.kind === 'unknown'
            ? { state: 'unknown', locators: [], reason: 'Provider omitted the amount.' } : {
              ...observed, locators: [{ ...observed.locators[0], field: `fee${termsQuote.supplements.indexOf(fee)}.amount` }],
            },
          status: observed, basis: observed, period: observed,
        })),
      },
    },
  });
}

function profile(adults = 2, children = 1, stay = false): SearchProfile {
  const travelers = Array.from({ length: adults + children }, (_, i): SearchProfile['travelers'][number] => ({
    id: `person-${i}`, role: i < adults ? 'adult' : 'child',
    age: { kind: 'dob', dateOfBirth: i < adults ? '1985-04-05' : '2015-01-08' },
  }));
  return { id: 'profile', travelers, rooms: stay ? [{ id: 'room-a', travelerIds: travelers.map(({ id }) => id) }] : [],
    hard: { tripTypes: [stay ? 'package' : 'flight'] }, preferred: {}, notifications: { timeZone: 'UTC', mode: { kind: 'off' } } };
}

const flight: PricingTrip = {
  tripType: 'flight', flight: { direction: 'round-trip', departureDate: '2027-01-07', returnDate: '2027-01-10' },
};
const stay: PricingTrip = { ...flight, tripType: 'package', lodging: { checkInDate: '2027-01-07', checkOutDate: '2027-01-10' } };

function allocation(p: SearchProfile, index = 0, people = p.travelers.map(({ id }) => id), trip = flight): PricingAllocation {
  const checkpoints: PricingCheckpoint[] = trip.flight ? ['departure'] : [];
  if (trip.flight?.returnDate) checkpoints.push('return');
  if (trip.lodging) checkpoints.push('check-in', 'check-out');
  return {
    id: `allocation-${index}`, bookingUnitId: `booking-${index}`, quoteIndex: index, quoteScopeId: `quote-${index}`,
    applicabilityEvidenceId: 'booking-evidence', travelerIds: people, supplements: [],
    rooms: p.rooms.filter((room) => room.travelerIds.every((person) => people.includes(person))).map(({ id }) => ({
      profileRoomId: id, propertyId: 'property', roomId: 'standard', occupancyId: 'verified-occupancy',
      evidenceId: 'room-inventory', capacity: { kind: 'limits', maxGuests: 4, maxAdults: 4, maxChildren: 2 },
    })),
    ageCategories: people.flatMap((travelerId) => checkpoints.map((checkpoint) => ({
      checkpoint,
      travelerId, categoryId: 'verified-fare', evidenceId: 'supplier-fare-rule', rule: { kind: 'verified' },
    }))),
  };
}

function operand(q = quote(), p = profile(), trip = flight): FamilyPricingOperand {
  return { profile: p, inputs: [source(q)], allocations: [allocation(p, 0, undefined, trip)], trip,
    jointAvailabilityEvidenceId: 'provider-availability', currency: 'USD', rateDate: '2026-12-14' };
}

function priced(input: FamilyPricingOperand, policy?: Parameters<typeof estimateFamilyPrice>[1]) {
  const result = estimateFamilyPrice(input, policy);
  assert.equal(FamilyEstimateSchema.safeParse(result).success, true);
  return result;
}

const fee = (changes: Partial<PriceQuote['supplements'][number]> = {}): PriceQuote['supplements'][number] => ({
  id: 'tax', label: 'tax', status: 'required', amount: exact('5'),
  basis: { kind: 'specified-party', adults: 2, children: 1 }, period: 'stay', ...changes,
});

test('accepts independent 2+1 and 4+1 observed family prices with source spellings', () => {
  for (const adults of [2, 4]) {
    const result = priced(operand(quote({ original: exact('100.00'), basis: { kind: 'specified-party', adults, children: 1 } }), profile(adults)));
    assert.equal(result.status, 'confirmed');
    assert.equal(result.total.amount, '100');
    assert.deepEqual(result.inputs[0].candidate.terms.quote?.original, exact('100.00'));
  }
});

test('a quote for two cannot price the whole family, including a room or group quote for two', () => {
  for (const basis of ['pair', 'group'] as const) {
    assert.equal(priced(operand(quote({ basis: { kind: basis }, quotedParty: { adults: 2, children: 0 } }))).status, 'unknown');
  }
  assert.equal(priced(operand(quote({ basis: { kind: 'pair' } }))).status, 'unknown');
  assert.equal(priced(operand(quote({ basis: { kind: 'group' } }))).status, 'unknown');
});

test('uses unit quantities, observed bounds, and verified pair repetition', () => {
  const adults = profile(2, 0);
  const individual = priced(operand(quote({ basis: { kind: 'adult' } }), adults));
  assert.deepEqual(getExactFamilyTotal(individual), { currency: 'USD', amount: '200' });
  assert.equal(individual.status, 'calculated');
  const family = priced(operand(quote({ basis: { kind: 'adult' } })));
  assert.equal(family.status, 'lower-bound');
  assert.equal(getExactFamilyTotal(family), undefined);

  const group = priced(operand(quote({ basis: { kind: 'group' }, quotedParty: { adults: 2, children: 1 } })));
  assert.equal(group.status, 'confirmed');
  const pairs = operand(quote({ basis: { kind: 'pair' } }), profile(4, 0));
  assert.equal(priced(pairs).status, 'unknown');
  pairs.allocations[0].baseRepeatabilityEvidenceId = 'two-pairs-bookable';
  assert.equal(getExactFamilyTotal(priced(pairs))?.amount, '200');

  const minimum = { amount: '55', currency: 'USD' };
  for (const original of [
    { kind: 'from', minimum },
    { kind: 'range', minimum, maximum: { ...minimum, amount: '89' } },
  ] as const) {
    const result = priced(operand(quote({ original })));
    assert.equal(result.status, 'lower-bound');
    if (result.status === 'lower-bound') {
      assert.deepEqual(result.total, minimum);
      assert.deepEqual(result.inputs[0].candidate.terms.quote?.original, original);
    }
  }
});

test('split flight allocations need explicit applicable child price, including observed zero', () => {
  const input = operand(quote({ basis: { kind: 'adult' } }));
  input.allocations = [
    allocation(input.profile, 0, ['person-0', 'person-1']), allocation(input.profile, 1, ['person-2']),
  ];
  input.inputs.push(source(quote({ basis: { kind: 'adult' } }), 1));
  assert.equal(priced(input).status, 'unknown');
  input.inputs[1] = source(quote({ original: exact('0'), basis: { kind: 'child' } }), 1);
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '200');
  input.allocations[1].travelerIds = ['person-1'];
  assert.equal(priced(input).status, 'unknown');
});

test('multiroom pricing supports combined or split bookings with exact compatible room assignments', () => {
  const p = profile(4, 1, true);
  p.rooms = [{ id: 'a', travelerIds: ['person-0', 'person-1', 'person-4'] },
    { id: 'b', travelerIds: ['person-2', 'person-3'] }];
  const input = operand(quote({ basis: { kind: 'room' }, period: 'night' }), p, stay);
  assert.equal(priced(input).status, 'unknown');
  input.allocations[0].baseRepeatabilityEvidenceId = 'same nightly price for both rooms';
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '600');

  input.allocations = p.rooms.map(({ travelerIds }, index) => allocation(p, index, travelerIds, stay));
  assert.equal(priced(input).status, 'unknown');
  input.inputs.push(source(quote({ basis: { kind: 'room' }, period: 'night', original: exact('110') }), 1));
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '630');
  input.allocations[1].quoteIndex = 0;
  input.inputs.pop();
  assert.equal(priced(input).status, 'unknown');
  input.allocations.forEach((part) => { part.baseRepeatabilityEvidenceId = 'verified for both independent bookings'; });
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '600');
  input.allocations[1].bookingUnitId = input.allocations[0].bookingUnitId;
  assert.equal(priced(input).status, 'unknown');
  input.allocations[1].bookingUnitId = 'second';
  input.allocations[0].rooms[0].capacity = { kind: 'limits', maxGuests: 2, maxAdults: 2, maxChildren: 1 };
  assert.equal(priced(input).status, 'unknown');
  input.allocations[0].rooms[0].capacity = { kind: 'verified' };
  input.allocations[1].rooms[0].profileRoomId = 'a';
  assert.equal(priced(input).status, 'unknown');
});

test('checks age across departure, return, hotel check-in and checkout', () => {
  const input = operand(quote(), profile(2, 1, true), stay);
  const categories = input.allocations[0].ageCategories.filter(({ travelerId }) => travelerId === 'person-2');
  for (const category of categories) category.rule = { kind: 'years', min: 2, max: 11 };
  assert.equal(priced(input).status, 'unknown');
  categories.find(({ checkpoint }) => checkpoint === 'return')!.rule = { kind: 'years', min: 12, max: 17 };
  assert.equal(priced(input).status, 'unknown');
  categories.find(({ checkpoint }) => checkpoint === 'check-out')!.rule = { kind: 'years', min: 12, max: 17 };
  assert.equal(priced(input).status, 'confirmed');

  const birthday = { kind: 'dob', dateOfBirth: '2015-01-08' } as const;
  assert.deepEqual(ageIntervalAt(birthday, '2027-01-07'), { min: 11, max: 11 });
  assert.deepEqual(ageIntervalAt(birthday, '2027-01-08'), { min: 12, max: 12 });
  assert.equal(ageIntervalAt(birthday, '2015-01-07'), undefined);
  assert.deepEqual(ageIntervalAt({ kind: 'age', years: 11, asOf: '2027-01-07' }, '2027-01-08'), { min: 11, max: 12 });
  assert.deepEqual(ageIntervalAt({ kind: 'dob', dateOfBirth: '2016-02-29' }, '2027-02-28'), { min: 10, max: 11 });
  input.profile.travelers[2].age = { kind: 'age', years: 11, asOf: '2027-01-07' };
  assert.equal(priced(input).status, 'unknown');
});

test('required, included, optional, and uncertain fee handling', () => {
  const f = fee({ id: 'bag', status: 'optional', amount: exact('8') });
  const input = operand(quote({ supplements: [fee(), f, fee({ id: 'included', status: 'included', amount: { kind: 'unknown' } })] }));
  assert.equal(priced(input).status, 'lower-bound');
  input.allocations[0].supplements = [{ id: 'tax', selection: 'apply', evidenceId: 'provider requires tax' }];
  assert.equal(priced(input).status, 'lower-bound');
  input.allocations[0].supplements.push({ id: 'bag', selection: 'decline', evidenceId: 'traveler declined' });
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '105');
  input.allocations[0].supplements[1].selection = 'apply';
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '113');

  const uncertain = input.inputs[0].candidate.quoteEvidence?.supplements?.[0];
  assert.ok(uncertain && uncertain.amount.state === 'observed');
  uncertain.amount = { state: 'uncertain', reason: 'ambiguous fee', locators: uncertain.amount.locators };
  const lower = priced(input);
  assert.equal(lower.status, 'lower-bound');
  if (lower.status === 'lower-bound') assert.equal(lower.total.amount, '100');
  const absent = operand(quote({ feeCoverage: 'unknown', original: exact('0') }));
  assert.equal(priced(absent).status, 'unknown');
  assert.equal(getExactFamilyTotal(priced(operand(quote({ original: exact('0') }))))?.amount, '0');
});

test('FX is dated, directional, nominal and exact per component with no inferred conversion', () => {
  const input = operand(quote({ original: exact('20', 'GBP'), supplements: [fee({ amount: exact('10', 'EUR') })] }));
  input.allocations[0].supplements = [{ id: 'tax', selection: 'apply', evidenceId: 'provider requires tax' }];
  const rateFor = ({ baseCurrency }: { baseCurrency: string }) => ({
    baseCurrency, quoteCurrency: 'USD', rate: baseCurrency === 'GBP' ? '125' : '112.5', nominal: 100,
    source: 'fixture-bank', effectiveDate: '2026-12-14', observedAt: '2026-12-14T10:00:00Z',
  });
  const converted = priced(input, { rateFor });
  assert.equal(getExactFamilyTotal(converted)?.amount, '36.25');
  if (converted.status === 'calculated') {
    assert.deepEqual(converted.components.map(({ fx }) => fx?.baseCurrency), ['GBP', 'EUR']);
    assert.deepEqual(converted.inputs, input.inputs);
  }
  assert.equal(priced(input).status, 'unknown');
  assert.equal(getExactFamilyTotal(priced(input, {
    rateFor: (request) => ({ ...rateFor(request), rate: '1', nominal: 3 }),
  }))?.amount, '10');
  for (const patch of [{ rate: '-1' }, { rate: 'Infinity' }, { rate: '0' }, { nominal: 0 },
    { baseCurrency: 'USD', quoteCurrency: 'GBP' }, { effectiveDate: '2026-12-15' },
    { rate: '1', nominal: 7 }]) {
    assert.equal(priced(input, { rateFor: (request) => ({ ...rateFor(request), ...patch }) }).status, 'unknown');
  }
});

test('unknown conditions, dates, direction, availability, and basis cannot imply bookability', () => {
  const input = operand(quote({ eligibility: { kind: 'conditional', conditionId: 'resident' } }));
  assert.equal(priced(input).status, 'unknown');
  assert.equal(priced(input, { verifyCondition: ({ conditionId }) => conditionId === 'resident' }).status, 'confirmed');
  assert.equal(priced({ ...input, jointAvailabilityEvidenceId: '' }).status, 'unknown');
  assert.equal(priced(operand(quote({ basis: { kind: 'unknown' } }))).status, 'unknown');
  assert.equal(priced(operand(quote({ flightDirection: 'one-way' }))).status, 'unknown');
  assert.equal(priced(operand(quote(), profile(), { ...flight, flight: { direction: 'round-trip', departureDate: '2027-01-07' } })).status, 'unknown');
});

test('hotel-only nights and inventory terms are independent of flight pricing', () => {
  const trip: PricingTrip = {
    tripType: 'hotel', lodging: { checkInDate: '2027-01-07', checkOutDate: '2027-01-10' },
  };
  const p = profile(2, 1, true);
  p.hard.tripTypes = ['hotel'];
  const input = operand(quote({ basis: { kind: 'room' }, period: 'night', flightDirection: 'not-applicable' }), p, trip);
  const candidate = input.inputs[0].candidate;
  candidate.terms.roomId = 'standard';
  candidate.terms.checkOutDate = '2027-01-10';
  candidate.evidence.roomId = candidate.quoteEvidence?.original;
  candidate.evidence.checkOutDate = candidate.quoteEvidence?.original;
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '300');
  input.allocations[0].rooms[0].roomId = 'different-room';
  assert.equal(priced(input).status, 'unknown');
  input.allocations[0].rooms[0].roomId = 'standard';
  input.trip.lodging!.checkOutDate = '2027-01-11';
  assert.equal(priced(input).status, 'unknown');
});

function splitBookingWithFees(): FamilyPricingOperand {
  const input = operand(quote(), profile(4, 0));
  input.inputs = ['100', '120'].map((amount, index) => source(quote({
    original: exact(amount), basis: { kind: 'specified-party', adults: 2, children: 0 },
    supplements: [fee({ id: `provider-fee-${index}`, amount: exact('30'), basis: { kind: 'group' } })],
  }), index));
  input.allocations = [0, 1].map((index) => ({
    ...allocation(input.profile, index, [`person-${index * 2}`, `person-${index * 2 + 1}`]),
    supplements: [{ id: `provider-fee-${index}`, selection: 'apply', evidenceId: 'provider confirms fee' }],
  }));
  return input;
}

test('booking-wide fee aliases cannot inflate exact totals or supported minimums', () => {
  const input = splitBookingWithFees();
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');
  const first = input.inputs[0].candidate;
  const second = input.inputs[1].candidate;
  for (const [candidate, primary, secondary] of [
    [first, input.inputs[0].ref.revision, input.inputs[1].ref.revision],
    [second, input.inputs[1].ref.revision, input.inputs[0].ref.revision],
  ] as const) {
    candidate.sources = [primary, secondary].map((revision) => ({ revision, links: [], verifiedAlbumId: 'provider-album' }));
  }
  const secondAmount = second.quoteEvidence!.supplements![0];
  const independentAmount = secondAmount.amount;
  secondAmount.amount = first.quoteEvidence!.supplements![0].amount;

  for (const coverage of ['complete', 'unknown'] as const) {
    first.terms.quote!.feeCoverage = coverage;
    const result = priced(input);
    assert.equal(result.status, 'lower-bound');
    assert.equal(result.total.amount, '220');
    assert.equal(result.components.length, 2);
  }
  first.terms.quote!.feeCoverage = 'complete';

  for (const plan of input.allocations) plan.supplements[0].repeatabilityEvidenceId = 'fee is charged per booking unit';
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');

  secondAmount.amount = independentAmount;
  for (const plan of input.allocations) {
    delete plan.supplements[0].repeatabilityEvidenceId;
    plan.supplements[0].billingScopeId = 'same booking-wide charge';
  }
  const reconciled = priced(input);
  assert.equal(reconciled.status, 'lower-bound');
  assert.equal(reconciled.total.amount, '220');
});

test('condition verifiers receive detached snapshots and FX provenance remains detached', () => {
  const input = operand(quote({ eligibility: { kind: 'conditional', conditionId: 'resident' } }));
  const ordinary = priced(input, { verifyCondition: ({ conditionId, allocation }) =>
    conditionId === 'resident' && allocation.travelerIds.length === 3 });
  assert.equal(getExactFamilyTotal(ordinary)?.amount, '100');
  assert.equal(priced(input, { verifyCondition: () => false }).status, 'unknown');

  const result = priced(input, { verifyCondition: ({ source, profile, allocation, trip }) => {
    source.candidate.terms.quote!.original = exact('1');
    source.candidate.quoteEvidence!.original.locators.length = 0;
    profile.travelers.length = 0;
    allocation.rooms.length = 0;
    allocation.travelerIds.length = 0;
    trip.flight!.returnDate = '2030-01-01';
    return true;
  } });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.total.amount, '100');
  assert.deepEqual(result.inputs, input.inputs);
  assert.deepEqual(input.inputs[0].candidate.terms.quote?.original, exact('100'));

  const foreign = splitBookingWithFees();
  foreign.inputs[0].candidate.terms.quote!.original = exact('100', 'EUR');
  foreign.inputs[1].candidate.terms.quote!.original = exact('120', 'EUR');
  const shared = { baseCurrency: 'EUR', quoteCurrency: 'USD', nominal: 1, rate: '2',
    source: 'offline-fixture', effectiveDate: '2026-12-14' };
  let calls = 0;
  const converted = priced(foreign, { rateFor: (request) => {
    assert.equal(request.baseCurrency, 'EUR');
    request.quoteCurrency = 'XXX';
    shared.rate = ++calls === 1 ? '2' : '3';
    return shared;
  } });
  shared.rate = '999';
  assert.equal(converted.status, 'calculated');
  assert.equal(converted.total.amount, '620');
  assert.deepEqual(converted.components.flatMap(({ fx }) => fx ? [fx.rate] : []), ['2', '3']);
  assert.equal(FamilyEstimateSchema.safeParse(converted).success, true);
});

test('known material itinerary conflicts block split pricing with compatible controls', () => {
  const input = splitBookingWithFees();
  input.trip.flight!.itineraryId = 'shared-itinerary';
  for (const { candidate } of input.inputs) {
    candidate.terms.itineraryId = input.trip.flight!.itineraryId;
    candidate.terms.departureDate = input.trip.flight!.departureDate;
    candidate.terms.flightStops = 0;
    candidate.evidence.itineraryId = candidate.quoteEvidence!.original;
    candidate.evidence.departureDate = candidate.quoteEvidence!.original;
    candidate.evidence.flightStops = candidate.quoteEvidence!.original;
  }
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');
  input.inputs[1].candidate.terms.flightStops = 1;
  assert.equal(priced(input).status, 'unknown');
  input.inputs[0].candidate.terms.flightStops = 1;
  input.trip.flight!.stops = 0;
  assert.equal(priced(input).status, 'unknown');
  input.trip.flight!.stops = 1;
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');
  delete input.inputs[0].candidate.terms.flightStops;
  delete input.inputs[0].candidate.evidence.flightStops;
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');
});

test('an independently applicable fixed required group fee contributes to a mixed family bound', () => {
  const input = operand(quote({ basis: { kind: 'adult' },
    supplements: [fee({ amount: exact('30'), basis: { kind: 'group' } })] }));
  input.allocations[0].supplements = [{ id: 'tax', selection: 'apply', evidenceId: 'required once for this allocation' }];
  const result = priced(input);
  assert.equal(result.status, 'lower-bound');
  assert.equal(result.total.amount, '230');
  assert.equal(result.components[1].supplementId, 'tax');
  assert.equal(result.components[1].quantity, 1);
  input.allocations[0].supplements = [];
  const withoutEvidence = priced(input);
  assert.equal(withoutEvidence.status, 'lower-bound');
  assert.equal(withoutEvidence.total.amount, '200');
});

test('unavailable fee aliases suppress the entire liability before monetary selection', () => {
  for (const issue of ['missing FX', 'derived period', 'unknown amount'] as const) {
    const input = splitBookingWithFees();
    for (const allocation of input.allocations) {
      allocation.supplements[0].billingScopeId = 'same liability';
      allocation.supplements[0].repeatabilityEvidenceId = 'claimed repeated charge';
    }
    const second = input.inputs[1].candidate;
    const terms = second.terms.quote!.supplements[0];
    const evidence = second.quoteEvidence!.supplements![0];
    if (issue === 'missing FX') terms.amount = exact('10', 'EUR');
    if (issue === 'derived period') {
      terms.amount = exact('10');
      evidence.period = { state: 'derived', locators: evidence.period!.locators, reason: 'period inferred' };
    }
    if (issue === 'unknown amount') {
      terms.amount = { kind: 'unknown' };
      evidence.amount = { state: 'unknown', locators: evidence.amount.locators, reason: 'amount unavailable' };
    }
    const result = priced(input);
    assert.equal(result.status, 'lower-bound', issue);
    assert.equal(result.total.amount, '220', issue);
    assert.equal(result.components.length, 2, issue);
  }
});

function sharePriceEvidence(input: FamilyPricingOperand): void {
  for (const { candidate, ref } of input.inputs) {
    candidate.sources = [ref.revision, ...input.inputs.filter(({ ref: other }) => other !== ref)
      .map(({ ref: other }) => other.revision)].map((revision) => ({
      revision, links: [], verifiedAlbumId: 'shared-fixture-album',
    }));
  }
}

test('a base sharing economic evidence with any fee leaves the booking price unknown', () => {
  const single = operand(quote({ supplements: [fee({ amount: exact('100') })] }));
  single.allocations[0].supplements = [{ id: 'tax', selection: 'apply', evidenceId: 'declared fee' }];
  const candidate = single.inputs[0].candidate;
  candidate.quoteEvidence!.supplements![0].amount = candidate.quoteEvidence!.original;
  assert.equal(priced(single).status, 'unknown');
  candidate.terms.quote!.supplements[0].status = 'included';
  single.allocations[0].supplements = [];
  assert.equal(priced(single).status, 'unknown');

  const split = splitBookingWithFees();
  sharePriceEvidence(split);
  const first = split.inputs[0].candidate;
  const second = split.inputs[1].candidate;
  second.terms.quote!.supplements[0].status = 'included';
  split.allocations[1].supplements = [];
  first.terms.quote!.supplements[0].amount = exact('120');
  first.quoteEvidence!.supplements![0].amount = second.quoteEvidence!.original;
  assert.equal(priced(split).status, 'unknown');
});

test('fee alias chains require a single repeatability proof across every distinct unit', () => {
  const input = splitBookingWithFees();
  input.profile = profile(6, 0);
  input.inputs.push(source(quote({
    original: exact('200'), basis: { kind: 'specified-party', adults: 2, children: 0 },
    supplements: [fee({ id: 'fee-3', amount: exact('30'), basis: { kind: 'group' } })],
  }), 2));
  input.inputs[1].candidate.terms.quote!.original = exact('20');
  input.allocations.push({
    ...allocation(input.profile, 2, ['person-4', 'person-5']),
    supplements: [{ id: 'fee-3', selection: 'apply', evidenceId: 'provider confirms fee' }],
  });
  sharePriceEvidence(input);
  const evidence = input.inputs.map(({ candidate }) => candidate.quoteEvidence!.supplements![0]);
  evidence[1].amount = evidence[0].amount;
  const [a, b, c] = input.allocations.map(({ supplements }) => supplements[0]);
  b.billingScopeId = c.billingScopeId = 'common billing scope';
  b.repeatabilityEvidenceId = c.repeatabilityEvidenceId = 'proof for all three units';
  const ambiguous = priced(input);
  assert.equal(ambiguous.status, 'lower-bound');
  assert.equal(ambiguous.total.amount, '320');
  a.repeatabilityEvidenceId = 'different proof';
  assert.equal(priced(input).status, 'lower-bound');
  a.repeatabilityEvidenceId = b.repeatabilityEvidenceId;
  assert.equal(priced(input).status, 'lower-bound');
  delete b.billingScopeId;
  delete c.billingScopeId;
  const bridge = evidence[1].amount;
  const last = evidence[2].amount;
  assert.ok(bridge.state === 'observed' && last.state === 'observed');
  evidence[1].amount = { ...bridge, locators: [...bridge.locators, ...last.locators] };
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '410');
  const observedPeriod = evidence[1].period!;
  evidence[1].period = { state: 'derived', locators: observedPeriod.locators, reason: 'billing period unverified' };
  const unavailableBridge = priced(input);
  assert.equal(unavailableBridge.status, 'lower-bound');
  assert.equal(unavailableBridge.total.amount, '320');
  evidence[1].period = observedPeriod;
  for (const { candidate } of input.inputs) candidate.terms.quote!.supplements[0].amount = exact('30', 'EUR');
  let requested = 0;
  const incompleteFx = priced(input, { rateFor: ({ baseCurrency, quoteCurrency }) => ++requested === 2
    ? undefined : { baseCurrency, quoteCurrency, nominal: 1, rate: '1', source: 'fixture', effectiveDate: '2026-12-14' } });
  assert.equal(incompleteFx.status, 'lower-bound');
  assert.equal(incompleteFx.total.amount, '320');
});

test('independent per-person and repeatable per-room fees preserve verified quantities', () => {
  const adults = operand(quote({ basis: { kind: 'adult' },
    supplements: [fee({ basis: { kind: 'adult' }, amount: exact('10') })] }), profile(2, 0));
  adults.allocations[0].supplements = [{ id: 'tax', selection: 'apply', evidenceId: 'fee applies to both adults' }];
  assert.equal(getExactFamilyTotal(priced(adults))?.amount, '220');

  const family = profile(4, 0, true);
  family.rooms = [{ id: 'a', travelerIds: ['person-0', 'person-1'] }, { id: 'b', travelerIds: ['person-2', 'person-3'] }];
  const rooms = operand(quote({ basis: { kind: 'specified-party', adults: 4, children: 0 },
    supplements: [fee({ basis: { kind: 'room' }, amount: exact('10') })] }), family, stay);
  rooms.allocations[0].supplements = [{
    id: 'tax', selection: 'apply', evidenceId: 'charge per room', repeatabilityEvidenceId: 'same charge for two rooms',
  }];
  assert.equal(getExactFamilyTotal(priced(rooms))?.amount, '120');
});

test('base and fee scope conflicts require unknown even for declined or unselected aliases', () => {
  const input = splitBookingWithFees();
  const plan = input.allocations[1];
  const id = plan.supplements[0].id;
  const fee = input.inputs[1].candidate.terms.quote!.supplements[0];
  const amount = input.inputs[1].candidate.quoteEvidence!.supplements![0];
  plan.supplementScopes = [{ id, billingScopeId: input.allocations[0].quoteScopeId, evidenceId: 'same charge' }];
  fee.status = 'optional';
  for (const currency of ['USD', 'EUR']) {
    fee.amount = exact('10', currency);
    assert.equal(priced(input).status, 'unknown');
  }
  plan.supplements[0].selection = 'decline';
  assert.equal(priced(input).status, 'unknown');
  plan.supplements = [];
  assert.equal(priced(input).status, 'unknown');
  fee.status = 'included';
  assert.equal(priced(input).status, 'unknown');
  fee.status = 'unknown';
  fee.amount = { kind: 'unknown' };
  amount.amount = { state: 'unknown', locators: [], reason: 'amount unavailable' };
  assert.equal(priced(input).status, 'unknown');
});

test('authenticated fee identity survives undecided, included and unknown dispositions', () => {
  const input = splitBookingWithFees();
  const [first, second] = input.allocations;
  for (const plan of [first, second]) {
    plan.supplementScopes = [{ id: plan.supplements[0].id, billingScopeId: 'one booking fee', evidenceId: 'authenticated scope' }];
  }
  second.supplements = [];
  const fee = input.inputs[1].candidate.terms.quote!.supplements[0];
  for (const status of ['required', 'optional', 'included', 'unknown'] as const) {
    fee.status = status;
    const estimate = priced(input);
    assert.equal(estimate.status, 'lower-bound', status);
    assert.equal(estimate.total.amount, '220', status);
  }
  fee.status = 'included';
  second.supplementScopes = [];
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '250');
  second.supplementScopes = [{ id: fee.id, billingScopeId: 'different known scope', evidenceId: 'verified alias' }];
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '250');
});

test('a verified optional tariff can be selected and declined on separate billing units', () => {
  const input = splitBookingWithFees();
  sharePriceEvidence(input);
  const [first, second] = input.allocations;
  const [a, b] = input.inputs.map(({ candidate }) => candidate);
  b.quoteEvidence!.supplements![0].amount = a.quoteEvidence!.supplements![0].amount;
  for (const candidate of [a, b]) candidate.terms.quote!.supplements[0].status = 'optional';
  for (const [index, plan] of input.allocations.entries()) {
    plan.supplements[0].repeatabilityEvidenceId = 'observed tariff is reusable across both units';
    plan.supplementScopes = [{ id: plan.supplements[0].id, billingScopeId: `unit-${index}`, evidenceId: 'distinct liability' }];
  }
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '280');
  second.supplements[0].selection = 'decline';
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '250');
  first.supplements[0].selection = 'decline';
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '220');
  first.supplements[0].selection = 'apply';
  const backedUp = second.supplements;
  second.supplements = [];
  const undecided = priced(input);
  assert.equal(undecided.status, 'lower-bound');
  assert.equal(undecided.total.amount, '220');
  second.supplements = backedUp;
  second.supplementScopes![0].billingScopeId = first.supplementScopes![0].billingScopeId;
  assert.equal(priced(input).status, 'lower-bound');
  second.supplements[0].selection = 'apply';
  const duplicate = priced(input);
  assert.equal(duplicate.status, 'lower-bound');
  assert.equal(duplicate.total.amount, '220');

  b.quoteEvidence!.supplements![0].amount = {
    state: 'observed', locators: [{ kind: 'structured', revision: input.inputs[1].ref.revision, field: 'independent.amount' }],
  };
  second.supplementScopes![0].billingScopeId = 'independent fee';
  second.supplements[0].selection = 'decline';
  delete second.supplements[0].repeatabilityEvidenceId;
  assert.equal(getExactFamilyTotal(priced(input))?.amount, '250');
});
