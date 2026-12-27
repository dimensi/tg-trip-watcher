import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RawSourceMessage } from '../domain';
import type { FamilyPricingOperand } from '../pricing';
import type { EvaluationInput, ReadyParse } from '../services/travelPorts';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import { fixture, profile } from './matchingTestFixtures';
import { openSearchAi } from './searchAi';
import type { ChatCompletion } from 'openai/resources/chat/completions';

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
  await verifyStayIntent(t);
});

async function verifyStayIntent(t: import('node:test').TestContext) {
  let calls = 0;
  const ai = openSearchAi(':memory:', async request => {
    calls++;
    const payload = String(request.messages[1].content);
    assert.doesNotMatch(payload, /1990-01-01|guest-0|https:/);
    const kata = payload.includes('на Кате');
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      placeIndex: kata ? 0 : null, location: { outcome: kata ? 'met' : 'unmet', quote: kata ? 'на Кате' : 'на Кароне' },
      must: [], prefer: [],
    }) } }] } as ChatCompletion;
  }, undefined, () => true);
  t.after(() => ai.close());
  const f = fixture(t, message => {
    const result = checkout(message);
    const candidate = result.candidates[0];
    candidate.evidence.tripType = { state: 'derived', reason: 'variant', locators: [{
      kind:'text', field:'text', revision:message.revision, span:{start:0,end:message.text!.length},
    }] };
    if (message.revision.post.peerId !== '3') {
      candidate.terms.stayArea = message.revision.post.peerId === '1' ? 'Кате' : 'Кароне';
      candidate.evidence.stayArea = candidate.evidence.tripType;
    }
    return result;
  }, { assess: ai.assess });
  const search = profile('strict');
  search.intent = { summary:'Только Ката', places:[{country:'Таиланд',region:'Пхукет',area:'Ката'}],
    keywords:['пхукет'], must:[], prefer:[] };
  f.add(search);
  for (const [index, location] of ['на Кате','на Кароне','без адреса, трансфер на Кату'].entries()) {
    f.runtime.pipeline.acceptMessage({ ...raw(String(index+1)), postedAt:new Date().toISOString(), text:`Пхукет. Отель ${location}.` });
  }
  await f.flush();
  assert.equal(calls, 2);
  const matches = f.runtime.storage.listMatches('owner');
  assert.equal(matches.length, 3);
  assert.equal(matches.filter(m => m.match.status === 'eligible').length, 1);
  assert.ok(matches.some(m => m.match.reasons.some(r => r.explanation.includes('на Кате'))));
  f.add({ ...search, notifications:{timeZone:'UTC',mode:{kind:'off'}} }, 1);
  await f.flush();
  assert.equal(calls, 2, 'notification-only revisions reuse grounded decisions');
  f.add({ ...search, intent:{ ...search.intent, must:['Первая линия'] } }, 2);
  await f.flush();
  assert.equal(calls, 4);
  assert.equal(f.runtime.storage.listMatches('owner').filter(m => m.match.status === 'eligible').length, 0);
}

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
