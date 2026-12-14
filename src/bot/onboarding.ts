import type { TelegramClient } from 'telegram';
import { getStoredChatId, updateJsonConfig } from '../config';
import { createConfiguredTelegramSession } from '../telegram/configuredSession';
import { bot, isAuthorizedBotUpdate, sendMessage } from './index';

export const normalizeAuthInput = (text: string): string | null => {
  const trimmed = text.trim();
  return trimmed && !trimmed.startsWith('/') ? trimmed : null;
};
export const canStartAuthFlow = (inProgress: boolean): boolean => !inProgress;

type AsyncOnAuthorized = (client: TelegramClient) => Promise<void>;

const connection = createConfiguredTelegramSession();
export const tryAutoConnect = connection.acquire;
export const activateAutoConnectedSession = connection.activate;
export const releaseAutoConnectedSession = connection.release;
export const shutdownSessionConnection = connection.shutdown;
export const settleSessionConnection = connection.settled;

export const setupOnboarding = (onAuthorized: AsyncOnAuthorized): void => {
  bot.command('start', async (ctx) => {
    if (!isAuthorizedBotUpdate(ctx.chat, ctx.from, ctx.message?.text)) return;
    const chatId = ctx.chat.id;
    if (getStoredChatId() === null) {
      updateJsonConfig((draft) => { draft.chatId = chatId; });
    }
    const client = await tryAutoConnect();
    if (!client) {
      await sendMessage(chatId, 'Подключите Telegram локально командой npm run login, затем отправьте /start.');
      return;
    }
    await activateAutoConnectedSession(client, onAuthorized);
    await sendMessage(chatId, '✅ Подключено! Мониторинг запущен.');
  });
};
