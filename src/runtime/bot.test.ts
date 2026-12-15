import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Bot } from 'grammy';
import type { Chat, Message } from 'grammy/types';
import type { SearchProfile } from '../domain';
import { now, iso, raw, parsed } from '../services/travelTestFixtures';
import { TravelStore } from '../storage';
import { createBotRuntimeAttachment, createSQLiteBotPorts, openBotRuntime, type BotRuntimeOptions } from './bot';
import { createTravelLifecycle } from './lifecycle';

const owner = { id: 101, first_name: 'Owner', is_bot: false } as const;
const stranger = { ...owner, id: 102 };
const chat: Chat.PrivateChat = { id: owner.id, type: 'private', first_name: 'Owner' };
const botInfo = {
  id: 999, is_bot: true, first_name: 'Bot', username: 'fixture_bot', can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
  has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
} as const;
const actor = { ownerUserId: owner.id, chatId: chat.id };
const ownerId = String(owner.id);
const profile: SearchProfile = {
  id: 'family', hard: {}, preferred: {},
  travelers: [{ id: 'adult', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
  rooms: [{ id: 'room', travelerIds: ['adult'] }], notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
};
const preferences = { name: 'Семья', enabled: true, instantExceptionalDeals: false };
const save = (expectedRevision: string | null, value = { ...preferences, profile }) =>
  ({ kind: 'save-profile', expectedRevision, value } as const);

type Outgoing = { text: string; parse_mode?: string; reply_markup?: {
  inline_keyboard?: { text: string; callback_data?: string }[][];
} };
type ReplyTarget = Message.TextMessage & { reply_to_message: undefined };

function fixture(t: TestContext, separateProfiles = false) {
  const dir = mkdtempSync(join(tmpdir(), 'f2-runtime-'));
  const path = join(dir, 'runtime.sqlite');
  let time = now;
  let sequence = 0;
  let configured: number | null = chat.id;
  let reply: 'ok' | '429' | 'wrong-chat' = 'ok';
  const sent: { payload: Outgoing; message: ReplyTarget }[] = [];
  const sends: Outgoing[] = [];
  const legacy: string[] = [];
  const signals: unknown[] = [];
  const reloads: number[] = [];
  const options: BotRuntimeOptions = {
    path, authorization: { ownerUserId: () => owner.id, configuredChatId: () => configured },
    pipeline: { globalIntervalMs: 1, recipientIntervalMs: 1, baseRetryMs: 10, maxRetryMs: 100 },
    local: {
      previewManualImport: async () => ({ fields: [], gaps: [] }),
      diagnostics: async () => 'Проверка F2',
      reloadSources: async (_actor, snapshot) => { reloads.push(snapshot.generation); },
    },
    travel: {
      clock: () => time, jitter: () => 0.5,
      verifyCanonicalIdentity: () => true,
      verifyTransportPermalink: (message, link) => message.links.includes(link),
      parser: { version: 'fixture-1', async parse(message) {
        const peer = Number(message.revision.post.peerId);
        const amount = message.revision.editedAt ? '80' : String(peer * 30 + 90);
        return { status: 'result', result: parsed(message, amount) };
      } },
      intelligence: { evaluate(input) {
        const eligible = !separateProfiles || input.profileId === input.offer.contributions[0].ref.revision.post.peerId;
        return {
          match: { matchId: input.profileId, profileId: input.profileId, versionId: input.offer.versionId,
            status: eligible ? 'eligible' : 'ineligible',
            reasons: eligible ? [] : [{ constraint: 'fixture-source', priority: 'hard', outcome: 'unmet', explanation: 'Другой источник' }],
            estimate: { status: 'unknown', explanation: 'Нет данных о доплатах для семьи' } },
          score: { status: 'sparse', observationIds: [], explanation: 'Недостаточно цен' },
          rank: Number(input.offer.terms.quote?.original.kind === 'exact' ? input.offer.terms.quote.original.amount.amount : 0),
          drop: { status: 'incomparable' },
        };
      } },
    },
  };
  function open() {
    const bot = new Bot('offline-token', { botInfo });
    bot.api.config.use(async (_prev, method, rawPayload, signal) => {
      if (method === 'answerCallbackQuery') return { ok: true, result: true } as never;
      assert.equal(method, 'sendMessage');
      const payload = rawPayload as unknown as Outgoing;
      const claims = payload.parse_mode === 'HTML';
      if (claims) {
        sends.push(payload);
        signals.push(signal);
        if (reply === '429') return { ok: false, error_code: 429, description: 'retry',
          parameters: { retry_after: 7 } } as never;
      }
      const message: ReplyTarget = { message_id: ++sequence, date: Math.floor(Date.now() / 1000),
        from: botInfo, chat: claims && reply === 'wrong-chat' ? { ...chat, id: stranger.id } : chat,
        text: payload.text, reply_to_message: undefined };
      sent.push({ payload, message });
      return { ok: true, result: message } as never;
    });
    const runtime = openBotRuntime(bot, options);
    bot.command('status', () => { legacy.push('status'); });
    runtime.pipeline.start();
    return { runtime, bot };
  }
  let { runtime, bot } = open();
  t.after(async () => {
    await runtime.pipeline.stop();
    runtime.storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function latest() { return sent.at(-1)!; }
  function button(label: string, item = latest()) {
    const control = item.payload.reply_markup?.inline_keyboard?.flat().find(({ text }) => text === label);
    assert.ok(control?.callback_data, `Expected ${label} on ${item.payload.text}`);
    return control.callback_data;
  }
  async function message(text: string, from: typeof owner | typeof stranger = owner, target?: ReplyTarget) {
    const message_id = ++sequence;
    await bot.handleUpdate({ update_id: message_id, message: { message_id, date: Math.floor(Date.now() / 1000),
      from, chat, text, reply_to_message: target,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}),
    } });
  }
  async function click(label: string, item = latest(), from: typeof owner | typeof stranger = owner) {
    const update_id = ++sequence;
    await bot.handleUpdate({ update_id, callback_query: {
      id: String(update_id), chat_instance: 'private', from, message: item.message, data: button(label, item),
    } });
  }
  return {
    path, options, latest, message, click, sent, sends, legacy, signals, reloads,
    get runtime() { return runtime; },
    get ports() { return createSQLiteBotPorts(runtime.storage, options.authorization, options.local, () => time); },
    reply(value: typeof reply) { reply = value; },
    configure(value: number | null) { configured = value; },
    advance(ms: number) { time += ms; },
    at() { return time; },
    outcomes() {
      const db = new Database(path, { readonly: true });
      try {
        const rows = db.prepare('SELECT id FROM delivery ORDER BY id').all() as { id: string }[];
        return rows.map(({ id }) => runtime.storage.getDeliveryOutcome(ownerId, id));
      } finally {
        db.close();
      }
    },
    async flush(ticks = 15) { for (let i = 0; i < ticks; i++) { await runtime.pipeline.tick(); time++; } },
    async reopen() {
      await runtime.pipeline.stop();
      runtime.storage.close();
      ({ runtime, bot } = open());
    },
  };
}

test('real grammY profile create, edit, copy and toggle with cross-connection CAS, durable dedupe and migration', async (t) => {
  const f = fixture(t);
  await f.message('/travel', stranger);
  assert.equal(f.sent.length, 0);
  await f.message('/status');
  assert.deepEqual(f.legacy, ['status']);
  await f.message('/travel');
  await f.click('Мои поиски', f.latest(), stranger);
  assert.equal(f.sent.length, 1);
  await f.click('Мои поиски');
  await f.click('Создать поиск');
  await f.click('Пошагово');
  await f.message('Отпуск', owner, f.latest().message);
  await f.message('Таиланд', owner, f.latest().message);
  await f.click('Москва');
  await f.click('Готово');
  for (let step = 0; step < 2; step++) await f.message('-', owner, f.latest().message);
  await f.click('Дальше ⌄');
  await f.click('Начать поиск');
  const [created] = (await f.ports.profiles.list(actor, { limit: 5 })).items;
  assert.equal(created.name, 'Отпуск');
  assert.equal(created.revision, '1');
  assert.equal(created.instantExceptionalDeals, true);
  assert.deepEqual(created.profile.hard.originIds, ['LED', 'MOW']);
  assert.equal(created.profile.notifications.mode.kind, 'instant');
  assert.equal(created.profile.showPotentialOffers, true);
  await f.message('/travel');
  await f.click('Мои поиски');
  await f.click('● Отпуск');
  await f.click('Копировать');
  await f.click('Начать поиск');
  assert.equal((await f.ports.profiles.list(actor, { limit: 5 })).items.length, 2);
  await f.message('/travel');
  await f.click('Мои поиски');
  await f.click('● Отпуск');
  await f.click('Выключить');
  const pending = f.latest();
  const other = new TravelStore(f.path);
  const second = createSQLiteBotPorts(other, f.options.authorization, f.options.local);
  const { revision, ...settings } = created;
  try {
    const results = await Promise.all([
      second.mutate(actor, save(revision, { ...settings, name: 'Новое имя' }), 'edit-one'),
      f.ports.mutate(actor, save(revision, { ...settings, name: 'Старое имя' }), 'edit-two'),
    ]);
    assert.deepEqual(results.map(({ status }) => status), ['applied', 'conflict']);
  } finally {
    other.close();
  }
  await f.click('Подтвердить', pending);
  assert.match(f.latest().payload.text, /Данные изменились/);
  await f.message('/travel');
  await f.click('Мои поиски');
  await f.click('● Новое имя');
  await f.click('Выключить');
  await f.click('Подтвердить');
  await f.reopen();
  assert.deepEqual(await f.ports.profiles.get(actor, created.profile.id),
    { ...settings, name: 'Новое имя', enabled: false, revision: '3' });
  assert.deepEqual(await f.ports.mutate(actor, save(revision, { ...settings, name: 'Новое имя' }), 'edit-one'), { status: 'applied' });
  assert.deepEqual(await f.ports.mutate(actor, save(revision, { ...settings, name: 'Старое имя' }), 'edit-two'), { status: 'conflict' });
  assert.deepEqual(await f.ports.mutate(actor, save(revision, settings), 'edit-one'), { status: 'rejected' });
  assert.equal((await f.ports.profiles.get(actor, created.profile.id))?.revision, '3');

  // Recreate the exact v7 schema in a test file, with the profile rows already present.
  const v7 = join(f.path, '..', 'v7.sqlite');
  new TravelStore(v7).close();
  const seed = new Database(v7);
  seed.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run(ownerId, profile.id, 19, JSON.stringify({ kind: 'native', profile }));
  seed.exec('DROP TABLE owner_requests; DROP TABLE owner_sources; DROP TABLE owner_manual_imports; DROP TABLE runtime_family_pricing; PRAGMA user_version=7');
  seed.close();
  const migrated = new TravelStore(v7);
  assert.equal(migrated.getProfile(ownerId, profile.id)?.revision, 19);
  assert.equal(migrated.applyOwnerMutation(ownerId, 'from-v7', { kind: 'save-profile', profile, preferences, expectedRevision: 19 }), 'applied');
  migrated.close();
  const migratedAgain = new TravelStore(v7);
  assert.deepEqual(migratedAgain.getProfile(ownerId, profile.id)?.data, { kind: 'native', profile, preferences });
  migratedAgain.close();
});

test('current sibling and historical versions stay exact through owner menus, favorites, compare and stale confirmation', async (t) => {
  const f = fixture(t);
  assert.equal((await f.ports.mutate(actor, save(null), 'create')).status, 'applied');
  f.runtime.pipeline.acceptMessage(raw('1'));
  f.runtime.pipeline.acceptMessage(raw('2'));
  await f.flush();
  const recent = await f.ports.offers.list(actor, 'recent', { limit: 1 });
  const next = await f.ports.offers.list(actor, 'recent', { limit: 1, cursor: recent.nextCursor });
  const a = recent.items[0], b = next.items[0];
  assert.ok(a && b);
  assert.equal(a.offer.logicalOfferId, b.offer.logicalOfferId);
  assert.notEqual(a.offer.versionId, b.offer.versionId);
  const best = await f.ports.offers.list(actor, 'best', { limit: 5 });
  const [high, low] = best.items;
  assert.match(f.ports.offers.render(high).body, /150 EUR/);
  assert.match(f.ports.offers.render(low).body, /120 EUR/);
  assert.match(await f.ports.offers.compare(actor, best.items.map((item) => item.actionId!)), /150 EUR[\s\S]*120 EUR/);
  assert.match(await f.ports.offers.explain(actor, low.actionId!), /итог не определён/);
  await assert.rejects(f.ports.offers.get({ ownerUserId: stranger.id, chatId: stranger.id }, low.actionId!));
  await f.message('/travel');
  await f.click('Предложения');
  await f.click('Лучшие');
  await f.click(f.ports.offers.render(high).title);
  assert.match(f.latest().payload.text, /150 EUR/);
  await f.click('В избранное');
  await f.click('Подтвердить');
  assert.equal((await f.ports.offers.list(actor, 'favorites', { limit: 5 })).items.length, 2);
  await f.message('/travel');
  await f.click('Предложения');
  await f.click('Лучшие');
  await f.click(f.ports.offers.render(high).title);
  await f.click('Скрыть');
  const stale = f.latest();
  f.advance(2000);
  f.runtime.pipeline.acceptMessage(raw('2', iso(f.at())));
  await f.flush();
  await f.click('Подтвердить', stale);
  assert.match(f.latest().payload.text, /Данные изменились/);
  assert.equal(await f.ports.offers.get(actor, high.actionId!), null);
  const history = await f.ports.offers.list(actor, 'history', { limit: 5 });
  assert.equal(history.items.length, 3);
  assert.ok(history.items.some(({ offer }) => offer.versionId === high.offer.versionId));
  const remaining = (await f.ports.offers.list(actor, 'recent', { limit: 5 })).items
    .find(({ offer }) => offer.versionId === low.offer.versionId)!;
  assert.equal((await f.ports.mutate(actor, { kind: 'offer-disposition', id: remaining.actionId!, disposition: 'dismiss' }, 'dismiss')).status, 'applied');
  assert.equal((await f.ports.offers.list(actor, 'recent', { limit: 5 })).items.length, 0);
  assert.equal((await f.ports.offers.list(actor, 'history', { limit: 5 })).items.length, 3);
});

test('manual text and links stay owner-only and source reload follows durable CAS', async (t) => {
  const f = fixture(t);
  await f.message('/travel');
  await f.click('Источники');
  await f.click('Добавить источник');
  await f.message('@SampleChannel', owner, f.latest().message);
  await f.click('Подтвердить');
  assert.deepEqual(f.reloads, [1]);
  const [source] = (await f.ports.sources.list(actor, { limit: 5 })).items;
  assert.equal(source.locator, '@samplechannel');
  const disable = { kind: 'set-source-enabled', id: source.id, enabled: false, expectedRevision: source.revision } as const;
  assert.equal((await f.ports.mutate(actor, disable, 'disable')).status, 'applied');
  assert.deepEqual(f.reloads, [1, 2]);
  await f.message('/travel');
  await f.click('Добавить объявление');
  await f.message('Частное объявление', owner, f.latest().message);
  await f.click('Подтвердить');
  await f.message('/travel');
  await f.click('Добавить объявление');
  await f.message('https://example.org/reference', owner, f.latest().message);
  assert.match(f.latest().payload.text, /без загрузки/);
  await f.click('Подтвердить');
  await f.flush();
  await f.reopen();
  assert.equal((await f.ports.mutate(actor, disable, 'disable')).status, 'applied');
  assert.deepEqual(f.reloads, [1, 2, 2]);
  assert.equal((await f.ports.sources.get(actor, source.id))?.revision, '2');
  assert.equal((await f.ports.mutate(actor, { kind: 'remove-source', id: source.id, expectedRevision: '1' },
    'stale-removal')).status, 'conflict');
  assert.equal((await f.ports.mutate(actor, { kind: 'remove-source', id: source.id, expectedRevision: '2' },
    'removal')).status, 'applied');
  assert.equal(await f.ports.sources.get(actor, source.id), null);
  const imports = f.runtime.storage.listOwnerManualImports(ownerId);
  assert.deepEqual(imports.map(({ kind, value }) => [kind, value]).sort(),
    [['link', 'https://example.org/reference'], ['text', 'Частное объявление']]);
  assert.deepEqual(f.runtime.storage.listOwnerManualImports(String(stranger.id)), []);
  const replay = imports[0];
  assert.equal((await f.ports.mutate(actor, { kind: 'manual-import', input: { kind: replay.kind, value: replay.value } },
    replay.request)).status, 'applied');
  assert.equal(f.runtime.storage.listOwnerManualImports(ownerId).length, 2);
  assert.equal(f.runtime.storage.health().jobs.length, 0);
});

test('a real SQLite digest handles 429 across reopen and settles only on a valid grammY receipt', async (t) => {
  const f = fixture(t);
  const notifications = { timeZone: 'UTC', mode: { kind: 'digest', localTime: '12:01' } } as const;
  assert.equal((await f.ports.mutate(actor, save(null, { ...preferences, profile: { ...profile, notifications } }), 'digest')).status, 'applied');
  f.runtime.pipeline.bindRecipient(ownerId, ownerId);
  f.runtime.pipeline.acceptMessage(raw('1'));
  f.runtime.pipeline.acceptMessage(raw('2'));
  await f.flush();
  assert.equal(f.sends.length, 0);
  f.reply('429');
  f.advance(60_000);
  await f.flush(1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.outcomes().length, 2);
  assert.ok(f.outcomes().every((row) => row?.state === 'pending' && row.attempts === 1));
  await f.reopen();
  f.reply('wrong-chat');
  f.advance(6000);
  await f.flush();
  assert.equal(f.sends.length, 1);
  f.advance(1000);
  await f.flush(1);
  assert.equal(f.sends.length, 2);
  assert.ok(f.outcomes().every((row) => row?.priorUnknownAcceptance && row.attempts === 2));
  await f.reopen();
  f.reply('ok');
  f.advance(100);
  await f.flush();
  assert.equal(f.sends.length, 3);
  assert.ok(f.signals.every((signal) => signal instanceof AbortSignal));
  const digest = f.latest();
  assert.match(digest.payload.text, /120 EUR/);
  assert.match(digest.payload.text, /150 EUR/);
  assert.match(digest.payload.text, /итог не определён/);
  assert.match(digest.payload.text, /https:\/\/t\.me\/source1\/1/);
  assert.match(digest.payload.text, /https:\/\/t\.me\/source2\/1/);
  assert.ok(f.outcomes().every((row) => row?.state === 'receipt' && row.attempts === 3
    && row.outcome && 'messageId' in row.outcome && row.outcome.messageId === String(digest.message.message_id)));
  const detailsLabel = digest.payload.reply_markup!.inline_keyboard!.flat().find(({ text, callback_data }) =>
    callback_data && text.includes('Подробнее'))!.text;
  await f.click(detailsLabel, digest, stranger);
  assert.equal(f.latest(), digest);
  await f.click(detailsLabel, digest);
  assert.match(f.latest().payload.text, /Нет данных о доплатах для семьи/);
});

test('unbound delivery waits and a rebound recipient gets no send or receipt', async (t) => {
  const f = fixture(t);
  const notifications = { timeZone: 'UTC', mode: { kind: 'digest', localTime: '12:01' } } as const;
  await f.ports.mutate(actor, save(null, { ...preferences, profile: { ...profile, notifications } }), 'digest');
  f.runtime.pipeline.acceptMessage(raw('1'));
  await f.flush();
  assert.equal(f.outcomes()[0]?.state, 'waiting');
  assert.equal(f.sends.length, 0);
  f.runtime.pipeline.bindRecipient(ownerId, ownerId);
  f.runtime.pipeline.bindRecipient(ownerId, String(stranger.id));
  await f.reopen();
  f.advance(60_000);
  await f.flush();
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.outcomes()[0]?.outcome, { status: 'terminal', reason: 'unauthorized', acceptance: 'rejected' });
  f.configure(null);
  const before = f.sent.length;
  await f.message('/travel');
  assert.equal(f.sent.length, before);
});

test('delivery hydration accepts only the live lease and captured owner, profile revision, version, match and links', async (t) => {
  const f = fixture(t);
  const notifications = { timeZone: 'UTC', mode: { kind: 'digest', localTime: '12:01' } } as const;
  await f.ports.mutate(actor, save(null, { ...preferences, profile: { ...profile, notifications } }), 'digest');
  f.runtime.pipeline.bindRecipient(ownerId, ownerId);
  f.runtime.pipeline.acceptMessage(raw('1'));
  await f.flush();
  f.advance(60_000);
  const storage = f.runtime.storage;
  const claim = storage.claimDelivery();
  assert.ok(claim);
  const captured = storage.hydrateDeliveryOffer(ownerId, ownerId, claim, claim.versionId, claim.matches);
  assert.equal(captured?.matches[0].score?.status, 'sparse');
  assert.deepEqual(captured?.links, ['https://t.me/source1/1']);
  assert.equal(captured?.matches[0].match.estimate.status, 'unknown');
  const ref = claim.matches[0];
  for (const change of [
    { matchId: 'unrelated' }, { profileId: 'unrelated' }, { ownerId: String(stranger.id) },
    { revision: ref.revision + 1 }, { generation: ref.generation + 1 },
    { versionId: 'unrelated' }, { links: [] },
  ]) {
    assert.equal(storage.hydrateDeliveryOffer(ownerId, ownerId, claim, claim.versionId, [{ ...ref, ...change }]), undefined);
  }
  assert.equal(storage.hydrateDeliveryOffer(ownerId, ownerId, { ...claim, token: 'unrelated' }, claim.versionId, claim.matches), undefined);
  await f.ports.mutate(actor, save('1', { ...preferences, enabled: false, profile: { ...profile, notifications } }), 'disable');
  assert.equal(storage.hydrateDeliveryOffer(ownerId, ownerId, claim, claim.versionId, claim.matches), null);
});

test('an owner edit after a digest is claimed releases every unsent card and preserves the valid companion', async (t) => {
  const f = fixture(t, true);
  const notifications = { timeZone: 'UTC', mode: { kind: 'digest', localTime: '12:01' } } as const;
  for (const id of ['1', '2']) {
    await f.ports.mutate(actor, save(null, { ...preferences, profile: { ...profile, notifications, id } }), 'profile-' + id);
    f.runtime.pipeline.acceptMessage(raw(id));
  }
  f.runtime.pipeline.bindRecipient(ownerId, ownerId);
  await f.flush();
  f.advance(60_000);
  const dispatch = f.runtime.pipeline.tick();
  assert.equal(f.outcomes().filter(row => row?.state === 'leased').length, 2);
  await f.ports.mutate(actor, save('1', {
    ...preferences, enabled: false, profile: { ...profile, notifications, id: '1' },
  }), 'disable-one');
  await dispatch;
  assert.equal(f.sends.length, 0);
  assert.ok(f.outcomes().every(row => row?.state === 'pending' && row.attempts === 0 && row.outcome === null));
  await f.reopen();
  // Observe the lifecycle's real readiness against the same database while the
  // fixture drives delivery ticks explicitly.
  const monitor = createTravelLifecycle({
    databasePath: f.path, tickIntervalMs: 60_000, pipeline: f.options.pipeline,
    source: { initialLookbackIds: 1 },
    operations: { required: ['db', 'queue', 'parser', 'notifications'] },
    session: {
      acquire: async () => null, activate: async () => assert.fail('Unexpected session activation'),
      release: async () => {}, shutdown: async () => {}, settled: async () => true,
    },
    dependencies: { ...f.options.travel, delivery: { send: async () => assert.fail('Unexpected monitor delivery') } },
  });
  t.after(async () => { await monitor.stop(); await monitor.closed(); });
  await monitor.start();
  f.advance(300_000);
  const backlog = monitor.health();
  assert.equal(backlog.pipeline?.queue.deliveryPending, 1);
  assert.ok((backlog.pipeline?.queue.oldestPendingAgeMs ?? 0) >= 300_000);
  assert.equal(backlog.queuePressure, 'aged');
  const degraded = await monitor.operations.readiness();
  assert.equal(degraded.status.queue, 'degraded');
  assert.equal(degraded.ready, false);
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].text, /150 EUR/);
  assert.doesNotMatch(f.sends[0].text, /120 EUR/);
  assert.deepEqual(f.outcomes().map(row => [row?.state, row?.attempts]).sort(), [['pending', 0], ['receipt', 1]]);
  const stale = monitor.health();
  assert.equal(stale.pipeline?.queue.deliveryPending, 0);
  assert.equal(stale.pipeline?.queue.oldestPendingAgeMs, undefined);
  assert.equal(stale.queuePressure, 'normal');
  const ready = await monitor.operations.readiness();
  assert.equal(ready.status.queue, 'ok');
  assert.equal(ready.ready, true);
});

