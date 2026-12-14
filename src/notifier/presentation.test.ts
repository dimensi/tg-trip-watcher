import assert from 'node:assert/strict';
import test from 'node:test';
import { OfferMatchSchema, OfferVersionSchema, type FamilyEstimate } from '../domain';
import {
  compareOfferSummary, formatLegacyTour, formatOfferCard, formatOfferClaimDigest, formatOfferDigest, maxTelegramClaimCards, projectOfferCard,
  type OfferCardInput, type OfferKeyboardContext,
} from './presentation';

const now = new Date('2026-12-14T12:00:00Z');
const input: OfferCardInput = {
  offer: {
    logicalOfferId: 'offer', versionId: 'version', evidence: {},
    contributions: [],
    terms: {
      tripType: 'package', originId: 'Moscow', destinationId: 'Thailand',
      originAirport: 'SVO', destinationAirport: 'HKT', departureDate: '2026-12-20', returnDate: '2026-12-29',
      checkInDate: '2026-12-21', checkOutDate: '2026-12-28', nights: 7, flightStops: 0, hotelStars: 4,
      quote: {
        original: { kind: 'range', minimum: { amount: '950.50', currency: 'USD' }, maximum: { amount: '1000', currency: 'USD' } },
        basis: { kind: 'adult' }, period: 'night', certainty: 'observed', eligibility: { kind: 'unrestricted' },
        flightDirection: 'round-trip', feeCoverage: 'unknown',
        supplements: [{ id: 'child', label: 'Детский тариф', basis: { kind: 'child' },
          period: 'stay', status: 'required', amount: { kind: 'unknown' } }],
      },
    },
  },
  title: 'Пхукет <зимой> & море',
  labels: { hotel: 'Пальмы', meals: 'Завтрак', origin: 'Москва', destination: 'Таиланд' },
  source: { title: 'Канал <Туры>', postedAt: '2026-12-14T09:00:00Z', url: 'https://t.me/travel/42' },
  bookingUrl: 'https://example.com/book?a=1&b=2',
  confidence: 0.91,
  deal: { status: 'scored', score: 84, observationIds: ['one', 'two'], fx: [], explanation: 'Цена ниже обычной.' },
  profileNames: new Map([['family', 'Семейный']]),
  matches: [{
    matchId: 'match', profileId: 'family', versionId: 'version', status: 'needs-evidence',
    estimate: { status: 'unknown', explanation: 'Нужен тариф на ребёнка.' },
    reasons: [{ constraint: 'budget', priority: 'hard', outcome: 'unknown', explanation: 'Бюджет < 3000 USD' }],
  }, {
    matchId: 'stale', profileId: 'stale', versionId: 'old', status: 'eligible',
    estimate: { status: 'unknown', explanation: 'Старое совпадение' }, reasons: [],
  }],
};

test('card presents Russian facts and passes exact offer IDs and safe links to UX', () => {
  let context: OfferKeyboardContext | undefined;
  const card = formatOfferCard(input, offer => {
    context = offer;
    return { favorite: 'ux:f', details: 'ux:d', compare: 'ux:c', dismiss: 'ux:x' };
  }, now);
  assert.deepEqual(context, {
    logicalOfferId: 'offer', versionId: 'version', sourceUrl: 'https://t.me/travel/42',
    bookingUrl: 'https://example.com/book?a=1&b=2',
  });
  for (const fragment of [
    'Пхукет &lt;зимой&gt; &amp; море', 'Откуда: Москва', 'Куда: Таиланд', '2026-12-20', '2026-12-29',
    'Заезд: 2026-12-21', 'Выезд: 2026-12-28', 'Ночей: 7', 'SVO → HKT · туда и обратно · прямой',
    'Отель: Пальмы · 4★', 'Питание: Завтрак', '950,50–1000 USD, за взрослого, за ночь',
    'Семья: итог не определён', 'Доплата «Детский тариф»: обязательная, не указана, за ребёнка',
    'Канал &lt;Туры&gt; · 3 ч. назад', 'Уверенность разбора: 91%', '84/100 · наблюдений: 2',
    'Профиль «Семейный»: нужно уточнение', 'Бюджет &lt; 3000 USD', 'href="https://t.me/travel/42"',
    'href="https://example.com/book?a=1&amp;b=2"',
  ]) assert.ok(card.text.includes(fragment), fragment);
  assert.doesNotMatch(card.text, /Старое совпадение/);
  assert.deepEqual(card.reply_markup?.inline_keyboard[0], [
    { text: 'Открыть', url: 'https://example.com/book?a=1&b=2' },
    { text: 'В избранное', callback_data: 'ux:f' },
    { text: 'Подробнее', callback_data: 'ux:d' },
    { text: 'Сравнить', callback_data: 'ux:c' },
    { text: 'Скрыть', callback_data: 'ux:x' },
  ]);
});

