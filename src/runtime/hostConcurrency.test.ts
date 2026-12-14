import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { Bot, type Api as BotApi } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import { createTravelHost } from './host';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { createSessionConnection } from '../telegram/session';

const info: UserFromGetMe = {
  id: 999, is_bot: true, first_name: 'Bot', username: 'fixture_bot', can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
  has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
};
const id = returnBigInt(17);
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'offline probe deadline');
    await pause(5);
  }
}
function make(t: TestContext, settings: {
  beforeAlias?(alias: string): void | Promise<void>;
  cold?: boolean;
  beforeConnect?(): void | Promise<void>;
  beforeDestroy?(): void | Promise<void>;
  databasePath?: string;
  legacyCity?: string;
  existingBot?: Bot;
  api?(method: string, payload: unknown, signal: Parameters<BotApi['getMe']>[0]): unknown;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'host-probe-'));
  const socketPath = join(dir, 'ops.sock');
  const databasePath = settings.databasePath ?? join(dir, 'app.db');
  const bindings = { chat: 101, channels: ['@first_source'] };
  const aliases = new Set<string>();
  const handlers = new Set<(value: unknown) => void>();
  const client = {
    floodSleepThreshold: 60,
    addEventHandler(handler: (value: unknown) => void) { handlers.add(handler); },
    removeEventHandler(handler: (value: unknown) => void) { handlers.delete(handler); },
    async getEntity(alias: string) {
      aliases.add(alias);
      await settings.beforeAlias?.(alias);
      return new Api.Channel({ id: alias === '@remove_source' ? id.add(1) : id, date: 1, username: alias.slice(1),
        title: 'Offline', photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(23) });
    },
    async invoke(request: object) {
      if (request instanceof Api.channels.GetFullChannel) {
        return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({
          id: request.channel instanceof Api.InputChannel ? request.channel.channelId : id,
          pts: 100, about: '', readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
          chatPhoto: new Api.PhotoEmpty({ id: returnBigInt(1) }), notifySettings: new Api.PeerNotifySettings({}), botInfo: [],
        }), chats: [], users: [] });
      }
      if (request instanceof Api.messages.GetHistory) return new Api.messages.Messages({ messages: [], chats: [], users: [] });
      if (request instanceof Api.updates.GetChannelDifference) {
        return new Api.updates.ChannelDifferenceEmpty({ pts: request.pts, final: true });
      }
      assert.fail('Unexpected source RPC');
    },
  } as unknown as TelegramSourceClient;
  let acquisitions = 0;
  const connection = createSessionConnection(() => {
    acquisitions++;
    return { ...client, async destroy() { await settings.beforeDestroy?.(); } };
  }, async () => {
    await settings.beforeConnect?.();
    return true;
  }, () => assert.fail('Unexpected source connection failure'));
  const sessionKey = () => bindings.chat === 101 ? 'fixture-owner-session' : null;
  const bot = settings.existingBot ?? new Bot('offline-fixture', settings.cold ? {} : { botInfo: info });
  if (!settings.existingBot) bot.api.config.use(async (_previous, method, payload, signal) => {
    assert.ok(settings.api, 'Unexpected ' + method);
    return await settings.api(method, payload, signal) as never;
  });
  const host = createTravelHost(bot, {
    databasePath,
    config: {
      authorization: { ownerUserId: () => 101, configuredChatId: () => bindings.chat },
      bindPrivateChat: chat => { bindings.chat = chat; },
      channels: () => bindings.channels,
      legacyFilters: () => ({ departureCities: settings.legacyCity ? [settings.legacyCity] : [], arrivalCities: [] }),
    },
    parsing: { parser: { version: 'probe-v1', async parse(message) {
      return { status: 'result', result: { status: 'success', revision: message.revision, parserVersion: 'probe-v1', candidates: [] } };
    } } },
    matching: { geo: { resolve: () => undefined, contains: () => undefined } },
    itinerary: { airport: () => undefined, verify: () => undefined },
    manual: { previewManualImport: async () => ({ fields: [], gaps: [] }) },
    session: {
      acquire: () => { const key = sessionKey(); return key ? connection.acquire(key) : Promise.resolve(null); },
      activate: (authorized, start) => connection.activate(authorized, sessionKey(), start),
      release: connection.release, shutdown: connection.shutdown, settled: connection.settled,
    },
    source: { initialLookbackIds: 2 }, tickIntervalMs: 5, stopTimeoutMs: 25,
    operations: { socketPath },
  });
  function emit(text: string, channelId = id, messageId = 102) {
    const message = new Api.Message({ id: messageId, peerId: new Api.PeerChannel({ channelId }),
      date: 1800000000, message: text });
    const update = new Api.UpdateNewChannelMessage({ message, pts: messageId, ptsCount: 1 });
    for (const handler of handlers) handler(update);
  }
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, bot, emit, bindings, aliases, socketPath, databasePath, acquisitions: () => acquisitions };
}