test('the same grammY Bot reaches downstream legacy middleware and a new owner after reattaching', async (t) => {
  const f = fixture(t);
  const bot = new Bot('offline-token', { botInfo });
  const menus: number[] = [];
  const legacy: number[] = [];
  let update = 0;
  bot.api.config.use(async (_next, method, data) => {
    assert.equal(method, 'sendMessage');
    const { chat_id, text } = data as { chat_id: number; text: string };
    menus.push(chat_id);
    return { ok: true, result: { message_id: menus.length, date: Math.floor(Date.now() / 1000),
      from: botInfo, chat: { ...chat, id: chat_id }, text } } as never;
  });
  const open = (user: typeof owner | typeof stranger) => {
    const runtime = openBotRuntime(bot, { ...f.options, path: join(f.path, '..', 'reattached.sqlite'),
      authorization: { ownerUserId: () => user.id, configuredChatId: () => user.id } });
    t.after(() => {
      runtime.detach();
      runtime.storage.close();
    });
    return runtime;
  };
  const command = (from: typeof owner | typeof stranger, text: string) => bot.handleUpdate({
    update_id: ++update, message: { message_id: update, date: Math.floor(Date.now() / 1000), from,
      chat: { ...chat, id: from.id }, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] },
  });
  const first = open(owner);
  bot.command('status', ctx => { legacy.push(ctx.chat.id); });
  await command(owner, '/travel');
  await command(stranger, '/status');
  assert.deepEqual(menus, [owner.id]);
  assert.deepEqual(legacy, []);

  first.detach();
  first.storage.close();
  await command(stranger, '/status');
  open(stranger);
  await command(stranger, '/travel');
  await command(stranger, '/status');
  assert.deepEqual(menus, [owner.id, stranger.id]);
  assert.deepEqual(legacy, [stranger.id, stranger.id]);
});

