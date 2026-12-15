import { createLogger } from '../logging/logger';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { Logger, LogLevel } from 'telegram/extensions/Logger';
import { envConfig, getJsonConfig, getStoredChatId, getTelegramOwnerUserId } from '../config';
import { buildTelegramClientParams } from './mtProxy';
import { createSessionConnection, readPrivateSession } from './session';

const logger = createLogger('onboarding');

/** Each host owns its G connection manager and its shutdown fence. */
export function createConfiguredTelegramSession() {
  const getSessionKey = (): string | null => {
    const owner = getTelegramOwnerUserId();
    if (owner === null || getStoredChatId() !== owner) return null;
    return JSON.stringify([owner, getJsonConfig().telegram.sessionPath]);
  };

  const connection = createSessionConnection(
    (key) => {
      if (key !== getSessionKey()) return null;
      const session = readPrivateSession(getJsonConfig().telegram.sessionPath);
      if (!session) return null;
      return new TelegramClient(
        new StringSession(session), envConfig.telegramApiId, envConfig.telegramApiHash,
        { ...buildTelegramClientParams(process.env.MT_PROXY), baseLogger: new Logger(LogLevel.NONE) },
      );
    },
    async (client, key, signal) => {
      await client.connect();
      if (signal.aborted) return false;
      return (await client.isUserAuthorized()) && !signal.aborted && getSessionKey() === key;
    },
    () => logger.warn('Auto-connect failed'),
  );

  return {
      acquire() {
        const key = getSessionKey();
        return key ? connection.acquire(key) : Promise.resolve(null);
      },
      activate(client: TelegramClient, start: (authorized: TelegramClient) => Promise<void>) {
        return connection.activate(client, getSessionKey(), start);
      },
      release: connection.release,
      shutdown: connection.shutdown,
      settled: connection.settled,
    };
}
