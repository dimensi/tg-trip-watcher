import type { DealScore, FamilyEstimate, Money, OfferMatch, OfferVersion, PriceQuote } from '../domain';
import { escapeHtml, safeUserFacingUrl, telegramHtmlLink } from '../security/telegram';
import type { ParsedTour, RawMessageContext } from '../types/tour';

const textLimit = 4096;
const htmlByteLimit = 32_768;
const digestHeading = '<b>Подборка предложений</b>';
const digestHeadingLength = 'Подборка предложений'.length;
const separator = '\n\n';
const offersPerPage = 10;
const cardLimit = textLimit - digestHeadingLength - separator.length - 12;
// A durable digest uses one message. Three compact cards of at most 1050 visible UTF-16
// units and two escaped URLs of at most 2048 bytes each fit both message budgets.
export const maxTelegramClaimCards = 3;
const compactCardLimit = 1050;

export type OfferCardInput = {
  offer: OfferVersion;
  actionId?: string;
  matches?: readonly OfferMatch[];
  deal?: DealScore;
  title?: string;
  source?: { title?: string; postedAt?: string; url?: string };
  bookingUrl?: string;
  confidence?: number;
  labels?: { origin?: string; destination?: string; hotel?: string; room?: string; meals?: string };
  profileNames?: ReadonlyMap<string, string>;
};

export type OfferKeyboardContext = Readonly<{
  logicalOfferId: string;
  versionId: string;
  actionId?: string;
  sourceUrl?: string;
  bookingUrl?: string;
}>;

const actions = [
  ['favorite', 'В избранное'],
  ['details', 'Подробнее'],
  ['compare', 'Сравнить'],
  ['dismiss', 'Скрыть'],
] as const;

export type OfferKeyboardBuilder = (
  context: OfferKeyboardContext,
) => Readonly<Partial<Record<'open' | (typeof actions)[number][0], string>>>;

type InlineButton = { text: string } & ({ url: string } | { callback_data: string });

export type TelegramMessage = {
  readonly text: string;
  readonly reply_markup?: { readonly inline_keyboard: readonly (readonly InlineButton[])[] };
};

/** One page is one send and one receipt for exactly these versions. */
export type OfferDigestPage = {
  readonly message: TelegramMessage;
  readonly versionIds: readonly string[];
};

type RenderedCard = { text: string; length: number; context: OfferKeyboardContext };
type RenderedLine = { html: string; length: number; plain?: string };

export type OfferCardProjection = { id: string; title: string; body: string; link?: string };

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function clean(value: string, limit = 140): string {
  return clip(value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim(), limit);
}

function safeLink(value?: string): string | undefined {
  const url = value && safeUserFacingUrl(value);
  return url && Buffer.byteLength(escapeHtml(url), 'utf8') <= 2048 ? url : undefined;
}

function money({ amount, currency }: Money): string {
  return `${amount.replace('.', ',')} ${currency}`;
}

function original(value: PriceQuote['original'], budget: number): string {
  let text: string;
  let overflow: string;
  switch (value.kind) {
    case 'exact':
      text = money(value.amount);
      overflow = `точная сумма в ${value.amount.currency} (слишком длинная)`;
      break;
    case 'from':
      text = `от ${money(value.minimum)}`;
      overflow = `от суммы в ${value.minimum.currency} (слишком длинная)`;
      break;
    case 'range':
      text = `${value.minimum.amount.replace('.', ',')}–${money(value.maximum)}`;
      overflow = `диапазон в ${value.minimum.currency} (границы слишком длинные)`;
      break;
    case 'unknown': return 'не указана';
  }
  return text.length <= budget ? text : overflow;
}

const basisLabels = {
  adult: 'за взрослого', person: 'с человека', child: 'за ребёнка', pair: 'за двоих', room: 'за номер',
  group: 'за группу', unknown: 'состав цены неизвестен',
};
const periodLabels = { night: 'за ночь', stay: 'за весь период', unknown: 'период цены неизвестен' };
const directions = { 'one-way': 'в одну сторону', 'round-trip': 'туда и обратно' };
const certainty = { uncertain: 'неуверенное распознавание', derived: 'выведено из источника' };

