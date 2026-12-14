import assert from 'node:assert/strict';
import { get } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Bot } from 'grammy';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import type { AttributedCandidate, FxProvenance, OfferMatch, RawSourceMessage, SearchProfile } from '../domain';
import { createSQLiteBotPorts, offerCardInput } from './botPorts';
import { projectOfferCard } from '../notifier/presentation';
import { tezDiagnosticCode } from '../domain/profile';
import { auditQuotes } from '../ops/quoteAudit';
import { createStage1HostPorts } from './parsing';
import { familyCandidateDigest, readProductionPricing } from './productionPricing';
import { readProductionSources } from './productionSources';
import { parsed, raw } from '../services/travelTestFixtures';
import { TravelStore } from '../storage';
import { mapTezResult } from '../sources';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { createBotRuntimeAttachment } from './bot';
import { normalizeTelegramMessage } from '../telegram/sourceMessage';
import { hasStoredBudgetMatch } from './matchingStoredBudget';
import { matchingRate } from './matching';
import type { MatchingDependencies } from './matching';
import { createTravelHostWithSources, type TravelSourcesOptions } from './sources';

const actor = { ownerUserId: 101, chatId: 101 };
const filters = { currency: 8390, priceMin: 0, priceMax: 500_000, hotelClassId: 2569, rAndBId: 2424 } as const;
const profile: SearchProfile = {
  id: 'adult', hard: { originIds: ['LED'], destinationIds: ['TH'], nights: { min: 7, max: 15 },
    departureDates: { from: '2027-01-01', to: '2027-01-30' } },
  preferred: {}, travelers: [{ id: 'a', role: 'adult', age: { kind: 'dob', dateOfBirth: '1992-04-02' } }],
  rooms: [{ id: 'r', travelerIds: ['a'] }], notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
};
const childProfile: SearchProfile = {
  ...profile, id: 'family', travelers: [...profile.travelers,
    { id: 'c', role: 'child', age: { kind: 'dob', dateOfBirth: '2020-04-02' } }],
  rooms: [{ id: 'r', travelerIds: ['a', 'c'] }],
};

const payload = {
  success: true, departureCityId: 521, arrivalCountryId: 12695, info: [['Еще результаты', true]],
  data: [['05.01.2027', [], 'Вт', 8, '13.01', ['Region', 'Region', 1, 2], ['', 'Hotel', '', 390092],
    ['BB', 'Breakfast', 2424], [14592], [[1, 0, 0]],
    { currency: 'RUB', currencyId: 8390, total: '123456.50', priceTypes: [true, true, true, false] },
    [], 'Есть', [], { externalFlights: { value: false } }, 1], []],
};

function fixture(t: TestContext, pricingFor?: MatchingDependencies['pricingFor'],
  parseFixture: ((message: RawSourceMessage) => ReturnType<typeof parsed> | Promise<ReturnType<typeof parsed>>)
    & { version?: string } = parsed,
  matching: Partial<MatchingDependencies> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'sources-'));
  const path = join(directory, 'travel.db');
  const socketPath = join(directory, 'ops.sock');
  let now = Date.parse('2026-12-14T21:30:00Z');
  let owner: number | null = actor.ownerUserId;
  let configuredChat: number | null = actor.chatId;
  let parses = 0;
  let sends = 0;
  const notifications: string[] = [];
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    await Promise.all(cleanup.map(stop => stop()));
    rmSync(directory, { recursive: true, force: true });
  });
  function open(sources?: TravelSourcesOptions, shutdownSession: () => Promise<void> = async () => {}, pricing = matching) {
    const bot = new Bot('123:offline');
    bot.api.config.use(async (_previous, method, request) => {
      assert.equal(method, 'sendMessage');
      assert.ok('text' in request && typeof request.text === 'string');
      notifications.push(request.text);
      return { ok: true, result: { message_id: ++sends, chat: { id: actor.chatId } } } as never;
    });
    const host = createTravelHostWithSources(bot, {
      databasePath: path, config: {
        authorization: { ownerUserId: () => owner, configuredChatId: () => configuredChat },
        bindPrivateChat() {}, channels: () => [], legacyFilters: () => ({ departureCities: [], arrivalCities: [] }),
      },
      parsing: { parser: { version: parseFixture.version ?? 'fixture-1', async parse(message) {
        parses++;
        return { status: 'result', result: await parseFixture(message) };
      } } },
      matching: { geo: { resolve: () => undefined, contains: () => undefined }, pricingFor, ...pricing },
      itinerary: { airport: () => undefined, verify: () => undefined },
      session: { acquire: async () => null, async activate() {}, async release() {}, shutdown: shutdownSession,
        settled: async () => true },
      source: { initialLookbackIds: 1 }, tickIntervalMs: 5, stopTimeoutMs: 500,
      operations: { socketPath, required: ['queue'] }, clock: () => now, sources,
    });
    cleanup.push(host.stop);
    return host;
  }
  function scalar(sql: string): unknown {
    const db = new Database(path, { readonly: true });
    try { return db.prepare(sql).pluck().get(); } finally { db.close(); }
  }
  async function until(check: () => boolean, label = 'Expected persisted source outcome') {
    const deadline = Date.now() + 3_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, label);
      await delay(5);
    }
  }
  return { open, path, socketPath, scalar, until, notifications, clock: () => now, parses: () => parses, sends: () => sends, revoke: () => { owner = null; },
    setChat: (chatId: number | null) => { configuredChat = chatId; },
    setTime: (time: string) => { now = Date.parse(time); } };
}

test('stop joins an aborted initial CBR request and lets the in-flight source startup settle cleanly', async t => {
  const f = fixture(t);
  let requestStarted!: () => void;
  let requestAborted!: () => void;
  let releaseRequest!: () => void;
  const started = new Promise<void>(resolve => { requestStarted = resolve; });
  const aborted = new Promise<void>(resolve => { requestAborted = resolve; });
  const release = new Promise<void>(resolve => { releaseRequest = resolve; });
  let searches = 0;
  const host = f.open({
    cbr: { attempts: 1, currencies: ['EUR'], async fetch(_input, init) {
      const signal = init?.signal;
      assert.ok(signal);
      signal.addEventListener('abort', requestAborted, { once: true });
      requestStarted();
      await release;
      signal.throwIfAborted();
      throw new Error('Expected an aborted request');
    } },
    tez: { enabled: true, filters, async fetch() { searches++; return Response.json(payload); } },
  });
  const startup = host.start();
  // Bootstrap attaches its awaiting handler before a signal can interrupt startup.
  const joinedStartup = assert.doesNotReject(startup);
  await started;
  assert.equal((await host.sources.runNow()).status, 'unavailable');
  const shutdown = host.stop();
  await aborted;
  let closed = false;
  void shutdown.then(() => { closed = true; });
  await delay(5);
  assert.equal(closed, false);
  assert.equal(existsSync(f.path), false);
  assert.equal(existsSync(f.socketPath), false);
  assert.equal(host.health().polling, 'idle');
  assert.equal(searches, 0);
  releaseRequest();
  await joinedStartup;
  assert.equal(await shutdown, 'stopped');
  assert.equal((await host.sources.runNow()).status, 'stopped');
  await assert.rejects(host.start(), /Travel sources are stopping/);
});

test('CBR prefetch precedes host readiness and the first TEZ cycle runs only after readiness', async t => {
  const f = fixture(t);
  const seed = new TravelStore(f.path);
  try {
    assert.ok(seed.saveProfile('101', null, { kind: 'native', profile }));
  } finally {
    seed.close();
  }
  let releasePrefetch!: () => void;
  let beginPrefetch!: () => void;
  const release = new Promise<void>(resolve => { releasePrefetch = resolve; });
  const began = new Promise<void>(resolve => { beginPrefetch = resolve; });
  let searches = 0;
  const host = f.open({
    cbr: { currencies: ['EUR'], async fetch() {
      beginPrefetch();
      await release;
      return cbrXml('14.12.2026', '90');
    } },
    tez: { enabled: true, filters, async fetch() {
      assert.equal(host.health().state, 'running');
      assert.equal(existsSync(f.socketPath), true);
      searches++;
      return Response.json(payload);
    } },
  });
  const startup = host.start();
  await began;
  assert.equal(host.health().state, 'idle');
  assert.equal((await host.sources.runNow()).status, 'unavailable');
  assert.equal(existsSync(f.socketPath), false);
  assert.equal(searches, 0);
  releasePrefetch();
  await startup;
  assert.equal((await host.sources.runNow()).outcomes['search-returned'], 1);
  assert.equal(searches, 1);
  assert.equal(await host.stop(), 'stopped');
  assert.equal(existsSync(f.socketPath), false);
  assert.equal((await host.sources.runNow()).status, 'stopped');
});

test('source composition preserves a real C startup error and a reported cleanup failure', async t => {
  const broken = fixture(t);
  mkdirSync(broken.path);
  const invalid = broken.open();
  await assert.rejects(invalid.start(), /Travel database startup failed/);
  assert.equal(await invalid.stop(), 'stopped');

  const normal = fixture(t);
  const unclean = normal.open(undefined, async () => { throw new Error('Session cleanup failed'); });
  await unclean.start();
  assert.equal(await unclean.stop(), 'cleanup-failed');
});

test('TEZ opt-in persists structured rows, fences other source/version pairs and recovers after a failed cycle and restart', async t => {
  const f = fixture(t);
  let calls = 0;
  let fail = true;
  const tez = { enabled: true as const, filters, attempts: 1, fetch: async (input: string | URL | Request) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://search.tez-tour.com/tariffsearch/getResult');
    assert.equal(url.searchParams.get('accommodationId'), '1');
    assert.equal(url.searchParams.get('before'), '20.01.2027');
    assert.doesNotMatch(url.search, /1992|2020|birthday|birth|dob/i);
    return fail ? new Response('', { status: 503 }) : Response.json(payload);
  } };
  const disabled = f.open({ tez: { enabled: false } });
  await disabled.start();
  disabled.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null });
  disabled.owner.changeProfile({ kind: 'upsert', profile: childProfile, expectedRevision: null });
  const entry = mapTezResult(payload, { ...filters, cityId: 521, countryId: 12695,
    observedAt: '2026-12-14T21:30:00.000Z', party: { adults: 1, children: 0 } }).entries[0];
  const version = 'structured:tez-tour-v2';
  assert.throws(() => disabled.ingest.acceptStructured(entry.message, { ...entry.result, parserVersion: version }),
    /Structured admission rejected/);
  assert.equal((await disabled.sources.runNow()).status, 'disabled');
  assert.equal(calls, 0);
  await disabled.stop();

  const enabled = f.open({ tez });
  await enabled.start();
  assert.equal((await enabled.sources.runNow()).outcomes['search-failed'], 1);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
  assert.throws(() => enabled.ingest.acceptStructured(entry.message, { ...entry.result, parserVersion: version + '-other' }),
    /Structured admission rejected/);
  const wrong = { ...entry.message.revision, post: { ...entry.message.revision.post, source: 'other' } };
  assert.throws(() => enabled.ingest.acceptStructured({ ...entry.message, revision: wrong },
    { revision: wrong, status: 'success', candidates: [], parserVersion: version }), /Structured admission rejected/);

  fail = false;
  const report = await enabled.sources.runNow();
  assert.equal(report.coverage, 'bounded');
  for (const code of ['profile-window-or-route-partial', 'family-consent-required', 'invalid-row', 'more-results',
    'availability-unconfirmed', 'row-admitted-or-already-present', 'candidate-missing-departure-date']) {
    assert.equal(report.outcomes[code], 1, code);
  }
  assert.equal(f.scalar('SELECT parser FROM parse_results'), version);
  assert.equal(f.scalar("SELECT count(*) FROM jobs WHERE kind='parse'"), 0);
  f.setTime('2026-12-15T21:45:00Z');
  await enabled.sources.runNow();
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 1);
  await enabled.stop();

  const restarted = f.open({ tez });
  await restarted.start();
  await restarted.sources.runNow();
  await f.until(() => f.scalar('SELECT invalid_candidates FROM projection_results') === 1);
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 0);
  assert.equal(f.scalar('SELECT count(*) FROM parse_results'), 1);
  assert.equal(f.parses(), 0);
});

