import assert from 'node:assert/strict';
import test from 'node:test';
import { Bot } from 'grammy';
import type { Chat, Message, Update, User } from 'grammy/types';
import { openSearchAi } from '../../runtime/searchAi';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { SearchProfileSchema } from '../../domain/profile';
import type { StructuredLlmRequest } from '../../domain/llm';
import registerBotUx, {
  isCanonicalSearchIntentInput, parseBotUxCallbackData, SearchIntentSchema,
  type BotUxMutation, type BotUxPorts, type BotUxSource, type OfferCard, type SavedProfile,
} from './index';

const owner: User = { id: 713840101, first_name: 'Owner', is_bot: false };
const stranger: User = { id: 713840102, first_name: 'Stranger', is_bot: false };
const botUser = {
  id: 8000, first_name: 'Bot', username: 'trip_bot', is_bot: true,
  can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false,
} as const;
const chat: Chat.PrivateChat = { id: owner.id, type: 'private', first_name: owner.first_name };
const group: Chat.GroupChat = { id: -200, type: 'group', title: 'Group' };
const actor = { ownerUserId: owner.id, chatId: chat.id };
const clock = () => Math.floor(Date.now() / 1000);

interface Outbound {
  text: string;
  chat_id: number;
  reply_markup?: {
    force_reply?: boolean;
    inline_keyboard?: { text: string; callback_data: string }[][];
  };
  link_preview_options?: { is_disabled: boolean };
}

type IncomingText = Message.TextMessage & { chat: NonNullable<Update['message']>['chat'] };
type ReplyTarget = Message.TextMessage & { reply_to_message: undefined };
type CallbackTarget = NonNullable<Update['callback_query']>['message'];

function setup(llm?: BotUxPorts['llm'], travel?: Parameters<typeof registerBotUx>[3]) {
  let sequence = 0;
  let updateId = 0;
  let configuredChat: number | null = chat.id;
  let configuredOwner: number | null = owner.id;
  const outgoing: { payload: Outbound; message: ReplyTarget }[] = [];
  const callbacks: string[] = [];
  const mutations: { value: BotUxMutation; requestId: string }[] = [];
  const profiles = new Map<string, SavedProfile>();
  const sources = new Map<string, BotUxSource>();
  const compared: string[][] = [];
  const cursors: (string | undefined)[] = [];
  const previews: string[] = [];
  const legacy: string[] = [];
  const cards = [
    { id: 'version/one/'.repeat(16), title: 'Таиланд <отель>', body: 'Проекция первого', link: 'https://example.org/one' },
    { id: 'v2', title: 'Турция', body: 'Проекция второго', link: 'https://user:pw@example.org/unsafe' },
  ];
  const ports: BotUxPorts = {
    authorization: { ownerUserId: () => configuredOwner, configuredChatId: () => configuredChat },
    profiles: {
      list: async (_a, page) => ({ items: [...profiles.values()].slice(0, page.limit) }),
      get: async (_a, id) => profiles.get(id) ?? null,
    },
    sources: {
      list: async () => ({ items: [...sources.values()] }),
      get: async (_a, id) => sources.get(id) ?? null,
    },
    offers: {
      list: async (_a, _view, page) => {
        cursors.push(page.cursor);
        assert.equal(page.limit, 6);
        return page.cursor
          ? { items: [cards[1]] }
          : { items: [cards[0]], nextCursor: 'large cursor '.repeat(40) };
      },
      get: async (_a, id) => cards.find((card) => card.id === id) ?? null,
      render: (projection: OfferCard) => projection,
      compare: async (_a, ids) => {
        compared.push([...ids]);
        return 'Сравнение из порта';
      },
      explain: async (_a, id) => 'Объяснение для ' + id,
    },
    diagnostics: async () => 'Состояние источников',
    previewManualImport: async (a, text) => {
      assert.deepEqual(a, actor);
      previews.push(text);
      return { fields: [{ label: 'Тип', value: 'Тур' }], gaps: ['Цена'] };
    },
    mutate: async (a, value, requestId) => {
      assert.deepEqual(a, actor);
      mutations.push({ value, requestId });
      switch (value.kind) {
        case 'save-profile': {
          const current = profiles.get(value.value.profile.id)?.revision ?? null;
          if (current !== value.expectedRevision) return { status: 'conflict' };
          profiles.set(value.value.profile.id, { ...value.value, revision: requestId });
          break;
        }
        case 'add-source':
          sources.set('s1', { id: 's1', locator: value.locator, enabled: true, revision: requestId });
          break;
        case 'set-source-enabled': {
          const current = sources.get(value.id);
          if (!current || current.revision !== value.expectedRevision) return { status: 'conflict' };
          sources.set(value.id, { ...current, enabled: value.enabled, revision: requestId });
          break;
        }
        case 'remove-source':
          if (sources.get(value.id)?.revision !== value.expectedRevision) return { status: 'conflict' };
          sources.delete(value.id);
          break;
      }
      return { status: 'applied' };
    },
    llm,
  };
  const bot = new Bot('offline-token', { botInfo: botUser });
  bot.api.config.use(async (_previous, method, raw) => {
    if (method === 'sendMessage' || method === 'editMessageText') {
      const payload = raw as unknown as Outbound;
      assert.equal(payload.chat_id, chat.id);
      assert.deepEqual(payload.link_preview_options, { is_disabled: true });
      assert.ok(payload.text.length <= 4096);
      const message: ReplyTarget = {
        message_id: method === 'sendMessage' ? ++sequence : (raw as { message_id: number }).message_id,
        date: method === 'sendMessage' ? clock() : outgoing.at(-1)!.message.date, chat, from: botUser, text: payload.text,
        reply_to_message: undefined,
      };
      const keyboard = payload.reply_markup?.inline_keyboard ?? [];
      assert.ok(keyboard.every((row) => row.length > 0));
      for (const row of keyboard) for (const button of row) {
        assert.ok(Buffer.byteLength(button.callback_data) <= 64);
        assert.ok(parseBotUxCallbackData(button.callback_data));
      }
      outgoing.push({ payload, message });
      return { ok: true, result: message } as never;
    }
    if (method === 'answerCallbackQuery') {
      const { text } = raw as { text?: string };
      callbacks.push(text ?? '');
      return { ok: true, result: true } as never;
    }
    assert.fail('Unexpected Telegram API method ' + method);
  });
  const ux = registerBotUx(bot, ports, undefined, travel);
  bot.command('reisen', (ctx) => ux.open(ctx));
  bot.command('status', () => { legacy.push('status'); });
  bot.on('message:text', (ctx) => { legacy.push(ctx.msg.text); });
  bot.on('callback_query:data', (ctx) => { legacy.push(ctx.callbackQuery.data); });

  function latest() {
    const item = outgoing.at(-1);
    assert.ok(item);
    return item;
  }

  function button(label: string, item = latest(), row?: number) {
    const keyboard = item.payload.reply_markup?.inline_keyboard;
    const button = (row === undefined ? keyboard?.flat() : keyboard?.[row])?.find((entry) => entry.text === label);
    assert.ok(button, 'Expected button ' + label + ' on ' + item.payload.text);
    return button.callback_data;
  }

  async function message(text: string, overrides: Partial<IncomingText> = {}) {
    const command = /^\/\w+/.exec(text);
    const value: IncomingText = {
      message_id: ++sequence, date: clock(), chat, from: owner, text,
      ...(command ? { entities: [{ type: 'bot_command', offset: 0, length: command[0].length }] } : {}),
      ...overrides,
    };
    // Permit deliberately malformed update fixtures, including messages without a sender.
    await bot.handleUpdate({ update_id: ++updateId, message: value as Update['message'] });
    return value;
  }

  async function callback(data: string, target: CallbackTarget | null = latest().message, sender: User = owner, inline = false) {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), chat_instance: 'private', from: sender, data,
        ...(target ? { message: target } : {}),
        ...(inline ? { inline_message_id: 'inline' } : {}),
      },
    });
  }

  async function click(label: string) {
    await callback(button(label));
  }

  async function answer(text: string) {
    assert.ok(latest().payload.reply_markup?.force_reply);
    return message(text, { reply_to_message: latest().message });
  }

  return {
    ux, outgoing, callbacks, legacy, mutations, profiles, sources, cards, compared, cursors, previews,
    latest, button, click, message, callback, answer,
    raw(update: Omit<Update, 'update_id'>) { return bot.handleUpdate({ update_id: ++updateId, ...update }); },
    setChat(id: number | null) { configuredChat = id; },
    setOwner(id: number | null) { configuredOwner = id; },
  };
}

