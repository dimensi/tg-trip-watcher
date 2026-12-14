import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initJsonConfig, getJsonConfig, getStoredChatId, updateJsonConfig } from '../config';
import { bot, createPollingOptions, isStartCommand, shouldAllowUpdateByChat } from './index';
import { setupOnboarding } from './onboarding';

test('isStartCommand detects /start and /start@bot forms', () => {
  assert.equal(isStartCommand('/start'), true);
  assert.equal(isStartCommand('/start@trip_adviser_bot'), true);
  assert.equal(isStartCommand('/start hello'), true);
  assert.equal(isStartCommand('/status'), false);
  assert.equal(isStartCommand('hello'), false);
});

test('authorization enforces private sender ownership and a deliberate legacy migration', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const previousOwner = process.env.TELEGRAM_OWNER_USER_ID;
  const previousPath = process.env.CONFIG_PATH;
  t.after(() => {
    if (previousOwner === undefined) delete process.env.TELEGRAM_OWNER_USER_ID;
    else process.env.TELEGRAM_OWNER_USER_ID = previousOwner;
    if (previousPath === undefined) delete process.env.CONFIG_PATH;
    else process.env.CONFIG_PATH = previousPath;
  });
  process.env.CONFIG_PATH = path.join(directory, 'config.json');
  process.env.TELEGRAM_OWNER_USER_ID = '222';
  initJsonConfig();
  assert.equal(shouldAllowUpdateByChat(null, 111, '/start'), false);
  assert.equal(shouldAllowUpdateByChat(null, 222, '/status'), false);
  assert.equal(shouldAllowUpdateByChat(null, 222, '/start'), true);

  const owner = { id: 222, is_bot: false, first_name: 'Owner' };
  const chat = { id: 222, type: 'private' as const, first_name: 'Owner' };
  const message = { message_id: 1, date: 1, from: owner, chat, text: '/start' };
  const callback = { id: 'one', from: owner, chat_instance: 'one', message, data: 'status' };
  bot.botInfo = {
    id: 1, is_bot: true, first_name: 'Test bot', username: 'test_bot',
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true,
    can_connect_to_business: false, has_main_web_app: false,
    has_topics_enabled: false, allows_users_to_create_topics: false,
  };
  const sent: string[] = [];
  t.mock.method(bot.api, 'sendMessage', async (_chatId: number, text: string) => {
    sent.push(text);
    return message;
  });
  setupOnboarding(async () => assert.fail('no saved session should connect'));
  let accepted = 0;
  bot.use(() => { accepted += 1; });
  await bot.handleUpdate({ update_id: 1, message: { ...message, from: { ...owner, id: 111 } } });
  await bot.handleUpdate({ update_id: 2, callback_query: callback });
  assert.equal(accepted, 0);

  updateJsonConfig((cfg) => { cfg.chatId = 111; });
  assert.equal(getStoredChatId(), 111);
  assert.equal(getJsonConfig().chatId, null);
  await bot.handleUpdate({ update_id: 3, message });
  assert.equal(accepted, 0);

  updateJsonConfig((cfg) => { cfg.chatId = 222; });
  assert.equal(getJsonConfig().chatId, 222);
  await bot.handleUpdate({ update_id: 4, callback_query: callback });
  await bot.handleUpdate({ update_id: 5, callback_query: { ...callback, from: { ...owner, id: 111 } } });
  await bot.handleUpdate({ update_id: 6, callback_query: { ...callback, message: undefined, inline_message_id: 'x' } });
  await bot.handleUpdate({ update_id: 7, message: { ...message, chat: { id: -222, type: 'group', title: 'Group' } } });
  await bot.handleUpdate({ update_id: 10, callback_query: { ...callback, message: { message_id: 1, date: 0, chat } } });
  await bot.handleUpdate({ update_id: 11, callback_query: { ...callback, data: undefined, game_short_name: 'game' } });
  await bot.handleUpdate({ update_id: 12, callback_query: { ...callback, message: { ...message, chat: { id: -222, type: 'group', title: 'Group' } } } });
  await bot.handleUpdate({ update_id: 13, edited_message: { ...message, edit_date: 2 } });
  await bot.handleUpdate({ update_id: 14, business_message: message });
  await bot.handleUpdate({ update_id: 15, message: { ...message, sender_chat: chat } });
  await bot.handleUpdate({ update_id: 16, inline_query: { id: 'x', from: owner, query: 'q', offset: '' } });
  assert.equal(accepted, 1);

  process.env.TELEGRAM_OWNER_USER_ID = '2e2';
  assert.equal(getJsonConfig().chatId, null);
  await bot.handleUpdate({ update_id: 8, message });
  assert.equal(accepted, 1);

  process.env.TELEGRAM_OWNER_USER_ID = '222';
  updateJsonConfig((cfg) => {
    cfg.chatId = null;
    cfg.telegram.sessionPath = path.join(directory, 'missing.session');
  });
  await bot.handleUpdate({
    update_id: 9,
    message: { ...message, entities: [{ type: 'bot_command', offset: 0, length: 6 }] },
  });
  assert.equal(getStoredChatId(), 222);
  assert.match(sent.join(''), /npm run login/);
});

test('createPollingOptions enables dropping pending updates', () => {
  const controller = new AbortController();
  assert.equal(createPollingOptions(controller.signal)?.drop_pending_updates, true);
});