test('stopping aborts an active scheduled TEZ request before admission and closes the host', async t => {
  const f = fixture(t);
  const setup = f.open();
  await setup.start();
  setup.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null });
  await setup.stop();
  let markRequested!: (signal: AbortSignal) => void;
  const requested = new Promise<AbortSignal>(resolve => { markRequested = resolve; });
  const host = f.open({ tez: { enabled: true, filters, attempts: 1, async fetch(_input, init) {
    const signal = init?.signal;
    assert.ok(signal);
    markRequested(signal);
    await delay(60_000, undefined, { signal });
    return Response.json(payload);
  } } });
  await host.start();
  const signal = await requested;
  const pending = host.sources.runNow();
  assert.equal(await host.stop(), 'stopped');
  assert.equal(signal.aborted, true);
  assert.equal((await pending).status, 'stopped');
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
});

test('the per-cycle search cap rotates between distinct profile queries', async t => {
  const f = fixture(t);
  const setup = f.open();
  await setup.start();
  setup.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null });
  setup.owner.changeProfile({ kind: 'upsert', expectedRevision: null,
    profile: { ...profile, id: 'turkey', hard: { ...profile.hard, destinationIds: ['TR'] } } });
  await setup.stop();
  const searched: string[] = [];
  const host = f.open({ tez: { enabled: true, filters, maxSearches: 1, async fetch(input) {
    searched.push(new URL(String(input)).searchParams.get('countryId')!);
    return Response.json({ success: true, data: [] });
  } } });
  await host.start();
  assert.equal((await host.sources.runNow()).outcomes['search-cycle-limit'], 1);
  assert.equal(searched.length, 1);
  await host.sources.runNow();
  assert.deepEqual(searched.sort(), ['1104', '12695']);
});

test('all 80 eligible searches are visited in order and repeat across bounded sweeps', async t => {
  const f = fixture(t);
  const setup = f.open();
  await setup.start();
  const expected: string[] = [];
  for (let i = 0; i < 80; i++) {
    const day = new Date(Date.UTC(2027, 0, i + 1)).toISOString().slice(0, 10);
    expected.push(day.split('-').reverse().join('.'));
    setup.owner.changeProfile({ kind: 'upsert', expectedRevision: null,
      profile: { ...profile, id: 'query-' + String(i).padStart(2, '0'),
        hard: { ...profile.hard, departureDates: { from: day, to: day } } } });
  }
  await setup.stop();
  let elapsed = 60_001;
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => actualNow() + elapsed);
  const searched: string[] = [];
  const host = f.open({ tez: { enabled: true, filters, maxSearches: 10, async fetch(input) {
    searched.push(new URL(String(input)).searchParams.get('after')!);
    return Response.json({ success: true, data: [] });
  } } });
  await host.start();
  for (let cycle = 0; cycle < 16; cycle++) {
    await host.sources.runNow();
    assert.equal(searched.length, (cycle + 1) * 10);
    elapsed += 60_001;
  }
  assert.deepEqual(searched, [...expected, ...expected]);
  await host.stop();
});

test('manual previews are read-only, explicit imports deduplicate and Telegram lookup is scoped before dispatch', async t => {
  const f = fixture(t);
  let approvals = 0;
  let rpcCalls = 0;
  let permission = true;
  let revokeOnRead = false;
  let revokeAfterResolution = false;
  const peer = new Api.InputPeerChannel({ channelId: returnBigInt(17), accessHash: returnBigInt(42) });
  const client = { floodSleepThreshold: 0, async invoke(request: unknown) {
    rpcCalls++;
    assert.ok(request instanceof Api.channels.GetMessages);
    assert.equal(String(request.channel instanceof Api.InputChannel && request.channel.channelId), '17');
    assert.deepEqual(request.id.map(id => id instanceof Api.InputMessageID && id.id), [5]);
    if (revokeOnRead) permission = false;
    return { messages: [new Api.Message({ id: 5, peerId: new Api.PeerChannel({ channelId: peer.channelId }),
      date: 1, message: 'Тур в Турцию. Цена 50000 ₽' })] };
  } } as unknown as TelegramSourceClient;
  const host = f.open({ approvedTelegram(target) {
    approvals++;
    if (target.kind !== 'peer' || target.value !== '-10017') return undefined;
    let checks = 0;
    return { client, peer, authorized() {
      if (++checks === 3 && revokeAfterResolution) queueMicrotask(() => { permission = false; });
      return permission;
    } };
  } });
  await host.start();
  const { manual } = host.sources;
  const link = { kind: 'link', value: 'https://telegram.me/c/17/5' } as const;
  assert.equal((await manual.preview({ ...actor, chatId: 102 }, link)).status, 'unauthorized');
  assert.equal((await manual.import({ ...actor, ownerUserId: 102 }, link)).status, 'unauthorized');
  assert.equal(approvals, 0);
  assert.equal((await manual.preview(actor, { kind: 'link', value: 'https://example.invalid/post/5' })).status, 'reference-only');
  assert.equal((await manual.import(actor, { ...link, value: 'https://t.me/c/18/5' })).status, 'reference-only');
  assert.equal((await manual.import(actor, { ...link, value: 'https://t.me/c/17/5?comment=9' })).status, 'invalid-input');
  assert.equal(rpcCalls, 0);
  assert.equal((await manual.preview(actor, link)).status, 'ready');
  revokeAfterResolution = true;
  assert.deepEqual(await manual.preview(actor, link), {
    status: 'reference-only', fields: [], gaps: ['Доступный текст объявления'],
  });
  permission = true;
  assert.deepEqual(await manual.import(actor, link), { status: 'reference-only' });
  revokeAfterResolution = false;
  permission = true;
  const paste = { kind: 'text', value: 'Цена 50000 ₽ и отдых в Турции' } as const;
  assert.equal((await manual.preview(actor, paste)).status, 'ready');
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
  revokeOnRead = true;
  assert.equal((await manual.import(actor, link)).status, 'reference-only');
  revokeOnRead = false;
  permission = true;
  const imported = await manual.import(actor, link);
  assert.equal(imported.status, 'admitted');
  assert.deepEqual('revision' in imported && imported.revision?.post,
    { source: 'telegram.mtproto', peerId: '-10017', messageId: '5' });
  await manual.import(actor, paste);
  await manual.import(actor, paste);
  await f.until(() => f.scalar('SELECT count(*) FROM parse_results') === 2);
  assert.equal(f.parses(), 2);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 2);
  f.revoke();
  assert.equal((await manual.import(actor, link)).status, 'unauthorized');
});

test('CBR preserves nominal and effective evidence, uses UTC matching dates and rejects stale rollover', async t => {
  const f = fixture(t);
  const dates: string[] = [];
  const host = f.open({ cbr: { currencies: ['USD'], fetch: async input => {
    dates.push(new URL(String(input)).searchParams.get('date_req')!);
    return new Response('<ValCurs Date="14.12.2026"><Valute><CharCode>USD</CharCode>' +
      '<Nominal>10</Nominal><Value>900,50</Value></Valute></ValCurs>');
  } } });
  await host.start();
  assert.deepEqual(dates, ['14/12/2026']);
  const rate = host.sources.rateFor;
  assert.equal(matchingRate(rate, 'USD', 'RUB', '2026-12-14T21:29:59Z'), undefined);
  assert.deepEqual(matchingRate(rate, 'USD', 'RUB', '2026-12-14T21:30:00Z'), {
    baseCurrency: 'USD', quoteCurrency: 'RUB', source: 'cbr-xml-daily',
    nominal: 10, rate: '900.50', effectiveDate: '2026-12-14', observedAt: '2026-12-14T21:30:00.000Z',
  });
  assert.equal(matchingRate(rate, 'USD', 'EUR', '2026-12-14T21:30:00Z'), undefined);
  f.setTime('2026-12-15T00:00:00Z');
  assert.equal(matchingRate(rate, 'USD', 'RUB', '2026-12-15T00:00:00Z'), undefined);
  assert.equal((await host.sources.runNow()).outcomes['cbr-stale-rate'], 1);
  assert.equal(matchingRate(rate, 'USD', 'RUB', '2026-12-15T00:00:01Z'), undefined);
});

const cbrXml = (date: string, rate: string) => new Response(
  '<ValCurs Date="' + date + '"><Valute><CharCode>EUR</CharCode>' +
  '<Nominal>1</Nominal><Value>' + rate + '</Value></Valute></ValCurs>');

test('CBR refetches the same UTC day when Moscow overlap returns stale XML', async t => {
  const f = fixture(t);
  const dates: string[] = [];
  const host = f.open({ cbr: { currencies: ['EUR'], async fetch(input) {
    dates.push(new URL(String(input)).searchParams.get('date_req')!);
    return cbrXml(dates.length === 1 ? '13.12.2026' : '14.12.2026', '90,00');
  } } });
  await host.start();
  assert.equal(host.sources.diagnostics()?.outcomes['cbr-stale-rate'], 1);
  assert.equal((await host.sources.runNow()).outcomes['cbr-ok'], 1);
  assert.deepEqual(dates, ['14/12/2026', '14/12/2026']);
  await host.sources.runNow();
  assert.equal(dates.length, 2);
});

const budgetQuery = "SELECT json_extract(match,'$.status') FROM matches WHERE profile='budget'";

function budgetFixture(t: TestContext) {
  return fixture(t, ({ profile, offer }) => {
    if (profile.kind !== 'native') return undefined;
    const { terms, contributions } = offer;
    return {
      inputs: [contributions[0]], currency: 'RUB',
      trip: { tripType: 'hotel', lodging: { checkInDate: terms.checkInDate!, checkOutDate: terms.checkOutDate! },
        destinationId: terms.destinationId, boardAndExtrasId: terms.boardAndExtrasId },
      jointAvailabilityEvidenceId: 'availability',
      allocations: [{ id: 'room', quoteIndex: 0, travelerIds: ['a'], bookingUnitId: 'room',
        quoteScopeId: 'stay', applicabilityEvidenceId: 'checkout', supplements: [],
        rooms: [{ profileRoomId: 'r', propertyId: 'property-1', roomId: 'double', occupancyId: 'two-adults',
          mealPlanId: 'room-only', evidenceId: 'capacity', capacity: { kind: 'verified' } }],
        ageCategories: (['check-in', 'check-out'] as const).map(checkpoint =>
          ({ checkpoint, travelerId: 'a', categoryId: 'adult', evidenceId: 'tariff', rule: { kind: 'verified' } })) }],
    };
  }, message => {
    const result = parsed(message);
    const quote = result.candidates[0].terms.quote!;
    quote.eligibility = { kind: 'unrestricted' };
    if (message.revision.post.peerId === '2' && quote.original.kind === 'exact') quote.original.amount.currency = 'RUB';
    return result;
  });
}

const budgetProfile: SearchProfile = { ...profile, id: 'budget',
  hard: { totalBudget: { currency: 'RUB', amount: '12000' } } };

