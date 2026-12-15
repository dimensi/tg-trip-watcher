import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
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
function make(t: TestContext, settings: {
  beforeAlias?(alias: string): void | Promise<void>;
  cold?: boolean;
  beforeConnect?(): void | Promise<void>;
  beforeDestroy?(): void | Promise<void>;
  databasePath?: string;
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