test('family amounts and sampling states are displayed as supplied', () => {
  for (const [status, label] of [
    ['confirmed', 'подтверждено'], ['calculated', 'расчётная сумма'], ['lower-bound', 'нижняя граница'],
  ] as const) {
    const card = formatOfferCard({
      ...input, matches: [{
        ...input.matches![0], estimate: { status, total: { amount: '4800.25', currency: 'EUR' },
          inputs: [], allocations: [], components: [], explanation: 'Сумма из оценки' },
      }],
      deal: { status: 'sparse', observationIds: ['one'], explanation: 'Мало истории' },
    });
    assert.ok(card.text.includes(`Семья: ${label} · 4800,25 EUR`));
    assert.match(card.text, /мало данных · наблюдений: 1/);
  }
});

test('unsafe links and oversized callback data are excluded from cards and legacy tours', () => {
  for (const url of ['javascript:alert(1)', 'https://user:secret@example.com', 'https://example.com/\nunsafe',
    '//example.com/book', 'https://example.com\\@other.com/']) {
    const card = formatOfferCard({ ...input, source: { url }, bookingUrl: url }, context => {
      assert.equal(context.sourceUrl, undefined);
      assert.equal(context.bookingUrl, undefined);
      return { open: '💬'.repeat(17), favorite: '', details: '💬'.repeat(16) };
    });
    assert.doesNotMatch(card.text, /href=/);
    assert.deepEqual(card.reply_markup?.inline_keyboard, [[{ text: 'Подробнее', callback_data: '💬'.repeat(16) }]]);
    const legacy = formatLegacyTour({ destination: '<b>Тур</b>', departureCities: ['Москва'],
      dateStart: '2026-12-20', bookingUrl: url, confidence: 0.7 },
    { sourceChannel: '<канал>', sourceChannelUsername: 'evil/redirect', messageId: 42, text: 'private' });
    assert.match(legacy.text, /&lt;b&gt;Тур&lt;\/b&gt;/);
    assert.doesNotMatch(legacy.text, /href=|private/);
    assert.equal(legacy.reply_markup, undefined);
  }
});

test('digest obeys text and keyboard bounds and covers every input in order', () => {
  const largeMatch = {
    ...input.matches![0],
    reasons: Array.from({ length: 100 }, () => ({
      constraint: 'budget', priority: 'hard' as const, outcome: 'unknown' as const,
      explanation: '💬<&'.repeat(200),
    })),
  };
  const offers = Array.from({ length: 27 }, (_, index): OfferCardInput => ({
    ...input, offer: { ...input.offer, versionId: `v${index}` },
    matches: index === 3 ? [{ ...largeMatch, versionId: 'v3' }] : [],
  }));
  const pages = formatOfferDigest(offers, ({ versionId }) => ({ favorite: versionId }), now);
  assert.deepEqual(pages.flatMap(page => page.versionIds), offers.map(({ offer }) => offer.versionId));
  assert.ok(pages.length > 1);
  for (const page of pages) {
    const visible = page.message.text.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot);/g, 'x');
    assert.ok(visible.length <= 4096);
    assert.ok(Buffer.byteLength(page.message.text, 'utf8') <= 32_768);
    assert.doesNotMatch(visible, /[\uD800-\uDFFF]/u);
    assert.ok(page.versionIds.length <= 10);
    assert.deepEqual(page.message.reply_markup?.inline_keyboard.map(row => row[1]),
      page.versionIds.map((id, index) => ({ text: `${index + 1}. В избранное`, callback_data: id })));
  }
  assert.deepEqual(formatOfferDigest([]), []);
});

