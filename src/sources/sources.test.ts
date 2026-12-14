import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvesEvidenceLocator, sourceRevisionKey } from '../domain';
import { convertCbrMoney, convertCbrQuote, createCbrFx, createTezRequestBudget, createTezSource,
  dryRunManualPaste, dryRunManualPostLink, mapTezResult, parseCbrDaily, TezQuerySchema,
  type TezQuery } from './index';

const at = '2026-12-14T20:00:00Z';
const metadata = {
  revision: { post: { source: 'telegram', peerId: '-10010012', messageId: '345' } },
  postedAt: at, observedAt: at,
};
const query: TezQuery = {
  cityId: 521, countryId: 12695, accommodationId: 2, currency: 8390,
  after: '2027-01-01', before: '2027-01-20', nightsMin: 7, nightsMax: 15,
  priceMin: 0, priceMax: 500_000, hotelClassId: 2569, rAndBId: 2424,
};
const context = { cityId: 521, countryId: 12695, currency: 8390 as const,
  party: { adults: 2, children: 2 }, observedAt: at };

function row(groups: number[][] = [[2, 0, 0], [2, 5, 12]], currency = 'RUR',
  availability = 'Есть', externalFlights = true, region = 14259, stays = 1) {
  return [
    '05.01.2027', [], 'Вт', 8, '13.01',
    ['Region', 'Region', region, 694],
    ['https://example.invalid/?booking=secret', 'Hotel', '', 390092],
    ['BB', 'Breakfast', 2424, 31920], [14592, 'Superior', 62108], groups,
    { currency, currencyId: 8390, total: '123456.50', priceTypes: [true, true, true, false],
      birthdays: '12.06.2015' },
    [['https://online.tez-tour.com/private-booking?token=secret', 'Hotel']], availability, [],
    { onlineConfirm: { value: true }, externalFlights: { value: externalFlights, comment: 'private details' } }, stays,
  ];
}
const envelope = (data: unknown[], more: unknown = 'false') => ({
  success: true, data, info: [['Еще результаты', more]], departureCityId: 521, arrivalCountryId: 12695,
});

test('manual paste preserves byte-for-byte fields and canonicalizes supplied revision evidence', () => {
  const input = { ...metadata, text: ' 🔔Скидка\n', caption: 'Фото',
    links: ['https://example.invalid/345?token=fake'], entities: [
      { field: 'text' as const, kind: 'emoji', span: { start: 1, end: 3 } },
    ] };
  const message = dryRunManualPaste(input);
  assert.equal(message.text, input.text);
  assert.equal(message.caption, 'Фото');
  assert.deepEqual(message.links, ['https://example.invalid/345']);
  const replay = dryRunManualPaste({ ...input, observedAt: '2026-12-15T00:00:00Z' });
  assert.equal(sourceRevisionKey(message.revision), sourceRevisionKey(replay.revision));
  const edit = dryRunManualPaste({ ...input, revision: { ...metadata.revision, editedAt: at }, caption: 'Фото 2' });
  assert.deepEqual(edit.revision.post, message.revision.post);
  assert.notEqual(edit.revision.contentHash, message.revision.contentHash);
  assert.throws(() => dryRunManualPaste({ ...input, entities: [
    { field: 'text', kind: 'emoji', span: { start: 1, end: 2 } },
  ] }));
  const ref = dryRunManualPostLink({ ...metadata, url: 'https://t.me/example/345' });
  assert.equal(ref.text, undefined);
  assert.equal(ref.caption, undefined);
  assert.throws(() => dryRunManualPostLink({ ...metadata, url: 'https://abc:def@t.me/example/345' }));
});

test('manual Telegram references validate public post IDs and the marked peer in private links', () => {
  const accepted = ['https://t.me/c/10012/345', 'https://t.me/c/10012/10/%33%34%35',
    'https://telegram.me/s/public_channel/345?single'];
  for (const url of accepted) assert.equal(dryRunManualPostLink({ ...metadata, url }).text, undefined);
  const conflicts = ['https://t.me/c/10012/999', 'https://t.me/c/10013/345',
    'https://t.me/public_channel/999?message=345', 'https://t.me/c/345', 'https://t.me/+Invite'];
  for (const url of conflicts) assert.throws(() => dryRunManualPostLink({ ...metadata, url }), /Telegram post link/);
});

