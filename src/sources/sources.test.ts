import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvesEvidenceLocator, sourceRevisionKey } from '../domain';
import { createTezRequestBudget, createTezSource,
  mapTezResult, TezQuerySchema,
  type TezQuery } from './index';

const at = '2026-12-14T20:00:00Z';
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
