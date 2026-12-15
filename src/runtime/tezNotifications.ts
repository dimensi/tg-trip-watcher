import { Composer, GrammyError, InputFile, type Api, type Context } from 'grammy';
import { sendTelegramOnce, type TelegramSendMethod } from '../notifier/transport';
import { escapeHtml, telegramHtmlLink } from '../security/telegram';
import { tezPrice, type TezQuote } from '../sources/tezQuote';
import type { TravelStore } from '../storage';

const button = (text: string, action: string, token: string) => ({ text, callback_data: `tez:${action}:${token}` });
export const tezAlertKeyboard = (token: string) => [[button('Не интересно', 'menu', token)]];
export const tezPriceCaveat = (external: boolean) => external
  ? 'Не полная цена: регулярный рейс подбирается отдельно, его стоимость не подтверждена.'
  : 'Котировка пакета; параметры рейса не подтверждены.';

export const tezTwoRoomsUnavailable = 'Расчёт на два номера недоступен.';

export function tezAlertText(quote: TezQuote, rooms: number, travelers: number): string {
  const route = [quote.origin, quote.resort ?? 'Таиланд · курорт не подтверждён'].filter(Boolean).join(' → ');
  const accommodation = [quote.meal, quote.room].filter(Boolean).join(' · ');
  return `TEZ TOUR · ${escapeHtml(route)}\n${telegramHtmlLink(quote.url, quote.name)}\n`
    + `Заезд ${quote.checkIn} · ${quote.nights} ноч. · ${tezPrice(quote.price)}\n`
    + (accommodation ? `${escapeHtml(accommodation)}\n` : '')
    + 'Ориентир за 2 взрослых, 1 номер.'
    + (travelers !== 2 || rooms !== 1 ? ' Не цена для всей группы.' : '')
    + (rooms > 1 ? ` ${tezTwoRoomsUnavailable}` : '') + `\n${tezPriceCaveat(quote.external)}\n`
    + 'Заезд — не дата вылета. Наличие и итоговую стоимость уточняйте.';
}

export async function sendTezAlert(api: Api, send: TelegramSendMethod, ownerId: string, text: string,
  token: string, png: Buffer | undefined, signal: AbortSignal, now: () => Date) {
  const keyboard = tezAlertKeyboard(token);
  const message = { text, reply_markup: { inline_keyboard: keyboard } };
  if (png) {
    let mediaRejected = false;
    const result = await sendTelegramOnce(ownerId, message, async ({ chat_id, text, parse_mode }, deadline) => {
      try {
        const result = await api.sendPhoto(chat_id, new InputFile(png, 'tez-tour.png'),
          { caption: text, parse_mode, reply_markup: { inline_keyboard: keyboard } },
          deadline as unknown as Parameters<Api['sendPhoto']>[3]);
        return { body: { ok: true, result } };
      } catch (error) {
        if (!(error instanceof GrammyError)) throw error;
        mediaRejected = [400, 413, 415, 422].includes(error.error_code);
        return { body: { ok: false, error_code: error.error_code, parameters: error.parameters } };
      }
    }, signal, now);
    if (!mediaRejected || result.status !== 'terminal' || result.acceptance !== 'rejected') return result;
  }
  return sendTelegramOnce(ownerId, message, send, signal, now);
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
