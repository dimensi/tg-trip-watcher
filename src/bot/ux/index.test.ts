import assert from 'node:assert/strict';
import test from 'node:test';
import { Bot } from 'grammy';
import type { Chat, Message, Update, User } from 'grammy/types';
import registerBotUx, {
  parseBotUxCallbackData,
  type BotUxMutation, type BotUxPorts, type BotUxSource, type OfferCard, type SavedProfile,
} from './index';
import { newProfile } from './profile';
import type { SearchAi, SearchDraftChoice } from '../../runtime/searchAi';

const owner: User = { id: 713840101, first_name: 'Owner', is_bot: false };
const botUser = {
  id: 8000, first_name: 'Bot', username: 'trip_bot', is_bot: true,
  can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false,
} as const;
const chat: Chat.PrivateChat = { id: owner.id, type: 'private', first_name: owner.first_name };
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


test('natural search saves only resolved route, flight and duration criteria after confirmation', async () => {
  const text = 'Турцию не рассматриваю, ищи Таиланд на 7 ночей.';
  const bot = setup();
  await bot.message('/reisen');
  await bot.click('Создать поиск');
  await bot.click('Описать своими словами');
  await bot.message(text);
  assert.match(bot.latest().payload.text, /Исключения и неоднозначные маршруты/u);
  assert.equal(bot.mutations.length, 0);
  await bot.click('Начать поиск');
  assert.equal(bot.mutations.length, 1);
  const { value } = bot.mutations[0];
  assert.equal(value.kind, 'save-profile');
  assert.deepEqual(value.value.profile.hard, { destinationIds: ['TH'], nights: { min: 7, max: 7 }, originIds: ['LED'] });
  assert.deepEqual(value.value.profile.preferred, {});

  const base = newProfile();
  const party = [
    { id:'adult', role:'adult' as const, age:{kind:'unknown' as const} },
    { id:'child', role:'child' as const, age:{kind:'dob' as const,dateOfBirth:'2020-03-01'} },
  ];
  const rooms = [{id:'room',travelerIds:['adult','child']}];
  const initial = { ...base, value:{ ...base.value, name:'Семейный поиск', profile:{
    ...base.value.profile, travelers:party, rooms, tezFamilyConsent:true,
  } } };
  type Choice = SearchDraftChoice & { question?: string };
  const turns: { text:string; previous?:Choice }[] = [];
  const ai = {
    async draft(input:string, previous?:Choice): Promise<Choice[]> {
      turns.push({text:input,previous:structuredClone(previous)});
      if (!previous) return [{draft:initial,rooms:1,question:'Когда летим?'}];
      if (input === 'поменяй бюджет') return [{...previous,question:'Какой бюджет?'}];
      return [{...previous,question:undefined,draft:{...previous.draft,value:{...previous.draft.value,
        profile:{...previous.draft.value.profile,hard:{...previous.draft.value.profile.hard,nights:{min:7,max:7}}}}}}];
    },
  } as unknown as SearchAi;
  const dialogue = setup(undefined,{searchAi:ai,monitoring:()=>true,costs:()=>''});
  await dialogue.message('/reisen');
  await dialogue.click('Создать поиск');
  await dialogue.message('Семейная поездка');
  assert.match(dialogue.latest().payload.text,/Когда летим/u);
  assert.equal(dialogue.mutations.length,0);
  await dialogue.message('неважно');
  assert.equal(turns[1].text,'неважно');
  assert.deepEqual(turns[1].previous?.draft,initial);
  assert.equal(dialogue.mutations.length,0);
  assert.match(dialogue.latest().payload.text,/Семейный поиск/u);
  assert.doesNotMatch(dialogue.latest().payload.text,/Бюджет на всех: любой/);
  assert.ok(!dialogue.latest().payload.reply_markup?.inline_keyboard?.flat().some(item=>item.text==='Даты вылета'));
  const staleStart = dialogue.button('Начать поиск');
  await dialogue.click('Уточнить словами');
  await dialogue.message('поменяй бюджет');
  assert.match(dialogue.latest().payload.text,/Какой бюджет/u);
  assert.deepEqual(turns[2].previous?.draft.value.profile.travelers,party);
  await dialogue.message('отмена');
  assert.equal(dialogue.mutations.length,0);
  await dialogue.callback(staleStart);
  assert.equal(dialogue.mutations.length,0);
  await dialogue.click('Начать поиск');
  assert.equal(dialogue.mutations.length,1);
  const created = dialogue.mutations[0].value;
  assert.equal(created.kind,'save-profile');
  assert.deepEqual(created.value.profile.travelers,party);
  assert.deepEqual(created.value.profile.rooms,rooms);
  assert.equal(created.value.profile.tezFamilyConsent,true);
  await dialogue.click('К поискам');
  await dialogue.click('● Семейный поиск');
  await dialogue.click('Уточнить словами');
  await dialogue.message('поменяй бюджет');
  assert.equal(turns[3].previous?.draft.expectedRevision,dialogue.mutations[0].requestId);
  assert.deepEqual(turns[3].previous?.draft.value.profile.rooms,rooms);
  await dialogue.message('начинай искать');
  assert.equal(turns[4].text,'начинай искать');
  assert.deepEqual(turns[4].previous?.draft.value.profile.travelers,party);
  assert.equal(dialogue.mutations.length,1);
  await dialogue.click('Сохранить поиск');
  assert.equal(dialogue.mutations.length,2);
  const edited = dialogue.mutations[1].value;
  assert.equal(edited.kind,'save-profile');
  assert.equal(edited.expectedRevision,dialogue.mutations[0].requestId);
  assert.deepEqual(edited.value.profile.travelers,party);
  assert.deepEqual(edited.value.profile.rooms,rooms);
  assert.equal(edited.value.profile.tezFamilyConsent,true);

  await dialogue.click('К поискам');
  await dialogue.click('Создать поиск');
  await dialogue.message('Едем семьёй');
  await dialogue.message('В январе');
  const superseded = dialogue.button('Начать поиск');
  await dialogue.message('поменяй бюджет');
  assert.match(dialogue.latest().payload.text,/Какой бюджет/u);
  await dialogue.callback(superseded);
  assert.equal(dialogue.mutations.length,2);
});