test('revocation fences live intake and readiness before a stalled alias RPC settles', async t => {
  const blocker = gate();
  const { host, bindings, aliases, emit, databasePath } = make(t, {
    beforeAlias: alias => alias === '@slow_source' ? blocker.promise : undefined,
  });
  await host.start();
  await until(() => host.health().source.checkpointed);
  bindings.channels.push('@slow_source');
  const previous = host.reloadSources();
  const interrupted = assert.rejects(previous, /source configuration failed/);
  try {
    await until(() => aliases.has('@slow_source'));
    bindings.chat = 102;
    const removal = host.reloadSources();
    assert.equal(host.health().source.monitoring, false);
    assert.equal((await host.operations.readiness()).ready, false);
    emit('captured after recipient revocation');
    blocker.resolve();
    await Promise.all([interrupted, removal]);
    const reader = new Database(databasePath, { readonly: true });
    try {
      assert.equal(reader.prepare("SELECT COUNT(*) FROM inbox WHERE json_extract(message, '$.text') = ?")
        .pluck().get('captured after recipient revocation'), 0);
    } finally {
      reader.close();
    }
  } finally {
    blocker.resolve();
    await interrupted;
  }
});

test('fatal polling makes the host unready and tears down its operations socket', async t => {
  const { host, socketPath } = make(t, { api(method) {
    assert.equal(method, 'deleteWebhook');
    return { ok: false, error_code: 401, description: 'Synthetic failure' };
  } });
  await host.start();
  await until(() => host.health().source.checkpointed);
  assert.equal((await host.operations.readiness()).ready, true);
  await assert.rejects(host.poll(), /Synthetic failure/);
  assert.equal(host.health().polling, 'failed');
  assert.equal((await host.operations.readiness()).ready, false);
  assert.throws(() => host.poll(), /not running/);
  assert.equal(await host.stop(), 'cleanup-failed');
  assert.equal(existsSync(socketPath), false);
});

test('stop aborts and joins initial grammY getMe without starting polling', async t => {
  const started = gate();
  const { host, socketPath } = make(t, { cold: true, api(method, _payload, signal) {
    assert.equal(method, 'getMe');
    started.resolve();
    assert.ok(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Synthetic abort')), { once: true });
    });
  } });
  await host.start();
  const polling = host.poll();
  await started.promise;
  assert.equal(await host.stop(), 'stopped');
  await polling;
  assert.equal(host.health().polling, 'stopped');
  assert.equal(existsSync(socketPath), false);
});

test('invalid startup channels fail startup and tear down the operations socket', async t => {
  const { host, bindings, aliases, socketPath } = make(t);
  bindings.channels = [' @first_source'];
  await assert.rejects(host.start(), /Invalid Telegram channel configuration/);
  assert.equal(await host.stop(), 'stopped');
  assert.equal((await host.operations.readiness()).ready, false);
  assert.equal(existsSync(socketPath), false);
  assert.equal(aliases.size, 0);
});

test('reload reacquires a session using corrected channels after bootstrap failure', async t => {
  const messages: string[] = [];
  const { host, bot, bindings, aliases } = make(t, {
    beforeAlias(alias) { if (alias === '@first_source') throw new Error('Synthetic inaccessible channel'); },
    api(method, payload) {
      assert.equal(method, 'sendMessage');
      messages.push((payload as { text: string }).text);
      return { ok: true, result: { message_id: 2 } };
    },
  });
  await host.start();
  await until(() => aliases.has('@first_source') && !host.health().source.attached);
  bindings.channels = ['@working_source'];
  await bot.handleUpdate({ update_id: 1, message: {
    message_id: 1, date: 1800000000, from: { id: 101, is_bot: false, first_name: 'Owner' },
    chat: { id: 101, type: 'private', first_name: 'Owner' },
    text: '/reload', entities: [{ type: 'bot_command', offset: 0, length: 7 }],
  } });
  assert.deepEqual(messages, ['✅ Подписки перезагружены.']);
  await until(() => host.health().source.checkpointed);
  assert.equal(aliases.has('@working_source'), true);
});