test('Telegram aliases canonicalize before identity checks and reject target selectors in all link evidence', () => {
  for (const url of [
    'http://telegram.dog/c/10012/345', 'https://www.telegram.me/c/10012/345/',
    'https://t.me/c/10012/%33%34%35',
  ]) {
    assert.deepEqual(dryRunManualPostLink({ ...metadata, url }).links, ['https://t.me/c/10012/345']);
  }
  for (const url of ['https://public_channel.t.me/345?single#fragment', 'https://telegram.dog/s/public_channel/345?single']) {
    assert.deepEqual(dryRunManualPostLink({ ...metadata, url }).links, ['https://t.me/public_channel/345?single']);
  }
  for (const url of ['https://telegram.dog/c/10013/999', 'https://public_channel.t.me/999']) {
    assert.throws(() => dryRunManualPostLink({ ...metadata, url }), /does not match/);
  }
  for (const url of [
    'https://telegram.dog/+syntheticInviteToken', 'https://telegram.dog/joinchat/345',
    'https://public_channel.t.me/345?%63omment=999', 'https://t.me/c/10012/345?comment=999',
    'https://t.me/c/10012/345?thread=999', 'https://t.me/c/10012/345?direct',
    'https://share.t.me/345', 'https://public_channel.telegram.dog/345',
  ]) {
    assert.throws(() => dryRunManualPostLink({ ...metadata, url }), /^Error: Unsupported Telegram post link$/);
    assert.throws(() => dryRunManualPaste({ ...metadata, links: [url] }), /Unsupported Telegram post link/);
    assert.throws(() => dryRunManualPaste({ ...metadata, caption: 'Link', entities: [
      { field: 'caption', kind: 'text_link', span: { start: 0, end: 4 }, url },
    ] }), /Unsupported Telegram post link/);
  }
  const crossPost = dryRunManualPaste({ ...metadata, links: ['https://Public_Channel.t.me/999'] });
  assert.deepEqual(crossPost.links, ['https://t.me/public_channel/999']);
});

test('TEZ preserves observed group total and uses row composition, flags and allowlisted evidence', () => {
  const source = envelope([row(), row([[1, 0, 0], [3, 5, 12]]), row([[2, 0, 0], [2, 12, 5]]),
    row(undefined, '$')], 'true');
  const result = mapTezResult(source, context);
  assert.equal(result.moreResults, true);
  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.issues, ['row-composition-mismatch', 'unknown-row-composition', 'invalid-row-money']);
  const [{ message, result: parsed }] = result.entries;
  assert.equal(parsed.status, 'partial');
  if (parsed.status !== 'partial') throw new Error('Expected partial parse');
  assert.deepEqual(parsed.issues, ['availability-unconfirmed', 'separate-regular-flight-selection']);
  const [offer] = parsed.candidates;
  assert.equal(offer.terms.checkInDate, '2027-01-05');
  assert.equal(offer.terms.returnDate, undefined);
  assert.equal(offer.terms.departureDate, undefined);
  assert.equal(offer.terms.transferIncluded, true);
  assert.deepEqual(offer.terms.quote?.original, { kind: 'exact', amount: { amount: '123456.50', currency: 'RUB' } });
  assert.deepEqual(offer.terms.quote?.quotedParty, context.party);
  assert.deepEqual(offer.terms.quote?.basis, { kind: 'group' });
  for (const evidence of [...Object.values(offer.evidence), ...Object.values(offer.quoteEvidence ?? {})]) {
    if (!evidence || Array.isArray(evidence)) continue;
    for (const locator of evidence.locators) assert.ok(resolvesEvidenceLocator(locator, message));
  }
  assert.doesNotMatch(JSON.stringify(result), /private|booking|secret|2015|5,12/);
  const changed = row();
  changed[11] = [['https://example.invalid/booking?secret=2']];
  assert.equal(mapTezResult(envelope([changed]), { ...context, observedAt: '2026-12-15T00:00:00Z' })
    .entries[0].message.revision.contentHash, message.revision.contentHash);
  const capped = mapTezResult(envelope(Array.from({ length: 101 }, () => row())), context);
  assert.equal(capped.moreResults, true);
  assert.deepEqual(capped.issues, ['local-row-limit']);
  assert.equal(mapTezResult({ success: true, data: [] }, context).moreResults, 'unknown');
});

