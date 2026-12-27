import { Composer, GrammyError, InputFile, type Api, type Context } from 'grammy';
import { sendTelegramOnce, type TelegramSendMethod } from '../notifier/transport';
import { escapeHtml, telegramHtmlLink } from '../security/telegram';
import { tezFlightNote, tezHotelName, tezHotelUrl, tezMeal, tezPrice, tezStay, type TezQuote } from '../sources/tezQuote';
import type { TravelStore } from '../storage';

const button = (text: string, action: string, token: string) => ({ text, callback_data: `tez:${action}:${token}` });
function tezAlertKeyboard(hotel: string, token: string, mode: 'default' | 'choose' | 'hotel' | 'tour' = 'default') {
  const url = tezHotelUrl(hotel);
  const open = url ? [{ text: 'Открыть отель', url }] : [];
  if (mode === 'choose') {
    return [[button('Этот тур', 'tour', token), button('Весь отель', 'hotel', token)], ...(open.length ? [open] : [])];
  }
  return [[...open, mode === 'default' ? button('Не интересно', 'menu', token) : button('Отменить', `undo-${mode}`, token)]];
}
export const tezPriceCaveat = (external: boolean) => external
  ? 'Не полная цена: регулярный рейс подбирается отдельно, его стоимость не подтверждена.'
  : 'Котировка пакета; параметры рейса не подтверждены.';

export const tezTwoRoomsUnavailable = 'Расчёт на два номера недоступен.';

export function tezAlertCopy(quote: TezQuote, rooms: number, { adults, children }: { adults: number; children: number }) {
  const route = [quote.origin, quote.resort ?? quote.stayCountry].filter(Boolean).join(' → ');
  const accommodation = `${quote.room ?? 'Тип номера не указан'} · ${tezMeal(quote)}`;
  const price = `<b>${escapeHtml(tezPrice(quote.price))}</b> за ${quote.adults === 1 ? '1 взрослого' : '2 взрослых'} · 1 номер`;
  const stay = `Заезд ${tezStay(quote)}`;
  const note = [tezFlightNote(quote.external),
    rooms === 2 ? 'Цена на два номера неизвестна.' : rooms > 2 || adults !== (quote.adults ?? 2) || children !== 0
      ? 'Не цена для всей группы.' : undefined].filter(Boolean).join('\n');

  return {
    caption: `${price}\n${stay}\n\n${note}`,
    text: `TEZ TOUR · ${escapeHtml(route)}\n${telegramHtmlLink(quote.url, tezHotelName(quote))}\n\n`
      + `${stay}\n${escapeHtml(accommodation)}\n\n${price}\n${note}`,
  };
}

export async function sendTezAlert(api: Api, send: TelegramSendMethod, ownerId: string, hotel: string, { text, caption }: ReturnType<typeof tezAlertCopy>,
  token: string, png: Buffer | undefined, signal: AbortSignal, now: () => Date, canFallback: () => boolean) {
  const keyboard = tezAlertKeyboard(hotel, token);
  const message = { text, reply_markup: { inline_keyboard: keyboard } };
  if (png) {
    let mediaRejected = false;
    const result = await sendTelegramOnce(ownerId, { ...message, text: caption }, async ({ chat_id, text, parse_mode }, deadline) => {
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
    if (!mediaRejected || result.status !== 'terminal' || result.acceptance !== 'rejected' || !canFallback()) return result;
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
    const quote = state && String(ctx.from.id) === state.ownerId && String(ctx.chat?.id) === state.ownerId
      ? state.store.action(state.ownerId, token, scope, undo) : undefined;
    if (!quote) {
      await ctx.answerCallbackQuery('Действие недоступно.');
      return;
    }
    const keyboard = tezAlertKeyboard(quote.hotel, token, scope ? undo ? 'default' : scope : 'choose');
    await ctx.answerCallbackQuery(scope ? undo ? 'Снова показываем' : scope === 'hotel' ? 'Отель скрыт' : 'Тур скрыт' : {});
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: keyboard } });
  });
  return composer.middleware();
}