test('persisted RUB budget recovers across failures, UTC rollover, repeated rates and SQLite restart', async t => {
  const f = budgetFixture(t);
  let response = () => new Response('', { status: 503 });
  const options = { cbr: { attempts: 1, currencies: ['EUR'], fetch: async () => response() } };
  const host = f.open(options);
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', profile: budgetProfile, expectedRevision: null });
  host.owner.changeProfile({ kind: 'upsert', profile: { ...budgetProfile, id: 'unrelated',
    hard: { totalBudget: { currency: 'EUR', amount: '1000' } } }, expectedRevision: null });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  response = () => cbrXml('14.12.2026', '90');
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar("SELECT state FROM jobs WHERE json_extract(payload,'$.profileId')='budget'") === 'done');
  assert.equal(f.scalar(budgetQuery), 'eligible',
    String(f.scalar("SELECT match FROM matches WHERE profile='budget'")));
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 0);

  f.setTime('2026-12-15T00:00:00Z');
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  response = () => cbrXml('15.12.2026', '110');
  await host.stop();
  const restarted = f.open(options);
  await restarted.start();
  assert.equal(restarted.sources.diagnostics()?.outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar(budgetQuery) === 'ineligible');
  assert.equal((await restarted.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 0);
  assert.equal(f.scalar("SELECT json_extract(match,'$.estimate.total.amount') FROM matches WHERE profile='budget'"), '13200');
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 1);
  assert.equal(f.scalar('SELECT count(*) FROM observations'), 1);
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), 0);
  assert.equal(f.scalar("SELECT attempts FROM jobs WHERE kind='evaluate' AND json_extract(payload,'$.profileId')='unrelated'"), 1);
  assert.equal(restarted.owner.listProfiles().find(row => row.profileId === 'budget')?.revision, 1);
  assert.equal(f.parses(), 1);
  await restarted.stop();
  const unchanged = f.open(options);
  await unchanged.start();
  assert.equal(unchanged.sources.diagnostics()?.outcomes['cbr-budget-reevaluations-queued'], 0);
});

test('rollover replans the seven unvisited routes and still advances to the next profile', async t => {
  const f = fixture(t);
  const setup = f.open();
  await setup.start();
  const hard = { ...profile.hard, departureDates: { from: '2026-12-14', to: '2027-01-31' } };
  setup.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...profile, id: 'a', hard: { ...hard, originIds: ['MOW', 'LED'], destinationIds: ['TH', 'TR', 'EG', 'ES'] },
  } });
  setup.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...profile, id: 'b', hard: { ...hard, nights: { min: 8, max: 15 } },
  } });
  await setup.stop();
  // The earlier 80-profile test advances the shared monotonic admission clock.
  const actualNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => actualNow() + 2_000_000);
  const searched: { route: string; after: string; nights: string }[] = [];
  const host = f.open({ tez: { enabled: true, filters, maxSearches: 1, async fetch(input) {
    const { searchParams: q } = new URL(String(input));
    searched.push({ route: q.get('cityId') + '/' + q.get('countryId'), after: q.get('after')!, nights: q.get('nightsMin')! });
    return Response.json({ success: true, data: [] });
  } } });
  await host.start();
  await host.sources.runNow();
  assert.equal(searched[0].after, '14.12.2026');
  f.setTime('2026-12-15T00:00:01Z');
  const rollover = await host.sources.runNow();
  assert.equal(rollover.outcomes['search-page-replanned'], 1);
  assert.equal(rollover.outcomes['search-returned'], 1);
  for (let i = 0; i < 7; i++) await host.sources.runNow();
  assert.equal(searched.length, 9);
  assert.equal(new Set(searched.slice(0, 8).map(({ route }) => route)).size, 8);
  assert.ok(searched.slice(1).every(({ after }) => after === '15.12.2026'));
  assert.equal(searched[8].route, '521/12695');
  assert.equal(searched[8].nights, '8');
});

test('preferred-only RUB budget gains rank after FX recovery without a profile edit', async t => {
  const f = budgetFixture(t);
  let ready = false;
  const host = f.open({ cbr: { attempts: 1, currencies: ['EUR'], fetch: async () =>
    ready ? cbrXml('14.12.2026', '90') : new Response('', { status: 503 }) } });
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...budgetProfile, hard: {}, preferred: budgetProfile.hard,
  } });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar("SELECT rank FROM matches WHERE profile='budget'") === 0);
  ready = true;
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar("SELECT rank FROM matches WHERE profile='budget'") === 101);
  assert.equal(host.owner.listProfiles().find(row => row.profileId === 'budget')?.revision, 1);
  assert.equal(f.parses(), 1);
});

for (const restart of [false, true]) {
  test(restart ? 'a queued FX evaluation waits across a disabled-CBR restart'
    : 'a queued evaluation waits for the same holiday rate after midnight', async t => {
    const f = budgetFixture(t);
    let response = () => Promise.resolve(new Response('', { status: 503 }));
    const options = { cbr: { attempts: 1, maxAgeDays: 1, currencies: ['EUR'], fetch: () => response() } };
    const host = f.open(options);
    await host.start();
    host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: budgetProfile });
    host.ingest.acceptMessage(raw());
    await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
    response = () => Promise.resolve(cbrXml('14.12.2026', '90'));
    assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
    const attempts = () => f.scalar("SELECT attempts FROM jobs WHERE json_extract(payload,'$.profileId')='budget'");
    const before = attempts();
    if (restart) {
      await host.stop();
      const disabled = f.open();
      await disabled.start();
      await delay(35);
      assert.equal(attempts(), before);
      assert.equal(f.scalar(budgetQuery), 'needs-evidence');
      await disabled.stop();
      const resumed = f.open(options);
      await resumed.start();
    } else {
      f.setTime('2026-12-15T00:00:01Z');
      let resolve!: (response: Response) => void;
      response = () => new Promise(done => { resolve = done; });
      const pending = host.sources.runNow();
      await f.until(() => typeof resolve === 'function');
      await delay(35);
      assert.equal(attempts(), before);
      assert.equal(f.scalar(budgetQuery), 'needs-evidence');
      resolve(cbrXml('14.12.2026', '90'));
      await pending;
    }
    await f.until(() => f.scalar(budgetQuery) === 'eligible');
    assert.equal(attempts(), Number(before) + 1);
  });
}

for (const eligible of [true, false]) {
  test('a delayed midnight digest holds foreign FX while a RUB quote sends, then the foreign quote ' +
    (eligible ? 'sends at the refreshed rate' : 'stays ineligible'), async t => {
    const f = budgetFixture(t);
    let response = () => Promise.resolve(cbrXml('14.12.2026', '90'));
    const host = f.open({ cbr: { attempts: 1, currencies: ['EUR'], fetch: () => response() } });
    await host.start();
    host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
      ...budgetProfile, notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '00:00' } },
    } });
    host.ingest.acceptMessage(raw('1'));
    host.ingest.acceptMessage(raw('2'));
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 2);
    f.setTime('2026-12-15T00:00:00Z');
    let resolve!: (response: Response) => void;
    response = () => new Promise(done => { resolve = done; });
    const pending = host.sources.runNow();
    await f.until(() => f.sends() === 1 && typeof resolve === 'function');
    const receipt = (currency: string) => f.scalar(
      "SELECT d.state FROM delivery d JOIN versions v ON v.id=d.version WHERE " +
      "json_extract(v.offer,'$.terms.quote.original.amount.currency')='" + currency + "'");
    assert.equal(receipt('EUR'), 'pending');
    await f.until(() => receipt('RUB') === 'receipt');
    resolve(cbrXml('15.12.2026', eligible ? '95' : '110'));
    await pending;
    f.setTime('2026-12-15T00:00:02Z');
    if (eligible) await f.until(() => receipt('EUR') === 'receipt');
    else await f.until(() => f.scalar(`SELECT json_extract(m.match,'$.status') FROM matches m JOIN versions v
      ON v.id=m.version WHERE json_extract(v.offer,'$.terms.quote.original.amount.currency')='EUR'`) === 'ineligible');
    assert.equal(f.sends(), eligible ? 2 : 1);
    assert.equal(receipt('RUB'), 'receipt');
  });
}

test('a newer FX refresh revokes the old evaluation lease and owner revocation fences settlement', async t => {
  const f = budgetFixture(t);
  const host = f.open();
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', profile: budgetProfile, expectedRevision: null });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  await host.stop();
  let authorized = true;
  const rate: FxProvenance = { baseCurrency: 'EUR', quoteCurrency: 'RUB', nominal: 1, rate: '90',
    effectiveDate: '2026-12-14', source: 'cbr-xml-daily' };
  let applicable = rate;
  const storage = new TravelStore(f.path, { authorizeBudgetRefresh: () => authorized, rubBudgetRate: () => applicable });
  t.after(() => storage.close());
  assert.equal(storage.refreshRubBudgets('101', { EUR: rate }), 1);
  const old = storage.claimJob('evaluate');
  assert.ok(old);
  const prior = storage.listMatches('101')[0].match;
  applicable = { ...rate, rate: '110' };
  assert.equal(storage.refreshRubBudgets('101', { EUR: applicable }), 1);
  assert.equal(storage.finishEvaluation(old, { match: prior }), false);
  const fresh = storage.claimJob('evaluate');
  assert.ok(fresh);
  authorized = false;
  assert.equal(storage.finishEvaluation(fresh, { match: prior }), false);
  assert.equal(storage.listMatches('101')[0].match.status, 'needs-evidence');
});

test('FX refresh preserves a delivery receipt across stale evidence and a subsequent recovery', async t => {
  const f = budgetFixture(t);
  let published = '14.12.2026';
  const host = f.open({ cbr: { currencies: ['EUR'], fetch: async () => cbrXml(published, '90') } });
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...budgetProfile, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
  } });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar('SELECT state FROM delivery') === 'receipt');
  const receipt = f.scalar('SELECT outcome FROM delivery');
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 0);
  f.setTime('2026-12-15T00:00:00Z');
  await host.sources.runNow();
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  published = '15.12.2026';
  await host.sources.runNow();
  await f.until(() => f.scalar(budgetQuery) === 'eligible');
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), 1);
  assert.equal(f.scalar('SELECT state FROM delivery'), 'receipt');
  assert.equal(f.scalar('SELECT outcome FROM delivery'), receipt);
  assert.equal(f.sends(), 1);
});

test('midnight between delivery selection and link capture cannot create an empty or terminal claim', async t => {
  const f = budgetFixture(t);
  const options = { cbr: { currencies: ['EUR'], fetch: async () => cbrXml('14.12.2026', '90') } };
  const host = f.open(options);
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...budgetProfile, notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '23:59' } },
  } });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar('SELECT state FROM delivery') === 'pending');
  await host.stop();

  const before = '2026-12-14T23:59:59.999Z';
  const after = '2026-12-15T00:00:00.000Z';
  const sampled: string[] = [];
  let time = before;
  let inconsistent = true;
  const rate: FxProvenance = { baseCurrency: 'EUR', quoteCurrency: 'RUB', nominal: 1, rate: '90',
    effectiveDate: '2026-12-14', source: 'cbr-xml-daily' };
  const storage = new TravelStore(f.path, { clock: () => Date.parse(time), rubBudgetRate(_currency, asOf) {
    sampled.push(asOf);
    if (inconsistent && sampled.length > 1) return undefined;
    time = after;
    return asOf === before ? rate : undefined;
  } });
  try {
    // Even a changing FX callback must not lease a card whose links are gone at capture.
    assert.equal(storage.claimDelivery(), null);
    assert.equal(f.scalar('SELECT attempts FROM delivery'), 0);
    assert.equal(f.scalar('SELECT state FROM delivery'), 'pending');
    inconsistent = false;
    sampled.length = 0;
    time = before;
    const claim = storage.claimDelivery();
    assert.ok(claim);
    assert.equal(claim.matches.length, 1);
    assert.ok(sampled.length >= 2);
    assert.ok(sampled.every(asOf => asOf === before));
    assert.equal(storage.hydrateDeliveryOffer('101', '101', claim, claim.versionId, claim.matches), null);
    assert.equal(storage.settleDeliveryBatch([claim], { status: 'unsubmitted' }), true);
    assert.equal(f.scalar('SELECT attempts FROM delivery'), 0);
  } finally {
    storage.close();
  }

  f.setTime(after);
  const recovered = f.open({ cbr: { currencies: ['EUR'], fetch: async () => cbrXml('15.12.2026', '95') } });
  await recovered.start();
  await f.until(() => f.scalar('SELECT state FROM delivery') === 'receipt');
  assert.equal(f.sends(), 1);
  assert.equal(f.scalar('SELECT attempts FROM delivery'), 1);
});