function quoteBasis(basis: PriceQuote['basis']): string {
  return basis.kind === 'specified-party'
    ? `за состав ${basis.adults} взр. + ${basis.children} дет.`
    : basisLabels[basis.kind];
}

function quoteLine(quote: PriceQuote | undefined, prefix: string, limit: number, includeDirection = false): string {
  if (!quote) return `${prefix}не указана`;
  const { basis, quotedParty } = quote;
  const party = quotedParty && basis.kind !== 'specified-party'
    ? `(${quotedParty.adults} взр. + ${quotedParty.children} дет.)` : undefined;
  const direction = quote.flightDirection;
  const suffix = [quoteBasis(basis), party, periodLabels[quote.period],
    includeDirection && (direction === 'one-way' || direction === 'round-trip') ? directions[direction] : undefined,
    quote.certainty === 'derived' || quote.certainty === 'uncertain' ? certainty[quote.certainty] : undefined,
  ].filter(Boolean).join(', ');
  return `${prefix}${original(quote.original, limit - prefix.length - suffix.length - 2)}, ${suffix}`;
}

function sourcedChildTerms(quote?: PriceQuote): boolean {
  return Boolean(quote && (quote.basis.kind === 'child' || quote.basis.kind === 'specified-party'
    || quote.quotedParty || quote.supplements.some(fee => fee.basis.kind === 'child')));
}

const childMention = /(?<![\p{L}\p{N}])(?:реб[её]н\p{L}*|ребят\p{L}*|дет(?:ей|ям|ьми|ях|и|ск\p{L}*)|child(?:ren)?|kids?)(?!\p{L})/iu;

function matchExplanation(text: string, quote?: PriceQuote): string {
  return !sourcedChildTerms(quote) && childMention.test(text) ? 'Нужно уточнить условия для профиля.' : text;
}

function indicativePresentation(input: OfferCardInput, limit: number) {
  const matches = input.matches?.filter(match => match.versionId === input.offer.versionId && match.indicative);
  const indicative = matches?.[0]?.indicative;
  if (!matches?.length || !indicative) return;
  const names = matches.slice(0, 3).map(({ profileId }) => clean(input.profileNames?.get(profileId) ?? profileId, 26));
  if (matches.length > names.length) names.push(`ещё профилей: ${matches.length - names.length}`);
  const lines = [
    'Ориентировочный вариант · бюджет не подтверждён',
    'Профили: ' + names.join(', '),
    quoteLine(indicative.quote, 'Исходная цена: ', limit, true),
    [matches.some(({ indicative }) => indicative?.sourceChildPriceUnresolved) && 'Цена для ребёнка требует уточнения.',
      indicative.quote.feeCoverage !== 'complete' && 'Полные сборы не подтверждены.',
      'Размещение и наличие требуют проверки.'].filter(Boolean).join(' '),
  ];
  return { lines, sourceUrl: safeLink(indicative.postUrl) };
}

function eligibility(quote: PriceQuote): string {
  switch (quote.eligibility.kind) {
    case 'conditional': return `Тариф с условием: ${clean(quote.eligibility.conditionId, 48)}`;
    case 'unknown': return 'Условия применения тарифа неизвестны.';
    case 'unrestricted': return 'Тариф без ограничений.';
  }
}

const feeLabels = {
  required: 'обязательная', included: 'включена', optional: 'по желанию', unknown: 'обязательность неизвестна',
};