test('F middleware independently authorizes real private owner updates and leaves legacy handlers reachable', async () => {
  const bot = setup();
  await bot.message('/reisen', { from: stranger });
  await bot.message('/reisen', { from: { ...owner, is_bot: true } });
  await bot.message('/reisen', { chat: group });
  await bot.message('/reisen', { sender_chat: group });
  await bot.message('/reisen', { from: undefined });
  bot.setChat(null);
  await bot.message('/reisen');
  bot.setChat(chat.id);
  bot.setOwner(stranger.id);
  await bot.message('/reisen');
  assert.equal(bot.outgoing.length, 0);
  bot.setOwner(owner.id);
  await bot.message('/reisen');
  const initial = bot.latest();
  const diag = bot.button('Диагностика');
  await bot.callback(diag, initial.message, stranger);
  await bot.callback(diag, initial.message, { ...owner, is_bot: true });
  await bot.callback(diag, { ...initial.message, chat: group });
  await bot.callback(diag, { chat, date: 0, message_id: initial.message.message_id });
  await bot.callback(diag, null, owner, true);
  await bot.callback(diag, initial.message, owner, true);
  await bot.callback(diag, { ...initial.message, from: owner });
  await bot.callback(diag, { ...initial.message, chat: { ...chat, id: stranger.id } });
  await bot.callback(diag, { ...initial.message, date: clock() + 3600 });
  await bot.callback(diag, { ...initial.message, date: clock() - 3601 });
  bot.setChat(stranger.id);
  await bot.callback(diag);
  bot.setChat(chat.id);
  assert.equal(bot.outgoing.length, 1);
  await bot.callback('legacy:data');
  await bot.message('/status');
  await bot.message('Посторонний текст');
  assert.deepEqual(bot.legacy, ['legacy:data', 'status', 'Посторонний текст']);
  await bot.callback(diag, { ...initial.message, message_id: 9999 });
  assert.equal(bot.outgoing.length, 1);
  await bot.click('Диагностика');
  assert.equal(bot.latest().payload.text, 'Состояние источников');
});

test('manual import accepts only replies to the active prompt, previews before write and fences replay', async () => {
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Добавить объявление');
  const stalePrompt = bot.latest().message;
  await bot.message('/status', { reply_to_message: stalePrompt });
  await bot.message('https://example.org/no-reply');
  await bot.message('Попытка другого отправителя', { reply_to_message: stalePrompt, from: stranger });
  assert.equal(bot.latest().message, stalePrompt);
  await bot.answer('https://example.org/deal');
  assert.match(bot.latest().payload.text, /Для разбора пришлите текст объявления/u);
  assert.deepEqual(bot.previews, []);
  assert.equal(bot.mutations.length, 0);
  const canceled = bot.latest();
  await bot.click('Отмена');
  await bot.callback(bot.button('Подтвердить', canceled), canceled.message);
  assert.equal(bot.mutations.length, 0);
  await bot.click('Добавить объявление');
  const newPrompt = bot.latest().message;
  await bot.message('Старый черновик', { reply_to_message: stalePrompt });
  await bot.message('Подмена даты', { reply_to_message: { ...newPrompt, date: newPrompt.date - 1 } });
  assert.equal(bot.latest().message, newPrompt);
  await bot.answer('Тур <на двоих>\nhttps://example.org/details');
  const preview = bot.latest();
  const confirm = bot.button('Подтвердить');
  await Promise.all([bot.callback(confirm, preview.message), bot.callback(confirm, preview.message)]);
  assert.equal(bot.mutations.length, 1);
  assert.deepEqual(bot.mutations[0].value, {
    kind: 'manual-import', input: { kind: 'text', value: 'Тур <на двоих>\nhttps://example.org/details' },
  });
  await bot.click('Меню');
  await bot.click('Добавить объявление');
  await bot.answer('https://example.org/deal');
  await bot.click('Подтвердить');
  assert.deepEqual(bot.mutations[1].value, {
    kind: 'manual-import', input: { kind: 'link', value: 'https://example.org/deal' },
  });
  assert.notEqual(bot.mutations[0].requestId, bot.mutations[1].requestId);
});