test('restart retires dormant FX work for removed profiles and keeps current rate waits out of readiness pressure', async t => {
  const f = budgetFixture(t);
  const profiles = ['deleted', 'changed', 'disabled', 'budget'];
  const seed = f.open();
  await seed.start();
  for (const id of profiles) seed.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: { ...budgetProfile, id } });
  seed.ingest.acceptMessage(raw());
  await f.until(() => f.scalar("SELECT count(*) FROM matches WHERE json_extract(match,'$.status')='needs-evidence'") === 4);
  await seed.stop();

  const rate: FxProvenance = { baseCurrency: 'EUR', quoteCurrency: 'RUB', nominal: 1, rate: '90',
    effectiveDate: '2026-12-14', source: 'cbr-xml-daily' };
  const storage = new TravelStore(f.path, { clock: () => Date.parse('2026-12-14T22:00:00Z'),
    authorizeBudgetRefresh: () => true, rubBudgetRate: () => undefined });
  try {
    assert.equal(storage.refreshRubBudgets('101', { EUR: rate }), 4);
    assert.equal(storage.deleteProfile('101', 'deleted', 1), true);
    assert.ok(storage.saveProfile('101', 1, { kind: 'native', profile: { ...budgetProfile, id: 'changed' } }));
    assert.ok(storage.saveProfile('101', 1, { kind: 'native', profile: { ...budgetProfile, id: 'disabled' },
      preferences: { name: 'Disabled', enabled: false, instantExceptionalDeals: true } }));
  } finally {
    storage.close();
  }

  f.setTime('2026-12-15T00:05:01Z');
  const disabled = f.open();
  await disabled.start();
  await f.until(() => f.scalar("SELECT count(*) FROM jobs WHERE state='obsolete' AND json_extract(payload,'$.budgetFx') IS NOT NULL") === 3);
  await f.until(() => f.scalar("SELECT state FROM jobs WHERE json_extract(payload,'$.profileId')='changed' " +
    "AND json_extract(payload,'$.profileRevision')=2") === 'done');
  assert.equal(disabled.health().pipeline?.queue.budgetFxWaiting, 1);
  assert.equal(disabled.health().queuePressure, 'normal');
  assert.equal((await disabled.operations.readiness()).ready, true);
  await disabled.stop();

  const resumed = f.open({ cbr: { currencies: ['EUR'], fetch: async () => cbrXml('15.12.2026', '95') } });
  await resumed.start();
  await f.until(() => f.scalar(budgetQuery) === 'eligible');
  assert.equal(resumed.health().pipeline?.queue.budgetFxWaiting, 0);
  assert.equal((await resumed.operations.readiness()).ready, true);
  assert.equal(f.scalar("SELECT count(*) FROM jobs WHERE state='obsolete' AND json_extract(payload,'$.budgetFx') IS NOT NULL"), 3);
  assert.equal(f.parses(), 1);
});

test('dormant FX jobs retire when an offer is dismissed or superseded', async t => {
  const f = budgetFixture(t);
  const seed = f.open({ cbr: { currencies: ['EUR'], fetch: async () => cbrXml('14.12.2026', '90') } });
  await seed.start();
  seed.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: budgetProfile });
  seed.ingest.acceptMessage(raw('3'));
  seed.ingest.acceptMessage(raw('4'));
  await f.until(() => f.scalar("SELECT count(*) FROM matches WHERE json_extract(match,'$.status')='eligible'") === 2);
  const originalRate = matchingRate(seed.sources.rateFor, 'EUR', 'RUB', new Date(f.clock()).toISOString());
  assert.ok(originalRate);
  await seed.stop();

  const rate: FxProvenance = { baseCurrency: 'EUR', quoteCurrency: 'RUB', nominal: 1, rate: '95',
    effectiveDate: '2026-12-15', source: 'cbr-xml-daily' };
  const storage = new TravelStore(f.path, { clock: f.clock, authorizeBudgetRefresh: () => true,
    rubBudgetRate: () => originalRate });
  try {
    assert.equal(storage.refreshRubBudgets('101', { EUR: rate }), 2);
    const dismissed = storage.listMatches('101').find(({ match }) => storage.getCurrentOffer(match.versionId)
      ?.offer.contributions[0].ref.revision.post.peerId === '4');
    assert.ok(dismissed);
    assert.equal(storage.setOwnerPreference('101', dismissed.logicalOfferId, { dismissed: true }), true);
  } finally {
    storage.close();
  }

  f.setTime('2026-12-15T00:05:00Z');
  const host = f.open();
  await host.start();
  host.ingest.acceptMessage(raw('3', '2026-12-14T22:00:00Z'));
  await f.until(() => f.scalar("SELECT count(*) FROM jobs WHERE state='obsolete' AND json_extract(payload,'$.budgetFx') IS NOT NULL") === 2);
  assert.equal(host.health().pipeline?.queue.budgetFxWaiting, 0);
  assert.equal((await host.operations.readiness()).ready, true);
});

test('binding during an FX outage transfers a waiting alert and recovery sends it without restarting', async t => {
  const f = budgetFixture(t);
  f.setChat(null);
  const setup = new TravelStore(f.path);
  try {
    assert.ok(setup.saveProfile('101', null, { kind: 'native', profile: {
      ...budgetProfile, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
    } }));
  } finally {
    setup.close();
  }
  let response = () => cbrXml('14.12.2026', '90');
  const host = f.open({ cbr: { attempts: 1, currencies: ['EUR'], fetch: async () => response() } });
  await host.start();
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar('SELECT state FROM delivery') === 'waiting');
  assert.equal(f.scalar('SELECT recipient FROM delivery'), null);
  assert.equal(f.sends(), 0);

  f.setTime('2026-12-15T00:00:00Z');
  response = () => new Response('', { status: 503 });
  await host.sources.runNow();
  f.setChat(actor.chatId);
  await host.reloadSources();
  await host.sources.runNow();
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), 1);
  assert.equal(f.scalar('SELECT recipient FROM delivery'), String(actor.chatId));
  assert.equal(f.scalar('SELECT state FROM delivery'), 'pending');
  assert.equal(f.scalar('SELECT attempts FROM delivery'), 0);
  assert.equal(f.sends(), 0);

  response = () => cbrXml('15.12.2026', '95');
  await host.sources.runNow();
  await f.until(() => f.scalar('SELECT state FROM delivery') === 'receipt');
  assert.equal(await host.sources.runNow().then(report => report.outcomes['cbr-budget-reevaluations-queued']), 0);
  assert.equal(f.scalar('SELECT attempts FROM delivery'), 1);
  assert.equal(f.sends(), 1);
  assert.equal(f.parses(), 1);
});

test('a two-card digest crossing midnight during hydration is unsubmitted and later delivered once', async t => {
  const f = budgetFixture(t);
  const seed = f.open({ cbr: { currencies: ['EUR'], fetch: async () => cbrXml('14.12.2026', '90') } });
  await seed.start();
  seed.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...budgetProfile, notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '23:59' } },
  } });
  seed.ingest.acceptMessage(raw('1'));
  seed.ingest.acceptMessage(raw('2'));
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 2);
  await seed.stop();

  const before = '2026-12-14T23:59:59.999Z';
  const after = '2026-12-15T00:00:00.000Z';
  const observed: string[] = [];
  let reads = 0;
  let submitting = false;
  const storage = new TravelStore(f.path, {
    clock: () => Date.parse(submitting && reads++ > 0 ? after : before),
    rubBudgetRate(_currency, asOf) {
      observed.push(asOf);
      return asOf === before ? {
        baseCurrency: 'EUR', quoteCurrency: 'RUB', nominal: 1, rate: '90',
        effectiveDate: '2026-12-14', source: 'cbr-xml-daily',
      } : undefined;
    },
  });
  try {
    const bot = new Bot('123:offline');
    let sends = 0;
    bot.api.config.use(async () => ({ ok: true, result: { message_id: ++sends, chat: { id: 101 } } }) as never);
    const attachment = createBotRuntimeAttachment(bot, {
      authorization: { ownerUserId: () => 101, configuredChatId: () => 101 },
      local: { previewManualImport: async () => ({ fields: [], gaps: [] }), diagnostics: async () => 'offline' },
    });
    attachment.attach(storage);
    const claims = storage.claimDeliveryBatch({ chatId: '101', maxCards: 2 });
    assert.equal(claims.length, 2);
    // Put the FX card first so both individual hydrations pass around the clock transition.
    const [foreign, domestic] = [claims.find(claim => claim.offer.contributions[0].ref.revision.post.peerId === '1'),
      claims.find(claim => claim.offer.contributions[0].ref.revision.post.peerId === '2')];
    assert.ok(foreign && domestic);
    const cards = [foreign, domestic].map(claim => ({ offer: claim.offer, matches: claim.matches, lease: claim,
      priority: claim.priority }));
    observed.length = 0;
    submitting = true;
    const outcome = await attachment.delivery.send({ recipient: { chatId: '101' }, payload: { kind: 'digest', cards },
      signal: new AbortController().signal, timeoutMs: 1_000 });
    assert.deepEqual(outcome, { status: 'unsubmitted' });
    assert.equal(reads, 3);
    assert.deepEqual(observed, [before, after]);
    assert.equal(sends, 0);
    assert.equal(storage.settleDeliveryBatch(claims, { status: 'unsubmitted' }), true);
    assert.equal(f.scalar('SELECT sum(attempts) FROM delivery'), 0);
    attachment.detach();
  } finally {
    storage.close();
  }

  f.setTime(after);
  const resumed = f.open({ cbr: { currencies: ['EUR'], maxAgeDays: 1, fetch: async () => cbrXml('14.12.2026', '90') } });
  await resumed.start();
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 2);
  assert.equal(f.scalar('SELECT sum(attempts) FROM delivery'), 2);
  assert.equal(f.sends(), 1);
  assert.equal(f.parses(), 2);
});

function astraFixture(t: TestContext) {
  const parsing = createStage1HostPorts();
  const stage1 = parsing.parsing.parser;
  const parse = Object.assign(async (message: RawSourceMessage) => {
    const outcome = await stage1.parse(message, { signal: new AbortController().signal });
    assert.equal(outcome.status, 'result');
    assert.notEqual(outcome.result.status, 'retryable-failure');
    return outcome.result as ReturnType<typeof parsed>;
  }, { version: stage1.version });
  return { ...fixture(t, undefined, parse, {
    ...parsing.matching, ...readProductionPricing(undefined),
  }), parserVersion: stage1.version };
}