function feeDetails(quote: PriceQuote, maximum: number, lineLimit: number): string[] {
  const fees = quote.supplements;
  const required = fees.filter(fee => fee.status === 'required');
  const unknown = required.filter(fee => fee.amount.kind === 'unknown');
  const unknownChild = fees.filter(fee => fee.basis.kind === 'child'
    && (fee.status === 'unknown' || (fee.amount.kind === 'unknown' && fee.status !== 'included')));
  const uncertain = fees.filter(fee => fee.status === 'unknown');
  const summary = [
    required.length ? `Обязательных доплат: ${required.length} (без суммы: ${unknown.length})` : '',
    uncertain.length ? `неясная обязательность: ${uncertain.length}` : '',
    unknownChild.length ? `неясные детские доплаты: ${unknownChild.length}` : '',
  ].filter(Boolean).join(' · ');
  const ordered = [...new Set([...unknown, ...required, ...unknownChild, ...uncertain, ...fees])];
  const details = ordered.slice(0, maximum).map(fee => {
    const prefix = `Доплата «${clean(fee.label, 45)}»: ${feeLabels[fee.status]}, `;
    const suffix = `, ${quoteBasis(fee.basis)}, ${periodLabels[fee.period]}`;
    return `${prefix}${original(fee.amount, lineLimit - prefix.length - suffix.length)}${suffix}`;
  });
  if (ordered.length > maximum) details.push(`Ещё доплат: ${ordered.length - maximum}`);
  return [summary, ...details].filter(Boolean);
}

const estimateLabels = { confirmed: 'подтверждено', calculated: 'расчётная сумма', 'lower-bound': 'нижняя граница' };
function familyLine(estimate: FamilyEstimate, prefix: string, limit: number, suffix = ''): string {
  if (estimate.status === 'unknown') return `${prefix}итог не определён${suffix}`;
  const label = `${estimateLabels[estimate.status]} · `;
  const amount = money(estimate.total);
  const budget = limit - prefix.length - label.length - suffix.length;
  const displayed = amount.length <= budget ? amount : `сумма в ${estimate.total.currency} (слишком длинная)`;
  return `${prefix}${label}${displayed}${suffix}`;
}

const matchLabels = { eligible: 'подходит', ineligible: 'не подходит', 'needs-evidence': 'нужно уточнение' };
function familyRateLine(estimate: FamilyEstimate): string | undefined {
  if (estimate.status === 'unknown') return;
  const rates = [...new Set(estimate.components.flatMap(({ fx }) => fx
    ? [`${fx.nominal} ${fx.baseCurrency} = ${fx.rate} ${fx.quoteCurrency} (${fx.effectiveDate})`] : []))];
  return rates.length ? 'Курс ' + rates.join(', ') : undefined;
}

export function compareOfferSummary(input: OfferCardInput, history: boolean, observedAt?: string): string {
  const { terms } = input.offer;
  const route = [terms.originId, terms.destinationId].filter(Boolean).join(' → ') || 'Маршрут не установлен';
  const dates = [terms.departureDate && 'вылет ' + terms.departureDate, terms.checkInDate && 'заезд ' + terms.checkInDate]
    .filter(Boolean).join(', ');
  const indicative = indicativePresentation(input, 180);
  const lines = [
    (history ? 'История · ' : '') + clean(route, 100) + (dates ? ' · ' + dates : ''),
    ...(indicative?.lines ?? [quoteLine(terms.quote, 'Цена источника ', 180, true)
      + (observedAt ? ' · ' + observedAt.slice(0, 10) : '')]),
    [terms.mealPlanId && 'питание ' + clean(terms.mealPlanId, 25),
      terms.transferIncluded !== undefined && (terms.transferIncluded ? 'трансфер включён' : 'без трансфера'),
      terms.quote?.feeCoverage === 'complete' ? 'сборы по источнику учтены' : 'состав сборов по источнику требует проверки',
    ].filter(Boolean).join(' · '),
  ];
  const matches = input.matches ?? [];
  for (const { profileId, estimate, status } of matches.slice(0, 2)) {
    const name = clean(input.profileNames?.get(profileId) ?? profileId, 32);
    const allocated = estimate.status === 'unknown' ? '' : estimate.allocations.map(a =>
      `${a.adults} взр. + ${a.children} дет.` + (a.roomParties
        ? ' · номера ' + a.roomParties.map(room => `${room.adults}+${room.children}`).join(' / ')
        : `, номеров ${a.rooms}`)).join(' / ');
    const compared = familyLine(estimate, `«${name}» ${status === 'needs-evidence' ? 'бюджет не подтверждён · ' : ''}`, 130);
    const feesReviewed = estimate.status !== 'unknown' && estimate.quoteReview?.allChargesIncluded
      ? 'включённые сборы проверены' : '';
    lines.push([compared, clean(allocated, 80), feesReviewed, clean(familyRateLine(estimate) ?? '', 92)].filter(Boolean).join(' · '));
  }
  if (matches.length > 2) lines.push(`Ещё профилей ${matches.length - 2}`);
  return lines.join('\n');
}