test('expired prompts and confirmation buttons cannot change durable state', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Добавить объявление');
  const prompt = bot.latest();
  now += 21 * 60_000;
  await bot.answer('Запоздалый ответ');
  assert.equal(bot.latest(), prompt);

  await bot.message('/reisen');
  await bot.click('Добавить объявление');
  await bot.answer('Объявление');
  const preview = bot.latest();
  now += 21 * 60_000;
  await bot.callback(bot.button('Подтвердить', preview), preview.message);
  assert.equal(bot.mutations.length, 0);
  assert.match(bot.callbacks.at(-1) ?? '', /Кнопка устарела/u);
});

test('guided profile validates ages, rooms and both tiers, then creates, edits, copies and toggles with revisions', async () => {
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Мои поиски');
  await bot.click('Создать поиск');
  await bot.click('Пошагово');
  await bot.answer('Отпуск');
  await bot.answer('-');
  assert.match(bot.latest().payload.text, /Выбрано: Санкт-Петербург/u);
  await bot.click('Москва');
  await bot.click('Готово');
  await bot.answer('-');
  await bot.answer('-');
  await bot.callback(bot.button('+', bot.latest(), 1), bot.latest().message);
  await bot.click('Ребёнок 1: указать возраст');
  await bot.click('Дата рождения ребёнка 1');
  await bot.answer('2020-02-30');
  assert.match(bot.latest().payload.text, /настоящая дата/u);
  await bot.answer('2020-02-29');
  await bot.click('Дальше ⌄');
  assert.match(bot.latest().payload.text, /Номер 1 · 2 взрослых и ребёнок/u);
  assert.doesNotMatch(bot.latest().payload.text, /согласи|TEZ|часовой пояс|включён|тихие часы|сделки|снижение цены/iu);
  assert.equal(bot.latest().payload.reply_markup?.inline_keyboard?.[0][0].text, 'Начать поиск');
  await bot.click('Дополнительно');
  await bot.click('Обязательные условия');
  const hardFields: [string, string][] = [
    ['Куда', 'Таиланд'], ['Даты вылета', '2027-01-10..2027-02-10'],
    ['Ночи', '10..14'], ['Бюджет на всех', '250000 RUB'], ['Тип поездки', 'пакет'],
    ['Отели', 'hotel-123'], ['Мин. звёзд', '4'], ['Питание', 'AI'], ['Мин. мест багажа', '1'],
    ['Трансфер включён', 'да'],
  ];
  for (const [label, value] of hardFields) {
    await bot.click(label);
    if (label === 'Даты вылета') await bot.click('Весь период');
    await bot.answer(value);
  }
  await bot.click('К черновику');
  await bot.click('Дополнительно');
  await bot.click('Предпочтения');
  for (const [label, value] of [['Макс. пересадок', '0'], ['Откуда', 'Москва'], ['Куда', 'Пхукет']]) {
    await bot.click(label);
    await bot.answer(value);
  }
  await bot.click('К черновику');
  await bot.click('Дополнительно');
  await bot.click('Настройки уведомлений');
  for (const [label, value] of [
    ['Когда не беспокоить', '23:00..08:00'], ['Когда присылать', '08:30'],
  ]) {
    await bot.click(label);
    await bot.answer(value);
  }
  await bot.click('Назад');
  await bot.click('К поиску');
  assert.equal(bot.mutations.length, 0);
  await bot.click('Начать поиск');
  const first = bot.mutations[0].value;
  assert.equal(first.kind, 'save-profile');
  assert.equal(first.expectedRevision, null);
  assert.equal(SearchProfileSchema.safeParse(first.value.profile).success, true);
  assert.deepEqual(first.value.profile.hard.originIds, ['LED', 'MOW']);
  assert.deepEqual(first.value.profile.preferred, { originIds: ['MOW'], destinationIds: ['HKT'], maxFlightStops: 0 });
  assert.equal(first.value.instantExceptionalDeals, true);
  assert.deepEqual(first.value.profile.notifications, {
    timeZone: 'Europe/Moscow', mode: { kind: 'digest', localTime: '08:30' },
    quietHours: { start: '23:00', end: '08:00' }, priceDrops: { minimumPercent: 0 },
  });

  await bot.click('Меню');
  await bot.click('Мои поиски');
  await bot.click('● Отпуск');
  await bot.click('Изменить');
  await bot.click('Откуда');
  await bot.click('Очистить');
  await bot.click('Москва');
  await bot.click('Санкт-Петербург');
  await bot.click('Другой город');
  await bot.answer('Казань');
  await bot.click('Убрать: Казань');
  await bot.click('Готово');
  await bot.click('Дополнительно');
  await bot.click('Название');
  await bot.answer('Январь');
  await bot.click('К поиску');
  await bot.click('Сохранить поиск');
  const edited = bot.mutations[1].value;
  assert.equal(edited.kind, 'save-profile');
  assert.equal(edited.expectedRevision, bot.mutations[0].requestId);
  assert.equal(edited.value.profile.id, first.value.profile.id);
  assert.deepEqual(edited.value.profile.hard.originIds, ['LED', 'MOW']);

  await bot.click('Меню');
  await bot.click('Мои поиски');
  await bot.click('● Январь');
  await bot.click('Копировать');
  await bot.click('Начать поиск');
  const copied = bot.mutations[2].value;
  assert.equal(copied.kind, 'save-profile');
  assert.equal(copied.expectedRevision, null);
  assert.notEqual(copied.value.profile.id, first.value.profile.id);
  assert.equal(copied.value.name, 'Копия Январь');

  await bot.click('Меню');
  await bot.click('Мои поиски');
  await bot.click('● Копия Январь');
  await bot.click('Выключить');
  const stored = bot.profiles.get(copied.value.profile.id);
  assert.ok(stored);
  bot.profiles.set(stored.profile.id, { ...stored, revision: 'external-edit' });
  await bot.click('Подтвердить');
  assert.match(bot.latest().payload.text, /Данные изменились/u);
  assert.equal(bot.profiles.get(stored.profile.id)?.enabled, true);
});