test('Astra automatically delivers a committed Phuket pair reference to two opted-in households', async t => {
  const f = astraFixture(t);
  const host = f.open(readProductionSources({}));
  await host.start();

  const family = (id: string, adults: number, showPotentialOffers = true): SearchProfile => {
    const adultTravelers = Array.from({ length: adults }, (_, i) => ({ ...profile.travelers[0], id: 'a' + i }));
    return { ...childProfile, id, hard: {
      tripTypes: ['package'], originIds: ['MOW'], destinationIds: ['HKT'], departureDates: { from: '2027-01-29', to: '2027-01-29' },
      totalBudget: { amount: adults === 2 ? '90000' : '400000', currency: 'RUB' },
    }, travelers: [...adultTravelers, childProfile.travelers[1]], showPotentialOffers,
    notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
    rooms: adults === 2 ? [{ id: 'family', travelerIds: ['a0', 'a1', 'c'] }]
      : [{ id: 'double', travelerIds: ['a0', 'a1'] }, { id: 'family', travelerIds: ['a2', 'a3', 'c'] }] };
  };
  const small = family('two-plus-child', 2);
  const large = family('four-plus-child', 4);
  const policies = [small, large, family('opt-out', 2, false),
    { ...small, id: 'notifications-off', notifications: childProfile.notifications },
    { ...small, id: 'wrong-date', hard: { ...small.hard, departureDates: { from: '2027-02-01' } } }];
  for (const value of policies) assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: value, expectedRevision: null }));
  const text = '🌴 Пхукет на январские каникулы! Кто хотел к морю?\n'
    + 'Тур: Пхукет из Москвы; вылет 29.01.2027; 98 000 ₽ за двоих взрослых; цену для ребёнка уточняйте.\n'
    + 'Бронь https://dunes.example/hkt';
  const capture = (id: number, message = text, edited = false) => normalizeTelegramMessage(new Api.Message({
    id, peerId: new Api.PeerChannel({ channelId: returnBigInt(1001) }), date: Date.parse('2026-12-14T21:00:00Z') / 1000,
    ...(edited ? { editDate: Date.parse('2026-12-14T21:25:00Z') / 1000 } : {}), message,
  }), '2026-12-14T21:29:00Z');
  const pair = capture(1);
  const exclusive = capture(2, text.replace('цену для ребёнка уточняйте.', 'тариф только для двух взрослых, без детей.'));
  const group = capture(3, text.replace('за двоих взрослых; цену для ребёнка уточняйте.',
    'за группу из 2 взрослых и 1 ребёнка за весь период.'));
  for (const message of [pair, exclusive]) host.ingest.acceptMessage(message);
  await f.until(() => f.scalar('SELECT count(*) FROM matches') === policies.length * 2);
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 1);
  assert.equal(f.sends(), 1);
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), 1);
  assert.equal(f.scalar("SELECT count(*) FROM delivery_matches WHERE profile IN ('two-plus-child','four-plus-child')"), 2);
  assert.equal(f.scalar("SELECT count(*) FROM matches WHERE json_extract(match,'$.indicative.quote.basis.kind')='pair'"), 4);
  assert.equal(f.scalar("SELECT count(*) FROM matches WHERE json_extract(match,'$.status')='eligible'"), 0);
  assert.equal(f.scalar("SELECT count(*) FROM matches WHERE json_extract(match,'$.status')='ineligible' AND profile='two-plus-child'"), 1);
  const [sent] = f.notifications;
  assert.match(sent, /Ориентировочный вариант · бюджет не подтверждён/);
  assert.match(sent, /two-plus-child/);
  assert.match(sent, /four-plus-child/);
  assert.match(sent, /98000 RUB, за двоих/);
  assert.match(sent, /Цена для ребёнка требует уточнения.*Полные сборы не подтверждены.*наличие требуют проверки/);
  assert.doesNotMatch(sent, /Бронирование|Бронировать|dunes\.example|opt-out|wrong-date|notifications-off/);

  // Park a fresh candidate under a digest, hydrate its exact lease, then admit an edit
  // before that edit can parse. Both hydration and the last transport fence must close.
  const digest: SearchProfile = { ...small, id: 'edit-fence', notifications: { timeZone: 'UTC',
    mode: { kind: 'digest', localTime: '21:35' } } };
  for (const value of [small, large]) assert.ok(host.owner.changeProfile({
    kind: 'upsert', profile: { ...value, showPotentialOffers: false }, expectedRevision: 1,
  }));
  assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: digest, expectedRevision: null }));
  const pending = capture(4, text.replace('98 000', '86 000'));
  host.ingest.acceptMessage(pending);
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
  await host.stop();
  const store = new TravelStore(f.path, { clock: () => Date.parse('2026-12-14T21:35:00Z') });
  try {
    const claim = store.claimDelivery('101');
    assert.ok(claim);
    const { versionId, matches: refs } = claim;
    const lease = claim;
    const details = store.hydrateDeliveryOffer('101', '101', lease, versionId, refs);
    assert.ok(details);
    const cards = [{ lease, versionId, refs, matches: details.matches.map(value => value.match) }];
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), true);
    const edit = capture(4, text.replace('цену для ребёнка уточняйте.', 'тариф только для взрослых, без детей.'), true);
    store.ingest(edit, f.parserVersion);
    store.ingest(pending, f.parserVersion);
    assert.equal(store.hydrateDeliveryOffer('101', '101', lease, versionId, refs), null);
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), false);
  } finally {
    store.close();
  }

  f.setTime('2026-12-14T21:36:00Z');
  const restarted = f.open(readProductionSources({}));
  await restarted.start();
  for (const message of [pair, pending]) restarted.ingest.acceptMessage(message);
  await f.until(() => f.scalar("SELECT count(*) FROM jobs WHERE kind IN ('parse','publish','evaluate') AND state IN ('pending','leased')") === 0);
  assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), 1);
  assert.equal(f.sends(), 1);
  const scoped = { ...small, id: 'scoped-quotes', hard: { ...small.hard,
    totalBudget: { amount: '90000', currency: 'RUB' } } };
  assert.ok(restarted.owner.changeProfile({ kind: 'upsert', profile: scoped, expectedRevision: null }));
  // The advertised group amount exceeds the cap. The quote establishes a party
  // and period, while the committed evidence leaves applicability unresolved.
  const adult = capture(5, text.replace('98 000 ₽ за двоих взрослых', '82 000 ₽ за взрослого'));
  const room = capture(6, text.replace('98 000 ₽ за двоих взрослых', '79 000 ₽ за номер за ночь'));
  const unscoped = capture(7, text.replace('98 000 ₽ за двоих взрослых', '77 000 ₽'));
  for (const message of [group, adult, room, unscoped]) restarted.ingest.acceptMessage(message);
  await f.until(() => f.scalar("SELECT count(*) FROM jobs WHERE kind IN ('parse','publish','evaluate') AND state IN ('pending','leased')") === 0);
  for (const [minute, receipts] of [[37, 2], [38, 3], [39, 4]]) {
    f.setTime(`2026-12-14T21:${minute}:00Z`);
    await f.until(() => Number(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'")) >= receipts);
  }
  assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), 4);
  assert.equal(f.sends(), 4);
  assert.match(f.notifications.join('\n'), /82000 RUB, за взрослого/);
  assert.match(f.notifications.join('\n'), /79000 RUB, за номер, за ночь/);
  assert.match(f.notifications.join('\n'), /98000 RUB, за состав 2 взр\. \+ 1 дет\., за весь период/);
  assert.doesNotMatch(f.notifications.join('\n'), /77000 RUB|86 ?000 RUB/);

  const unbudgeted: SearchProfile = { ...small, id: 'no-budget', hard: {
    tripTypes: ['package'], departureDates: { from: '2027-01-30', to: '2027-01-30' },
  }, notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '21:41' } } };
  const january30 = text.replace('29.01.2027', '30.01.2027');
  assert.ok(restarted.owner.changeProfile({ kind: 'upsert', profile: unbudgeted, expectedRevision: null }));
  restarted.ingest.acceptMessage(capture(8, january30));
  await f.until(() => f.scalar("SELECT count(*) FROM delivery_matches WHERE profile='no-budget'") === 1);
  f.setTime('2026-12-14T21:42:00Z');
  await f.until(() => f.sends() === 5);
  assert.match(f.notifications[4], /Подборка предложений[\s\S]*Ориентировочный вариант[\s\S]*98000 RUB, за двоих/);
  assert.doesNotMatch(f.notifications[4], /dunes\.example|Бронировать/);

  // Change only the switch on a cap-free profile while an indicative digest is pending.
  const queued = capture(9, january30.replace('98 000', '98 375'));
  restarted.ingest.acceptMessage(queued);
  const queuedRow = "FROM delivery d JOIN delivery_matches dm ON dm.item=d.id WHERE dm.profile='no-budget' AND d.state='pending'";
  await f.until(() => f.scalar('SELECT count(*) ' + queuedRow) === 1);
  const queuedId = f.scalar('SELECT d.id ' + queuedRow);
  const queuedVersion = f.scalar('SELECT d.version ' + queuedRow);
  assert.ok(restarted.owner.changeProfile({ kind: 'upsert', expectedRevision: 1,
    profile: { ...unbudgeted, showPotentialOffers: false } }));
  assert.equal(restarted.owner.changeProfile({ kind: 'upsert', expectedRevision: 1, profile: unbudgeted }), false);
  restarted.ingest.acceptMessage(capture(11, january30.replace('98 000', '98 376')));
  restarted.ingest.acceptMessage(capture(12, january30.replace('цену для ребёнка уточняйте.', 'Тариф только для двух взрослых, без детей.')
    .replace('98 000', '98 377')));
  await f.until(() => f.scalar("SELECT count(*) FROM jobs WHERE kind IN ('parse','publish','evaluate') AND state IN ('pending','leased')") === 0);
  assert.equal(f.scalar("SELECT count(*) FROM matches m JOIN appearances a ON a.version=m.version AND a.active=1 "
    + "WHERE m.profile='no-budget' AND m.revision=2 AND json_extract(m.match,'$.status')='ineligible' "
    + "AND json_extract(a.offer,'$.contributions[0].ref.revision.post.messageId')='12'"), 1);
  assert.equal(f.scalar("SELECT count(*) FROM matches m WHERE m.profile='no-budget' AND m.revision=2 "
    + "AND json_extract(m.match,'$.indicative.quote.basis.kind')='pair'"), 3);
  assert.equal(f.scalar('SELECT d.id ' + queuedRow), queuedId);
  assert.equal(f.scalar('SELECT d.version ' + queuedRow), queuedVersion);
  assert.equal(f.scalar("SELECT count(*) FROM delivery_matches WHERE profile='no-budget' AND revision=2"), 0);

  // The separate ordinary path still delivers an unscoped listing whose hard criteria pass.
  assert.ok(restarted.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...unbudgeted, id: 'ordinary-no-cap', showPotentialOffers: false, notifications: small.notifications,
  } }));
  restarted.ingest.acceptMessage(capture(13, january30.replace('98 000 ₽ за двоих взрослых', '92 000 ₽')));
  f.setTime('2026-12-15T21:41:00Z');
  await f.until(() => f.sends() === 6);
  assert.match(f.notifications[5], /92000 RUB/);
  assert.doesNotMatch(f.notifications[5], /Ориентировочный вариант|9837[567] RUB/);

  const removed = { ...digest, id: 'remove-before-digest',
    hard: { ...small.hard, departureDates: { from: '2027-01-31', to: '2027-01-31' } },
    notifications: { ...digest.notifications, mode: { kind: 'digest' as const, localTime: '21:45' } } };
  assert.ok(restarted.owner.changeProfile({ kind: 'upsert', profile: removed, expectedRevision: null }));
  restarted.ingest.acceptMessage(capture(10, text.replace('29.01.2027', '31.01.2027')));
  await f.until(() => f.scalar("SELECT count(*) FROM delivery_matches WHERE profile='remove-before-digest'") === 1);
  assert.ok(restarted.owner.changeProfile({ kind: 'remove', profileId: removed.id, expectedRevision: 1 }));
  f.setTime('2026-12-14T21:45:00Z');
  const afterRemoval = new TravelStore(f.path, { clock: f.clock });
  try {
    assert.equal(afterRemoval.claimDelivery('101'), null);
    assert.deepEqual(afterRemoval.pageOwnerOfferDetails('101', { profileId: removed.id }).offers, []);
  } finally {
    afterRemoval.close();
  }
  assert.equal(f.sends(), 6);
  assert.equal(f.scalar('SELECT d.id ' + queuedRow + ' AND d.attempts=0'), queuedId);
  await restarted.stop();
});

