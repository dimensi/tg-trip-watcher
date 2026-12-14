import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OfferCandidate, SearchProfile } from '../domain';
import { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import { families, initialReport, projectReport, reportText, type ReportFamily } from './projection';

const day = 86_400_000;
const family: SearchProfile = {
  id: 'family', hard: { totalBudget: { amount: '4000', currency: 'EUR' } }, preferred: {},
  travelers: [
    { id: 'a', role: 'adult', age: { kind: 'dob', dateOfBirth: '1991-05-03' } },
    { id: 'b', role: 'adult', age: { kind: 'dob', dateOfBirth: '1993-07-06' } },
    { id: 'c', role: 'child', age: { kind: 'dob', dateOfBirth: '2018-02-14' } },
  ],
  rooms: [{ id: 'family-room', travelerIds: ['a', 'b', 'c'] }],
  notifications: { mode: { kind: 'off' }, timeZone: 'Europe/Moscow' }, showPotentialOffers: true,
};

async function fixture(t: TestContext, includePerPerson = false, extraOptions = false, explicitChildTerms = false) {
  const folder = mkdtempSync(join(tmpdir(), 'report-fixture-'));
  let time = now;
  const runtime = openSQLiteTravelRuntime(join(folder, 'fixture.sqlite'), {
    clock: () => time, verifyCanonicalIdentity: () => true,
    verifyTransportPermalink: (message, link) => message.links.includes(link),
    delivery: { async send() { throw new Error('Fixture has notifications disabled'); } },
    parser: { version: 'fixture-1', async parse(message) {
      const peer = message.revision.post.peerId;
      const amount = peer === '5' ? '715' : peer === '6' ? '630' : peer === '7' ? '500' : peer === '3' ? '550' : peer === '2' ? '930' : message.revision.editedAt ? '2345.00' : '2780.00';
      const result = parsed(message, amount);
      const c = result.candidates[0];
      const observed = c.evidence.tripType!;
      c.quoteEvidence!.original = { state: 'observed', locators: [{ kind: 'text', field: 'text', revision: message.revision,
        span: { start: 11, end: 11 + amount.length } }] };
      const changes: Partial<OfferCandidate['terms']> = {
        destinationId: 'phuket', destinationAirport: 'HKT', flightStops: 0, transferIncluded: true, tripType: peer === '2' ? 'flight' : peer === '3' ? 'hotel' : 'package',
        propertyId: 'Большой семейный курорт с видом на побережье и длинным названием', nights: 4,
      };
      if (peer !== '3') Object.assign(changes, {
        originAirport: peer === '4' ? 'VKO' : 'SVO', departureDate: '2026-11-01', returnDate: '2026-11-05', checkedBags: peer === '7' ? 0 : 2,
      });
      for (const key of Object.keys(changes) as (keyof OfferCandidate['evidence'])[]) c.evidence[key] = observed;
      Object.assign(c.terms, changes);
      c.terms.quote!.basis = peer === '5' || peer === '6'
        ? { kind: 'person' } : { kind: 'specified-party', adults: 2, children: 1 };
      c.terms.quote!.eligibility = { kind: 'unrestricted' };
      if (peer !== '3') c.terms.quote!.flightDirection = 'round-trip';
      return { status: 'result', result };
    } },
    intelligence: { evaluate(input) {
      const contribution = input.offer.contributions[0];
      const quote = contribution.candidate.terms.quote!;
      assert.equal(quote.original.kind, 'exact');
      if (contribution.ref.revision.post.peerId === '6') return {
        match: { matchId: input.profileId, profileId: input.profileId, versionId: input.offer.versionId,
          status: 'needs-evidence', reasons: [{ constraint: 'familySuitability', priority: 'hard', outcome: 'unknown',
            explanation: 'Тариф на состав не указан' }], estimate: { status: 'unknown', explanation: 'Нет суммы на состав' },
          indicative: { quote, validUntil: iso(now + 7 * day), postUrl: 'https://t.me/c/1234/6', childPriceUnresolved: true, ...(explicitChildTerms ? { sourceChildPriceUnresolved: true as const } : {}) } },
        drop: { status: 'incomparable' }, score: { status: 'incomparable', observationIds: [], explanation: 'Нет истории' },
      };
      const reference = input.history?.reference;
      const ids = [...new Set([reference?.id, ...input.previous.map(({ id }) => id)]
        .filter((id): id is string => id !== undefined))];
      return {
        match: { matchId: input.profileId, profileId: input.profileId, versionId: input.offer.versionId,
          status: 'eligible', reasons: [], estimate: quote.basis.kind === 'person'
            ? { status: 'unknown', explanation: 'Тариф на состав не указан' }
            : { status: 'confirmed', total: quote.original.amount,
            allocations: [{ id: 'family', adults: 2, children: 1, rooms: 1 }],
            components: [{ allocationId: 'family', quoteIndex: 0, quantity: 1, applicability: 'verified', currency: 'EUR' }],
            inputs: [contribution], explanation: 'Семейная цена указана в объявлении' } },
        drop: { status: 'incomparable' },
        score: ids.length > 1 ? { status: 'scored', observationIds: ids, score: 78, fx: [], explanation: 'Сравнимые наблюдения' }
          : { status: 'sparse', observationIds: ids, explanation: 'Мало наблюдений' },
      };
    } },
  });
  runtime.pipeline.start();
  t.after(async () => {
    await runtime.pipeline.stop();
    runtime.storage.close();
    rmSync(folder, { recursive: true, force: true });
  });
  runtime.pipeline.changeProfile('101', { kind: 'upsert', profile: family, expectedRevision: null });
  async function flush() {
    for (let i = 0; i < 30; i++) { await runtime.pipeline.tick(); time++; }
  }
  for (const peer of ['1', '2', '3', '4']) {
    const message = raw(peer);
    const amount = peer === '3' ? '550' : peer === '2' ? '930' : '2780.00';
    runtime.pipeline.acceptMessage({ ...message, text: `Room only. ${amount} EUR` });
  }
  if (includePerPerson) runtime.pipeline.acceptMessage({ ...raw('5'), text: 'Room only. 715 EUR' });
  if (extraOptions) {
    const text = 'Room only. 630 EUR' + (explicitChildTerms ? '; цену для ребёнка уточняйте' : '');
    runtime.pipeline.acceptMessage({ ...raw('6'), text });
    runtime.pipeline.acceptMessage({ ...raw('7'), text: 'Room only. 500 EUR' });
  }
  await flush();
  const editedAt = iso(now + day);
  time = now + day;
  runtime.pipeline.acceptMessage({ ...raw('1', editedAt), text: 'Room only. 2345.00 EUR' });
  await flush();
  return { store: runtime.storage, time };
}

test('all report views use the same current owner-scoped SQLite records', async t => {
  const { store, time } = await fixture(t);
  const selection = { ...initialReport, profileId: 'family' };
  const views = Object.fromEntries((Object.keys(families) as ReportFamily[]).map(family => [
    family, projectReport(store, '101', { ...selection, family }, time),
  ]));
  assert.ok(views.history.sections.some(section => section.kind === 'chart' && section.series[0].values.includes(2780)
    && section.series[0].values.includes(2345)));
  assert.ok(views.calendar.sections.some(section => section.kind === 'calendar' && section.days[0].label === '2026-11-01'));
  assert.match(reportText(views.airports), /VKO/);
  const comparison = reportText(views.comparison);
  assert.match(comparison, /Перелёт · 930 EUR/);
  assert.match(comparison, /Жильё · 550 EUR/);
  assert.match(comparison, /Перелёт \+ жильё · 1480 EUR/);
  assert.match(reportText(views.budget), /4000 EUR/);
  assert.match(reportText(views.deals), /2345.00 EUR/);
  assert.match(reportText(views.daily), /Наблюдения за 1 сут./);
  assert.match(reportText(views.weekly), /Наблюдения за 7 сут./);
  const empty = projectReport(store, '102', { ...selection, family: 'deals', profileId: undefined }, time);
  assert.match(reportText(empty), /нет действующих предложений/i);
  assert.doesNotMatch(reportText(empty), /EUR|phuket/i);
  const flight = projectReport(store, '101', { ...selection, family: 'deals', filter: 'flight' }, time);
  assert.match(reportText(flight), /930 EUR/);
  assert.doesNotMatch(reportText(flight), /2345.00 EUR/);

  if (process.env.REPORT_SAMPLE_DIR) {
    const folder = process.env.REPORT_SAMPLE_DIR;
    const { renderReport } = await import('./render');
    mkdirSync(folder, { recursive: true });
    for (const [name, view] of Object.entries({ ...views, 'no-data': empty })) {
      const png = await renderReport(view, { ownerId: 'synthetic-fixture', filter: name, freshness: view.freshness });
      writeFileSync(join(folder, `${name}.png`), png);
    }
  }
});


test('an attributed per-person quote remains an original unit price for a profile with a child', async t => {
  const { store, time } = await fixture(t, true);
  const selection = { ...initialReport, profileId: 'family' };
  const deals = reportText(projectReport(store, '101', { ...selection, family: 'deals' }, time));
  const budget = reportText(projectReport(store, '101', { ...selection, family: 'budget' }, time));
  assert.match(deals, /715 EUR · с человека/);
  assert.doesNotMatch(deals, /715 EUR · (?:за взрослого|за ребёнка|на профиль)|2145 EUR/);
  assert.doesNotMatch(budget, /2145 EUR|715 EUR · (?:итог|расчёт)/);
});


test('summary separates potential matches and calendar keeps different baggage quotes', async t => {
  const { store, time } = await fixture(t, false, true);
  const selection = { ...initialReport, profileId: 'family' };
  const weekly = reportText(projectReport(store, '101', { ...selection, family: 'weekly' }, time));
  assert.match(weekly, /Пакет · 3/);
  assert.match(weekly, /Ориентиры · 1/);
  const deals = reportText(projectReport(store, '101', { ...selection, family: 'deals' }, time));
  assert.match(deals, /Ориентир.*630 EUR · с человека.*сумма на состав не подтверждена/);
  assert.doesNotMatch(deals, /цену для ребёнка/);
  const calendar = reportText(projectReport(store, '101', { ...selection, family: 'calendar' }, time));
  assert.match(calendar, /2345.00 EUR/);
  assert.match(calendar, /500 EUR/);
  assert.match(calendar, /багаж 0/);
  assert.match(calendar, /багаж 2/);
});


test('source-requested child clarification may appear on an indicative card', async t => {
  const { store, time } = await fixture(t, false, true, true);
  const view = projectReport(store, '101', { ...initialReport, family: 'deals', profileId: 'family' }, time);
  assert.match(reportText(view), /Источник: цену для ребёнка уточняйте/);
});