const natural = 'Ищи Таиланд на две недели для четырёх взрослых и ребёнка. Вылет из Питера или Москвы. Желательно прямым рейсом.';

test('natural-language fallback retains both origins and automatically splits rooms without inventing a child age', async () => {
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message(natural);
  assert.match(bot.latest().payload.text, /Санкт-Петербург, Москва → Таиланд/u);
  assert.match(bot.latest().payload.text, /Ночи: 14 ночей/u);
  assert.match(bot.latest().payload.text, /Номер 1 · 2 взрослых и ребёнок\nНомер 2 · 2 взрослых/u);
  assert.equal(bot.mutations.length, 0);
  await bot.click('Начать поиск');
  const saved = bot.mutations[0].value;
  assert.equal(saved.kind, 'save-profile');
  assert.equal(saved.value.profile.travelers.find(({ role }) => role === 'child')?.age.kind, 'unknown');
  assert.equal(saved.value.profile.preferred.maxFlightStops, 0);
  assert.ok(saved.value.profile.travelers.filter(({ role }) => role === 'adult').every(({ age }) => age.kind === 'unknown'));
});

test('LLM reservation and provider receive the same bounded schema and normalized input without party information', async () => {
  let reserved: Parameters<NonNullable<BotUxPorts['llm']>['reserve']>[0] | undefined;
  let generated: StructuredLlmRequest | undefined;
  const bot = setup({
    async reserve(request) {
      reserved = request;
      assert.equal(request.schema, SearchIntentSchema);
      assert.ok(isCanonicalSearchIntentInput(request.input));
      assert.ok(!isCanonicalSearchIntentInput(' ' + request.input));
      assert.ok(!isCanonicalSearchIntentInput(request.input.replace('"task"', '"person":"Иван","task"')));
      return 'from-reservations';
    },
    provider: {
      async generate(request, schema) {
        generated = request;
        assert.equal(schema, SearchIntentSchema);
        return { status: 'output', value: { hard: { destinationIds: ['TR'] }, preferred: {} } };
      },
    },
  });
  await bot.message('/reisen');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message(natural + ' Имена Иван и Анна, дата рождения 2020-03-22, ID ' + owner.id + '.');
  assert.ok(reserved && generated);
  assert.equal(reserved.input, generated.input);
  assert.equal(reserved.signal, generated.signal);
  assert.deepEqual(generated.purpose, { caller: 'F', useCase: 'interpret-search-profile' });
  assert.deepEqual(generated.budget, {
    reservationId: 'from-reservations', maxInputTokens: 512, maxOutputTokens: 384,
  });
  assert.doesNotMatch(generated.input, /Иван|Анна|2020|713840101|взрослых|ребёнка/u);
  assert.match(bot.latest().payload.text, /→ Таиланд/u);
  assert.equal(bot.mutations.length, 0);
});

test('LLM reserve denial or exception falls back without a provider call', async () => {
  for (const reserve of [async () => null, async () => { throw new Error('denied'); }]) {
    let generated = false;
    const bot = setup({
      reserve,
      provider: { async generate() { generated = true; return { status: 'budget-rejected' }; } },
    });
    await bot.message('/reisen');
    await bot.click('Создать поиск');
    await bot.click('Описать своими словами');
    await bot.message(natural);
    assert.equal(generated, false);
    assert.match(bot.latest().payload.text, /→ Таиланд/u);
  }
});

test('source actions confirm changes, and notifier buttons use the same offer flows with bounded callbacks', async () => {
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Источники');
  await bot.click('Добавить источник');
  await bot.answer('@Travel_Offers');
  assert.equal(bot.sources.size, 0);
  await bot.click('Подтвердить');
  assert.equal(bot.sources.get('s1')?.locator, '@travel_offers');

  await bot.click('Меню');
  await bot.click('Источники');
  await bot.click('● @travel_offers');
  await bot.click('Выключить');
  assert.equal(bot.sources.get('s1')?.enabled, true);
  await bot.click('Подтвердить');
  assert.equal(bot.sources.get('s1')?.enabled, false);

  await bot.click('Меню');
  await bot.click('Предложения');
  await bot.click('Недавние');
  await bot.click('Следующая ›');
  assert.deepEqual(bot.cursors, [undefined, 'large cursor '.repeat(40)]);
  await bot.click('Турция');
  assert.doesNotMatch(bot.latest().payload.text, /pw/u);
  await bot.click('К сравнению');

  const keyboard = bot.ux.buildOfferKeyboard(actor, bot.cards[0].id);
  assert.ok(keyboard);
  assert.equal(bot.ux.buildOfferKeyboard({ ...actor, chatId: stranger.id }, bot.cards[0].id), null);
  const outbound = { ...bot.latest().message, message_id: 2000 };
  const data = (label: string) => {
    const button = keyboard.inline_keyboard.flat().find(({ text }) => text === label);
    assert.ok(button && 'callback_data' in button);
    return button.callback_data;
  };
  assert.equal(Buffer.byteLength(data('К сравнению')), 26);
  await bot.callback(data('К сравнению'), outbound, stranger);
  assert.deepEqual(bot.compared, []);
  await bot.callback(data('К сравнению'), outbound);
  assert.deepEqual(bot.compared, [[bot.cards[1].id, bot.cards[0].id]]);
  assert.match(bot.latest().payload.text, /Сравнение из порта/u);
  await bot.callback(data('Скрыть'), outbound);
  assert.equal(bot.mutations.length, 2);

  await bot.click('К предложениям');
  await bot.click('Лучшие');
  await bot.click(bot.cards[0].title);
  await bot.click('Почему подходит');
  assert.match(bot.latest().payload.text, /Объяснение для/u);
  await bot.click('К карточке');
  await bot.click('В избранное');
  assert.equal(bot.mutations.length, 2);
  await bot.click('Подтвердить');
  assert.deepEqual(bot.mutations[2].value, {
    kind: 'offer-disposition', id: bot.cards[0].id, disposition: 'favorite',
  });

  await bot.click('Меню');
  await bot.click('Источники');
  await bot.click('○ @travel_offers');
  await bot.click('Удалить источник');
  assert.equal(bot.sources.has('s1'), true);
  await bot.click('Подтвердить');
  assert.equal(bot.sources.has('s1'), false);

  const dismissKeyboard = bot.ux.buildOfferKeyboard(actor, bot.cards[1].id);
  const dismiss = dismissKeyboard?.inline_keyboard.flat().find(({ text }) => text === 'Скрыть');
  assert.ok(dismiss && 'callback_data' in dismiss);
  await bot.callback(dismiss.callback_data, outbound);
  assert.equal(bot.mutations.length, 4);
  await bot.click('Подтвердить');
  assert.deepEqual(bot.mutations[4].value, {
    kind: 'offer-disposition', id: bot.cards[1].id, disposition: 'dismiss',
  });
});

