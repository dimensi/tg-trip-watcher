import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { Bot, InputFile } from 'grammy';
import type { Message } from 'grammy/types';
import { TravelStore } from '../storage';
import { openOpenAiCosts } from '../reports/openAiCosts';
import { openReportSchedule } from '../reports/schedule';
import { ownerPrivateGate } from './access';
import { registerReports } from './reports';

const owner = { id: 101, is_bot: false, first_name: 'Owner' } as const;
const chat = { id: owner.id, type: 'private', first_name: 'Owner' } as const;
const botInfo = { id: 999, is_bot: true, first_name: 'Fixture', username: 'fixture_bot', can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
  has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false } as const;
const monday = Date.parse('2026-12-07T06:00:00Z');
const day = 86_400_000;
type Button = { text: string; callback_data: string };
type Payload = { chat_id?: number; message_id?: number; text?: string; caption?: string; photo?: unknown;
  media?: { type: string; media: unknown; caption: string }; reply_markup?: { inline_keyboard: Button[][] } };

function fixture(t: TestContext, withCosts = false) {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-reports-'));
  const path = join(directory, 'bot.sqlite');
  let now = monday - 10_000;
  let configured: number | null = owner.id;
  let sequence = 20;
  let output: 'ok' | 'timeout' | '429' | '400' | '413' = 'ok';
  let render: 'ok' | 'error' | 'pause' = 'ok';
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const renderStarted = new Promise<void>(resolve => { entered = resolve; });
  const store = new TravelStore(path, { clock: () => now });
  let schedule = openReportSchedule(path);
  let costSchedule = withCosts ? openReportSchedule(path, true) : undefined;
  const costs = withCosts ? openOpenAiCosts(join(directory, 'costs.sqlite'), () => now) : undefined;
  store.bindRecipient(String(owner.id), String(owner.id));
  for (const [id, name] of [['a', 'Семья'], ['b', 'Поездка вдвоём']]) {
    store.saveProfile(String(owner.id), null, { kind: 'native',
      preferences: { name, enabled: true, instantExceptionalDeals: false },
      profile: { id, hard: {}, preferred: {},
        travelers: [{ id: 'adult', role: 'adult', age: { kind: 'dob', dateOfBirth: '1990-01-01' } }],
        rooms: [{ id: 'room', travelerIds: ['adult'] }],
        notifications: { mode: { kind: 'off' }, timeZone: 'Europe/Moscow' } },
    });
  }
  const messages = new Map<number, Message>();
  const calls: { method: string; data: Payload }[] = [];
  const access = { ownerUserId: () => owner.id, configuredChatId: () => configured };
  const open = () => {
    const bot = new Bot('offline-token', { botInfo });
    bot.api.config.use(async (_previous, method, payload) => {
      const data = payload as unknown as Payload;
      calls.push({ method, data });
      if (method === 'answerCallbackQuery') return { ok: true, result: true } as never;
      if (output === '429' || output === '400' || output === '413') return { ok: false, error_code: Number(output), description: 'fake',
        parameters: output === '429' ? { retry_after: 10 } : {} } as never;
      if (output === 'timeout') throw new Error('Connection interrupted after submission');
      const base = { message_id: data.message_id ?? ++sequence, from: botInfo, chat, date: Math.floor(now / 1000) };
      const message: Message = method === 'sendPhoto' || method === 'editMessageMedia'
        ? { ...base, photo: [], caption: data.caption ?? data.media?.caption }
        : { ...base, text: data.text ?? '' };
      messages.set(base.message_id, message);
      return { ok: true, result: message } as never;
    });
    bot.use(ownerPrivateGate(access));
    const reports = registerReports(bot, { access, store, schedule, costSchedule, costs, api: bot.api, clock: () => now,
      globalIntervalMs: 10, recipientIntervalMs: 20, menu: async () => {},
      async renderer() {
        if (render === 'error') throw new Error('Renderer unavailable');
        if (render === 'pause') {
          entered?.();
          await new Promise<void>(resolve => { release = resolve; });
        }
        return Buffer.from('fake PNG');
      },
    });
    return { reports, bot };
  };
  let { bot, reports } = open();
  t.after(() => { reports.detach(); schedule.close(); costSchedule?.close(); costs?.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    calls, store, storePath: path, renderStarted, resume: () => release?.(), now: () => now,
    setTime(value: number) { now = value; },
    render(value: typeof render) { render = value; },
    outcome(value: typeof output) { output = value; },
    configure(value: number | null) { configured = value; reports.invalidate(); },
    tick: () => reports.tick(),
    reopen() {
      reports.detach();
      schedule.close();
      schedule = openReportSchedule(path);
      costSchedule?.close();
      costSchedule = withCosts ? openReportSchedule(path, true) : undefined;
      ({ bot, reports } = open());
    },
    lastMessage() { return Array.from(messages.values()).at(-1)!; },
    controls() { return calls.filter(({ data }) => data.reply_markup).at(-1)?.data.reply_markup?.inline_keyboard.flat() ?? []; },
    command(sender: number = owner.id, text = '/reports') {
      const id = ++sequence;
      return bot.handleUpdate({ update_id: id, message: { message_id: id, text,
        chat, date: Math.floor(now / 1000), from: { ...owner, id: sender },
        entities: [{ offset: 0, length: text.length, type: 'bot_command' }] } });
    },
    press(data: string, message: Message, sender: number = owner.id) {
      assert.ok(Buffer.byteLength(data) <= 64);
      const id = ++sequence;
      return bot.handleUpdate({ update_id: id, callback_query: { id: String(id), chat_instance: 'private',
        data, message, from: { ...owner, id: sender } } });
    },
  };
}

function token(f: ReturnType<typeof fixture>, fragment: string) {
  const button = f.controls().find(({ text }) => text.includes(fragment));
  assert.ok(button, `Expected control containing ${fragment}`);
  return button.callback_data;
}

test('owner opens and edits one photo across report family, period, filter and traveler changes', async t => {
  const f = fixture(t);
  await f.command(102);
  assert.equal(f.calls.length, 0);
  await f.command();
  const photo = f.lastMessage();
  assert.ok(f.calls[0].data.photo instanceof InputFile);
  const first = token(f, 'История цен');
  await f.press(first, photo, 102);
  assert.equal(f.calls.length, 1);
  for (const control of ['История цен', '90 сут.', 'Фильтр:', 'Состав:']) {
    await f.press(token(f, control), photo);
    assert.equal(f.calls.at(-2)?.method, 'answerCallbackQuery');
    const edit = f.calls.at(-1)!;
    assert.equal(edit.method, 'editMessageMedia');
    assert.ok(edit.data.media?.media instanceof InputFile);
    assert.equal(edit.data.message_id, photo.message_id);
  }
  assert.match(f.calls.at(-1)!.data.media!.caption, /90 сут.*Только пакеты.*Поездка вдвоём/);
  await f.press(first, photo);
  assert.equal(f.calls.at(-1)?.method, 'answerCallbackQuery');
});

test('text fallback remains navigable and converts to photo in the original message', async t => {
  const f = fixture(t);
  f.render('error');
  await f.command();
  const message = f.lastMessage();
  assert.equal(f.calls[0].method, 'sendMessage');
  assert.match(f.calls[0].data.text!, /\n\n/);
  await f.press(token(f, 'Календарь'), message);
  assert.equal(f.calls.at(-1)?.method, 'editMessageText');
  f.render('ok');
  await f.press(token(f, 'Семейный бюджет'), message);
  assert.equal(f.calls.at(-1)?.method, 'editMessageMedia');
  assert.equal(f.calls.at(-1)?.data.message_id, message.message_id);
});

test('render in flight is fenced on rebind and old controls are acknowledged without sending', async t => {
  const f = fixture(t);
  await f.command();
  const photo = f.lastMessage();
  const old = token(f, 'История цен');
  f.render('pause');
  const pending = f.press(old, photo);
  await f.renderStarted;
  f.configure(null);
  f.configure(owner.id);
  f.resume();
  await pending;
  assert.deepEqual(f.calls.map(({ method }) => method), ['sendPhoto', 'answerCallbackQuery']);
  await f.press(old, photo);
  assert.equal(f.calls.at(-1)?.method, 'answerCallbackQuery');
  f.render('ok');
  await f.command();
  assert.equal(f.calls.at(-1)?.method, 'sendPhoto');
});

test('scheduled daily and weekly sends persist, share rate limits, honor opt-out and deduplicate ambiguity', async t => {
  const f = fixture(t);
  await f.command();
  const photo = f.lastMessage();
  await f.press(token(f, 'Отправлять раз в день'), photo);
  await f.press(token(f, 'Отправлять раз в неделю'), photo);
  f.reopen();
  f.setTime(monday);
  f.store.setRateLimit(null, new Date(monday + 6000).toISOString());
  await f.tick();
  assert.equal(f.calls.filter(({ method }) => method === 'sendPhoto').length, 1);
  f.setTime(monday + 6001);
  f.outcome('429');
  await f.tick();
  f.setTime(monday + 18_000);
  f.outcome('timeout');
  await f.tick();
  f.reopen();
  f.outcome('ok');
  f.setTime(monday + 90_000);
  await f.tick();
  f.setTime(monday + 100_000);
  await f.tick();
  const scheduled = f.calls.filter(({ method }) => method === 'sendPhoto').slice(1);
  assert.equal(scheduled.length, 3);
  assert.match(scheduled[0].data.caption!, /за день/);
  assert.match(scheduled[1].data.caption!, /за день/);
  assert.match(scheduled[2].data.caption!, /за неделю/);
  await f.command();
  await f.press(token(f, 'Выключить отправку раз в день'), f.lastMessage());
  f.reopen();
  f.setTime(monday + day);
  await f.tick();
  assert.equal(f.calls.filter(({ method }) => method === 'sendPhoto').length, 5);
});

test('expired submission lease after process restart never resends the same slot', t => {
  const f = fixture(t);
  const id = String(owner.id);
  // Simulate losing the worker between a committed submit fence and Telegram acceptance.
  const schedule = openReportSchedule(f.storePath);
  schedule.set(id, id, 'daily', true, monday - 1);
  const claim = schedule.claim(id, id, 'daily', monday)!;
  assert.ok(schedule.begin(claim, monday, 10, 20));
  schedule.close();
  const reopened = openReportSchedule(f.storePath);
  t.after(() => reopened.close());
  assert.equal(reopened.claim(id, id, 'daily', monday + 70_000), undefined);
  assert.ok(reopened.claim(id, id, 'daily', monday + day));
});

test('opting out during scheduled rendering fences the pending submission', async t => {
  const f = fixture(t);
  await f.command();
  const photo = f.lastMessage();
  await f.press(token(f, 'Отправлять раз в день'), photo);
  f.setTime(monday);
  f.render('pause');
  const pending = f.tick();
  await f.renderStarted;
  f.render('ok');
  await f.press(token(f, 'Выключить отправку раз в день'), photo);
  f.resume();
  await pending;
  assert.equal(f.calls.filter(({ method }) => method === 'sendPhoto').length, 1);
});


test('SQLite contention reports failed opt-out and preserves its working callback', async t => {
  const f = fixture(t);
  await f.command();
  const photo = f.lastMessage();
  await f.press(token(f, 'Отправлять раз в день'), photo);
  const disable = token(f, 'Выключить отправку раз в день');
  const writer = new Database(f.storePath);
  try {
    writer.exec('BEGIN IMMEDIATE');
    await f.press(disable, photo);
    assert.equal(f.calls.at(-1)?.method, 'answerCallbackQuery');
    assert.match(f.calls.at(-1)?.data.text ?? '', /Не удалось изменить подписку/);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
  }
  await f.press(disable, photo);
  assert.ok(token(f, 'Отправлять раз в день'));
  f.setTime(monday);
  await f.tick();
  assert.equal(f.calls.filter(({ method }) => method === 'sendPhoto').length, 1);
});

for (const status of ['400', '413'] as const) {
  test(`scheduled photo ${status} persists a text fallback with the same token after rate limits`, async t => {
    const f = fixture(t);
    await f.command();
    await f.press(token(f, 'Отправлять раз в день'), f.lastMessage());
    f.setTime(monday);
    f.outcome(status);
    await f.tick();
    const inspect = new Database(f.storePath, { readonly: true });
    t.after(() => inspect.close());
    const read = () => inspect.prepare("SELECT state,token FROM report_schedules WHERE cadence='daily'").get() as { state: string; token: string };
    const queued = read();
    assert.equal(queued.state, 'text-ready');
    assert.ok(queued.token);
    f.reopen();
    f.outcome('ok');
    f.store.setRateLimit(null, new Date(monday + 6000).toISOString());
    await f.tick();
    assert.match(read().token, new RegExp(queued.token));
    f.setTime(monday + 15_000);
    await f.tick();
    assert.equal(read().state, 'sent');
    assert.equal(f.calls.filter(({ method }) => method === 'sendPhoto').length, 2);
    assert.equal(f.calls.filter(({ method }) => method === 'sendMessage').length, 1);
  });
}

test('opt-out suppresses deferred scheduled text after definitive photo rejection', async t => {
  const f = fixture(t);
  await f.command();
  const photo = f.lastMessage();
  await f.press(token(f, 'Отправлять раз в день'), photo);
  f.setTime(monday);
  f.outcome('400');
  await f.tick();
  f.outcome('ok');
  await f.press(token(f, 'Выключить отправку раз в день'), photo);
  f.setTime(monday + 7000);
  await f.tick();
  assert.equal(f.calls.filter(({ method }) => method === 'sendMessage').length, 0);
});

test('cost summary is owner-only and morning usage catches up once after a restart', async t => {
  const f = fixture(t, true);
  await f.command(owner.id + 1, '/costs');
  assert.equal(f.calls.length, 0);
  await f.command(owner.id, '/costs');
  assert.match(f.calls.at(-1)?.data.text ?? '', /OpenAI.*GPT-4o mini/u);
  assert.match(f.calls.at(-1)?.data.text ?? '', /учёт ещё не вёлся/u);
  f.setTime(monday + day - 1000);
  await f.tick();
  assert.equal(f.calls.length, 1);
  f.setTime(monday + day + 7 * 3_600_000);
  f.reopen();
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.match(f.calls.at(-1)?.data.text ?? '', /запросов 0/u);
  f.reopen();
  f.setTime(f.now() + 6000);
  await f.tick();
  assert.equal(f.calls.length, 2);
  f.setTime(monday + 3 * day + 7 * 3_600_000);
  await f.tick();
  f.setTime(f.now() + 6000);
  await f.tick();
  f.setTime(f.now() + 6000);
  await f.tick();
  assert.equal(f.calls.length, 4);
  assert.notEqual(f.calls[2].data.text, f.calls[3].data.text);
});