test('TEZ differentiates tour scope, external flights and provisional hotel signals', () => {
  const entries = mapTezResult(envelope([
    row(undefined, 'RUR', 'Есть', false), row(undefined, 'RUR', 'Нет', false),
    row(undefined, 'RUR', 'Есть', true), row(undefined, 'RUR', 'Есть', false, 22222),
    row(undefined, 'RUR', 'Есть', false, 14259, 2),
  ]), context).entries;
  assert.equal(entries.length, 5);
  assert.equal(new Set(entries.map(({ message }) => sourceRevisionKey(message.revision))).size, 5);
  const [included, unavailable, external, changedRegion, multiStay] = entries;
  assert.equal(included.message.structuredFacts?.['hotel.reportedAvailability'], 'available');
  assert.equal(unavailable.message.structuredFacts?.['hotel.reportedAvailability'], 'unavailable');
  assert.equal(changedRegion.message.structuredFacts?.['tour.regionId'], 22222);
  assert.equal(multiStay.message.structuredFacts?.['stay.count'], 2);
  assert.equal(multiStay.message.structuredFacts?.['hotel.id'], 390092);
  for (const entry of [included, unavailable, external, multiStay]) assert.equal(entry.result.status, 'partial');
  if (included.result.status !== 'partial' || unavailable.result.status !== 'partial'
    || external.result.status !== 'partial' || multiStay.result.status !== 'partial') throw new Error('Expected partial parses');
  const [full] = included.result.candidates;
  const [separate] = external.result.candidates;
  assert.equal(full.terms.tripType, 'package');
  assert.equal(full.terms.quote?.period, 'stay');
  assert.equal(separate.terms.tripType, undefined);
  assert.equal(separate.terms.quote?.period, 'unknown');
  assert.deepEqual(separate.terms.quote?.original, full.terms.quote?.original);
  for (const evidence of [separate.evidence.tripType, separate.quoteEvidence?.period]) {
    assert.equal(evidence?.state, 'unknown');
    assert.equal(evidence?.reason, 'separate-regular-flight-selection');
    assert.ok(evidence?.locators.some((locator) => locator.field === 'price.externalFlights'
      && resolvesEvidenceLocator(locator, external.message)));
  }
  assert.ok(unavailable.result.issues.includes('hotel-reports-unavailable'));
  assert.equal(multiStay.result.candidates[0].terms.propertyId, undefined);
  assert.equal(multiStay.result.candidates[0].terms.quote?.period, 'unknown');
});

test('TEZ distinguishes request IDs from a verified route echo and resolves only known geo IDs', () => {
  const route = { ...context, cityId: 345, countryId: 1104 };
  const sample = { ...envelope([row()]), departureCityId: 345, arrivalCountryId: 1104 };
  const [checked] = mapTezResult(sample, route).entries;
  assert.equal(checked.result.status, 'partial');
  const [{ terms, evidence }] = checked.result.candidates;
  assert.equal(terms.originId, 'MOW');
  assert.equal(terms.destinationId, 'TR');
  assert.equal(terms.originAirport, undefined);
  assert.equal(terms.destinationAirport, undefined);
  for (const field of [evidence.originId, evidence.destinationId]) {
    assert.equal(field?.state, 'derived');
    assert.ok(field?.locators.every((locator) => resolvesEvidenceLocator(locator, checked.message)));
  }
  const noEcho = { success: true, data: [row()] };
  for (const ids of [route, { ...route, cityId: 99999, countryId: 99998 }]) {
    const [entry] = mapTezResult(noEcho, ids).entries;
    assert.equal(entry.result.status, 'partial');
    assert.equal(entry.result.candidates[0].terms.originId, undefined);
    assert.equal(entry.result.candidates[0].terms.destinationId, undefined);
    assert.equal(entry.message.structuredFacts?.['route.cityId'], undefined);
    assert.equal(entry.message.structuredFacts?.['route.countryId'], undefined);
    assert.equal(entry.message.structuredFacts?.['request.cityId'], ids.cityId);
    assert.equal(entry.message.structuredFacts?.['request.countryId'], ids.countryId);
  }
  assert.throws(() => mapTezResult(sample, context), /route mismatch/);
});