test('Astra scopes supplier terms and fences the original booking cutoff in SQLite', async t => {
  const f = astraFixture(t);
  const host = f.open(readProductionSources({}));
  await host.start();
  const household: SearchProfile = { ...childProfile, travelers: [
    ...childProfile.travelers, { ...childProfile.travelers[0], id: 'b' },
  ], rooms: [{ id: 'family', travelerIds: ['a', 'b', 'c'] }], hard: {
    tripTypes: ['package'], destinationIds: ['HKT'],
    departureDates: { from: '2027-01-29', to: '2027-01-29' },
    totalBudget: { amount: '90000', currency: 'RUB' },
  }, showPotentialOffers: true, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } };
  assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: household, expectedRevision: null }));
  assert.ok(host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...household, id: 'off-no-cap', showPotentialOffers: false,
    hard: { ...household.hard, totalBudget: undefined },
  } }));
  const capture = (id: number, amount: string, basis: string, clause: string, departure = '29.01.2027') =>
    normalizeTelegramMessage(new Api.Message({
      id, peerId: new Api.PeerChannel({ channelId: returnBigInt(1002) }), date: Date.parse('2026-12-14T21:00:00Z') / 1000,
      message: `🔥 Пхукет, снова есть хороший вариант на конец января!\nТур: Пхукет из Москвы; вылет ${departure}; ${amount} ₽ ${basis}.\n${clause}\nБронь https://island.example/phuket`,
    }), '2026-12-14T21:29:00Z');
  const pair = 'за двоих взрослых';
  const group = 'за группу из 2 взрослых и 1 ребёнка за весь период';
  const cases = [
    [228, '98 328', pair, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [229, '98 329', pair, 'Тариф для молодожёнов.', 'needs-evidence', false],
    [230, '98 330', pair, 'Отель принимает гостей от 16 лет.', 'ineligible', false],
    [231, '98 331', pair, 'Все места уже распроданы.', 'ineligible', false],
    [220, '98 320', pair, 'Цена для ребёнка по запросу.', 'needs-evidence', true],
    [232, '98 332', pair, 'Экскурсию на Симиланы продают только на месте.', 'needs-evidence', true],
    [233, '98 333', pair, 'В стоимость включены только завтраки.', 'needs-evidence', true],
    [234, '98 334', pair, 'В отеле бассейн и горки. С детьми не соскучитесь.', 'needs-evidence', true],
    [235, '98 335', group, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [236, '98 336', pair, 'Акция закончилась вчера.', 'ineligible', false],
    [237, '98 337', pair, 'Бронь до 20 декабря.', 'needs-evidence', true],
    [238, '98 338', 'за номер за ночь', 'В номере размещают не более двух гостей.', 'ineligible', false],
    [239, '98 339', 'за 2 взрослых и 1 ребёнка', '', 'needs-evidence', false],
    [240, '88 340', group, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [241, '98 341', pair, 'Бронь до следующей пятницы.', 'needs-evidence', false],
    [242, '98 342', pair, 'Бронь до 13 декабря.', 'ineligible', false],
    [244, '98 344', pair, 'Отель 18+.', 'ineligible', false],
    [245, '98 345', pair, 'Стоп-сейл.', 'ineligible', false],
  ] as const;
  const byPost = (id: number) => `FROM matches m JOIN appearances a ON a.version=m.version AND a.active=1
    WHERE json_extract(a.offer,'$.contributions[0].ref.revision.post.messageId')='${id}'`;
  const idle = () => f.scalar("SELECT count(*) FROM jobs WHERE kind IN ('parse','publish','evaluate') AND state IN ('pending','leased')") === 0;
  let receipts = 0;
  for (const [index, [id, amount, basis, clause, status, shouldNotify]] of cases.entries()) {
    f.setTime(`2026-12-14T21:${30 + index}:00Z`);
    host.ingest.acceptMessage(capture(id, amount, basis, clause));
    await f.until(() => idle() && f.scalar('SELECT count(*) ' + byPost(id)
      + " AND m.profile IN ('family','off-no-cap')") === 2, `Post ${id} committed: ${clause}`);
    for (const value of [household.id, 'off-no-cap']) {
      assert.equal(f.scalar("SELECT json_extract(m.match,'$.status') " + byPost(id) + ` AND m.profile='${value}'`), status, clause);
      assert.equal(Boolean(f.scalar("SELECT json_type(m.match,'$.indicative') " + byPost(id) + ` AND m.profile='${value}'`)),
        shouldNotify, clause);
    }
    if (shouldNotify) {
      receipts++;
      await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === receipts);
      const sent = f.notifications.at(-1)!;
      assert.match(sent, /Ориентировочный вариант/);
      assert.ok(sent.includes(`https://t.me/c/1002/${id}`));
      assert.doesNotMatch(sent, /off-no-cap/);
    }
  }
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), receipts);
  assert.equal(f.sends(), receipts);
  assert.equal(f.scalar("SELECT json_extract(m.match,'$.indicative.validUntil') " + byPost(237) + " AND m.profile='family'"),
    '2026-12-20T00:00:00Z');

  const digest: SearchProfile = { ...household, id: 'deadline-digest', hard: { ...household.hard,
    departureDates: { from: '2027-01-30', to: '2027-01-30' } },
  notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '21:50' } } };
  assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: digest, expectedRevision: null }));
  const expiring = capture(243, '98 343', pair, 'Бронь до 20 декабря.', '30.01.2027');
  host.ingest.acceptMessage(expiring);
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
  await host.stop();
  let now = Date.parse('2026-12-19T23:59:59Z');
  const store = new TravelStore(f.path, { clock: () => now });
  try {
    const lease = store.claimDelivery('101');
    assert.ok(lease);
    const { versionId, matches: refs } = lease;
    const details = store.hydrateDeliveryOffer('101', '101', lease, versionId, refs);
    assert.ok(details);
    const cards = [{ lease, versionId, refs, matches: details.matches.map(value => value.match) }];
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), true);
    now = Date.parse('2026-12-20T00:00:00Z');
    assert.equal(store.hydrateDeliveryOffer('101', '101', lease, versionId, refs), null);
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), false);
    assert.deepEqual(store.pageOwnerOfferDetails('101', { profileId: digest.id }).offers, []);
  } finally {
    store.close();
  }
  f.setTime('2026-12-23T21:52:00Z');
  const restarted = f.open(readProductionSources({}));
  await restarted.start();
  restarted.ingest.acceptMessage({ ...expiring, observedAt: '2026-12-23T21:51:00Z' });
  await f.until(() => idle() && f.scalar("SELECT count(*) FROM raw_observations WHERE json_extract(message,'$.revision.post.messageId')='243'") === 2);
  assert.equal(f.sends(), receipts);
  assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), receipts);
  await restarted.stop();
});

test('Astra reclassifies a previously queued ordinary pair quote before the first upgraded claim', async t => {
  const f = astraFixture(t);
  // Seed the old cap-free decision and pending digest without an indicative reader.
  const original = f.open(readProductionSources({}), undefined, { familyPricingPolicy: '{}' });
  await original.start();
  const optedOut: SearchProfile = { ...childProfile, travelers: [
    ...childProfile.travelers, { ...childProfile.travelers[0], id: 'b' },
  ], rooms: [{ id: 'family', travelerIds: ['a', 'b', 'c'] }],
  hard: { tripTypes: ['package'] }, showPotentialOffers: false,
  notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '21:35' } } };
  assert.ok(original.owner.changeProfile({ kind: 'upsert', profile: optedOut, expectedRevision: null }));
  original.ingest.acceptMessage(normalizeTelegramMessage(new Api.Message({
    id: 275, peerId: new Api.PeerChannel({ channelId: returnBigInt(1003) }), date: Date.parse('2026-12-14T21:00:00Z') / 1000,
    message: 'Тур: Пхукет из Москвы; вылет 29.01.2027; 98 375 ₽ за двоих взрослых.\nЦена для ребёнка по запросу.',
  }), '2026-12-14T21:29:00Z'));
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
  const oldVersion = f.scalar("SELECT version FROM delivery WHERE state='pending'");
  await original.stop();
  f.setTime('2026-12-14T21:35:00Z');
  const upgraded = f.open(readProductionSources({}));
  await upgraded.start();
  await f.until(() => f.scalar("SELECT count(*) FROM matches m JOIN versions v ON v.id=m.version AND v.generation=m.generation "
    + "WHERE m.profile='family' AND json_type(m.match,'$.indicative')='object'") === 1);
  assert.equal(f.scalar("SELECT version FROM delivery WHERE state='pending' AND attempts=0"), oldVersion);
  assert.equal(f.scalar('SELECT count(*) FROM parse_results'), 1);
  assert.equal(f.sends(), 0);
  await upgraded.stop();
});