test('startup takes the current catalog after operations socket setup', async t => {
  const { host, bindings, aliases } = make(t);
  const startup = host.start();
  await Promise.resolve();
  assert.equal(host.health().state, 'starting');
  bindings.channels = ['@next_source'];
  await host.reloadSources();
  await startup;
  await until(() => host.health().source.checkpointed);
  assert.deepEqual([...aliases], ['@next_source']);
});

for (const pending of ['drain', 'acquisition'] as const) {
  test(`restored binding resumes the latest catalog after a stale ${pending}`, async t => {
    const entered = gate();
    const finish = gate();
    const hold = () => { entered.resolve(); return finish.promise; };
    const { host, aliases, bindings, acquisitions } = make(t,
      pending === 'drain' ? { beforeDestroy: hold } : { beforeConnect: hold });
    try {
      await host.start();
      if (pending === 'drain') await until(() => host.health().source.checkpointed);
      else await entered.promise;
      bindings.chat = 102;
      const suspension = host.reloadSources();
      if (pending === 'drain') await entered.promise;
      bindings.chat = 101;
      bindings.channels = ['@restored_source'];
      const restoration = host.reloadSources();
      await until(() => host.health().source.desired);
      assert.equal(host.health().source.monitoring, false);
      assert.equal(acquisitions(), 1);
      finish.resolve();
      await Promise.all([suspension, restoration]);
      await until(() => host.health().source.checkpointed);
      assert.equal(acquisitions(), 2);
      assert.equal(aliases.has('@restored_source'), true);
    } finally {
      finish.resolve();
    }
  });
}

test('authorized removal fences intake behind a superseded lookup and retains the durable cursor', async t => {
  const blocker = gate();
  const { host, aliases, bindings, emit, databasePath } = make(t, {
    beforeAlias: alias => alias === '@stalling_source' ? blocker.promise : undefined,
  });
  await host.start();
  await until(() => host.health().source.checkpointed);
  const reader = new Database(databasePath, { readonly: true });
  const cursor = () => reader.prepare(
    "SELECT json_extract(cursor, '$.pts') FROM history WHERE stream LIKE '%:difference'",
  ).pluck().get();
  const before = cursor();
  assert.ok(before);
  bindings.channels.push('@stalling_source');
  const older = assert.rejects(host.reloadSources(), /superseded/);
  try {
    await until(() => aliases.has('@stalling_source'));
    bindings.channels = [];
    const removal = host.reloadSources();
    assert.equal(host.health().source.monitoring, false);
    emit('after authorized removal');
    blocker.resolve();
    await Promise.all([older, removal]);
    assert.equal(reader.prepare("SELECT count(*) FROM inbox WHERE json_extract(message, '$.text') = ?")
      .pluck().get('after authorized removal'), 0);
    assert.equal(cursor(), before);
  } finally {
    blocker.resolve();
    await older;
    reader.close();
  }
});

test('stop cancels the real getUpdates retry-after and joins offset confirmation', async t => {
  const rateLimited = gate();
  const confirming = gate();
  const finishConfirmation = gate();
  const { host, bot, socketPath } = make(t, { async api(method, payload, signal) {
    if (method === 'deleteWebhook') return { ok: true, result: true };
    assert.equal(method, 'getUpdates');
    if ((payload as { offset?: number }).offset === 999) {
      assert.equal(signal, undefined);
      return { ok: true, result: [] };
    }
    if ((payload as { limit?: number }).limit === 1) {
      assert.ok(signal);
      confirming.resolve();
      await finishConfirmation.promise;
      return { ok: true, result: [] };
    }
    rateLimited.resolve();
    return { ok: false, error_code: 429, description: 'Synthetic rate limit', parameters: { retry_after: 2 } };
  } });
  await host.start();
  const polling = host.poll();
  await rateLimited.promise;
  // Let the 429 response settle and the retry timer start.
  await pause(0);
  const stopped = host.stop();
  try {
    await confirming.promise;
    assert.deepEqual(await bot.api.getUpdates({ offset: 999, limit: 1 }), []);
    assert.equal(await Promise.race([polling.then(() => 'joined'), pause(500, 'waiting')]), 'joined');
    assert.equal(await Promise.race([stopped, pause(0, 'waiting')]), 'waiting');
  } finally {
    finishConfirmation.resolve();
  }
  assert.equal(await stopped, 'stopped');
  assert.deepEqual(await bot.api.getUpdates({ offset: 999, limit: 1 }), []);
  assert.equal(existsSync(socketPath), false);
});

