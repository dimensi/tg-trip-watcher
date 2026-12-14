import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { Bot } from 'grammy';
import type { RawSourceMessage, SearchProfile } from '../domain';
import { createTravelHost } from '../runtime/host';
import { createStage1HostPorts } from '../runtime/parsing';
import { readProductionPricing } from '../runtime/productionPricing';
import { TravelStore } from '../storage';
import { initialReport, projectReport, reportText, type ReportFamily } from './projection';
import { openReportSchedule } from './schedule';

test('default host projections read priced source edits and dated partial itineraries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-host-'));
  const path = join(dir, 'runtime.sqlite');
  const postedAt = '2026-12-14T09:00:00.000Z';
  let now = Date.parse('2026-12-15T10:00:00Z');
  const ports = createStage1HostPorts();
  const bot = new Bot('offline-token');
  bot.api.config.use(async () => { throw new Error('Reports fixture attempted Bot API traffic'); });
  const host = createTravelHost(bot, {
    databasePath: path, config: { authorization: { ownerUserId: () => 101, configuredChatId: () => 101 },
      bindPrivateChat: () => assert.fail('Already bound'), channels: () => [],
      legacyFilters: () => ({ departureCities: [], arrivalCities: [] }) },
    parsing: ports.parsing, matching: { ...ports.matching, ...readProductionPricing(undefined) },
    itinerary: { ...ports.itinerary, verify: () => undefined },
    manual: { previewManualImport: async () => ({ fields: [], gaps: [] }) },
    session: { acquire: async () => null, async activate() {}, async release() {}, async shutdown() {}, settled: async () => true },
    operations: { socketPath: join(dir, 'ops.sock') }, source: { initialLookbackIds: 1 }, tickIntervalMs: 5, clock: () => now,
  });
  t.after(async () => {
    await host.stop();
    await ports.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.start();
  const profile: SearchProfile = { id: 'family', hard: {}, preferred: {},
    travelers: [{ id: 'adult', role: 'adult', age: { kind: 'dob', dateOfBirth: '1990-01-01' } }],
    rooms: [{ id: 'room', travelerIds: ['adult'] }], notifications: { timeZone: 'UTC', mode: { kind: 'off' } } };
  host.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null });
  function ingest(messageId: string, text: string, editedAt?: string) {
    const capture: RawSourceMessage = {
      revision: { post: { source: 'manual', peerId: '1', messageId },
        contentHash: createHash('sha256').update(text).digest('hex'), ...(editedAt ? { editedAt } : {}) },
      text, postedAt, observedAt: editedAt ?? postedAt, entities: [], links: [],
    };
    host.ingest.acceptMessage(capture);
  }
  async function until(check: () => boolean) {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      await pause(5);
    }
    assert.fail('Expected persisted report observations');
  }
  const listing = (price: number) => `Рейс: SVO — HKT; вылет 15.01.2027; ${price} USD за взрослого`;
  ingest('1', listing(300));
  await until(() => host.owner.listOffers({ profileId: 'family' }).offers.length === 1);
  ingest('1', listing(280), '2026-12-15T08:00:00.000Z');
  ingest('2', 'Тур: Египет; вылет 15.01.2027; 40000 ₽ за двоих');
  ingest('3', 'Отель: Пхукет; заезд 15.01.2027; выезд 20.01.2027; 121 EUR за номер');
  await until(() => host.owner.listOffers({ profileId: 'family' }).offers.length === 3);
  const store = new TravelStore(path, { clock: () => now });
  const history = openReportSchedule(path);
  try {
    const view = (family: ReportFamily) => projectReport(store, '101', { ...initialReport, family, profileId: 'family' }, now, history.readListingHistory);
    assert.ok(store.pageOwnerOfferDetails('101').offers.every(({ matches }) => matches.every(
      ({ score }) => score?.status === 'incomparable' && score.observationIds.length === 0)));
    const chart = view('history').sections.find(section => section.kind === 'chart');
    assert.deepEqual(chart?.series[0].values, [300, 280], reportText(view('history')));
    assert.match(reportText(view('calendar')), /Отдельные вылеты.*\n\n2027-01-15 · 280 USD · за взрослого/s);
    const options = reportText(view('comparison'));
    assert.match(options, /40000 RUB · за пару/);
    assert.match(options, /280 USD · за взрослого/);
    assert.match(options, /121 EUR · за номер/);
    assert.doesNotMatch(options, /Перелёт \+ жильё/);
    now += 1;
    ingest('1', 'Рейс: SVO — HKT; вылет 15.01.2027; 260 USD за взрослого; багаж включён', '2026-12-15T09:30:00.000Z');
    await until(() => host.owner.listOffers({ profileId: 'family' }).offers.some(({ offer }) =>
      offer.terms.quote?.original.kind === 'exact' && offer.terms.quote.original.amount.amount === '260'));
    assert.ok(!view('history').sections.some(section => section.kind === 'chart'));
  } finally {
    history.close();
    store.close();
  }
});
