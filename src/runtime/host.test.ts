import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Bot } from 'grammy';
import type { Message } from 'grammy/types';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import type { SearchProfile } from '../domain';
import { matchesFilters } from '../filters/tourFilters';
import { parsed, raw } from '../services/travelTestFixtures';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import type { ParsedTour } from '../types/tour';
import { createTravelHost, type TravelHostOptions } from './host';

const owner = { id: 101, first_name: 'Owner', is_bot: false } as const;
const chat = { id: owner.id, type: 'private', first_name: owner.first_name } as const;
const botInfo = {
  id: 999, is_bot: true, first_name: 'Bot', username: 'fixture_bot', can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
  has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
} as const;
const profile: SearchProfile = {
  id: 'family', hard: {}, preferred: {},
  travelers: [{ id: 'adult', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
  rooms: [{ id: 'room', travelerIds: ['adult'] }], notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
};
const budgetProfile: SearchProfile = {
  ...profile, id: 'budget', hard: { totalBudget: { currency: 'EUR', amount: '600' } },
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for offline travel host');
    await pause(5);
  }
}

function status(socketPath: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    get({ socketPath, path: '/ready', agent: false }, response => {
      response.on('end', () => resolve(response.statusCode));
      response.resume();
    }).once('error', reject);
  });
}