test('eligibility and required non-child fees remain visible in a compact grouped claim', () => {
  const quote = input.offer.terms.quote!;
  const conditional = {
    ...quote, eligibility: { kind: 'conditional', conditionId: 'resident-only' } as const, feeCoverage: 'complete' as const,
    supplements: [
      { id: 'resort', label: 'Курортный сбор', status: 'required', amount: { kind: 'unknown' },
        basis: { kind: 'room' }, period: 'stay' },
      { id: 'breakfast', label: 'Завтрак', status: 'included', amount: { kind: 'unknown' },
        basis: { kind: 'adult' }, period: 'stay' },
      { id: 'taxi', label: 'Такси', status: 'optional', amount: { kind: 'exact', amount: { amount: '14.10', currency: 'USD' } },
        basis: { kind: 'group' }, period: 'stay' },
    ] satisfies typeof quote.supplements,
  };
  const cards = Array.from({ length: maxTelegramClaimCards }, (_, n) => ({
    ...input, title: '長💬<&"'.repeat(900), offer: { ...input.offer, versionId: `claim-${n}`,
      terms: { ...input.offer.terms, quote: n ? conditional : { ...conditional, eligibility: { kind: 'unknown' as const } } } },
    bookingUrl: `https://booking.example/?x=${'&'.repeat(385)}`,
    source: { url: `https://source.example/?x=${'&'.repeat(385)}` },
  }));
  const page = formatOfferClaimDigest(cards);
  assert.ok(page);
  assert.deepEqual(page.versionIds, ['claim-0', 'claim-1', 'claim-2']);
  assert.equal((page.message.text.match(/Курортный сбор/g) ?? []).length, cards.length);
  assert.match(page.message.text, /Условия применения тарифа неизвестны/);
  assert.match(page.message.text, /Тариф с условием: resident-only/);
  assert.match(page.message.text, /Обязательных доплат: 1 \(без суммы: 1\)/);
  assert.match(page.message.text, /Курортный сбор»: обязательная, не указана, за номер, за весь период/);
  assert.ok(Buffer.byteLength(page.message.text, 'utf8') <= 32_768);
  assert.equal(formatOfferClaimDigest([...cards, { ...cards[0], offer: { ...cards[0].offer, versionId: 'extra' } }]), undefined);
  assert.equal(formatOfferClaimDigest([cards[0], cards[0]]), undefined);
  const full = formatOfferCard(cards[1]).text;
  assert.match(full, /Завтрак»: включена/);
  assert.match(full, /Такси»: по желанию, 14,10 USD/);
});

test('plain UX projection carries the exact version, original text and a safe link', () => {
  const view = projectOfferCard(input, now);
  assert.equal(view.id, 'version');
  assert.equal(view.title, 'Пхукет <зимой> & море');
  assert.equal(view.link, 'https://example.com/book?a=1&b=2');
  assert.match(view.body, /Бюджет < 3000 USD/);
  assert.doesNotMatch(view.body, /<a href|&lt;/);
  assert.equal(projectOfferCard({ ...input, bookingUrl: 'javascript:alert(1)' }).link, 'https://t.me/travel/42');
});

test('compact digest distinguishes one-way and return fare bases with otherwise identical terms', () => {
  const format = (flightDirection: 'one-way' | 'round-trip') => formatOfferClaimDigest([{
    ...input, offer: { ...input.offer, terms: { ...input.offer.terms, returnDate: undefined,
      quote: { ...input.offer.terms.quote!, flightDirection } } },
  }])!.message.text;
  const oneWay = format('one-way');
  const returnFare = format('round-trip');
  assert.match(oneWay, /Цена: .*950,50–1000 USD, за взрослого, за ночь, в одну сторону/);
  assert.match(returnFare, /Цена: .*950,50–1000 USD, за взрослого, за ночь, туда и обратно/);
  assert.notEqual(oneWay, returnFare);
});

test('original and supplementary range amounts retain all supported digits and source currency', () => {
  const bounds = { kind: 'range' as const, minimum: { amount: '950.123456789012345678', currency: 'EUR' },
    maximum: { amount: '1000.123456789012345678', currency: 'EUR' } };
  const quote = input.offer.terms.quote!;
  const offer = { ...input.offer, terms: { ...input.offer.terms, quote: {
    ...quote, original: bounds, supplements: [{ ...quote.supplements[0], amount: bounds }],
  } } };
  for (const rendered of [
    formatOfferCard({ ...input, offer }).text,
    formatOfferClaimDigest([{ ...input, offer }])!.message.text,
    projectOfferCard({ ...input, offer }).body,
  ]) {
    assert.match(rendered, /цена: 950,123456789012345678–1000,123456789012345678 EUR/i);
    assert.match(rendered, /обязательная, 950,123456789012345678–1000,123456789012345678 EUR/);
  }
});

test('out-of-budget decimals preserve currency and amount kind in an explicit fallback', () => {
  const minimum = { amount: `1.${'7'.repeat(1000)}`, currency: 'JPY' };
  const maximum = { amount: `2.${'8'.repeat(1000)}`, currency: 'JPY' };
  for (const [original, fallback] of [
    [{ kind: 'exact', amount: minimum }, 'точная сумма в JPY'],
    [{ kind: 'from', minimum }, 'от суммы в JPY'],
    [{ kind: 'range', minimum, maximum }, 'диапазон в JPY'],
  ] as const) {
    const quote = input.offer.terms.quote!;
    const fixture = { ...input, offer: { ...input.offer, terms: { ...input.offer.terms, quote: {
      ...quote, original, supplements: [{ ...quote.supplements[0], amount: original }],
    } } } };
    for (const rendered of [formatOfferCard(fixture).text, formatOfferClaimDigest([fixture])!.message.text]) {
      assert.equal(rendered.split(fallback).length - 1, 2);
      assert.match(rendered, /слишком длинн/);
      assert.doesNotMatch(rendered, /7{20}|8{20}/);
    }
  }
});