test('Astra production pricing evaluates committed family quotes, budget fences and potential cards', async t => {
  const cases = ['exact', 'calculated', 'over', 'unknown-child', 'missing-fees', 'missing-occupancy', 'unknown-departure', 'minimum-over', 'wrong-anchor', 'sibling-proof', 'contradictory-fees', 'conflicting-reviews',
    'fee-exception', 'tariff-exception', 'inventory-negation', 'party-exception', 'supplier-expired', 'direction-exception',
    'struck-price', 'struck-inventory', 'struck-eligibility', 'struck-fees', 'past-trip', 'cutoff-exact', 'cutoff-floor'] as const;
  const stage1 = createStage1HostPorts().stage1;
  const parse = Object.assign(async (message: RawSourceMessage) => {
    const outcome = await stage1.parse(message, { signal: new AbortController().signal });
    assert.equal(outcome.status, 'result');
    assert.notEqual(outcome.result.status, 'retryable-failure');
    return outcome.result as ReturnType<typeof parsed>;
  }, { version: stage1.version });
  const entries = await Promise.all(cases.map(async (kind, i) => {
    const big = kind === 'calculated';
    const minimum = kind === 'unknown-child' || kind === 'minimum-over' || kind === 'cutoff-floor';
    const amount = kind === 'over' ? '270 000' : kind === 'minimum-over' ? '130 000'
      : minimum ? '90 000' : big ? '3 000' : '220 000';
    const party = { adults: big ? 4 : 2, children: 1 };
    const priced = amount + (big ? ' €' : ' ₽') + (minimum ? ' за взрослого' : ' за группу') + ' за весь период';
    const composition = kind === 'party-exception'
      ? 'Группа из 2 взрослых и 1 ребёнка приведена для примера. Цена относится к составу 4 взрослых и 1 ребёнок.'
      : big ? 'Группа из 4 взрослых и 1 ребёнка.' : 'Группа из 2 взрослых и 1 ребёнка.';
    const familyRoom = 'Семейный номер для 2 взрослых и 1 ребёнка.';
    const doubleRoom = 'Второй номер для 2 взрослых без детей.';
    const inventory = kind === 'inventory-negation' ? 'Номер пока не доступен по этому тарифу.' : big ? 'Оба номера доступны вместе по этому тарифу.' : 'Номер доступен по этому тарифу.';
    const applicability = kind === 'tariff-exception'
      ? 'Тариф общедоступен, однако применяется исключительно при оплате картой поставщика.'
      : 'Тариф общедоступен и применим к указанному размещению.';
    const adults = 'Допустимый возраст взрослых 18–99 лет на протяжении поездки.';
    const children = 'Допустимый возраст детей 2–11 лет на протяжении поездки.';
    const fees = kind === 'fee-exception' ? 'Цена включает все сборы, кроме курортного сбора, взимаемого при заселении.'
      : kind === 'missing-fees' ? 'Сборы уточняйте.' : 'Цена включает все сборы. Дополнительных платежей в рамках предложения нет.';
    const directionClaim = kind === 'direction-exception' ? 'Тариф не включает перелёт туда-обратно.'
      : 'Тариф включает перелёт туда-обратно.';
    const hasDirection = kind === 'direction-exception' || kind === 'exact';
    const extra = hasDirection ? [directionClaim]
      : kind === 'supplier-expired' ? ['Предложение действует до 14.12.2026 21:15 UTC.']
        : kind === 'contradictory-fees' ? ['Топливный сбор оплачивается отдельно.'] : [];
    const near = kind === 'cutoff-exact' || kind === 'cutoff-floor';
    const first = kind === 'past-trip' ? '2026-12-10' : near ? '2026-12-15' : '2027-02-01';
    const last = kind === 'past-trip' ? '2026-12-13' : near ? '2026-12-22' : '2027-02-08';
    const flight = kind === 'unknown-departure' ? '' : `вылет ${first}; обратно ${last}; `
      + (kind === 'direction-exception' ? '' : 'туда-обратно; ');
    const text = [`Тур: Египет; ${flight}заезд ${first}; выезд ${last}; ${priced}`,
      composition, familyRoom, ...(big ? [doubleRoom] : []), inventory, applicability, adults, children,
      ...(kind === 'sibling-proof' ? [''] : []), fees, ...extra].join('\n');
    const marked = new Map([
      ['struck-price', amount], ['struck-inventory', inventory], ['struck-eligibility', applicability], ['struck-fees', fees],
    ]).get(kind);
    const observedAt = '2026-12-14T21:00:00Z';
    const message = normalizeTelegramMessage(new Api.Message({
      id: 1, peerId: new Api.PeerChannel({ channelId: returnBigInt(i + 1) }),
      message: text, date: Date.parse(kind === 'past-trip' ? '2026-12-09T12:00:00Z' : observedAt) / 1000,
      media: kind === 'struck-fees' || kind === 'struck-eligibility' ? new Api.MessageMediaPhoto({}) : undefined,
      // A single interior code unit is enough to invalidate a statement.
      entities: marked ? [new Api.MessageEntityStrike({ offset: text.indexOf(marked) + 1, length: 1 })] : [],
    }), observedAt);
    const { revision } = message;
    const field = message.caption === undefined ? 'text' : 'caption';
    const result = await parse(message);
    assert.equal(result.candidates.length, 1, kind);
    const [candidate] = result.candidates;
    const source: AttributedCandidate = { ref: { revision, parserVersion: result.parserVersion, candidateIndex: 0 }, candidate };
    assert.equal(candidate.terms.quote?.eligibility.kind, 'unknown');
    assert.equal(candidate.terms.quote.feeCoverage, 'unknown');
    assert.equal(candidate.terms.quote.quotedParty, undefined);
    assert.equal(candidate.terms.quote.basis.kind, minimum ? 'adult' : 'group');
    function locator(value: string) {
      const start = text.indexOf(value);
      assert.ok(start >= 0);
      return { kind: 'text' as const, field, span: { start, end: start + value.length } };
    }
    const anchor = candidate.quoteEvidence?.original.locators[0];
    assert.equal(anchor?.kind, 'text');
    const { kind: locatorKind, field: anchorField, span } = anchor;
    const attestation = {
      publicPost: `https://t.me/fixture_supplier_${i + 1}/1`, candidateDigest: familyCandidateDigest(source), reviewedAt: message.observedAt,
      quote: {
        original: kind === 'wrong-anchor' ? locator(applicability) : { kind: locatorKind, field: anchorField, span },
        validUntil: '2026-12-16T00:00:00Z',
        applicability: locator(applicability),
        ...(hasDirection && { direction: { value: 'round-trip', evidence: locator(directionClaim) } }),
        party: minimum ? undefined : { value: party, evidence: locator(composition) },
        allChargesIncluded: kind === 'missing-fees' ? undefined : locator(fees),
      },
      household: { ...party, evidence: locator(composition) }, inventory: locator(inventory),
      adultAge: { min: 18, max: 99, evidence: locator(adults) }, childAge: { min: 2, max: 11, evidence: locator(children) },
      rooms: [
        ...(big ? [{ propertyId: 'fixture-hotel', roomId: 'double', occupancyId: 'two-adults', adults: 2, children: 0,
          evidence: locator(doubleRoom) }] : []),
        { propertyId: 'fixture-hotel', roomId: 'family', occupancyId: 'two-plus-one', adults: 2, children: 1,
          evidence: locator(familyRoom) },
      ],
      quoteScopeId: 'fixture-' + kind,
    };
    return { kind, message, attestation };
  }));

  function household(id: string, adults: number, showPotentialOffers = false): SearchProfile {
    const adultsInHousehold = Array.from({ length: adults }, (_, i) => ({
      id: 'a' + i, role: 'adult' as const, age: { kind: 'age' as const, years: 35, asOf: '2027-02-01' },
    }));
    const travelers = [...adultsInHousehold, { id: 'c', role: 'child' as const,
      age: { kind: 'age' as const, years: 7, asOf: '2027-02-01' } }];
    return { ...profile, id, travelers, showPotentialOffers, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
      hard: { departureDates: { from: '2027-02-01', to: '2027-02-20' },
        totalBudget: { amount: adults === 4 ? '350000' : '240000', currency: 'RUB' } },
      rooms: adults === 4 ? [{ id: '1', travelerIds: ['a0', 'a1'] }, { id: '2', travelerIds: ['a2', 'a3', 'c'] }]
        : [{ id: '1', travelerIds: ['a0', 'a1', 'c'] }],
    };
  }

  const manifest = entries.filter(({ kind }) => kind !== 'missing-occupancy').flatMap(({ kind, attestation }) =>
    kind === 'conflicting-reviews' ? [attestation, { ...attestation, quoteScopeId: 'second-review' }] : [attestation]);
  const appliedPeers = new Map<string, string>();
  const pricing = readProductionPricing(JSON.stringify(manifest), username => appliedPeers.get(username));
  const f = fixture(t, undefined, parse, pricing);
  let fxDay = '14.12.2026';
  const cbr = { currencies: ['EUR'], fetch: async () => cbrXml(fxDay, '100') };
  const host = f.open({ cbr });
  await host.start();
  const small = household('small', 2, true);
  for (const value of [small, household('large', 4, true), household('strict', 2),
    { ...household('other-hard', 2, true), hard: { ...small.hard, originAirports: ['LED'] } }]) {
    assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: value, expectedRevision: null }));
  }
  for (const { kind, message } of entries) {
    if (kind !== 'cutoff-exact' && kind !== 'cutoff-floor') host.ingest.acceptMessage(message);
  }
  await f.until(() => f.scalar("SELECT count(*) FROM matches WHERE profile IN ('small','large','strict','other-hard')") === (cases.length - 3) * 4);
  assert.equal(f.scalar("SELECT count(*) FROM inbox WHERE message LIKE '%MessageEntityStrike%'"), 4);
  const db = new Database(f.path, { readonly: true });
  t.after(() => db.close());
  const match = (kind: typeof cases[number], profileId = 'small') => {
    const peer = entries.find(entry => entry.kind === kind)!.message.revision.post.peerId;
    const row = db.prepare("SELECT m.match FROM matches m JOIN versions v ON m.version=v.id AND m.generation=v.generation "
      + "JOIN appearances a ON a.version=v.id AND a.active=1 WHERE m.profile=? "
      + "AND json_extract(a.offer,'$.contributions[0].ref.revision.post.peerId')=?").pluck().get(profileId, peer);
    return typeof row === 'string' ? JSON.parse(row) as OfferMatch : undefined;
  };
  for (const [kind, status, estimate] of [
    ['exact', 'eligible', 'confirmed'], ['over', 'ineligible', 'confirmed'], ['minimum-over', 'ineligible', 'lower-bound'],
    ['unknown-child', 'needs-evidence', 'lower-bound'], ['missing-fees', 'needs-evidence', 'lower-bound'],
    ['missing-occupancy', 'needs-evidence', 'unknown'], ['wrong-anchor', 'needs-evidence', 'unknown'],
    ['sibling-proof', 'needs-evidence', 'unknown'], ['contradictory-fees', 'needs-evidence', 'unknown'],
    ['conflicting-reviews', 'needs-evidence', 'unknown'], ['fee-exception', 'needs-evidence', 'unknown'],
    ['tariff-exception', 'needs-evidence', 'unknown'], ['inventory-negation', 'needs-evidence', 'unknown'],
    ['party-exception', 'needs-evidence', 'unknown'], ['supplier-expired', 'needs-evidence', 'unknown'],
    ['direction-exception', 'needs-evidence', 'unknown'],
    ['struck-price', 'needs-evidence', 'unknown'], ['struck-inventory', 'needs-evidence', 'unknown'],
    ['struck-eligibility', 'needs-evidence', 'unknown'], ['struck-fees', 'needs-evidence', 'unknown'],
    ['past-trip', 'ineligible', 'unknown'],
  ] as const) {
    assert.equal(match(kind)?.status, status, kind);
    assert.equal(match(kind)?.estimate.status, estimate, kind);
  }
  const calculated = match('calculated', 'large');
  assert.equal(calculated?.status, 'eligible');
  assert.equal(calculated.estimate.status, 'calculated');
  assert.deepEqual(calculated.estimate.total, { amount: '300000', currency: 'RUB' });
  assert.equal(calculated.estimate.inputs[0].candidate.terms.quote?.eligibility.kind, 'unknown');
  assert.deepEqual(calculated.estimate.allocations[0].roomParties, [{ adults: 2, children: 0 }, { adults: 2, children: 1 }]);
  assert.equal(match('unknown-departure'), undefined);
  assert.equal(host.owner.listOffers({ profileId: 'small' }).offers.length, 1);
  let viewTime = f.clock;
  const verify = new TravelStore(f.path, { clock: () => viewTime(), familyReviewCurrent: pricing.familyReviewCurrent,
    rubBudgetRate: (currency, asOf) => matchingRate(host.sources.rateFor, currency, 'RUB', asOf) });
  const display = () => verify.pageOwnerOfferDetails('101', { profileId: 'small' }).offers;
  try {
    const potential = display().filter(card => card.matches[0].match.status === 'needs-evidence');
    assert.equal(potential.length, 2);
    assert.equal(match('exact', 'large')?.status, 'ineligible');
    assert.equal(match('exact', 'large')?.reasons.some(reason => reason.constraint === 'familySuitability' && reason.outcome === 'unmet'), true);
    assert.ok(verify.pageOwnerOfferDetails('101', { profileId: 'large' }).offers.every(
      card => card.matches[0].match.status === 'eligible'));
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'strict' }).offers.length, 1);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'other-hard' }).offers.length, 0);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'small', history: true }).offers.length, 1);
    const rendered = projectOfferCard(offerCardInput(potential[0])).body;
    assert.match(rendered, /потенциальный вариант, бюджет не подтверждён/);
    assert.doesNotMatch(rendered, /Бронирование/);
    const ports = createSQLiteBotPorts(verify, { ownerUserId: () => 101, configuredChatId: () => 101 }, {
      previewManualImport: async () => ({ fields: [], gaps: [] }),
      diagnostics: async () => '',
    });
    const best = verify.pageOwnerOfferDetails('101', { profileId: 'small', order: 'best' }).offers;
    assert.equal(best[0].matches[0].match.status, 'eligible');
    const reviewedVersion = best[0].selection.versionId;
    const manifestPath = join(f.path, '..', 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const audit = auditQuotes(f.path, reviewedVersion, manifestPath, '2026-12-14T21:30:00Z');
    assert.equal(audit[0].validationScope, 'committed-structure-only');
    assert.deepEqual(audit[0].quoteLocator, entries[0].attestation.quote.original);
    assert.equal(audit[0].reviews[0].evidence, 'resolved');
    for (const [kind, verdict] of [
      ['fee-exception', 'unresolved'], ['tariff-exception', 'unresolved'], ['inventory-negation', 'unresolved'],
      ['party-exception', 'unresolved'], ['supplier-expired', 'expired'], ['direction-exception', 'unresolved'],
      ['conflicting-reviews', 'conflict'], ['past-trip', 'expired'],
      ['struck-price', 'unresolved'], ['struck-inventory', 'unresolved'],
      ['struck-eligibility', 'unresolved'], ['struck-fees', 'unresolved'],
    ] as const) {
      const versionId = match(kind)!.versionId;
      const inspected = auditQuotes(f.path, versionId, manifestPath, '2026-12-14T21:30:00Z')[0];
      assert.ok(inspected.reviews.every(row => row.evidence === verdict), kind);
    }
    const capped = auditQuotes(f.path, match('supplier-expired')!.versionId, manifestPath, '2026-12-14T21:10:00Z')[0];
    assert.deepEqual(capped.reviews[0], { evidence: 'resolved', validUntil: '2026-12-14T21:15:00Z' });
    assert.ok(auditQuotes(f.path, 'recent').length <= 12);
    assert.equal(auditQuotes(f.path, reviewedVersion, manifestPath, '2026-12-16T00:00:00Z')[0].reviews[0].evidence, 'expired');
    assert.doesNotMatch(JSON.stringify(audit), /Тариф|fixture_supplier|-100|dateOfBirth/);
    viewTime = () => Date.parse('2026-12-16T00:00:00Z');
    assert.equal(display().length, 0);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'small', history: true }).offers.length, 1);
    viewTime = f.clock;
    const comparable = [best[0], potential[0]].map(card => offerCardInput(card).actionId!);
    const comparison = await ports.offers.compare(actor, comparable);
    assert.match(comparison, /Ориентировочное сравнение[\s\S]*220000 RUB[\s\S]*бюджет не подтверждён/);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 1
      && f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
    const pending = f.scalar("SELECT version FROM delivery WHERE state='pending'");
    const pendingCard = verify.pageOwnerOfferDetails('101').offers.find(card => card.selection.versionId === pending)!;
    const pendingInput = offerCardInput(pendingCard);
    const pendingAlias = 'fixture_supplier_' + pendingCard.offer.contributions[0].ref.revision.post.peerId.slice(4);
    assert.ok(await ports.offers.get(actor, pendingInput.actionId!));
    appliedPeers.set(pendingAlias, '-100999');
    assert.equal(await ports.offers.get(actor, pendingInput.actionId!), null);
    assert.match(await ports.offers.compare(actor, [pendingInput.actionId!]), /недоступно/);
    const change = await ports.mutate(actor, { kind: 'offer-disposition', id: pendingInput.actionId!, disposition: 'favorite' }, 'late-alias');
    assert.notEqual(change.status, 'applied');
    assert.ok(verify.pageOwnerOfferDetails('101', { history: true }).offers.some(card => card.selection.versionId === pending));
    f.setTime('2026-12-14T21:31:00Z');
    await delay(100);
    assert.equal(f.sends(), 1);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0"), 1);
    appliedPeers.delete(pendingAlias);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 2);
    assert.equal(f.scalar('SELECT count(*) FROM delivery'), 2);

    assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: { ...small, showPotentialOffers: false }, expectedRevision: 1 }));
    assert.equal(display().length, 0);
    await f.until(() => display().length === 1);
    await host.stop();
    const restarted = f.open({ cbr });
    await restarted.start();
    assert.equal(display().length, 1);
    assert.equal(f.scalar('SELECT count(*) FROM delivery'), 2);

    const cutoffProfile: SearchProfile = {
      ...household('cutoff', 2, true),
      hard: { ...small.hard, departureDates: { from: '2026-12-15', to: '2026-12-15' } },
      notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '00:00' } },
    };
    assert.ok(restarted.owner.changeProfile({ kind: 'upsert', profile: cutoffProfile, expectedRevision: null }));
    for (const { kind, message } of entries) {
      if (kind === 'cutoff-exact' || kind === 'cutoff-floor') restarted.ingest.acceptMessage(message);
    }
    await f.until(() => match('cutoff-exact', 'cutoff')?.status === 'eligible' && match('cutoff-floor', 'cutoff')?.status === 'needs-evidence');
    const cutoffCards = verify.pageOwnerOfferDetails('101', { profileId: 'cutoff' }).offers;
    const cutoffExact = cutoffCards.find(card => card.matches[0].match.status === 'eligible')!;
    const cutoffFloor = cutoffCards.find(card => card.matches[0].match.status === 'needs-evidence')!;
    const exactReview = cutoffExact.matches[0].match.estimate;
    assert.equal(exactReview.status, 'confirmed');
    assert.equal(exactReview.quoteReview?.validUntil, '2026-12-15T00:00:00Z');
    const atCutoff = Date.parse('2026-12-15T00:00:00Z');
    const scope = { ownerId: '101', profileId: 'cutoff', profileRevision: 1, asOf: '2026-12-14T21:31:00Z' };
    assert.equal(hasStoredBudgetMatch(f.path, scope, cutoffFloor.offer, pricing.familyReviewCurrent, atCutoff - 1), true);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0") === 1);
    assert.equal(auditQuotes(f.path, cutoffExact.selection.versionId, manifestPath, '2026-12-14T23:59:59Z')[0].reviews[0].evidence, 'resolved');

    f.setTime('2026-12-15T00:00:00Z');
    assert.equal(hasStoredBudgetMatch(f.path, scope, cutoffFloor.offer, pricing.familyReviewCurrent, atCutoff), false);
    assert.deepEqual(restarted.owner.listOffers({ profileId: 'cutoff' }).offers, []);
    assert.deepEqual(verify.pageOwnerOfferDetails('101', { profileId: 'cutoff' }).offers, []);
    assert.equal(verify.getOwnerOfferDetails('101', cutoffExact.selection, true, 'cutoff')?.matches[0].match.status, 'eligible');
    assert.equal(auditQuotes(f.path, cutoffExact.selection.versionId, manifestPath, '2026-12-15T00:00:00Z')[0].reviews[0].evidence, 'expired');
    await delay(100);
    assert.equal(f.sends(), 2);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0"), 1);
    await restarted.stop();

    f.setTime('2026-12-15T00:00:01Z');
    const fxDisabled = f.open();
    await fxDisabled.start();
    assert.equal(match('calculated', 'large')?.status, 'eligible');
    assert.equal(fxDisabled.owner.listOffers({ profileId: 'large' }).offers.length, 0);
    const historical = verify.pageOwnerOfferDetails('101', { profileId: 'large', history: true }).offers[0];
    assert.match(await ports.offers.compare(actor, [offerCardInput(historical, true).actionId!]),
      /История[\s\S]*номера 2\+0 \/ 2\+1[\s\S]*100 RUB \(2026-12-14\)/);
    await fxDisabled.stop();

    fxDay = '13.12.2026';
    const next = f.open({ cbr }, undefined, readProductionPricing(JSON.stringify(manifest.filter(row => row.household.adults === 4))));
    await next.start();
    await f.until(() => match('exact')?.estimate.status === 'unknown'
      && match('calculated', 'large')?.estimate.status === 'unknown');
    assert.equal(display().length, 0);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), 2);
    await next.stop();
  } finally {
    verify.close();
  }
});

