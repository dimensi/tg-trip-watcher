import { escapeHtml } from '../security/telegram';
import type { Composer, Context } from 'grammy';
import type { JsonConfig } from '../config';
import { channelLocator } from '../telegram/channelLocator';

type RuntimeStatus = { authorized: boolean; watching: boolean };

export const BOT_COMMANDS = [
  { command: 'travel', description: 'Поиски, источники и предложения' },
  { command: 'channels', description: 'Каналы мониторинга' },
  { command: 'addchannel', description: 'Добавить канал по @имени' },
  { command: 'rmchannel', description: 'Удалить канал по @имени' },
  { command: 'reports', description: 'Отчёты о поездках' },
  { command: 'costs', description: 'Расходы OpenAI' },
  { command: 'status', description: 'Состояние бота' },
  { command: 'help', description: 'Список команд' },
  { command: 'start', description: 'Открыть бота' },
] as const;

const reply = (ctx: Context, text: string) => ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
const HELP_TEXT = BOT_COMMANDS.map(({ command, description }) => `/${command} — ${description}`).join('\n');

export const formatStatusText = (cfg: JsonConfig, status: RuntimeStatus): string => {
  const channels = cfg.telegram.channels.length > 0 ? cfg.telegram.channels.join(', ') : 'не добавлены';
  const chatBinding = cfg.chatId !== null ? String(cfg.chatId) : 'не привязан';

  return [
    '<b>Статус бота</b>',
    `Пользователь Telegram: ${escapeHtml(String(status.authorized ? '✅ подключен' : '❌ не подключен'))}`,
    `Мониторинг: ${escapeHtml(String(status.watching ? '✅ активен' : '❌ не активен'))}`,
    `Привязанный чат: ${escapeHtml(String(chatBinding))}`,
    '',
    '<b>Каналы</b>',
    `${escapeHtml(String(channels))}`,
    `Сессия: ${escapeHtml(String(cfg.telegram.sessionPath))}`,
  ].join('\n');
};

export const setupCommands = <C extends Context>(
  bot: Composer<C>,
  getStatus: () => RuntimeStatus,
  getJsonConfig: () => JsonConfig,
  changeChannel: (locator: string, add: boolean) => Promise<boolean>,
): void => {

  bot.command('help', async (ctx) => {
    await reply(ctx, HELP_TEXT);
  });

  bot.command('status', async (ctx) => {
    const cfg = getJsonConfig();
    const status = getStatus();
    await reply(ctx, formatStatusText(cfg, status));
  });

  bot.command('channels', async (ctx) => {
    const channels = getJsonConfig().telegram.channels;
    if (channels.length === 0) {
      await reply(ctx, 'Каналы не указаны. Добавьте: /addchannel @channel');
      return;
    }
    await reply(ctx, `<b>Каналы:</b>\n${escapeHtml(String(channels.join('\n')))}`);
  });

  bot.command('addchannel', async (ctx) => {
    const args = channelLocator(ctx.match ?? '');
    if (!args) {
      await reply(ctx, 'Использование: /addchannel @channel');
      return;
    }
    const cfg = getJsonConfig();
    if (cfg.telegram.channels.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} уже в списке`);
      return;
    }
    if (!await changeChannel(args,true).catch(() => false)) {
      await reply(ctx, 'Не удалось обновить мониторинг. Проверьте /channels.');
      return;
    }
    await reply(ctx, `Добавлен: ${escapeHtml(String(args))}`);
  });

  bot.command('rmchannel', async (ctx) => {
    const args = channelLocator(ctx.match ?? '');
    if (!args) {
      await reply(ctx, 'Использование: /rmchannel @channel');
      return;
    }
    const cfg = getJsonConfig();
    if (!cfg.telegram.channels.includes(args)) {
      await reply(ctx, `${escapeHtml(String(args))} не найден`);
      return;
    }
    if (!await changeChannel(args,false).catch(() => false)) {
      await reply(ctx, 'Не удалось обновить мониторинг. Проверьте /channels.');
      return;
    }
    await reply(ctx, `Удалён: ${escapeHtml(String(args))}`);
  });
};
