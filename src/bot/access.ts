import type { Context, MiddlewareFn } from 'grammy';

export interface BotOwnerAccess {
  ownerUserId(): number | null;
  configuredChatId(): number | null;
}

export function isStartCommand(text: string | undefined): boolean {
  return Boolean(text && /^\/start(?:@\w+)?(?:\s|$)/.test(text.trim()));
}

export function allowOwnerChat(owner: number | null, configured: number | null, incoming: number, text?: string): boolean {
  return owner !== null && incoming === owner && (configured === owner || (configured === null && isStartCommand(text)));
}

export function isOwnerPrivateChat(
  chat: { id: number; type: string } | undefined,
  sender: { id: number; is_bot: boolean } | undefined,
): chat is { id: number; type: 'private' } {
  return chat?.type === 'private' && sender?.is_bot === false && sender.id === chat.id;
}

export function ownerPrivateGate<C extends Context>(access: BotOwnerAccess, onDenied?: () => void): MiddlewareFn<C> {
  return async (ctx, next) => {
    const message = ctx.update.message;
    const callback = ctx.update.callback_query;
    const allowed = (chat: Parameters<typeof isOwnerPrivateChat>[0], from: Parameters<typeof isOwnerPrivateChat>[1],
      text?: string) => isOwnerPrivateChat(chat, from) && allowOwnerChat(access.ownerUserId(), access.configuredChatId(), chat.id, text);
    const authorizedMessage = message && !message.sender_chat && allowed(message.chat, message.from, message.text);
    const authorizedCallback = callback?.message && callback.message.date > 0 && typeof callback.data === 'string'
      && callback.game_short_name === undefined && callback.inline_message_id === undefined
      && allowed(callback.message.chat, callback.from);
    if (authorizedMessage || authorizedCallback) await next();
    else onDenied?.();
  };
}