test('Astra TEZ consent, DOB and single-room fences keep persisted composition evidence private', async t => {
  const f = fixture(t);
  const otherAdult = { ...childProfile.travelers[0], id: 'b' };
  const family = { ...childProfile, tezFamilyConsent: true, travelers: [...childProfile.travelers, otherAdult],
    rooms: [{ id: 'r', travelerIds: ['a', 'b', 'c'] }] };
  const secondFamily = { ...family, id: 'second-family', travelers: family.travelers.map(person =>
    person.role === 'child' ? { ...person, age: { kind: 'dob' as const, dateOfBirth: '2017-04-02' } } : person) };
  const scope = { cityId: 521, countryId: 12695, accommodationId: 876543, adults: 2, children: 1 };
  const options = readProductionSources({
    TRIP_TEZ: '1', TRIP_TEZ_PRICE_MAX: '500000', TRIP_TEZ_HOTEL_CLASS_ID: '2569',
    TRIP_TEZ_MEAL_ID: '2424', TRIP_TEZ_FAMILY_ACCOMMODATIONS: JSON.stringify([
      scope, { ...scope, adults: 4, accommodationId: 876544 },
    ]),
  });
  assert.ok(options.tez?.enabled);
  const seeds = [
    family,
    secondFamily,
    { ...family, id: 'no-consent', tezFamilyConsent: undefined },
    { ...family, id: 'multiple-rooms', travelers: [...family.travelers, { ...otherAdult, id: 'd' }, { ...otherAdult, id: 'e' }],
      rooms: [{ id: '1', travelerIds: ['d', 'e'] }, { id: '2', travelerIds: ['a', 'b', 'c'] }] },
    { ...family, id: 'no-date', travelers: family.travelers.map(person => person.role === 'child'
      ? { ...person, age: { kind: 'age' as const, years: 6, asOf: '2027-01-05' } } : person) },
  ];
  const seeded = new TravelStore(f.path);
  try {
    for (const profile of seeds) assert.ok(seeded.saveProfile('101', null, { kind: 'native', profile }));
  } finally {
    seeded.close();
  }
  const requests: number[] = [];
  let unavailableFamily = false;
  const host = f.open({ ...options, tez: { ...options.tez, attempts: 1, async fetch(input, init) {
    assert.equal(new Headers(init?.headers).get('Cache-Control'), 'no-cache, no-store');
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://search.tez-tour.com');
    const birth = url.searchParams.get('birthday1');
    assert.ok(birth === '02.04.2020' || birth === '02.04.2017');
    assert.equal(url.searchParams.has('birthday2'), false);
    assert.equal(url.searchParams.has('familyParty'), false);
    requests.push(Number(url.searchParams.get('accommodationId')));
    const matching = structuredClone(payload.data[0]);
    matching[9] = [[2, 0, 0], [1, 2, 11]];
    if (unavailableFamily && birth === '02.04.2020') matching[12] = 'Нет';
    const wrongBand = structuredClone(matching);
    wrongBand[9] = [[2, 0, 0], [1, 13, 17]];
    const wrongCounts = structuredClone(matching);
    wrongCounts[9] = [[2, 0, 0]];
    return Response.json({ ...payload, data: [matching, wrongBand, wrongCounts] });
  } } });
  await host.start();
  const report = await host.sources.runNow();
  assert.deepEqual(requests, [scope.accommodationId, scope.accommodationId]);
  for (const outcome of ['family-consent-required', 'unsupported-party', 'family-birth-date-required']) {
    assert.equal(report.outcomes[outcome], 1, outcome);
  }
  for (const outcome of ['row-child-band-mismatch', 'row-composition-mismatch', 'candidate-missing-departure-date']) {
    assert.equal(report.outcomes[outcome], 2, outcome);
  }
  await f.until(() => f.scalar('SELECT count(*) FROM projection_results') === 2);
  assert.equal(host.health().pipeline?.queue.partial, 0);
  assert.equal(host.health().pipeline?.queue.projectionPartial, 0);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 2);
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 0);
  assert.equal(f.scalar("SELECT count(DISTINCT json_extract(message,'$.structuredFacts.\"request.familyScope\"')) FROM inbox"), 2);
  const capture = String(f.scalar('SELECT json_group_array(message) FROM inbox'));
  assert.match(capture, /party.childBandsChecked/);
  assert.doesNotMatch(capture + String(f.scalar('SELECT json_group_array(result) FROM parse_results')),
    /2020-04-02|2017-04-02|1992-04-02|birthday|booking|second-family/i);
  assert.equal(await new Promise((resolve, reject) => {
    get({ socketPath: f.socketPath, path: '/ready', agent: false }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    }).once('error', reject);
  }), 200);
  const quotes = host.owner.tezFamilyQuotes();
  assert.deepEqual(quotes.map(quote => quote.profile).sort(), [tezDiagnosticCode(family.id), tezDiagnosticCode(secondFamily.id)].sort());
  for (const quote of quotes) {
    assert.equal(quote.checkIn, '2027-01-05');
    assert.deepEqual(quote.price, { amount: '123456.50', currency: 'RUB' });
  }
  unavailableFamily = true;
  f.setTime('2026-12-14T21:31:00Z');
  await host.sources.runNow();
  assert.deepEqual(host.owner.tezFamilyQuotes().map(quote => quote.profile), [tezDiagnosticCode(secondFamily.id)]);
  await host.stop();
  let changedAccommodationRequests = 0;
  const reopened = f.open({ ...options, tez: { ...options.tez, attempts: 1,
    familyAccommodations: [{ ...scope, accommodationId: 876545 }],
    async fetch(input) {
      assert.equal(new URL(String(input)).searchParams.get('accommodationId'), '876545');
      changedAccommodationRequests++;
      return new Response('', { status: 503 });
    },
  } });
  await reopened.start();
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
  await reopened.sources.runNow();
  assert.equal(changedAccommodationRequests, 2);
  f.setTime('2027-01-31T21:31:00Z');
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
  const childChanged = { ...family, travelers: family.travelers.map(person =>
    person.role === 'child' ? { ...person, age: { kind: 'dob' as const, dateOfBirth: '2020-05-02' } } : person) };
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', profile: childChanged, expectedRevision: 1 }));
  const changed = reopened.owner.listProfiles().find(row => row.profileId === family.id);
  assert.ok(changed?.data.kind === 'native');
  assert.equal(changed.data.profile.tezFamilyConsent, false);
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', profile: { ...secondFamily, tezFamilyConsent: false }, expectedRevision: 1 }));
  assert.equal((await reopened.sources.runNow()).outcomes['family-consent-required'], 3);
  assert.equal(requests.length, 4);
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
});