test('malformed updates leave the active prompt intact and only manual import accepts captions', async () => {
  const bot = setup();
  await bot.message('/reisen');
  const data = bot.button('Добавить объявление');
  const menu = bot.latest().message;
  const callback = { id: 'invalid', chat_instance: 'private', from: owner, message: menu, data };
  for (const malformed of [
    { ...callback, data: 8 }, { ...callback, from: undefined },
    { ...callback, message: { ...menu, chat: undefined } },
    { ...callback, message: { ...menu, date: Symbol() } },
  ]) {
    await bot.raw({ callback_query: malformed as unknown as NonNullable<Update['callback_query']> });
  }
  assert.equal(bot.latest().message, menu);
  await bot.click('Добавить объявление');
  const prompt = bot.latest().message;
  const reply = { ...prompt, from: owner, message_id: prompt.message_id + 1, reply_to_message: prompt };
  await bot.raw({ message: { ...reply, text: 123 } as unknown as Update['message'] });
  assert.equal(bot.latest().message, prompt);
  await bot.raw({ message: {
    ...reply, text: undefined, caption: 'Фото объявления', photo: [], message_id: prompt.message_id + 2,
  } as Update['message'] });
  assert.deepEqual(bot.previews, ['Фото объявления']);
  assert.match(bot.latest().payload.text, /Тип — Тур/u);
  assert.match(bot.latest().payload.text, /Нужно уточнить: Цена/u);
  assert.equal(bot.mutations.length, 0);
  await bot.click('Подтвердить');
  assert.deepEqual(bot.mutations[0].value, {
    kind: 'manual-import', input: { kind: 'text', value: 'Фото объявления' },
  });
  await bot.click('Меню');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  const otherPrompt = bot.latest().message;
  await bot.raw({ message: {
    ...otherPrompt, text: undefined, from: owner, caption: natural, photo: [],
    message_id: otherPrompt.message_id + 1, reply_to_message: otherPrompt,
  } as Update['message'] });
  assert.equal(bot.latest().message, otherPrompt);
  await bot.message(natural);
  assert.match(bot.latest().payload.text, /Кто едет: 4 взрослых/u);
});

for (const flight of [false, true]) {
  test('age edits retain arbitrary traveler and room IDs' + (flight ? ' for flight only' : ''), async () => {
    const bot = setup();
    const profile: SavedProfile = {
      name: 'Состав', revision: 'original', enabled: true, instantExceptionalDeals: false,
      profile: SearchProfileSchema.parse({
        id: 'p1', hard: { tripTypes: [flight ? 'flight' : 'package'] }, preferred: {},
        travelers: [
          { id: 'person-10', role: 'adult', age: { kind: 'dob', dateOfBirth: '1990-01-01' } },
          { id: 'person-20', role: 'child', age: { kind: 'age', years: 6, asOf: '2027-05-01' } },
        ],
        rooms: flight ? [] : [{ id: 'room-red', travelerIds: ['person-10'] }, { id: 'room-blue', travelerIds: ['person-20'] }],
        notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
      }),
    };
    bot.profiles.set('p1', profile);
    await bot.message('/reisen');
    await bot.click('Мои поиски');
    await bot.click('● Состав');
    await bot.click('Изменить');
    await bot.click('Кто едет');
    await bot.click('Ребёнок 1: 6 лет');
    await bot.click('7');
    await bot.click('Дальше ⌄');
    await bot.click('Сохранить поиск');
    const edited = bot.mutations[0].value;
    assert.equal(edited.kind, 'save-profile');
    assert.deepEqual(edited.value.profile.rooms, profile.profile.rooms);
    assert.deepEqual(edited.value.profile.travelers.map(({ id }) => id), ['person-10', 'person-20']);
    assert.deepEqual(edited.value.profile.travelers[0], profile.profile.travelers[0]);
    assert.equal(edited.value.profile.notifications.timeZone, 'UTC');
    assert.equal(edited.value.profile.notifications.mode.kind, 'off');
    if (flight) return;

    await bot.click('Меню');
    await bot.click('Мои поиски');
    await bot.click('● Состав');
    await bot.click('Изменить');
    await bot.click('Кто едет');
    await bot.callback(bot.button('+', bot.latest(), 1), bot.latest().message);
    await bot.click('Ребёнок 2: указать возраст');
    await bot.click('10');
    await bot.click('Дальше ⌄');
    await bot.click('Изменить расселение');
    await bot.click('Ребёнок 2 → в номер 2');
    await bot.click('Дальше ⌄');
    await bot.click('Сохранить поиск');
    assert.deepEqual(bot.profiles.get('p1')?.profile.rooms, [
      { id: 'room-red', travelerIds: ['person-10'] }, { id: 'room-blue', travelerIds: ['person-20', 'c1'] },
    ]);
  });
}

test('natural search excludes negated geography, flags dates, and rejects any provider tier change', async () => {
  const bot = setup({
    reserve: async () => 'reserved',
    provider: {
      async generate() {
        return { status: 'output', value: {
          hard: { nights: { min: 7, max: 7 } }, preferred: { destinationIds: ['TH'] },
        } };
      },
    },
  });
  await bot.message('/reisen');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message('Ищи поездку не в Турцию, а в Таиланд на 7 ночей с 10 по 22 марта.');
  const { text } = bot.latest().payload;
  assert.match(text, /→ Таиланд\n.*Ночи: 7 ночей/u);
  assert.doesNotMatch(text, /→ .*Турция/u);
  assert.match(text, /Исключения и неоднозначные маршруты/u);
  assert.match(text, /Даты из запроса требуют уточнения/u);
});

