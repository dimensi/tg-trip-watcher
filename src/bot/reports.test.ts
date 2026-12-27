import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Bot } from 'grammy';
import type { Message } from 'grammy/types';
import { TravelStore } from '../storage';
import { AiBudgetExceeded, openOpenAiCosts } from '../reports/openAiCosts';
import { openReportSchedule } from '../reports/schedule';
import { configureAiModel } from '../runtime/aiModel';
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
    calls, store, costs, storePath: path, renderStarted, resume: () => release?.(), now: () => now,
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

test('scheduled daily and weekly sends persist, share rate limits, honor opt-out and deduplicate ambiguity', async t => {
  const f = fixture(t, true);
  const costs = f.costs!;
  const pending = costs.begin('dialogue', 500_000_000);
  assert.throws(() => costs.begin('post', 1), AiBudgetExceeded);
  costs.finish(pending, 'failed');
  assert.throws(() => costs.begin('post', 1), AiBudgetExceeded);
  assert.match(costs.summary(), /dialogue · gpt-6-luna: 1 запросов/);
  f.setTime(monday + day);
  configureAiModel('gpt-4o-mini');
  const priced = costs.begin('keywords', 100_000);
  configureAiModel('gpt-6-luna');
  costs.finish(priced, 'ok', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 });
  assert.match(costs.summary(), /keywords · gpt-4o-mini: 1 запросов, ≈ \$0\.000021/);
  f.setTime(monday - 10_000);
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
