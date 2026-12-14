import type { Bot } from 'grammy';
import type { TelegramClient } from 'telegram';
import * as config from '../config';
import { createConfiguredTelegramSession } from '../telegram/configuredSession';
import type { createTravelHost, TravelHostOptions } from './host';

type HostOptions = Omit<TravelHostOptions<TelegramClient>, 'manual' | 'parsing'> & {
  parsing: Omit<TravelHostOptions<TelegramClient>['parsing'], 'authorizeStructured'>;
};
/** E2 supplies structured authorization, manual preview and its source lifecycle around the owner-bound host. */
export type TelegramTravelHostFactory = (bot: Bot, options: HostOptions) => ReturnType<typeof createTravelHost>;

export function createTelegramTravelHost(
  bot: Bot, options: Omit<HostOptions, 'config' | 'session'>,
  createHost: TelegramTravelHostFactory,
) {
  return createHost(bot, {
    ...options,
    operations: { ...options.operations, socketPath: options.operations?.socketPath ?? process.env.OPS_SOCKET_PATH },
    config: {
      authorization: { ownerUserId: config.getTelegramOwnerUserId, configuredChatId: config.getStoredChatId },
      bindPrivateChat(chatId) {
        if (chatId !== config.getTelegramOwnerUserId() || config.getStoredChatId() !== null) {
          throw new Error('Travel owner unavailable');
        }
        config.updateJsonConfig(draft => { draft.chatId = chatId; });
      },
      commands: {
        read: config.getJsonConfig,
        updateChannels(channels) { config.updateJsonConfig(draft => { draft.telegram.channels = channels; }); },
      },
      channels: () => config.getJsonConfig().telegram.channels,
      legacyFilters: () => config.getJsonConfig().filters,
    },
    session: createConfiguredTelegramSession(),
  });
}