test('the lifecycle attaches one real bot store, fences shutdown updates and restarts with durable receipts', async (t) => {
  const f = fixture(t);
  const databasePath = join(f.path, '..', 'attached.sqlite');
  const { authorization, local, travel } = f.options;
  function host(failAttach = false) {
    let parserCalls = 0, transportCalls = 0, telegramClaims = 0, menuReplies = 0, detaches = 0, update = 0;
    let sqlite: TravelStore | undefined;
    let releaseSession!: () => void;
    const sessionStopped = new Promise<void>(resolve => { releaseSession = resolve; });
    const bot = new Bot('offline-token', { botInfo });
    bot.api.config.use(async (_next, method, data, signal) => {
      assert.equal(method, 'sendMessage');
      const { parse_mode, text } = data as { parse_mode?: string; text: string };
      if (parse_mode === 'HTML') {
        telegramClaims++;
        assert.ok(signal);
      } else {
        menuReplies++;
      }
      return { ok: true, result: { message_id: 99, date: Math.floor(Date.now() / 1000), chat, from: botInfo, text } } as never;
    });
    const attachment = createBotRuntimeAttachment(bot, { authorization, local, clock: travel.clock, pipeline: f.options.pipeline });
    const lifecycle = createTravelLifecycle({
      databasePath, tickIntervalMs: 3, pipeline: attachment.pipeline,
      source: { initialLookbackIds: 1 },
      session: {
        acquire: async () => null, activate: async () => assert.fail('Unexpected session activation'),
        release: async () => {}, shutdown: () => sessionStopped, settled: async () => true,
      },
      dependencies: {
        ...travel,
        parser: { ...travel.parser, parse(...args) { parserCalls++; return travel.parser.parse(...args); } },
        delivery: { send(input) { transportCalls++; return attachment.delivery.send(input); } },
      },
      botAttachment: {
        attach(storage) {
          sqlite = storage;
          attachment.attach(storage);
          if (failAttach) throw new Error('fixture attach failure');
        },
        detach() { detaches++; attachment.detach(); },
      },
    });
    t.after(async () => { releaseSession(); await lifecycle.stop(); await lifecycle.closed(); });
    const menu = () => bot.handleUpdate({ update_id: ++update, message: {
      message_id: update, date: Math.floor(Date.now() / 1000), from: owner, chat, text: '/travel',
      entities: [{ type: 'bot_command', offset: 0, length: 7 }],
    } });
    return { lifecycle, menu, releaseSession, attachment, get sqlite() { assert.ok(sqlite); return sqlite; },
      counts: () => ({ parserCalls, transportCalls, telegramClaims, menuReplies, detaches }) };
  }
  const failed = host(true);
  await assert.rejects(failed.lifecycle.start(), /Travel bot attachment failed/);
  await failed.menu();
  assert.equal(failed.counts().menuReplies, 0);
  failed.releaseSession();
  assert.equal(await failed.lifecycle.closed(), 'stopped');
  assert.equal(failed.counts().detaches, 1);
  assert.throws(() => failed.sqlite.health(), /not open/i);

  const running = host();
  await running.menu();
  assert.equal(running.counts().menuReplies, 0);
  await running.lifecycle.start();
  await running.menu();
  assert.equal(running.counts().menuReplies, 1);
  assert.throws(() => running.attachment.attach(running.sqlite), /already used/);
  const application = running.lifecycle.application();
  application.changeProfile(ownerId, { kind: 'upsert', expectedRevision: null,
    profile: { ...profile, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } } });
  application.bindRecipient(ownerId, ownerId);
  application.acceptMessage(raw('1'));
  for (let attempts = 0; attempts < 200 && !running.sqlite.health().delivery.some(({ state }) => state === 'receipt'); attempts++) {
    f.advance(5);
    await pause(5);
  }
  assert.ok(running.sqlite.health().delivery.some(({ state }) => state === 'receipt'));
  assert.deepEqual(running.counts(), { parserCalls: 1, transportCalls: 1, telegramClaims: 1, menuReplies: 1, detaches: 0 });
  const offer = running.sqlite.listPublished()[0].offer;
  const stopped = running.lifecycle.stop();
  await running.menu();
  assert.equal(running.counts().menuReplies, 1);
  assert.equal(running.counts().detaches, 1);
  assert.equal(running.sqlite.getProfile(ownerId, profile.id)?.revision, 1);
  assert.deepEqual(await running.attachment.delivery.send({
    recipient: { chatId: ownerId }, payload: { kind: 'single', cards: [{ offer, matches: [], priority: 'instant' }] },
    signal: new AbortController().signal, timeoutMs: 10,
  }), { status: 'unsubmitted' });
  running.releaseSession();
  assert.equal(await stopped, 'stopped');
  assert.throws(() => running.sqlite.health(), /not open/i);

  const restarted = host();
  await restarted.lifecycle.start();
  await restarted.menu();
  assert.equal(restarted.counts().menuReplies, 1);
  assert.equal(restarted.sqlite.getProfile(ownerId, profile.id)?.revision, 1);
  assert.deepEqual(restarted.sqlite.health().delivery.map(({ state, count }) => [state, count]), [['receipt', 1]]);
});