test('notifier-shaped builder issues stable actions for each exact version in one digest', async () => {
  const bot = setup();
  // Structural copy of the notifier seam keeps the standalone F branch buildable.
  type Builder = (context: Readonly<{ logicalOfferId: string; versionId: string; sourceUrl?: string; bookingUrl?: string }>) =>
    Readonly<Partial<Record<'open' | 'favorite' | 'details' | 'compare' | 'dismiss', string>>>;
  const build: Builder = ({ versionId }) => bot.ux.buildOfferActionCallbacks(actor, versionId);
  const context = { logicalOfferId: 'logical-head' };
  const single = build({ ...context, versionId: bot.cards[0].id });
  assert.deepEqual(Object.keys(single).sort(), ['compare', 'details', 'dismiss', 'favorite', 'open']);
  assert.ok(Object.values(single).every((data) => data.length === 26));
  await bot.message('/reisen');
  const delivered = bot.latest().message;
  assert.ok(single.open);
  await bot.callback(single.open, delivered);
  assert.match(bot.latest().payload.text, /Проекция первого/u);
  const first = build({ ...context, versionId: bot.cards[0].id });
  const second = build({ ...context, versionId: bot.cards[1].id });
  assert.ok(first.favorite && second.dismiss);
  await bot.callback(first.favorite, delivered);
  await bot.click('Подтвердить');
  await bot.callback(second.dismiss, delivered);
  await bot.click('Подтвердить');
  assert.deepEqual(bot.mutations.map(({ value }) => value), [
    { kind: 'offer-disposition', id: bot.cards[0].id, disposition: 'favorite' },
    { kind: 'offer-disposition', id: bot.cards[1].id, disposition: 'dismiss' },
  ]);
});

test('oversized normalized URLs and source locators cannot flood replies', async () => {
  const bot = setup();
  bot.cards[0].link = 'https://example.org/' + 'x'.repeat(32_000);
  bot.cards[0].body = 'Б'.repeat(32_000);
  bot.sources.set('huge', { id: 'huge', enabled: true, locator: 'z'.repeat(32_000), revision: 'r1' });
  await bot.message('/reisen');
  const { open } = bot.ux.buildOfferActionCallbacks(actor, bot.cards[0].id);
  assert.ok(open);
  await bot.callback(open);
  assert.ok(bot.outgoing.length <= 4);
  assert.ok(bot.outgoing.every(({ payload }) => !payload.text.includes('example.org')));
  await bot.click('Меню');
  await bot.click('Источники');
  const label = bot.latest().payload.reply_markup?.inline_keyboard?.[0][0].text;
  assert.ok(label);
  const previous = bot.outgoing.length;
  await bot.click(label);
  assert.equal(bot.outgoing.length, previous + 1);
  assert.ok(bot.latest().payload.text.length < 600);
  await bot.click('К источникам');
  await bot.click('Добавить источник');
  await bot.answer('https://example.org/' + 'п'.repeat(100));
  assert.match(bot.latest().payload.text, /Проверьте имя или ссылку/u);
});

test('natural search saves only resolved route, flight and duration criteria after confirmation', async () => {
  const cases = [
    {
      text: 'Турцию не рассматриваю, ищи Таиланд на 7 ночей.',
      hard: { destinationIds: ['TH'], nights: { min: 7, max: 7 } }, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Ищи Таиланд, только прямой рейс, желательно из Москвы или Питера.',
      hard: { destinationIds: ['TH'], maxFlightStops: 0 }, preferred: { originIds: ['MOW', 'LED'] },
    },
    {
      text: 'Ищи Таиланд, только прямой рейс, желательно из Москвы.',
      hard: { destinationIds: ['TH'], maxFlightStops: 0 }, preferred: { originIds: ['MOW'] },
    },
    {
      text: 'Ищи Таиланд, желательно из Москвы, Питер.',
      hard: {}, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Не хочу вылетать из Москвы. Ищи Таиланд на 7 ночей.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Ищи Таиланд. Поездку из Москвы считаю неудобной.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Ищи Таиланд. Прямые рейсы исключить.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Уточните требование к прямому рейсу/u,
    },
    {
      text: 'Ищи Таиланд. Не стоит выбирать рейсы без пересадок.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Уточните требование к прямому рейсу/u,
    },
    {
      text: 'Ищи Таиланд, желательно на 7 ночей, но можно и на 10 ночей.',
      hard: {}, preferred: {},
      warning: /Уточните продолжительность в поле «Ночи»/u,
    },
    {
      text: 'Ищи Таиланд на 7 ночей, если получится.',
      hard: {}, preferred: {},
      warning: /Уточните продолжительность в поле «Ночи»/u,
    },
    {
      text: 'Ищи Таиланд на 7–10 ночей. Только без пересадок.',
      hard: { destinationIds: ['TH'], maxFlightStops: 0, nights: { min: 7, max: 10 } }, preferred: {},
    },
    {
      text: 'Из Москвы, пожалуйста, варианты не предлагай. Ищи Таиланд на 7 ночей.',
      hard: { destinationIds: ['TH'], nights: { min: 7, max: 7 } }, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Из Москвы (это важно. Такой вылет исключён). Ищи Таиланд на 7 ночей.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Исключения и неоднозначные маршруты/u,
    },
    {
      text: 'Ищи Таиланд. Прямые рейсы, пожалуйста, исключи.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Уточните требование к прямому рейсу/u,
    },
    {
      text: 'Ищи Таиланд. Прямые рейсы — это для другой поездки.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Уточните требование к прямому рейсу/u,
    },
    {
      text: 'Ищи Таиланд на 7 ночей, а лучше на 10.',
      hard: {}, preferred: {},
      warning: /Уточните продолжительность в поле «Ночи»/u,
    },
    {
      text: 'Ищи Таиланд. На 7 ночей; 10 тоже подойдёт.',
      hard: { destinationIds: ['TH'] }, preferred: {},
      warning: /Уточните продолжительность в поле «Ночи»/u,
    },
    {
      text: 'Ищи Таиланд, пожалуйста, только прямой рейс, желательно из Москвы (пожалуйста).',
      hard: { destinationIds: ['TH'], maxFlightStops: 0 }, preferred: { originIds: ['MOW'] },
    },
  ];
  for (const { text, hard, preferred, warning } of cases) {
    const bot = setup();
    await bot.message('/reisen');
    await bot.click('Создать поиск');
    await bot.click('Описать своими словами');
    await bot.message(text);
    if (warning) assert.match(bot.latest().payload.text, warning);
    assert.equal(bot.mutations.length, 0);
    await bot.click('Начать поиск');
    assert.equal(bot.mutations.length, 1);
    const { value } = bot.mutations[0];
    assert.equal(value.kind, 'save-profile');
    assert.deepEqual(value.value.profile.hard, { ...hard, originIds: 'originIds' in preferred ? undefined : ['LED'] });
    assert.deepEqual(value.value.profile.preferred, preferred);
  }
});