test('TEZ validates strict queries and uses fixed endpoints with a shared retry budget', async () => {
  assert.equal(TezQuerySchema.safeParse(query).success, true);
  for (const invalid of [{ before: '2027-01-21' }, { nightsMax: 16 }, { priceMin: 500_001 },
    { accommodationId: 14356 }, { birthdays: '14.12.2026' }, { url: 'https://somewhere.invalid' }]) {
    assert.equal(TezQuerySchema.safeParse({ ...query, ...invalid }).success, false);
  }
  const urls: URL[] = [];
  const waits: number[] = [];
  let admits = 0;
  const tease = createTezSource({ enabled: true, now: () => new Date(at),
    sleep: async (ms) => { waits.push(ms); }, admitRequest: () => { admits++; },
    fetch: async (url, init) => {
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      const target = new URL(String(url));
      urls.push(target);
      if (urls.length === 1) return new Response('private response body', { status: 429, headers: { 'retry-after': '1' } });
      if (target.pathname.endsWith('/references')) return Response.json({
        success: true, cities: [{ cityId: 521, name: 'arbitrary text' }], countries: [{ countryId: 12695 }],
        currencies: [{ currencyId: 8390, code: 'RUR' }], hotelClasses: [{ classId: 2569 }], rAndBs: [{ rAndBId: 2424 }],
      });
      if (target.pathname.endsWith('/getFlightDeparture')) return Response.json({ success: true, data: [[2027, [5]]] });
      return Response.json(envelope([row([[2, 0, 0]])]));
    },
  });
  const bad = { ...query, birthdays: 'private DOB' };
  await assert.rejects(tease.search(bad), /^Error: Invalid public TEZ query$/);
  assert.equal(urls.length, 0);
  const result = await tease.search(query);
  assert.equal(result.entries.length, 1);
  assert.equal(result.moreResults, false);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual((await tease.references()).currencies, [{ id: 8390, currency: 'RUB' }]);
  assert.deepEqual(await tease.getFlightDeparture({ cityId: 521, countryId: 12695 }), ['2027-01-05']);
  assert.equal(admits, 4);
  for (const url of urls) {
    assert.equal(url.origin, 'https://search.tez-tour.com');
    assert.equal(url.searchParams.has('birthdays'), false);
  }
  assert.equal(urls[0].searchParams.get('before'), '20.01.2027');
  let clock = Date.parse(at);
  const budget = createTezRequestBudget(() => clock);
  for (let i = 0; i < 50; i++) budget();
  assert.throws(budget, /exhausted/);
  clock += 59_999;
  assert.throws(budget, /exhausted/);
  clock++;
  budget();
});

test('TEZ request bounds cover body and transport timeouts, and permanent errors do not retry', async () => {
  let attempts = 0;
  const source = createTezSource({ enabled: true, timeoutMs: 10, sleep: async () => {},
    fetch: async () => {
      attempts++;
      if (attempts === 1) return new Response(new ReadableStream());
      if (attempts === 2) return new Promise(() => {});
      return new Response('sensitive payload', { status: 401 });
    },
  });
  await assert.rejects(source.search(query), /^Error: Source HTTP 401$/);
  assert.equal(attempts, 3);
});

const xml = (effectiveDate: string) => `<?xml version="1.0" encoding="windows-1251"?>
<ValCurs Date="${effectiveDate}" name="Foreign Currency Market">
  <Valute ID="R01235"><NumCode>392</NumCode><CharCode>JPY</CharCode><Nominal>100</Nominal>
    <Name>Японских иен</Name><Value>51,2458</Value><VunitRate>0,512458</VunitRate></Valute>
</ValCurs>`;

test('CBR caches the daily document and handles effective dates explicitly', async () => {
  let attempts = 0;
  const dates = ['12.12.2026', '14.12.2026', '15.12.2026'];
  const fx = createCbrFx({ now: () => new Date(at), sleep: async () => {},
    fetch: async (url) => {
      const target = new URL(String(url));
      assert.equal(target.origin + target.pathname, 'https://www.cbr.ru/scripts/XML_daily.asp');
      if (++attempts === 1) return new Response('', { status: 503 });
      return new Response(xml(dates.shift()!));
    },
  });
  assert.deepEqual(await fx.getRate('JPY', '2026-12-13'), { status: 'stale-rate', effectiveDate: '2026-12-12' });
  const older = await fx.getRate('JPY', '2026-12-13', 1);
  assert.equal(older.status, 'ok');
  if (older.status !== 'ok') throw new Error('Expected accepted weekend rate');
  assert.equal(older.provenance.nominal, 100);
  assert.equal(older.provenance.observedAt, '2026-12-14T20:00:00.000Z');
  assert.equal(attempts, 2);
  const [current, unsupported] = await Promise.all([fx.getRate('JPY', '2026-12-14'), fx.getRate('USD', '2026-12-14')]);
  assert.equal(current.status, 'ok');
  assert.equal(unsupported.status, 'unsupported-currency');
  assert.equal(attempts, 3);
  assert.equal((await fx.getRate('JPY', '2026-12-15')).status, 'future-request');
  assert.equal((await fx.getRate('JPY', '2026-12-01', 60)).status, 'future-rate');
  assert.equal(attempts, 4);
});