test('invalid startup leaves the owner seed and recipient binding available for a corrected restart', async t => {
  const first = make(t, { legacyCity: 'Before' });
  first.bindings.channels = [' @bad_source'];
  await assert.rejects(first.host.start(), /Invalid Telegram channel configuration/);
  assert.equal(await first.host.stop(), 'stopped');
  const reader = new Database(first.databasePath, { readonly: true });
  try {
    assert.equal(reader.prepare('SELECT count(*) FROM seeds').pluck().get(), 0);
    assert.equal(reader.prepare('SELECT count(*) FROM bindings').pluck().get(), 0);
  } finally {
    reader.close();
  }
  const second = make(t, { databasePath: first.databasePath, legacyCity: 'After' });
  await second.host.start();
  const legacy = second.host.owner.listProfiles().find(row => row.data.kind === 'legacy');
  assert.deepEqual(legacy?.data.kind === 'legacy' && legacy.data.filters.departureCities, ['After']);
  assert.equal(await second.host.stop(), 'stopped');
});

test('replacement polling reaches transport on the same Bot after the previous host stops', async t => {
  let webhooks = 0;
  let polls = 0;
  const first = make(t, { api(method, _payload, signal) {
    if (method === 'deleteWebhook') return ++webhooks === 1
      ? { ok: false, error_code: 401, description: 'Synthetic bootstrap failure' }
      : { ok: true, result: true };
    assert.equal(method, 'getUpdates');
    if ((_payload as { offset?: number }).offset === 999) {
      assert.equal(signal, undefined);
      return { ok: true, result: [] };
    }
    assert.ok(signal);
    return ++polls === 1
      ? { ok: false, error_code: 429, description: 'Synthetic rate limit', parameters: { retry_after: 0 } }
      : { ok: false, error_code: 409, description: 'Synthetic long-poll conflict' };
  } });
  await first.host.start();
  await assert.rejects(first.host.poll(), /Synthetic bootstrap failure/);
  assert.equal(await first.host.stop(), 'cleanup-failed');
  assert.deepEqual(await first.bot.api.getUpdates({ offset: 999, limit: 1 }), []);

  const replacement = make(t, { existingBot: first.bot, databasePath: first.databasePath });
  await replacement.host.start();
  try {
    const result = replacement.host.poll().catch((error: unknown) => String(error));
    assert.match(await Promise.race([result.then(value => value ?? 'resolved'), pause(1_000, 'pending')]),
      /Synthetic long-poll conflict/);
    assert.equal(webhooks, 2);
    assert.equal(polls, 2);
    assert.equal(replacement.host.health().polling, 'failed');
    assert.equal((await replacement.host.operations.readiness()).ready, false);
  } finally {
    await replacement.host.stop();
  }
});

test('interactive reply deadlines belong only to the active travel handler on a reused Bot', async t => {
  const replies: { text: string; bounded: boolean }[] = [];
  const first = make(t, { api(method, payload, signal) {
    assert.equal(method, 'sendMessage');
    const { text, chat_id } = payload as { text: string; chat_id: number };
    replies.push({ text, bounded: Boolean(signal) });
    return { ok: true, result: { message_id: replies.length, date: 1, chat: { id: chat_id, type: 'private' }, text } };
  } });
  let id = 0;
  function command(text: string) {
    const from = { id: 101, is_bot: false, first_name: 'Owner' };
    return first.bot.handleUpdate({ update_id: ++id, message: {
      message_id: id, date: 1, from, chat: { id: from.id, first_name: from.first_name, type: 'private' },
      text, entities: [{ type: 'bot_command', offset: 0, length: text.length }],
    } });
  }
  await first.host.start();
  // Register after attachment to exercise travel middleware's fallthrough.
  first.bot.command('other', async ctx => { await ctx.reply('external'); });
  await command('/other');
  await command('/start');
  assert.equal(await first.host.stop(), 'stopped');
  await command('/other');
  const replacement = make(t, { existingBot: first.bot, databasePath: first.databasePath });
  await replacement.host.start();
  await command('/start');
  assert.deepEqual(replies.map(({ bounded }) => bounded), [false, true, false, true]);
});

