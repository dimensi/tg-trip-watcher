import test from 'node:test';
import assert from 'node:assert/strict';
import { BOT_COMMANDS, formatStatusText } from './commands';
import { JsonConfig } from '../config';

test('BOT_COMMANDS contains all expected command names', () => {
  const commands = BOT_COMMANDS.map((entry) => entry.command);
  assert.deepEqual(commands, ['travel', 'reports', 'costs', 'status', 'help', 'start']);
});

test('formatStatusText renders human-readable runtime and config status', () => {
  const cfg: JsonConfig = {
    chatId: 123456789,
    telegram: {
      channels: ['@deals_one', '@deals_two'],
      sessionPath: './data/telegram.session',
    },
    openRouter: {
      model: 'google/gemini-2.5-flash-lite',
      timeoutMs: 15000,
      maxRetries: 3,
      maxInputChars: 4000,
      maxCostUsd: 1,
    },
  };

  const text = formatStatusText(cfg, { authorized: true, watching: false });

  assert.match(text, /<b>Статус бота<\/b>/);
  assert.match(text, /Пользователь Telegram: ✅ подключен/);
  assert.match(text, /Мониторинг: ❌ не активен/);
  assert.match(text, /Привязанный чат: 123456789/);
  assert.match(text, /<b>Каналы<\/b>/);
  assert.match(text, /@deals_one, @deals_two/);
  assert.match(text, /Сессия: \.\/data\/telegram\.session/);
  assert.doesNotMatch(text, /Фильтры|Цена до/);
});
