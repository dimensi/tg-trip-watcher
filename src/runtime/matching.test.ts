import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RawSourceMessage, SearchProfile } from '../domain';
import type { FamilyPricingOperand } from '../pricing';
import type { EvaluationInput, ReadyParse } from '../services/travelPorts';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import { fixture, profile } from './matchingTestFixtures';
import { openSearchAi } from './searchAi';
import { openOpenAiCosts } from '../reports/openAiCosts';
import { formatOfferCard, formatOfferClaimDigest } from '../notifier/presentation';
import type { HotelSearch } from './hotelDistrict';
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
  await verifyDistrictAlerts(t, search);
}

async function verifyDistrictAlerts(t: import('node:test').TestContext, search: SearchProfile) {
  let clock = now;
  const costs = openOpenAiCosts(':memory:', () => clock);
  const lookups: { hotel: string }[] = [];
  const url = 'https://hotel.example/location';
  const ai = openSearchAi(':memory:', async request => {
    const payload = JSON.parse(String(request.messages[1].content));
    assert.doesNotMatch(payload.variant, /https:|agency/u);
    if (payload.variant.includes('[L1]')) assert.match(payload.variant, /Пхукет\[L1\]/u);
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      placeIndex: 0, location: { outcome: 'region', quote: 'Пхукет' }, must: [], prefer: [],
    }) } }], usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 } } as ChatCompletion;
  }, costs, () => true, async request => {
    const { hotel } = JSON.parse(String(request.input));
    lookups.push({ ...JSON.parse(String(request.input)), limit: request.max_tool_calls });
    if (hotel === 'Timeout Resort') throw new Error('transport failed');
    const other = hotel === 'Other Resort';
    const placeText = other ? 'Karon Beach' : 'Kata';
    return { status: 'completed', output_text: JSON.stringify({ status: other ? 'elsewhere' : 'match',
      evidence: other || hotel === 'Road Resort' ? 'address' : 'located-in', placeText,
      quote: other ? '562 Patak Road, Karon Beach, Phuket' : hotel === 'Road Resort' ? '60 Kata Road, Karon, Muang'
        : hotel === 'Nearby Resort' ? 'minutes away from Kata Beach' : `Located in ${placeText}`,
      url: hotel === 'Uncited Resort' ? 'https://unknown.example/' : url }),
      output: [{ type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [{ type: 'url', url }] } }],
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } as Awaited<ReturnType<HotelSearch>>;
  });
  t.after(async () => { await ai.close(); costs.close(); });
  const f = fixture(t, message => {
    const result = checkout(message, String(100 + Number(message.revision.post.peerId)));
    const candidate = result.candidates[0];
    const text = message.text!;
    const evidence = { state: 'observed' as const, locators: [{
      kind: 'text' as const, field: 'text' as const, revision: message.revision, span: { start: 0, end: text.length },
    }] };
    candidate.evidence.tripType = text.includes('\n') ? { ...evidence, locators: [
      { ...evidence.locators[0], span: { start: 0, end: text.indexOf('\n') } },
    ] } : evidence;
    const hotel = text.match(/[A-Z][a-z]+ Resort/u)?.[0];
    if (hotel) { candidate.terms.hotelName = hotel; candidate.evidence.hotelName = evidence; }
    const area = text.match(/Карон|Ката Ной/u)?.[0];
    if (area) { candidate.terms.stayArea = area; candidate.evidence.stayArea = evidence; }
    return result;
  }, { assess: ai.assess });
  f.runtime.pipeline.bindRecipient('owner', '101');
  assert.ok(f.add({ ...search, showPotentialOffers: true }));
  const posts = ['Пхукет из Петербурга', 'Пхукет — Palm Resort', 'Пхукет — Other Resort', 'Пхукет — Nearby Resort',
    'Пхукет — Карон', 'Пхукет — Timeout Resort', 'Пхукет — Road Resort', 'Пхукет — Palm Resort', 'Пхукет — Sixth Resort',
    'Пхукет — Ката Ной', 'Паттайя, тур\nПхукет — Palm Resort', 'Паттайя, тур', 'Пхукет — Other Resort'];
  for (const [i, text] of posts.entries()) {
    const old = i === posts.length - 1;
    f.runtime.pipeline.acceptMessage({ ...raw(String(i + 1)), postedAt: iso(Date.now() - (old ? 2 * 86400000 : 0)), text,
      entities: i ? [] : [{ kind: 'MessageEntityTextUrl', field: 'text', span: { start: 0, end: 6 }, url: 'https://agency.example' }] });
    await f.flush();
  }
  assert.deepEqual(lookups, ['Palm Resort', 'Other Resort', 'Nearby Resort', 'Timeout Resort', 'Road Resort']
    .map(hotel => ({ hotel, country: 'Таиланд', region: 'Пхукет', areas: ['Ката'], limit: 1 })));
  const delivered = f.sends.flatMap(send => send.cards);
  assert.deepEqual(delivered.map(card => card.offer.contributions[0].ref.revision.post.peerId), ['1','2','4','6','7','8','9']);
  const matches = f.runtime.storage.listMatches('owner').map(row => row.match);
  assert.equal(matches.length, posts.length);
  assert.equal(matches.filter(m => m.status === 'ineligible').length, 2, 'known wrong hotel remains excluded on replay');
  for (const { offer } of delivered) {
    const input = { offer, matches: matches.filter(m => m.versionId === offer.versionId) };
    const card = formatOfferCard(input).text;
    if (offer.terms.hotelName === 'Palm Resort') {
      assert.match(card, /Kata — hotel.example/u);
      assert.doesNotMatch(card, /район Ката не подтверждён/u);
    } else {
      assert.match(card, /Пхукет · район Ката не подтверждён/u);
      assert.match(formatOfferClaimDigest([input])!.message.text, /район Ката не подтверждён/u);
    }
  }
  assert.match(costs.summary(), /hotel · gpt-6-luna: 5 запросов, ≈ \$0\.040140/u);
  clock += 86400000;
  f.runtime.pipeline.acceptMessage({ ...raw('14'), postedAt: new Date().toISOString(), text: 'Пхукет — Uncited Resort' });
  await f.flush();
  assert.deepEqual(lookups.slice(5).map(query => query.hotel).sort(), ['Sixth Resort', 'Uncited Resort']);
  assert.equal(f.sends.flatMap(send => send.cards).length, delivered.length + 1);
  assert.ok(f.runtime.storage.listMatches('owner').some(({ match }) => match.versionId === f.sends.at(-1)!.cards[0].offer.versionId
    && match.reasons.some(reason => reason.constraint === 'areaFallback')));
  f.add({ ...search, showPotentialOffers: true, intent: { ...search.intent!, must: ['Первая линия'] } }, 1);
  await f.flush();
  assert.equal(f.runtime.storage.listMatches('owner').filter(m => m.match.status === 'eligible').length, 0);
  assert.equal(f.sends.flatMap(send => send.cards).length, delivered.length + 1);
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