test('duration uncertainty in either order keeps nights out of the reservation and confirmed profile', async () => {
  for (const text of [
    'Ищи Таиланд на 7 ночей. Но можно и на 10.',
    'Ищи Таиланд на 7 ночей. Можно и на 10.',
    'Ищи Таиланд на 7 ночей. Если получится.',
    'Ищи Таиланд на 7 ночей. Вылет из Москвы. Подойдёт и 10.',
    '10 ночей тоже подойдут. Ищи Таиланд на 7 ночей.',
    '7 ночей — это только ориентир. Ищи Таиланд на 7 ночей.',
    'Около недели. Ищи Таиланд на 7 ночей.',
    '10 суток тоже подойдут. Ищи Таиланд на 7 ночей.',
    'Ищи Таиланд на 7 ночей. 10 суток тоже подойдут.',
    'На 10 тоже согласен. Ищи Таиланд на 7 ночей.',
  ]) {
    const requests: string[] = [];
    const bot = setup({
      reserve: async ({ input }) => { requests.push(input); return null; },
      provider: { async generate() { assert.fail('A denied reservation must stay offline'); } },
    });
    await bot.message('/reisen');
    await bot.click('Создать поиск');
    await bot.click('Описать своими словами');
    await bot.message(text);
    assert.equal(requests.length, 1);
    assert.ok(isCanonicalSearchIntentInput(requests[0]));
    assert.match(requests[0], /"code":"TH"/u);
    assert.doesNotMatch(requests[0], /"nights"/u);
    assert.match(bot.latest().payload.text, /Уточните продолжительность в поле «Ночи»/u);

    assert.equal(bot.mutations.length, 0);
    await bot.click('Начать поиск');
    const { value } = bot.mutations[0];
    assert.equal(value.kind, 'save-profile');
    assert.deepEqual(value.value.profile.hard.destinationIds, ['TH']);
    assert.equal(value.value.profile.hard.nights, undefined);
    if (text.includes('Вылет')) assert.deepEqual(value.value.profile.hard.originIds, ['MOW']);
  }
});

test('an unresolved direct-flight sentence suppresses stops in both orders', async () => {
  for (const text of [
    'Ищи Таиланд. Только прямой рейс. Прямые рейсы исключить.',
    'Прямые рейсы исключить. Ищи Таиланд. Желательно прямым рейсом.',
    'Ищи Таиланд. Только прямой рейс. Рейс с пересадкой тоже подойдёт.',
    'Рейс с пересадкой тоже подойдёт. Ищи Таиланд. Только прямой рейс.',
    'Подойдёт и другой вариант. Ищи Таиланд. Только прямой рейс.',
  ]) {
    const requests: string[] = [];
    const bot = setup({
      reserve: async ({ input }) => { requests.push(input); return null; },
      provider: { async generate() { assert.fail('A denied reservation must stay offline'); } },
    });
    await bot.message('/reisen');
    await bot.click('Создать поиск');
    await bot.click('Описать своими словами');
    await bot.message(text);
    assert.equal(requests.length, 1);
    assert.ok(isCanonicalSearchIntentInput(requests[0]));
    assert.doesNotMatch(requests[0], /"direct"/u);
    assert.match(bot.latest().payload.text, /Уточните требование к прямому рейсу/u);
    assert.equal(bot.mutations.length, 0);
    await bot.click('Начать поиск');
    const { value } = bot.mutations[0];
    assert.equal(value.kind, 'save-profile');
    assert.deepEqual(value.value.profile.hard, { destinationIds: ['TH'], originIds: ['LED'] });
    assert.deepEqual(value.value.profile.preferred, {});
  }
});

test('ambiguous roster removal requires the remaining identity and preserves that traveler’s room', async () => {
  const bot = setup();
  const age = { kind: 'age' as const, years: 7, asOf: '2027-05-01' };
  const profile: SavedProfile = {
    name: 'Семья', revision: 'r1', enabled: true, instantExceptionalDeals: false,
    profile: {
      id: 'family', hard: {}, preferred: {},
      travelers: [
        { id: 'a1', role: 'adult', age: { kind: 'dob', dateOfBirth: '1990-01-01' } },
        { id: 'a2', role: 'adult', age: { kind: 'dob', dateOfBirth: '1992-01-01' } },
        { id: 'c1', role: 'child', age }, { id: 'c2', role: 'child', age },
      ],
      rooms: [{ id: '1', travelerIds: ['a1', 'c1'] }, { id: '2', travelerIds: ['a2', 'c2'] }],
      notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
    },
  };
  bot.profiles.set('family', profile);
  await bot.message('/reisen');
  await bot.click('Мои поиски');
  await bot.click('● Семья');
  await bot.click('Изменить');
  await bot.click('Кто едет');
  await bot.callback(bot.button('−', bot.latest(), 1), bot.latest().message);
  assert.match(bot.latest().payload.text, /Кто из детей не едет/u);
  assert.equal(bot.profiles.get('family'), profile);
  assert.equal(bot.mutations.length, 0);

  await bot.click('Ребёнок 1: 7 лет · c1');
  await bot.click('Дальше ⌄');
  assert.equal(bot.mutations.length, 0);
  await bot.click('Сохранить поиск');
  assert.equal(bot.mutations.length, 1);
  assert.deepEqual(bot.profiles.get('family')?.profile.travelers.map(({ id }) => id), ['a1', 'a2', 'c2']);
  assert.deepEqual(bot.profiles.get('family')?.profile.rooms, [
    { id: '1', travelerIds: ['a1'] }, { id: '2', travelerIds: ['a2', 'c2'] },
  ]);
});

