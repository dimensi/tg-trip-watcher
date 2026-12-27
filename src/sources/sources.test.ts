import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { resolvesEvidenceLocator, sourceRevisionKey } from '../domain';
import { installTezAlerts, tezAlerts } from '../storage/tezAlerts';
import { createTezRequestBudget, createTezSource,
  mapTezResult, TezQuerySchema,
  type TezQuery } from './index';
import { tezQuote } from './tezQuote';

const at = '2026-12-14T20:00:00Z';
const query: TezQuery = {
  cityId: 521, countryId: 12695, accommodationId: 2, currency: 8390,
  after: '2027-01-01', before: '2027-01-20', nightsMin: 7, nightsMax: 15,
  priceMin: 0, priceMax: 500_000, hotelClassId: 2569, rAndBId: 2424,
};
const context = { cityId: 521, countryId: 12695, currency: 8390 as const,
  location: { cityId: 521, countryId: 12695, origin: 'Санкт-Петербург', originId: 'LED', country: 'Таиланд', destinationId: 'TH' },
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
  assert.equal(message.structuredFacts?.['stay.country'], 'Таиланд');
  assert.equal(message.structuredFacts?.['stay.area'], undefined, 'a hotel name is not district evidence');
  const enriched = mapTezResult(source, { ...context, hotelAreas: new Map([[390092, 'Ката']]) }).entries[0];
  assert.equal(enriched.message.structuredFacts?.['stay.area'], 'Ката');
  assert.equal(enriched.result.status, 'partial');
  if (enriched.result.status !== 'partial') throw new Error('Expected partial parse');
  assert.equal(enriched.result.candidates[0].terms.stayArea, 'Ката');
  assert.ok(enriched.result.candidates[0].evidence.stayArea?.locators.every(locator =>
    resolvesEvidenceLocator(locator, enriched.message)));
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
  // Regression: one tour keeps one stable id across country- and resort-scoped searches — a Phuket
  // stay historically mapped to HKT, the wide search maps the same stay to TH — and the new id
  // keeps the earlier scope ids as tourKeys so old alerts, prices and hides stay compatible.
  const phuket = row([[2, 0, 0]]);
  const adultsOnly = { ...context, party: { adults: 2, children: 0 } };
  phuket[5] = ['Пхукет', 'Пхукет', 14259, 694];
  const scopes = [
    mapTezResult(envelope([phuket]), { ...adultsOnly, bounds: query, location: { ...context.location, destinationId: 'TH' } }),
    mapTezResult(envelope([phuket]), { ...adultsOnly, bounds: { ...query, tourId: 14259 },
      location: { ...context.location, region: 'Пхукет', destinationId: 'HKT', tourId: 14259 } }),
  ];
  const [wideQuote, resortQuote] = scopes.map(mapped => {
    assert.equal(mapped.entries.length, 1);
    const [entry] = mapped.entries;
    if (entry.result.status !== 'partial') throw new Error('Expected partial parse');
    assert.equal(entry.message.structuredFacts?.['stay.region'], 'Пхукет');
    assert.equal(entry.message.structuredFacts?.['route.cityId'], 521);
    assert.equal(entry.message.structuredFacts?.['route.countryId'], 12695);
    assert.equal(entry.message.structuredFacts?.['tour.regionId'], 14259);
    const quote = tezQuote(entry.result.candidates[0], entry.message.structuredFacts ?? {}, at);
    assert.ok(quote);
    return quote;
  });
  const legacyKey = (destinationId: string, single = false) => createHash('sha256').update(JSON.stringify([
    'tez:390092', 'tez:14592', 'tez:2424', '2027-01-05', 8, 'LED', destinationId, 694, true, true, false,
    ...(single ? ['SGL'] : [])])).digest('hex');
  const legacyForms = ['TH', 'HKT', 'Таиланд'];
  assert.equal(wideQuote.tour, resortQuote.tour, 'one tour, one id under TH and HKT scopes');
  assert.deepEqual([...new Set(wideQuote.tourKeys)].sort(),
    [wideQuote.tour, ...legacyForms.map(scope => legacyKey(scope))].sort());
  for (const key of resortQuote.tourKeys ?? []) assert.ok(wideQuote.tourKeys?.includes(key));
  for (const scope of legacyForms) assert.notEqual(wideQuote.tour, legacyKey(scope), 'stable id is not a legacy scope id');
  const [wideEntry] = scopes[0].entries;
  if (wideEntry.result.status !== 'partial') throw new Error('Expected partial parse');
  const facts = wideEntry.message.structuredFacts ?? {};
  const wideCandidate = wideEntry.result.candidates[0];
  const party = (adults: number, children: number) => {
    const candidate = structuredClone(wideCandidate);
    candidate.terms.quote!.quotedParty = { adults, children };
    const quote = tezQuote(candidate, facts, at);
    assert.ok(quote);
    return quote;
  };
  const singleQuote = party(1, 0);
  assert.notEqual(singleQuote.tour, wideQuote.tour, 'SGL stays a separate id from DBL');
  assert.deepEqual([...new Set(singleQuote.tourKeys ?? [])].sort(),
    [singleQuote.tour, ...legacyForms.map(scope => legacyKey(scope, true))].sort());
  assert.ok(!singleQuote.tourKeys?.some(key => wideQuote.tourKeys?.includes(key)), 'SGL and DBL share no id');
  // Verified party sizes keep their own stable ids: a 2+2 or 1+2 family price is neither 2+0 nor 1+0.
  const dblQuote = wideQuote;
  assert.ok(!dblQuote.tourKeys?.some(key => party(2, 2).tourKeys?.includes(key)));
  assert.ok(!singleQuote.tourKeys?.some(key => party(1, 2).tourKeys?.includes(key)));
  // SQLite regression: once a fresh alert is submitted or the tour hidden under the stable id, a
  // stale cached quote persisted before it — only the legacy TH-form key, no tourKeys — is
  // hydrated from stored quotes of the same party, so hides and price history still suppress the
  // repeat in either direction; other compositions never hydrate the 2+0 cache entry.
  const db = new Database(':memory:');
  try {
    installTezAlerts(db);
    db.exec('CREATE TABLE rate_limits (scope TEXT PRIMARY KEY, deadline INTEGER NOT NULL)');
    const store = tezAlerts(db);
    const owner = '101';
    const now = Date.parse(at);
    const submitted = store.prepare(owner, 'scope', 'query', dblQuote, now, now);
    assert.ok(submitted, 'the first 2+0 alert is capped by nothing');
    assert.equal(store.submit(owner, submitted, now), true);
    const familyQuote = party(2, 1);
    const familyAlert = store.prepare(owner, 'family-scope', 'family-query', familyQuote, now, now);
    assert.ok(familyAlert, 'a verified 2+1 price is not capped by the 2+0 alert of the same tour');
    assert.equal(store.submit(owner, familyAlert, now), true);
    const legacy = { ...dblQuote, tour: legacyKey('TH'), tourKeys: undefined, children: undefined };
    const historic = store.prepare('other', 'scope', 'query', legacy, now, now)!;
    assert.equal(store.submit('other', historic, now), true);
    store.action('other', historic.token, 'tour');
    assert.equal(store.ignores('other')(resortQuote), true, 'a previous TH hide covers fresh HKT');
    assert.equal(store.ignores('other')(familyQuote), false);
    assert.equal(store.prepare('other', 'scope', 'resort', resortQuote, now, now), undefined);
    store.saveQuotes('legacy-scope', 'legacy-query', now, [legacy]);
    const [cached] = store.readQuotes('legacy-scope', 'legacy-query', now)!;
    assert.deepEqual(cached.tourKeys, dblQuote.tourKeys, 'the stale legacy quote re-attaches the stored aliases');
    assert.ok(!cached.tourKeys!.includes(familyQuote.tour), 'a 2+1 alert never hydrates the 2+0 cache entry');
    assert.equal(store.ignores(owner)(cached), false);
    db.prepare('INSERT INTO tez_ignores VALUES (?,?,?,?)').run(owner, 'tour', dblQuote.tour, submitted.token);
    assert.equal(store.ignores(owner)(cached), true, 'a stable-id hide suppresses the legacy cached quote');
    db.prepare('DELETE FROM tez_ignores WHERE owner=? AND kind=? AND target=?').run(owner, 'tour', dblQuote.tour);
    db.prepare('INSERT INTO tez_ignores VALUES (?,?,?,?)').run(owner, 'tour', familyQuote.tour, familyAlert.token);
    assert.equal(store.ignores(owner)(cached), false, 'a hidden 2+1 cannot hide the 2+0 quote');
    assert.equal(store.prepare(owner, 'legacy-scope', 'legacy-query', cached, now, now), undefined,
      'the submitted 2+0 price caps the stale repeat');
    const cheaper = { ...cached, price: { ...cached.price, amount: '100000.00' } };
    const repeat = store.prepare(owner, 'legacy-scope', 'legacy-query', cheaper, now, now);
    assert.ok(repeat, 'a real price drop still alerts');
    assert.equal(store.prepare(owner, 'legacy-scope', 'legacy-query', cheaper, now, now)?.token, repeat.token);
    assert.equal(store.prepare(owner, 'legacy-scope', 'legacy-query',
      { ...cheaper, tour: dblQuote.tour, tourKeys: dblQuote.tourKeys }, now, now)?.token, repeat.token,
      'pending idempotency spans the legacy and stable forms');
  } finally {
    db.close();
  }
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
        success: true, cities: [{ cityId: 521, name: 'Санкт-Петербург' }], countries: [{ countryId: 12695, name: 'Таиланд' }],
        currencies: [{ currencyId: 8390, code: 'RUR' }], hotelClasses: [{ classId: 2569 }], rAndBs: [{ rAndBId: 2424 }],
      });
      if (target.pathname.endsWith('/byCountry')) return Response.json({ success: true, tours: [
        { name: 'Шарджа', tourId: [123], fromCityId: [521, 345] }, { name: 'Аджман', tourId: [124], fromCityId: [345] },
      ] });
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
  assert.deepEqual(await tease.byCountry({ cityId: 521, countryId: 500 }), [{ name: 'Шарджа', tourId: 123 }]);
  await assert.rejects(tease.search({ ...query, tourId: 123 }), /Invalid TEZ route/);
  assert.equal(admits, 5);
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