test('CBR decimal conversion uses Nominal and retains the immutable original quote', () => {
  const rate = parseCbrDaily(xml('14.12.2026'), at).rates.JPY;
  assert.ok(rate);
  const money = { amount: '123.45', currency: 'JPY' };
  assert.deepEqual(convertCbrMoney(money, rate), { amount: '63.2629401', currency: 'RUB' });
  assert.equal(convertCbrMoney({ amount: '1', currency: 'JPY' }, { ...rate, rate: '1', nominal: 3 }), undefined);
  const quote = Object.freeze({
    original: { kind: 'exact', amount: money }, certainty: 'observed', basis: { kind: 'group' },
    period: 'unknown', eligibility: { kind: 'unknown' }, flightDirection: 'unknown',
    feeCoverage: 'unknown', supplements: [],
  } as const);
  const converted = convertCbrQuote({ ...quote, supplements: [] }, rate);
  assert.deepEqual(converted?.original, quote.original);
  const range = { kind: 'range' as const, minimum: { currency: 'JPY', amount: '100.00' },
    maximum: { currency: 'JPY', amount: '200.00' } };
  assert.deepEqual(convertCbrQuote({ ...quote, original: range, supplements: [] }, rate), {
    original: range, converted: { kind: 'range', minimum: { currency: 'RUB', amount: '51.2458' },
      maximum: { currency: 'RUB', amount: '102.4916' } }, provenance: rate,
  });
  assert.deepEqual(money, { amount: '123.45', currency: 'JPY' });
  assert.throws(() => parseCbrDaily('<!DOCTYPE ValCurs>' + xml('14.12.2026'), at), /Invalid/);
  assert.throws(() => parseCbrDaily(xml('31.02.2026'), at), /Invalid/);
});

test('CBR uses the exact root Date attribute and rejects malformed or nested rate fields', () => {
  const misleading = xml('14.12.2026').replace('<ValCurs Date', '<ValCurs other-Date="13.12.2026" Date');
  assert.equal(parseCbrDaily(misleading, at).rates.JPY?.effectiveDate, '2026-12-14');
  for (const broken of [
    xml('14.12.2026').replace('<Valute', '<Valute><Unclosed><Valute'),
    xml('14.12.2026').replace('<Name>', '<Name><Unclosed>'),
    xml('14.12.2026').replace('<Nominal>100</Nominal>', '<Nominal><Nominal>100</Nominal></Nominal>'),
    xml('14.12.2026').replace('<ValCurs Date', '<ValCurs other-Date'),
    xml('14.12.2026').replace('<ValCurs Date', '<ValCurs Date="13.12.2026" Date'),
  ]) assert.throws(() => parseCbrDaily(broken, at), /Invalid CBR daily XML/);
});

test('CBR requires an XML encoding name to start with an ASCII letter', () => {
  for (const invalid of ['1', '9foo', '-UTF-8', '_UTF-8', '.UTF-8']) {
    assert.throws(() => parseCbrDaily(xml('14.12.2026').replace('windows-1251', invalid), at), /Invalid CBR daily XML/);
  }
  for (const valid of ['windows-1251', 'UTF-8', 'X.sample_8']) {
    assert.equal(parseCbrDaily(xml('14.12.2026').replace('windows-1251', valid), at)
      .rates.JPY?.effectiveDate, '2026-12-14');
  }
});

test('CBR retries a timed-out request and evicts a failed daily lookup', async () => {
  let attempts = 0;
  const fx = createCbrFx({ now: () => new Date(at), timeoutMs: 10, attempts: 2, sleep: async () => {},
    fetch: async () => {
      attempts++;
      if (attempts === 1) return new Promise(() => {});
      if (attempts === 2) return new Response('', { status: 503 });
      return new Response(xml('14.12.2026'));
    },
  });
  await Promise.all([
    assert.rejects(fx.getRate('JPY', '2026-12-14'), /^Error: Source HTTP 503$/),
    assert.rejects(fx.getRate('USD', '2026-12-14'), /^Error: Source HTTP 503$/),
  ]);
  assert.equal((await fx.getRate('JPY', '2026-12-14')).status, 'ok');
  assert.equal(attempts, 3);
});