test('mixed reload retains healthy intake while fencing removals and a superseded lookup', async t => {
  const blocker = gate();
  const { host, bindings, aliases, emit, databasePath } = make(t, { beforeAlias(alias) {
    if (alias === '@unknown_source') throw new Error('Synthetic lookup failure');
    return alias === '@stalling_source' ? blocker.promise : undefined;
  } });
  bindings.channels = ['@first_source', '@remove_source'];
  await host.start();
  await until(() => host.health().source.checkpointed);
  bindings.channels.push('@stalling_source');
  const stale = assert.rejects(host.reloadSources(), /superseded/);
  const reader = new Database(databasePath, { readonly: true });
  const count = (text: string) => reader.prepare("SELECT count(*) FROM inbox WHERE json_extract(message, '$.text') = ?")
    .pluck().get(text);
  const removedCheckpoint = () => reader.prepare(
    "SELECT json_extract(cursor, '$.pts') FROM history WHERE stream LIKE '%-10018:difference'",
  ).pluck().get();
  const before = removedCheckpoint();
  assert.ok(before);
  try {
    await until(() => aliases.has('@stalling_source'));
    bindings.channels = ['@first_source', '@unknown_source'];
    const mixed = assert.rejects(host.reloadSources(), /source configuration failed/);
    emit('removed while alias is stalled', id.add(1));
    emit('retained while alias is stalled');
    await until(() => count('retained while alias is stalled') === 1);
    blocker.resolve();
    await Promise.all([stale, mixed]);
    assert.equal(host.health().source.monitoring, true);
    assert.equal(host.health().source.checkpointed, true);
    assert.equal((await host.operations.readiness()).status.source, 'degraded');
    emit('retained after the failed lookup', id, 103);
    await until(() => count('retained after the failed lookup') === 1);
    assert.equal(count('removed while alias is stalled'), 0);
    assert.equal(removedCheckpoint(), before);
  } finally {
    blocker.resolve();
    await stale;
    reader.close();
  }
});

test('identical in-flight reloads share the latest desired set while explicit retries still run', async t => {
  const blocked = gate();
  let attempts = 0;
  const { host, bindings, aliases, emit, databasePath } = make(t, { beforeAlias(alias) {
    return alias === '@new_source' && ++attempts === 1 ? blocked.promise : undefined;
  } });
  await host.start();
  await until(() => host.health().source.checkpointed);
  assert.equal((await host.operations.readiness()).status.source, 'ok');

  const reader = new Database(databasePath, { readonly: true });
  try {
    bindings.channels.push('@new_source');
    const first = host.reloadSources();
    await until(() => aliases.has('@new_source'));
    bindings.channels.reverse();
    const duplicate = host.reloadSources();
    assert.equal((await host.operations.readiness()).status.source, 'unavailable');
    assert.equal(host.health().source.monitoring, true);
    emit('retained while adding');
    const seen = reader.prepare("SELECT count(*) FROM inbox WHERE json_extract(message, '$.text') = ?");
    await until(() => seen.pluck().get('retained while adding') === 1);
    blocked.resolve();
    await Promise.all([first, duplicate]);
    assert.equal(attempts, 1);
    await until(() => host.health().source.checkpointed);
    assert.equal((await host.operations.readiness()).status.source, 'ok');

    await host.reloadSources();
    assert.equal(attempts, 2);
  } finally {
    blocked.resolve();
    reader.close();
  }
});

test('an invalid live edit fences a pending addition while retained intake and a valid removal continue', async t => {
  const blocked = gate();
  const { host, bindings, aliases, emit, databasePath } = make(t, { beforeAlias(alias) {
    return alias === '@pending_source' ? blocked.promise : undefined;
  } });
  bindings.channels = ['@first_source', '@remove_source'];
  await host.start();
  await until(() => host.health().source.checkpointed);
  assert.equal((await host.operations.readiness()).status.source, 'ok');

  bindings.channels.push('@pending_source');
  const stale = assert.rejects(host.reloadSources(), /superseded/);
  const reader = new Database(databasePath, { readonly: true });
  const count = (text: string) => reader.prepare("SELECT count(*) FROM inbox WHERE json_extract(message, '$.text') = ?")
    .pluck().get(text);
  try {
    await until(() => aliases.has('@pending_source'));
    bindings.channels = [' @bad_source'];
    await assert.rejects(host.reloadSources(), /Invalid Telegram channel configuration/);
    assert.equal((await host.operations.readiness()).status.source, 'degraded');
    emit('retained on invalid edit');
    await until(() => count('retained on invalid edit') === 1);

    bindings.channels = ['@first_source'];
    const valid = host.reloadSources();
    emit('removed by next valid edit', id.add(1));
    assert.equal((await host.operations.readiness()).status.source, 'degraded');
    blocked.resolve();
    await Promise.all([stale, valid]);
    assert.equal((await host.operations.readiness()).status.source, 'ok');
    assert.equal(count('removed by next valid edit'), 0);
  } finally {
    blocked.resolve();
    await stale;
    reader.close();
  }
});
