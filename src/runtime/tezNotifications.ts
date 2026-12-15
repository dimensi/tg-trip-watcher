import { Composer, type Context } from 'grammy';
import { telegramHtmlLink } from '../security/telegram';
import type { TezQuote } from '../sources/tezQuote';
import type { TravelStore } from '../storage';

const button = (text: string, action: string, token: string) => ({ text, callback_data: `tez:${action}:${token}` });
export const tezAlertKeyboard = (token: string) => [[button('Не интересно', 'menu', token)]];
export const tezPriceCaveat = (external: boolean) => external
  ? 'Не полная цена: регулярный рейс подбирается отдельно, его стоимость не подтверждена.'
  : 'Котировка пакета; параметры рейса не подтверждены.';

export function tezAlertText(quote: TezQuote): string {
  return `TEZ TOUR · Пхукет\n${telegramHtmlLink(quote.url, quote.name)}\n`
    + `Заезд ${quote.checkIn} · ${quote.nights} ноч. · ${quote.price.amount} ${quote.price.currency}\n`
    + `Ориентир за 2 взрослых, 1 номер. Не цена для всей семьи.\n${tezPriceCaveat(quote.external)}\n`
    + 'Заезд — не дата вылета. Наличие и итоговую стоимость уточняйте.';
}

export function tezAlertCallbacks(context: () => { store: TravelStore['tez']; ownerId: string } | undefined) {
  const composer = new Composer<Context>();
  composer.callbackQuery(/^tez:(menu|tour|hotel|undo-tour|undo-hotel):([a-f0-9-]{36})$/u, async ctx => {
    const state = context();
    const [, action, token] = ctx.match;
    const undo = action.startsWith('undo-');
    const scope = action === 'menu' ? undefined : action.endsWith('hotel') ? 'hotel' : 'tour';
    if (!state || String(ctx.from.id) !== state.ownerId || String(ctx.chat?.id) !== state.ownerId
      || !state.store.action(state.ownerId, token, scope, undo)) {
      await ctx.answerCallbackQuery('Действие недоступно.');
      return;
    }
    const keyboard = !scope
      ? [[button('Этот тур', 'tour', token), button('Весь отель', 'hotel', token)]]
      : undo ? tezAlertKeyboard(token) : [[button('Отменить', `undo-${scope}`, token)]];
    await ctx.answerCallbackQuery(scope ? undo ? 'Снова показываем' : scope === 'hotel' ? 'Отель скрыт' : 'Тур скрыт' : {});
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: keyboard } });
  });
  return composer.middleware();
}