test('my searches accepts plain AI text from the owner and confirms both suggested family sizes', async t => {
  let calls = 0;
  const ai = openSearchAi(':memory:',async () => {
    calls++;
    return {choices:[{finish_reason:'stop',message:{content:JSON.stringify({
      destinations:['TH'],origins:['LED'],year:null,minNights:12,maxNights:16,durationEvidence:'Две недели',directPreferred:true,
      parties:[{adults:2,children:1,rooms:1},{adults:4,children:1,rooms:2}],
    })}}]} as ChatCompletion;
  });
  t.after(() => ai.close());
  const bot = setup(undefined,{monitoring:()=>true,costs:()=>'',searchAi:ai});
  await bot.message('/reisen');
  assert.match(bot.latest().payload.text,/Мониторинг запущен/);
  await bot.click('Мои поиски');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  assert.equal(bot.latest().payload.reply_markup?.force_reply,undefined);
  await bot.message('Таиланд', {from:stranger});
  assert.equal(calls,0);
  await bot.message('Две недели в Таиланде из СПб и Москва, 2 взрослых с ребёнком или 4 взрослых с ребёнком. Дата рождения 2018-08-12.');
  assert.equal(calls,1);
  await bot.click('4 взрослых, 1 ребёнок · 2 номера');
  assert.match(bot.latest().payload.text,/Санкт-Петербург, Москва → Таиланд/u);
  assert.match(bot.latest().payload.text,/Номер 1 · 2 взрослых и ребёнок\nНомер 2 · 2 взрослых/u);
  const token = bot.button('Начать поиск');
  const target = bot.latest().message;
  await bot.callback(token,target);
  await bot.callback(token,target);
  assert.equal(bot.mutations.length,1);
  const mutation = bot.mutations[0].value;
  assert.equal(mutation.kind,'save-profile');
  assert.equal(mutation.value.profile.travelers.length,5);
  assert.deepEqual(mutation.value.profile.rooms.map(room=>room.travelerIds.length),[3,2]);
  assert.deepEqual(mutation.value.profile.hard.originIds, ['LED','MOW']);
  assert.equal(mutation.value.profile.tezFamilyConsent, undefined);
  assert.ok(mutation.value.profile.travelers.filter(({ role }) => role === 'adult').every(({ age }) => age.kind === 'unknown'));

  await bot.click('К поискам');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message('Таиланд для двух взрослых с ребёнком');
  await bot.click('Начать поиск');
  const second = bot.mutations[1].value;
  assert.equal(second.kind, 'save-profile');
  assert.deepEqual(second.value.profile.rooms.map(room => room.travelerIds.length), [3]);
  assert.deepEqual(second.value.profile.hard.originIds, ['LED']);
  assert.equal(second.value.profile.travelers.find(person => person.role === 'child')?.age.kind, 'unknown');
});

test('AI Phuket draft preserves the family and edits only the selected departure bound before saving', async t => {
  const ai = openSearchAi(':memory:',async () => ({
    choices:[{finish_reason:'stop',message:{content:JSON.stringify({
      destinations:['TH'],origins:['MOW'],year:2027,minNights:12,maxNights:16,durationEvidence:'2027',directPreferred:false,
      parties:[{adults:4,children:1,rooms:1},{adults:2,children:1,rooms:1}],
    })}}],
  }) as ChatCompletion);
  t.after(() => ai.close());
  const bot = setup(undefined,{monitoring:()=>true,costs:()=>'',searchAi:ai});
  await bot.message('/reisen');
  await bot.click('Мои поиски');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message('Хотим на Пхукет в начале весны в 2027, когда еще сезон не закончился, 1 младенец, 4 взрослых или 1 младенец + два взрослых + два взрослых, подешевле');
  assert.match(bot.latest().payload.text,/Санкт-Петербург → Пхукет/u);
  assert.match(bot.latest().payload.text,/01\.03\.2027 по 31\.03\.2027 · Ночи: любые/u);
  assert.match(bot.latest().payload.text,/возраст или дату рождения младенца/u);
  await bot.click('Начать поиск');
  assert.equal(bot.mutations.length,0);
  await bot.click('Кто едет');
  await bot.click('Ребёнок 1: указать возраст');
  await bot.click('Дата рождения ребёнка 1');
  await bot.answer('2026-10-01');
  await bot.click('Дальше ⌄');
  await bot.click('Даты вылета');
  await bot.click('Весь период');
  await bot.answer('2027');
  await bot.click('Даты вылета');
  assert.match(bot.latest().payload.text,/01\.01\.2027 по 31\.12\.2027/u);
  await bot.click('Вылет с');
  await bot.answer('20 февраля');
  assert.match(bot.latest().payload.text,/20\.02\.2027 по 31\.12\.2027/u);
  await bot.click('Даты вылета');
  await bot.click('Вылет по');
  await bot.answer('15 февраля');
  assert.match(bot.latest().payload.text,/Прежние даты не изменены/u);
  assert.match(bot.latest().payload.text,/20\.02\.2027 по 31\.12\.2027/u);
  await bot.answer('15 марта');
  assert.match(bot.latest().payload.text,/20\.02\.2027 по 15\.03\.2027/u);
  await bot.click('Даты вылета');
  await bot.click('Точная дата');
  await bot.answer('1 марта');
  assert.match(bot.latest().payload.text,/Даты вылета: 01\.03\.2027 ·/u);
  await bot.click('Начать поиск');
  const [saved] = bot.profiles.values();
  assert.deepEqual(saved.profile.hard,{originIds:['LED'],destinationIds:['HKT'],
    departureDates:{from:'2027-03-01',to:'2027-03-01'},nights:undefined});
  assert.deepEqual(saved.profile.rooms.map(room => room.travelerIds.length),[3,2]);
  assert.equal(saved.profile.travelers.filter(person => person.role === 'adult').length,4);
  assert.deepEqual(saved.profile.travelers.find(person => person.role === 'child')?.age,{kind:'dob',dateOfBirth:'2026-10-01'});
});