function matchLabel({ status, reasons }: OfferMatch): string {
  const hard = reasons.filter(reason => reason.priority === 'hard' && reason.outcome !== 'met');
  return status === 'needs-evidence' && hard.length === 1 && hard[0].constraint === 'totalBudget'
    ? 'потенциальный вариант, бюджет не подтверждён' : matchLabels[status];
}
const reasonLabels = { met: 'выполнено', unmet: 'не выполнено', unknown: 'неясно' };

function sourceAge(postedAt: string, now: Date): string | undefined {
  const minutes = Math.floor((now.getTime() - Date.parse(postedAt)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return undefined;
  if (minutes < 60) return `${minutes} мин. назад`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} ч. назад`;
  return `${Math.floor(minutes / 1440)} дн. назад`;
}

function confidenceText(confidence?: number): string | undefined {
  return confidence !== undefined && confidence >= 0 && confidence <= 1
    ? `Уверенность разбора: ${Math.round(confidence * 100)}%` : undefined;
}

function renderCard(input: OfferCardInput, now: Date): RenderedCard & { plain: string[] } {
  const { offer, labels, source, deal, profileNames } = input;
  const { terms } = offer;
  const { quote } = terms;
  const indicative = indicativePresentation(input, 260);
  const sourceUrl = indicative ? indicative.sourceUrl : safeLink(source?.url);
  const bookingUrl = indicative ? undefined : safeLink(input.bookingUrl);
  const context = { logicalOfferId: offer.logicalOfferId, versionId: offer.versionId,
    ...(input.actionId ? { actionId: input.actionId } : {}), sourceUrl, bookingUrl };
  const tripLabel = { package: 'Тур', flight: 'Перелёт', hotel: 'Отель' }[terms.tripType];
  const destination = labels?.destination ?? terms.destinationId;
  const origin = labels?.origin ?? terms.originId;
  const direction = quote?.flightDirection;
  const flight = [
    terms.originAirport || terms.destinationAirport
      ? [terms.originAirport ?? '?', terms.destinationAirport ?? '?'].join(' → ') : undefined,
    direction === 'one-way' || direction === 'round-trip' ? directions[direction] : undefined,
    terms.flightStops !== undefined ? (terms.flightStops === 0 ? 'прямой' : `пересадок: ${terms.flightStops}`) : undefined,
    terms.checkedBags !== undefined ? `мест багажа: ${terms.checkedBags}` : undefined,
  ].filter(Boolean).join(' · ');
  const hotel = [labels?.hotel ?? terms.propertyId, terms.hotelStars !== undefined ? `${terms.hotelStars}★` : undefined,
    labels?.room ?? terms.roomId].filter(Boolean).map(value => clean(String(value), 80)).join(' · ');
  const meals = labels?.meals ?? terms.mealPlanId;
  const sourceInfo = [
    source?.title ?? offer.contributions[0]?.ref.revision.post.source,
    source?.postedAt ? sourceAge(source.postedAt, now) : undefined,
  ].filter(Boolean).join(' · ');
  const lines: RenderedLine[] = [];
  const add = (value: string | undefined, bold = false, limit = 260) => {
    if (!value) return;
    const plain = clean(value, limit);
    const html = escapeHtml(plain);
    lines.push({ html: bold ? `<b>${html}</b>` : html, length: plain.length, plain });
  };

  add((input.title && clean(input.title)) || tripLabel, true);
  for (const line of indicative?.lines ?? []) add(line);
  if (origin) add(`Откуда: ${origin}`);
  if (destination) add(`Куда: ${destination}`);
  if (terms.departureDate) add(`Вылет: ${terms.departureDate}`);
  if (terms.returnDate) add(`Обратно: ${terms.returnDate}`);
  if (terms.checkInDate) add(`Заезд: ${terms.checkInDate}`);
  if (terms.checkOutDate) add(`Выезд: ${terms.checkOutDate}`);
  if (terms.nights !== undefined) add(`Ночей: ${terms.nights}`);
  if (flight) add(`Перелёт: ${flight}`);
  if (hotel) add(`Отель: ${hotel}`);
  if (meals) add(`Питание: ${meals}`);
  if (terms.transferIncluded !== undefined) add(`Трансфер: ${terms.transferIncluded ? 'включён' : 'не включён'}`);
  if (!indicative) add(quoteLine(quote, 'Исходная цена: ', 260));
  if (quote && !indicative) {
    add(eligibility(quote));
    for (const detail of feeDetails(quote, 6, 260)) add(detail);
  }
  if (!indicative && quote?.feeCoverage !== 'complete') add('Полный состав доплат не подтверждён.');
  if (sourceInfo) add(`Источник: ${sourceInfo}`);
  add(confidenceText(input.confidence));
  if (deal && !indicative) {
    const score = deal.status === 'scored' ? `${deal.score}/100`
      : deal.status === 'sparse' ? 'мало данных' : 'цены несопоставимы';
    add(`Оценка выгоды: ${score} · наблюдений: ${deal.observationIds.length}`);
    add(deal.explanation);
  }
  for (const [url, label] of [[sourceUrl, 'Исходная публикация'], [bookingUrl, 'Бронирование']] as const) {
    if (url) lines.push({ html: telegramHtmlLink(url, label), length: label.length });
  }

  const matches = input.matches?.filter(match => match.versionId === offer.versionId) ?? [];
  for (const match of matches) {
    const name = clean(profileNames?.get(match.profileId) ?? match.profileId, 80);
    if (match.indicative) continue;
    add(familyLine(match.estimate, `Профиль «${name}»: ${matchLabel(match)} · Семья: `, 260));
    const rate = familyRateLine(match.estimate);
    if (rate) add(rate);
  }
  for (const match of matches) {
    const name = clean(profileNames?.get(match.profileId) ?? match.profileId, 80);
    if (match.indicative) continue;
    add(`Семья «${name}»: ${matchExplanation(match.estimate.explanation, quote)}`);
    for (const reason of match.reasons) {
      add(`«${name}» · ${reasonLabels[reason.outcome]}: ${matchExplanation(reason.explanation, quote)}`);
    }
  }

  const notice = '…';
  let length = 0;
  const output: string[] = [];
  const plain: string[] = [];
  for (const line of lines) {
    if (length + line.length + (output.length ? 1 : 0) > cardLimit - 2) {
      output.push(notice);
      plain.push(notice);
      length += 2;
      break;
    }
    length += line.length + (output.length ? 1 : 0);
    output.push(line.html);
    if (line.plain) plain.push(line.plain);
  }
  return { text: output.join('\n'), length, context, plain };
}

function keyboard(context: OfferKeyboardContext, builder?: OfferKeyboardBuilder, number?: number): InlineButton[] {
  const callbacks = builder?.(Object.freeze({ ...context }));
  const buttons: InlineButton[] = [];
  const label = (value: string) => number === undefined ? value : `${number}. ${value}`;
  const callback = (title: string, data?: string) => {
    if (typeof data === 'string' && Buffer.byteLength(data, 'utf8') <= 64 && data.length > 0) {
      buttons.push({ text: label(title), callback_data: data });
    }
  };
  const open = context.bookingUrl ?? context.sourceUrl;
  callback('Открыть', callbacks?.open);
  if (!buttons.length && open) buttons.push({ text: label('Открыть'), url: open });
  for (const [action, title] of actions) callback(title, callbacks?.[action]);
  return buttons;
}

function message(text: string, rows: readonly InlineButton[][]): TelegramMessage {
  const inline_keyboard = rows.filter(row => row.length > 0);
  return inline_keyboard.length ? { text, reply_markup: { inline_keyboard } } : { text };
}

export function formatOfferCard(input: OfferCardInput, builder?: OfferKeyboardBuilder, now = new Date()): TelegramMessage {
  const card = renderCard(input, now);
  return message(card.text, [keyboard(card.context, builder)]);
}

export function projectOfferCard(input: OfferCardInput, now = new Date()): OfferCardProjection {
  const { context, plain: [title, ...body] } = renderCard(input, now);
  const link = context.bookingUrl ?? context.sourceUrl;
  return { id: context.actionId ?? context.versionId, title, body: body.join('\n'), ...(link ? { link } : {}) };
}

function compactCard(input: OfferCardInput): RenderedCard {
  const { offer, labels, source, deal } = input;
  const { terms } = offer;
  const { quote } = terms;
  const indicative = indicativePresentation(input, 235);
  const context = {
    logicalOfferId: offer.logicalOfferId, versionId: offer.versionId,
    ...(input.actionId ? { actionId: input.actionId } : {}),
    sourceUrl: indicative ? indicative.sourceUrl : safeLink(source?.url), bookingUrl: indicative ? undefined : safeLink(input.bookingUrl),
  };
  const lines: string[] = [];
  let length = 0;
  const push = (html: string, size: number) => {
    const nextLength = length + (lines.length ? 1 : 0) + size;
    if (nextLength > compactCardLimit) return;
    lines.push(html);
    length = nextLength;
  };
  const add = (value: string, limit: number) => {
    const plain = clean(value, limit);
    if (plain) push(escapeHtml(plain), plain.length);
  };
  add(input.title || labels?.destination || terms.destinationId || 'Предложение', 75);
  if (indicative) {
    for (const line of indicative.lines) add(line, 235);
  } else if (quote) {
    add(quoteLine(quote, 'Цена: ', 235, true), 235);
    add(eligibility(quote), 80);
    if (quote.feeCoverage === 'unknown') add('Полный состав доплат не подтверждён.', 50);
    for (const detail of feeDetails(quote, 1, 220)) add(detail, 220);
  } else {
    add('Исходная цена и доплаты не указаны.', 60);
  }

  const matches = input.matches?.filter(match => match.versionId === offer.versionId) ?? [];
  const match = matches.find(match => !match.indicative);
  const familyLimit = 158;
  if (match) {
    const name = clean(input.profileNames?.get(match.profileId) ?? match.profileId, 36);
    const more = matches.length > 1 ? ` · ещё профилей: ${matches.length - 1}` : '';
    add(familyLine(match.estimate, `«${name}»: ${matchLabel(match)} · семья: `, familyLimit, more), familyLimit);
  }
  const dates = [terms.departureDate && `вылет ${terms.departureDate}`, terms.returnDate && `обратно ${terms.returnDate}`,
    terms.checkInDate && `заезд ${terms.checkInDate}`, terms.checkOutDate && `выезд ${terms.checkOutDate}`,
    terms.nights !== undefined && `ночей: ${terms.nights}`].filter(Boolean).join(' · ');
  add(dates, 110);
  for (const [url, label] of [[context.sourceUrl, 'Источник'], [context.bookingUrl, 'Бронировать']] as const) {
    if (url) push(telegramHtmlLink(url, label), label.length);
  }
  const route = [labels?.origin ?? terms.originId, labels?.destination ?? terms.destinationId]
    .filter(Boolean).join(' → ');
  add(route, 83);
  const lodging = [labels?.hotel ?? terms.propertyId, labels?.meals ?? terms.mealPlanId].filter(Boolean).join(' · ');
  add(lodging, 85);
  if (deal && !indicative) {
    const score = deal.status === 'scored' ? `${deal.score}/100` : deal.status === 'sparse' ? 'мало данных' : 'несопоставимо';
    add(`Выгода: ${score} · наблюдений: ${deal.observationIds.length}`, 75);
  }
  return { text: lines.join('\n'), length, context };
}

/** Compact one-message projection for a durable claim. An invalid claim has no page. */
export function formatOfferClaimDigest(
  inputs: readonly OfferCardInput[], builder?: OfferKeyboardBuilder,
): OfferDigestPage | undefined {
  if (!inputs.length || inputs.length > maxTelegramClaimCards) return undefined;
  const versionIds = inputs.map(({ offer }) => offer.versionId);
  if (versionIds.some(id => !id.trim()) || new Set(versionIds).size !== versionIds.length) return undefined;
  const cards = inputs.map(compactCard);
  const text = [digestHeading, ...cards.map((card, index) => `${index + 1}. ${card.text}`)].join(separator);
  const length = digestHeadingLength + cards.reduce((sum, card) => sum + separator.length + 3 + card.length, 0);
  if (length > textLimit || Buffer.byteLength(text, 'utf8') > htmlByteLimit) return undefined;
  return {
    message: message(text, cards.map((card, index) => keyboard(card.context, builder, index + 1))),
    versionIds,
  };
}

export function formatOfferDigest(
  inputs: readonly OfferCardInput[], builder?: OfferKeyboardBuilder, now = new Date(),
): OfferDigestPage[] {
  const pages: OfferDigestPage[] = [];
  let cards: RenderedCard[] = [];
  let length = digestHeadingLength;
  let htmlBytes = Buffer.byteLength(digestHeading, 'utf8');

  const flush = () => {
    if (!cards.length) return;
    const text = [digestHeading, ...cards.map(({ text }, index) => `${index + 1}. ${text}`)].join(separator);
    pages.push({
      message: message(text, cards.map(({ context }, index) => keyboard(context, builder, index + 1))),
      versionIds: cards.map(({ context }) => context.versionId),
    });
    cards = [];
    length = digestHeadingLength;
    htmlBytes = Buffer.byteLength(digestHeading, 'utf8');
  };

  for (const input of inputs) {
    const card = renderCard(input, now);
    const framedBytes = separator.length + 4 + Buffer.byteLength(card.text, 'utf8');
    if (cards.length >= offersPerPage || length + separator.length + 4 + card.length > textLimit
      || htmlBytes + framedBytes > htmlByteLimit) flush();
    length += separator.length + 4 + card.length;
    htmlBytes += framedBytes;
    cards.push(card);
  }
  flush();
  return pages;
}

export function formatLegacyTour(tour: ParsedTour, source?: RawMessageContext): TelegramMessage {
  const username = source?.sourceChannelUsername;
  const sourceUrl = source && username && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(username)
    && Number.isSafeInteger(source.messageId) && source.messageId > 0
    ? `https://t.me/${username}/${source.messageId}` : undefined;
  const bookingUrl = safeLink(tour.bookingUrl);
  const lines = [
    '🔥 Найден тур',
    `Направление: ${tour.destination}`,
    `Вылет: ${tour.departureCities.join(', ')}`,
    `Даты: ${tour.dateStart}${tour.dateEnd ? ` – ${tour.dateEnd}` : ''}`,
    tour.nights !== undefined ? `Ночей: ${tour.nights}` : undefined,
    tour.price !== undefined ? `Цена: ${tour.price} ₽` : undefined,
    source?.sourceChannel ? `Канал: ${source.sourceChannel}` : undefined,
    confidenceText(tour.confidence),
  ].filter((line): line is string => line !== undefined).map(line => escapeHtml(clean(line, 260)));
  if (sourceUrl) lines.push(telegramHtmlLink(sourceUrl, 'Пост в канале'));
  if (bookingUrl) lines.push(telegramHtmlLink(bookingUrl, 'Бронирование'));
  const open = bookingUrl ?? sourceUrl;
  return message(lines.join('\n'), open ? [[{ text: 'Открыть', url: open }]] : []);
}
