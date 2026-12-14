import { Bot, BotError } from 'grammy';
import { allowOwnerChat, isOwnerPrivateChat, ownerPrivateGate } from './access';
import { envConfig, getStoredChatId, getTelegramOwnerUserId, loadRuntimeEnv } from '../config';
import { createLogger } from '../logging/logger';

import { telegramNoPreview } from '../security/telegram';

loadRuntimeEnv();

const logger = createLogger('bot');

/** `sensitiveLogs: false` (default): HttpError message must not include raw fetch URL (token). */
export const bot = new Bot(envConfig.botToken, {
  client: { sensitiveLogs: false },
});

export { isStartCommand } from './access';
export const shouldAllowUpdateByChat = (configuredChatId: number | null, incomingChatId: number,
  text: string | undefined): boolean =>
  allowOwnerChat(getTelegramOwnerUserId(), configuredChatId, incomingChatId, text);

export const isAuthorizedBotUpdate = (
  chat: { id: number; type: string } | undefined,
  sender: { id: number; is_bot: boolean } | undefined,
  text?: string,
): boolean => isOwnerPrivateChat(chat, sender) && shouldAllowUpdateByChat(getStoredChatId(), chat.id, text);

bot.use(ownerPrivateGate({
  ownerUserId: getTelegramOwnerUserId, configuredChatId: getStoredChatId,
}, () => logger.warn('Unauthorized update ignored')));

bot.catch((err: BotError) => {
  logger.error({ err: err.error, chatId: err.ctx.chat?.id, update: err.ctx.update }, 'Bot handler error');
});

// Legacy runtime callers append provider errors to these status messages.
const legacyRuntimeErrors = [
  '❌ Ошибка мониторинга:',
  '❌ Не удалось применить каналы:',
  '❌ Мониторинг не запущен:',
];

export const sendMessage = async (chatId: number, text: string): Promise<void> => {
  if (chatId !== getTelegramOwnerUserId() || chatId !== getStoredChatId()) return;
  const legacyError = legacyRuntimeErrors.find((prefix) => text.startsWith(prefix));
  const safeText = legacyError ? `${legacyError.slice(0, -1)}.` : text;
  await bot.api.sendMessage(chatId, safeText, { parse_mode: 'HTML', ...telegramNoPreview });
};

export const createPollingOptions = (signal: AbortSignal): Parameters<typeof bot.start>[0] => ({
  drop_pending_updates: true,
  onStart: () => {
    logger.info('Bot polling started');
    signal.addEventListener('abort', () => {
      bot.stop().catch((err: unknown) => logger.error({ err }, 'Error stopping bot'));
    });
  },
});

export const startPolling = async (signal: AbortSignal): Promise<void> => {
  await bot.start(createPollingOptions(signal));
};
