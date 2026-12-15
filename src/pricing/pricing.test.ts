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