test('grammY owner binding, prepared parse, multiple profiles, verified receipt, durable rematch and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'travel-host-'));
  const databasePath = join(dir, 'travel.sqlite');
  const socketPath = join(dir, 'ops.sock');
  let configured: number | null = null;
  let channels: string[] = [];
  let sequence = 0;
  let parses = 0;
  const resolutions: string[] = [];
  const channelId = returnBigInt(17);
  const handlers = new Set<(update: unknown) => void>();
  const client = {
    floodSleepThreshold: 60,
    addEventHandler(handler: (update: unknown) => void) { handlers.add(handler); },
    removeEventHandler(handler: (update: unknown) => void) { handlers.delete(handler); },
    async getEntity(alias: string) {
      resolutions.push(alias);
      return new Api.Channel({ id: channelId, date: 1, username: alias.slice(1),
        title: 'Offline channel', photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(23) });
    },
    async invoke(request: object) {
      if (request instanceof Api.channels.GetFullChannel) {
        return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({
          id: channelId, pts: 100, about: '', readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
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
  type ReplyTarget = Message.TextMessage & { reply_to_message: undefined };
  const sends: { chatId: number | string; message: ReplyTarget }[] = [];
  const filters = { maxPrice: 120, minNights: 4, departureCities: ['Казань'], arrivalCities: ['  анти  '] };
  const original: ParsedTour = { destination: 'Анталья', departureCities: ['КАЗАНЬ'], price: 120, nights: 4,
    dateStart: '2026-11-01', dateEnd: '2026-11-05', confidence: 1 };
  const misses = { ...original, departureCities: ['Казань '] };
  const options: TravelHostOptions<TelegramSourceClient> = {
    databasePath, config: {
      authorization: { ownerUserId: () => owner.id, configuredChatId: () => configured },
      bindPrivateChat(chatId) { configured = chatId; },
      channels: () => channels,
      legacyFilters: () => filters,
    },
    parsing: { parser: { version: 'fixture-1', async parse(message) {
      parses++;
      return { status: 'result', result: parsed(message) };
    } } },
    matching: { geo: { resolve: () => undefined, contains: () => undefined },
      readLegacyTour: ({ offer }) => offer.contributions[0].ref.revision.post.peerId === '1' ? original : misses },
    itinerary: { airport: () => undefined, verify: () => undefined },
    manual: { previewManualImport: async () => ({ fields: [], gaps: [] }) },
    session: {
      acquire: async () => configured === owner.id ? client : null,
      async activate(authorized, start) { await start(authorized); },
      async release() {},
      async shutdown() {},
      settled: async () => true,
    },
    source: { initialLookbackIds: 2 }, tickIntervalMs: 5, stopTimeoutMs: 1_000,
    pipeline: { globalIntervalMs: 1, recipientIntervalMs: 1 },
    operations: { socketPath, required: ['queue', 'db', 'parser', 'notifications'] },
  };

  function open() {
    const bot = new Bot('offline-token', { botInfo });
    bot.api.config.use(async (_previous, method, payload) => {
      if (method === 'answerCallbackQuery') return { ok: true, result: true } as never;
      assert.equal(method, 'sendMessage');
      const { chat_id, text, reply_markup } = payload as unknown as {
        chat_id: number | string; text: string; reply_markup?: Message.TextMessage['reply_markup'];
      };
      const message: ReplyTarget = {
        message_id: ++sequence, date: Math.floor(Date.now() / 1000), chat, from: botInfo, text, reply_markup,
        reply_to_message: undefined,
      };
      sends.push({ chatId: chat_id, message });
      return { ok: true, result: message } as never;
    });
    const host = createTravelHost(bot, options);
    async function command(text: string, from: number = owner.id) {
      const message_id = ++sequence;
      await bot.handleUpdate({ update_id: message_id, message: {
        message_id, date: 1, from: { ...owner, id: from }, chat, text,
        entities: [{ type: 'bot_command', offset: 0, length: text.length }],
      } });
    }
    async function click(message: Message.TextMessage, data: string, from: number = owner.id) {
      const update_id = ++sequence;
      await bot.handleUpdate({ update_id, callback_query: {
        id: String(update_id), chat_instance: 'private', from: { ...owner, id: from }, message, data,
      } });
    }
    async function press(label: string) {
      const { message } = sends.at(-1)!;
      const button = message.reply_markup?.inline_keyboard?.flat().find(control => control.text === label);
      assert.ok(button && 'callback_data' in button, `Expected ${label}`);
      await click(message, button.callback_data);
    }
    async function reply(text: string) {
      const message_id = ++sequence;
      await bot.handleUpdate({ update_id: message_id, message: {
        message_id, date: Math.floor(Date.now() / 1000), from: owner, chat, text, reply_to_message: sends.at(-1)!.message,
      } });
    }
    return { host, command, click, press, reply };
  }

  let instance = open();
  t.after(async () => {
    await instance.host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const offers = (profileId: string) => instance.host.owner.listOffers({ profileId, limit: 10 }).offers;
  function rows<T>(sql: string) {
    const db = new Database(databasePath, { readonly: true, timeout: 0 });
    try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
  }
  await instance.host.start();
  assert.equal(await status(socketPath), 200);
  await instance.command('/start', 102);
  assert.equal(configured, null);
  await instance.command('/start');
  assert.equal(configured, owner.id);
  assert.match(sends.at(-1)!.message.text, /Активные поиски: 0\nПрежний фильтр: включён/);
  await instance.press('Мои поиски');
  assert.match(sends.at(-1)!.message.text, /Макс. цена: 120 ₽/);
  assert.match(sends.at(-1)!.message.text, /Города вылета: Казань/);
  assert.match(sends.at(-1)!.message.text, /\/filters/);
  assert.doesNotMatch(sends.at(-1)!.message.text, /Профилей пока нет/);
  channels = ['@fixture_channel'];
  await instance.command('/reload');
  assert.deepEqual(resolutions, channels);
  await until(() => instance.host.health().source.checkpointed);
  assert.ok(handlers.size);
  await instance.command('/travel');
  await instance.press('Настройки');
  await instance.press('Источники');
  await instance.press('Добавить источник');
  await instance.reply('@catalog_channel');
  await instance.press('Подтвердить');
  assert.deepEqual(resolutions, ['@fixture_channel', '@fixture_channel', '@catalog_channel']);
  assert.deepEqual(instance.host.owner.listProfiles()[0]?.data, { kind: 'legacy', filters, notifications: 'instant' });
  assert.ok(instance.host.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null }));
  assert.ok(instance.host.owner.changeProfile({ kind: 'upsert', profile: budgetProfile, expectedRevision: null }));
  await instance.command('/travel');
  assert.match(sends.at(-1)!.message.text, /Активные поиски: 2\nПрежний фильтр: включён/);
  assert.match(sends.at(-1)!.message.text, /Каналы мониторинга: 2/);
  await instance.press('Мои поиски');
  assert.match(sends.at(-1)!.message.text, /Прежний фильтр: включён/);
  assert.ok(sends.at(-1)!.message.reply_markup?.inline_keyboard.flat().some(button => button.text === '● family'));
  instance.host.ingest.acceptMessage(raw());
  const notification = () => sends.find(({ message }) => message.reply_markup?.inline_keyboard?.flat()
    .some(button => 'callback_data' in button && button.text.includes('избранное')));
  await until(() => Boolean(notification()) && instance.host.health().pipeline?.queue.deliveryPending === 0);
  const sent = notification()!;
  assert.equal(String(sent.chatId), String(owner.id));
  assert.equal(offers(profile.id).length, 1);
  assert.equal(offers(budgetProfile.id).length, 0);
  assert.equal(offers('legacy').length, Number(matchesFilters(original, filters)));
  assert.deepEqual(rows<{ state: string }>('SELECT state FROM delivery'), [{ state: 'receipt' }]);
  assert.deepEqual(rows<{ status: string; estimate: string }>(`SELECT json_extract(match, '$.status') AS status,
    json_extract(match, '$.estimate.status') AS estimate FROM matches WHERE profile = 'budget'`),
  [{ status: 'needs-evidence', estimate: 'unknown' }]);

  const action = sent.message.reply_markup?.inline_keyboard?.flat().find(button =>
    'callback_data' in button && button.text.includes('избранное'));
  assert.ok(action && 'callback_data' in action);
  configured = 102;
  const sendCount = sends.length;
  await instance.click(sent.message, action.callback_data);
  await instance.command('/travel');
  assert.equal(sends.length, sendCount);
  assert.throws(() => offers(profile.id), /owner unavailable/);
  instance.host.ingest.acceptMessage(raw('2'));
  await until(() => instance.host.health().pipeline?.queue.deliveryDead === 1);
  assert.equal(sends.length, sendCount);
  configured = owner.id;
  await instance.click(sent.message, action.callback_data);
  assert.ok(sends.length > sendCount);
  await instance.command('/travel');
  assert.equal(offers('legacy').length, Number(matchesFilters(original, filters)) + Number(matchesFilters(misses, filters)));

  channels = [];
  await instance.host.reloadSources();
  assert.equal(resolutions.at(-1), '@catalog_channel');
  assert.ok(instance.host.owner.changeProfile({
    kind: 'upsert', profile: { ...budgetProfile, hard: {} }, expectedRevision: 1,
  }));
  assert.equal(await instance.host.stop(), 'stopped');
  assert.equal(handlers.size, 0);
  assert.equal(existsSync(socketPath), false);
  instance = open();
  await instance.host.start();
  await until(() => offers(budgetProfile.id).length === 2);
  await until(() => instance.host.health().source.checkpointed);
  assert.equal(resolutions.at(-1), '@catalog_channel');
  assert.equal(parses, 2);
  assert.equal(sends.filter(({ message }) => message.reply_markup?.inline_keyboard?.flat()
    .some(button => 'callback_data' in button && button.text.includes('избранное'))).length, 1);

  await instance.command('/resetfilters');
  assert.equal(instance.host.owner.listProfiles().some(({ profileId }) => profileId === 'legacy'), false);
  assert.equal(await instance.host.stop(), 'stopped');
  instance = open();
  await instance.host.start();
  assert.equal(instance.host.owner.listProfiles().some(({ profileId }) => profileId === 'legacy'), false);
  assert.equal(offers(profile.id).length, 2);
});