function validFamilyPrice(amount: string, status: Exclude<FamilyEstimate['status'], 'unknown'>): OfferCardInput {
  const revision = {
    post: { source: 'telegram', peerId: '1', messageId: '1' },
    contentHash: 'a'.repeat(64),
  };
  const observed = { state: 'observed', locators: [{ kind: 'text', revision, field: 'text', span: { start: 0, end: 9 } }] };
  const total = { amount, currency: 'EUR' };
  const terms = { tripType: 'hotel', quote: {
    original: { kind: 'exact', amount: total }, certainty: 'observed', eligibility: { kind: 'unrestricted' },
    basis: { kind: 'specified-party', adults: 2, children: 0 }, period: 'stay',
    flightDirection: 'not-applicable', feeCoverage: 'complete', supplements: [],
  } };
  const evidence = { tripType: observed };
  const quoteEvidence = { original: observed, eligibility: observed, basis: observed, period: observed,
    flightDirection: observed, feeCoverage: observed };
  const contribution = {
    ref: { revision, parserVersion: 'fixture', candidateIndex: 0 },
    candidate: { identity: { post: revision.post, anchor: 'hotel' }, sources: [{ revision, links: [] }],
      terms, evidence, quoteEvidence },
  };
  const offer = OfferVersionSchema.parse({
    logicalOfferId: 'offer', versionId: 'version', terms, evidence, quoteEvidence, contributions: [contribution],
  });
  const match = OfferMatchSchema.parse({
    matchId: 'match', profileId: 'family', versionId: offer.versionId, status: 'eligible', reasons: [],
    estimate: {
      status, total, inputs: [contribution], explanation: 'Цена за семью',
      allocations: [{ id: 'room', adults: 2, children: 0, rooms: 1 }],
      components: [{ allocationId: 'room', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'EUR' }],
    },
  });
  return { offer, matches: [match], profileNames: new Map([['family', 'А'.repeat(80)]]) };
}

test('validated family totals keep the exact amount when it fits and fall back with status and currency', () => {
  for (const [status, label] of [
    ['confirmed', 'подтверждено'], ['calculated', 'расчётная сумма'], ['lower-bound', 'нижняя граница'],
  ] as const) {
    for (const fractionalDigits of [2, 100, 240]) {
      const amount = `4800.${'8951372460'.repeat(24).slice(0, fractionalDigits)}`;
      const fixture = validFamilyPrice(amount, status);
      const exact = `${label} · ${amount.replace('.', ',')} EUR`;
      const overflow = `${label} · сумма в EUR (слишком длинная)`;
      for (const [rendered, expected] of [
        [formatOfferClaimDigest([fixture])!.message.text, fractionalDigits > 2 ? overflow : exact],
        [formatOfferCard(fixture).text, fractionalDigits > 100 ? overflow : exact],
        [projectOfferCard(fixture).body, fractionalDigits > 100 ? overflow : exact],
      ]) {
        const line = rendered.split('\n').find(value => /семья:/i.test(value));
        assert.ok(line?.endsWith(expected), line);
      }
    }
  }
});

test('Pattaya cards, details, comparison and digest leave unsourced child pricing out', () => {
  const quote = { ...input.offer.terms.quote!, original: { kind: 'exact' as const, amount: { amount: '78400', currency: 'RUB' } },
    basis: { kind: 'person' as const }, supplements: [] };
  const named = 'С детьми на море';
  const match = { ...input.matches![0], reasons: [{ constraint: 'familySuitability', priority: 'hard' as const,
    outcome: 'unknown' as const, explanation: 'Child fare was not provided.' }] };
  const fixture = { ...input, title: 'Паттайя', offer: { ...input.offer, terms: { ...input.offer.terms, quote } },
    profileNames: new Map([['family', named]]), matches: [match] };
  const oldIndicative = { ...fixture, matches: [{ ...match, indicative: { quote, validUntil: '2027-01-01T00:00:00Z',
    postUrl: 'https://t.me/c/1234/56', childPriceUnresolved: true } }] };
  for (const offer of [fixture, oldIndicative]) {
    const surfaces = [formatOfferCard(offer).text, projectOfferCard(offer).body,
      compareOfferSummary(offer, false), formatOfferClaimDigest([offer])!.message.text];
    for (const text of surfaces) {
      assert.match(text, /78400 RUB, с человека/u);
      assert.ok(text.includes(named));
      assert.doesNotMatch(text, /реб[её]н|детск|child fare|в том числе за детей/iu);
    }
  }
  const explicit = { ...oldIndicative, matches: [{ ...oldIndicative.matches[0],
    indicative: { ...oldIndicative.matches[0].indicative, sourceChildPriceUnresolved: true as const } }] };
  assert.match(formatOfferCard(explicit).text, /Цена для ребёнка требует уточнения/u);
});
