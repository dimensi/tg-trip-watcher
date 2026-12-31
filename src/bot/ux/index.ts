import { randomBytes, randomUUID } from 'node:crypto';
import { Composer, type Context, type InlineKeyboard } from 'grammy';
import { safeUserFacingUrl, telegramNoPreview } from '../../security/telegram';
import { botUxCallbackPrefix, buildBotUxCallbackData, buildBotUxKeyboard, parseBotUxCallbackData, type BotUxButton } from './callbacks';
import { destinationsOf, type SearchAi, type SearchDraftChoice } from '../../runtime/searchAi';
import { channelLocator } from '../../telegram/channelLocator';
import { interpretSearch } from './natural';
import { noTezResults, type SourceSearchResults } from './sourceSummary';
import type {
  BotUxActor, BotUxMutation, BotUxPorts, ManualImport, OfferAction, OfferActionCallbacks, OfferCard,
  OfferDisposition, OfferView, Page, PageRequest,
} from './ports';
import type { SearchProfile } from '../../domain';
import {
  ageText, ageToday, arrangeRooms, birthDate, criteriaFields, criterionField, dates, dateWindow, departureDay, describeProfile, editProfile, fieldHint,
  FieldError, autoParty, dialogueDraft, dialogueReview, flightOnly, moveTraveler, needsRooms, newProfile, partyInputs, placeName, places, plural, profileFields, roomsText, withOrigins,
  needsInfantAge, searchSummary, setProfileField, setRooms, travelerLabel, validateProfile,
  type DraftField, type PartyInputs, type ProfileDraft, type ProfileField, type TravelerInput,
} from './profile';

export * from './ports';
export * from './callbacks';
export { SearchIntentSchema, isCanonicalSearchIntentInput } from './natural';
export { searchSummary } from './profile';

const screenLifetime = 20 * 60_000;
const offerLifetime = 48 * 60 * 60_000;
const timeSkew = 60_000;
const pageLimit = 6;
const contentLimit = 3000;
const groupLimit = 256;
const sessionLimit = 16;
const comparisonLimit = 4;

type Action<C extends Context> = (ctx: C, actor: BotUxActor) => Promise<void>;
type Button<C extends Context> = readonly [label: string, action: Action<C>];
type Rows<C extends Context> = readonly (readonly Button<C>[])[];
type TextAction<C extends Context> = (ctx: C, actor: BotUxActor, text: string) => Promise<void>;
/** One guided step: it continues with the draft it receives. */
type Step<C extends Context> = (ctx: C, actor: BotUxActor, draft: ProfileDraft) => Promise<void>;

function rowsOf<C extends Context>(buttons: readonly Button<C>[], size: number): Button<C>[][] {
  return Array.from({ length: Math.ceil(buttons.length / size) }, (_, index) => buttons.slice(size * index, size * (index + 1)));
}

interface Prompt<C extends Context> {
  readonly messageId: number;
  readonly timestamp: number;
  readonly accept: TextAction<C>;
  readonly cancel: Action<C>;
  readonly acceptCaption: boolean;
  readonly plain: boolean;
}

interface Controls<C extends Context> {
  readonly owner: BotUxActor;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly actions: ReadonlyMap<string, Action<C>>;
  readonly origin: 'screen' | 'offer';
  messageId?: number;
  /** Date of the original message when a screen replaced the keyboard pressed on it. */
  messageDate?: number;
}

interface Session<C extends Context> {
  expiresAt: number;
  screen?: Controls<C>;
  prompt?: Prompt<C>;
  comparison: Map<string, string>;
}

export interface BotUx<C extends Context = Context> {
  readonly composer: Composer<C>;
  /** Call from a host-owned entry point handling an authorized private message. */
  open(ctx: C): Promise<void>;
  /** Issue fresh 26-byte one-use action callbacks for a projected outbound offer. */
  buildOfferKeyboard(actor: BotUxActor, offerId: string): InlineKeyboard | null;
  /** Use versionId from the notifier's OfferKeyboardContext. */
  buildOfferActionCallbacks(actor: BotUxActor, versionId: string): OfferActionCallbacks;
}

const offerLabels: Record<OfferView, string> = {
  recent: 'Свежие', best: 'Выгодные', cheapest: 'Дешевле всего', history: 'История', favorites: 'Избранное', hidden: 'Скрытые',
};

const shortened = (text: string, limit: number) =>
  text.length <= limit ? text : text.slice(0, limit - 2).replace(/[\uD800-\uDBFF]$/u, '') + '…';
const screenLimit = 10_000;
const sourceLimit = 512;
const cardLinkLimit = 2048;

function boundedUrl(value: string, limit: number): string | null {
  if (value.length > limit) return null;
  const url = safeUserFacingUrl(value);
  return url && url.length <= limit ? url : null;
}

function pages(text: string): string[] {
  const result: string[] = [];
  let tail = shortened(text, screenLimit) || 'Нет данных.';
  while (tail.length > contentLimit) {
    let end = tail.lastIndexOf('\n', contentLimit);
    if (end < contentLimit / 2) end = contentLimit;
    if (/[\uD800-\uDBFF]/u.test(tail[end - 1])) end--;
    result.push(tail.slice(0, end));
    tail = tail.slice(end);
  }
  return [...result, tail];
}

function currentDate(date: number, maxAge: number): boolean {
  if (typeof date !== 'number' || !Number.isSafeInteger(date) || date <= 0) return false;
  const age = Date.now() - date * 1000;
  return age >= -timeSkew && age <= maxAge + timeSkew;
}

interface TravelHome {
  monitoring(): boolean;
  monitoringText?(): string;
  sourceCount?(): number;
  sourceSearchResults?: SourceSearchResults;
  costs(): string;
  searchAi?: SearchAi;
  webApp?: string;
}

export function createBotUx<Projection, C extends Context = Context>(ports: BotUxPorts<Projection>, openReports?: (ctx: C) => Promise<void>, travel?: TravelHome): BotUx<C> {
  const composer = new Composer<C>();
  const groups = new Set<Controls<C>>();
  const tokens = new Map<string, Controls<C>>();
  const sessions = new Map<number, Session<C>>();
  const busy = new Set<number>();
  let cleanup: ReturnType<typeof setTimeout> | undefined;

  function authorized(actor: BotUxActor): boolean {
    return Number.isSafeInteger(actor.ownerUserId) && actor.ownerUserId > 0
      && actor.ownerUserId === actor.chatId
      && actor.ownerUserId === ports.authorization.ownerUserId()
      && actor.chatId === ports.authorization.configuredChatId();
  }

  function messageActor(ctx: C): BotUxActor | null {
    const message = ctx.update.message;
    if (!message || message.chat?.type !== 'private' || message.sender_chat
        || message.from?.is_bot !== false) return null;
    const actor = { ownerUserId: message.from.id, chatId: message.chat.id };
    return authorized(actor) ? actor : null;
  }

  function remove(group: Controls<C> | undefined): void {
    if (!group || !groups.delete(group)) return;
    for (const token of group.actions.keys()) tokens.delete(token);
  }

  function sweep(): void {
    const now = Date.now();
    for (const group of groups) if (group.expiresAt <= now) remove(group);
    for (const [id, session] of sessions) {
      if (session.expiresAt <= now) {
        remove(session.screen);
        sessions.delete(id);
      }
    }
  }

  function scheduleSweep(): void {
    if (cleanup || (!groups.size && !sessions.size)) return;
    // Release expired drafts even if the owner leaves Telegram and never sends another update.
    cleanup = setTimeout(() => {
      cleanup = undefined;
      sweep();
      scheduleSweep();
    }, 60_000);
    cleanup.unref();
  }

  function sessionFor(actor: BotUxActor): Session<C> {
    const previous = sessions.get(actor.ownerUserId);
    const session = previous ?? { expiresAt: 0, comparison: new Map<string, string>() };
    session.expiresAt = Date.now() + screenLifetime;
    sessions.delete(actor.ownerUserId);
    sessions.set(actor.ownerUserId, session);
    while (sessions.size > sessionLimit) {
      const oldest = sessions.entries().next().value;
      if (!oldest) break;
      remove(oldest[1].screen);
      sessions.delete(oldest[0]);
    }
    scheduleSweep();
    return session;
  }

  function controls(actor: BotUxActor, rows: Rows<C>, origin: Controls<C>['origin']) {
    const actions = new Map<string, Action<C>>();
    const keyboard = buildBotUxKeyboard(rows.map((row) => row.map(([label, action]): BotUxButton => {
      const token = randomBytes(16).toString('base64url');
      actions.set(token, action);
      return [shortened(label, 64), token];
    })));
    const issuedAt = Date.now();
    const lifetime = origin === 'screen' ? screenLifetime : offerLifetime;
    const group: Controls<C> = { owner: { ...actor }, issuedAt, expiresAt: issuedAt + lifetime, actions, origin };
    groups.add(group);
    for (const token of actions.keys()) tokens.set(token, group);
    while (groups.size > groupLimit) remove(groups.values().next().value);
    scheduleSweep();
    return { keyboard, group };
  }

  function clear(session: Session<C>): void {
    remove(session.screen);
    delete session.screen;
    delete session.prompt;
  }

  async function screen(ctx: C, actor: BotUxActor, text: string, rows: Rows<C>, webApp?: string, onText?: TextAction<C>): Promise<void> {
    if (!authorized(actor)) return;
    const session = sessionFor(actor);
    clear(session);
    const segments = pages(text);
    const last = segments.pop() ?? 'Нет данных.';
    for (const segment of segments) {
      if (!authorized(actor)) return;
      await ctx.reply(segment, telegramNoPreview);
    }
    if (!authorized(actor)) return;
    const { keyboard, group } = controls(actor, rows, 'screen');
    if (webApp) keyboard.row().webApp('Открыть приложение',webApp);
    try {
      const sent = await ctx.reply(last, { ...telegramNoPreview, reply_markup: keyboard });
      group.messageId = sent.message_id;
      session.screen = group;
      if (onText) session.prompt = { messageId: sent.message_id, timestamp: sent.date, accept: onText,
        cancel: menu, acceptCaption: false, plain: true };
    } catch (error) {
      remove(group);
      throw error;
    }
  }

  /** Replaces the keyboard that was pressed, so steppers do not add a message on every tap. */
  async function stepper(ctx: C, actor: BotUxActor, text: string, rows: Rows<C>): Promise<void> {
    const pressed = ctx.update.callback_query?.message;
    if (!authorized(actor)) return;
    const session = sessions.get(actor.ownerUserId);
    if (pressed && session?.screen?.messageId === pressed.message_id) {
      const { keyboard, group } = controls(actor, rows, 'screen');
      group.messageDate = pressed.date;
      clear(session);
      try {
        await ctx.editMessageText(shortened(text, contentLimit), { ...telegramNoPreview, reply_markup: keyboard });
        group.messageId = pressed.message_id;
        session.screen = group;
        return;
      } catch {
        // Telegram no longer accepts edits of this message; the step continues on a fresh one.
        remove(group);
      }
    }
    await screen(ctx, actor, text, rows);
  }

  async function prompt(
    ctx: C, actor: BotUxActor, text: string, accept: TextAction<C>, cancel: Action<C> = menu,
    acceptCaption = false, plain = false,
  ): Promise<void> {
    if (!authorized(actor)) return;
    const session = sessionFor(actor);
    clear(session);
    const suffix = plain ? '' : '\n\nОтветьте на это сообщение. Для отмены напишите «отмена».';
    const sent = await ctx.reply(text + suffix, {
      ...telegramNoPreview, reply_markup: plain ? undefined : { force_reply: true },
    });
    session.prompt = { messageId: sent.message_id, timestamp: sent.date, accept, cancel, acceptCaption, plain };
  }

  const menuButton: Button<C> = ['Меню', menu];
  const profilesButton: Button<C> = ['К поискам', (ctx, actor) => profiles(ctx, actor)];
  const sourceButton: Button<C> = ['К источникам', (ctx, actor) => sources(ctx, actor)];

  async function menu(ctx: C, actor: BotUxActor): Promise<void> {
    if (travel) {
      const overview = ports.profiles.overview?.(actor);
      const count = overview?.active ?? (await ports.profiles.list(actor,{limit:100})).items.filter(item => item.enabled).length;
      const status = travel.monitoringText?.() ?? (travel.monitoring() ? '✅ Мониторинг запущен.' : 'Мониторинг пока не запущен.');
      const sourceCount = travel.sourceCount?.();
      return screen(ctx,actor,status + '\nАктивные поиски: ' + count
        + (sourceCount === undefined ? '' : '\nКаналы мониторинга: ' + sourceCount),[
        [['Создать поиск', createSearch], ['Мои поиски', profiles]],
        [['Каналы мониторинга', sources]],
        [['Лучшие предложения', (c,a) => offerList(c,a,'best')], ['Избранное', (c,a) => offerList(c,a,'favorites')]],
        [['Настройки', settings], ...(openReports ? [['Отчёты',openReports] as Button<C>] : [])],
      ],travel.webApp);
    }
    await screen(ctx, actor, 'Поиск поездок', [
      [['Создать поиск', createSearch], ['Мои поиски', profiles]],
      [['Источники', (c, a) => sources(c, a)], ['Добавить объявление', manualImport]],
      [['Предложения', offerMenu], ['Сравнение', compare]],
      ...(openReports ? [[['Отчёты', openReports] as Button<C>]] : []),
      [['Диагностика', async (c, a) => screen(c, a, shortened(await ports.diagnostics(a), 6500), [[menuButton]])]],
    ]);
  }

  async function settings(ctx: C, actor: BotUxActor) {
    await screen(ctx,actor,'Настройки поездок',[
      [['Источники',sources],['Поиски, уведомления и ключевые слова',profiles]],
      [['Расходы', (c,a) => screen(c,a,(travel?.costs() ?? '') + (travel?.searchAi ? '\nПропущено по ключевым словам: ' + travel.searchAi.skipped() : ''),[[menuButton]])]],
      [['Добавить объявление',manualImport],['Сравнение',compare]],
      [['Диагностика',async (c,a) => screen(c,a,await ports.diagnostics(a),[[menuButton]])]],[menuButton],
    ]);
  }

  async function createSearch(ctx: C, actor: BotUxActor): Promise<void> {
    if (travel?.searchAi) return describeSearch(ctx, actor);
    await screen(ctx, actor, 'Как создать поиск?', [
      [['Описать своими словами', describeSearch], ['Пошагово', (c, a) => wizard(c, a, newProfile())]], [menuButton],
    ]);
  }

  async function describeSearch(ctx: C, actor: BotUxActor, prior?: SearchDraftChoice, question?: string,
    back: Action<C> = prior && !prior.question ? (c, a) => described(c, a, prior) : menu): Promise<void> {
    await prompt(ctx, actor, question ?? 'Куда хочется поехать? Напишите всё, что уже решили. Я уточню остальное по одному вопросу.'
      + '\n\nМожно ответить «неважно», перейти к итогу словом «начинай» или написать «пошагово» для ручного ввода.',
    searchAnswer(prior, back), back, false, true);
  }

  function searchAnswer(prior?: SearchDraftChoice, back: Action<C> = menu): TextAction<C> {
    const ai = travel?.searchAi;
    return async (c, a, text) => {
      if (text.toLocaleLowerCase('ru') === 'пошагово') return prior
        ? editor(c, a, dialogueDraft(prior)) : wizard(c, a, newProfile());
      if (text.length > 1500) return describeSearch(c, a, prior, 'Сократите ответ до 1500 символов.', back);
      if (!ai) {
        const { draft, warnings } = await interpretSearch(text, ports.llm);
        return editor(c, a, autoParty(draft, partyInputs(draft)), warnings.slice(1).join('\n'));
      }
      const choices = await ai.draft(text, prior).catch(() => undefined);
      if (choices === undefined) return describeSearch(c, a, prior, 'Черновик сейчас недоступен. Попробуйте ещё раз.', back);
      if (!choices.length) return describeSearch(c, a, prior, 'Не удалось выделить параметры поиска. Опишите другими словами.', back);
      if (choices.length === 1) return described(c, a, choices[0], back);
      await screen(c, a, 'Кто едет?', [
        ...choices.map((choice): Button<C>[] => [[
          peopleText(choice.draft.pendingParty!.adults, choice.draft.pendingParty!.children)
            + ' · ' + choice.rooms + ' ' + plural(choice.rooms, ['номер', 'номера', 'номеров']),
          (x, y) => described(x, y, choice),
        ]]),
        [menuButton],
      ]);
    };
  }

  const peopleText = (adults: number, children: number) => [
    adults + ' ' + plural(adults, ['взрослый', 'взрослых', 'взрослых']),
    ...(children ? [children + ' ' + plural(children, ['ребёнок', 'ребёнка', 'детей'])] : []),
  ].join(', ');

  function described(ctx: C, actor: BotUxActor, choice: SearchDraftChoice, back?: Action<C>): Promise<void> {
    if (choice.question) return describeSearch(ctx, actor, choice, choice.question, back);
    const draft = dialogueDraft(choice);
    const value = validateProfile(draft);
    if (!value) return editor(ctx, actor, draft);
    const next = { ...choice, draft };
    const label = draft.expectedRevision === null && value.enabled ? 'Начать поиск' : 'Сохранить поиск';
    const save = applyMutation({ kind: 'save-profile', value, expectedRevision: draft.expectedRevision }, 'Поиск сохранён.');
    return screen(ctx, actor, dialogueReview(draft) + '\n\nМожно написать, что изменить, или подтвердить кнопкой.', [
      [[label, save], ['Изменить', (c, a) => editor(c, a, draft)]],
      [['Уточнить словами', (c, a) => describeSearch(c, a, next, 'Что изменить в поиске?')], ['Отмена', menu]],
    ], undefined, searchAnswer(next, (c, a) => described(c, a, next)));
  }

  // Пошагово: a name, a clear destination, the route and dates, then the party and rooms on buttons.
  function wizard(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return editField(ctx, actor, draft, 'name', {
      question: 'Как назвать поиск? Например: «Таиланд всей семьёй».', next: wizardDestination,
    });
  }

  function wizardDestination(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return editField(ctx, actor, draft, criterionField('destinationIds'), {
      question: 'Куда хотите поехать? Напишите страну или город: например, «Таиланд», «Турция» или «Пхукет». '
        + 'Можно несколько через запятую. «-» — подходит любое направление.',
      next: wizardOrigin,
    });
  }

  function wizardOrigin(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return originChooser(ctx, actor, draft, wizardDates, wizardDestination);
  }

  async function originChooser(ctx: C, actor: BotUxActor, draft: ProfileDraft, next: Step<C>, back: Step<C>,
    selected = draft.value.profile.hard.originIds ?? [], notice?: string, clearAirports = false): Promise<void> {
    const common = ['MOW', 'LED'];
    const other = selected.filter(id => !common.includes(id));
    const paint = (c: C, a: BotUxActor, ids: string[], text?: string, clear = clearAirports) =>
      originChooser(c, a, draft, next, back, ids, text, clear);
    const savedAirports = clearAirports ? [] : draft.value.profile.hard.originAirports ?? [];
    await stepper(ctx, actor, 'Откуда вылетать? Можно выбрать несколько городов.\n'
      + (selected.length || savedAirports.length ? 'Выбрано: ' + [...selected.map(placeName), ...savedAirports].join(', ')
        : 'Подходит любой город') + (notice ? '\n' + notice : ''), [
      common.map((id): Button<C> => [(selected.includes(id) ? '✓ ' : '') + placeName(id),
        (c, a) => paint(c, a, selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id])]),
      [['Другой город', (c, a) => prompt(c, a, 'Напишите название города, например «Казань».', async (x, y, text) => {
        try { return paint(x, y, [...new Set([...selected, ...places(text)])]); }
        catch (error) {
          if (!(error instanceof FieldError)) throw error;
          return paint(x, y, selected, error.message);
        }
      }, (x, y) => paint(x, y, selected))]],
      ...rowsOf(other.map((id): Button<C> => ['Убрать: ' + placeName(id), (c, a) => paint(c, a, selected.filter(value => value !== id))]), 2),
      [['Готово', (c, a) => next(c, a, { ...draft, value: { ...draft.value,
        profile: withOrigins(draft.value.profile, selected.length ? selected : undefined, clearAirports) } })],
      ['Очистить', (c, a) => paint(c, a, [], undefined, true)]],
      [['Назад', (c, a) => back(c, a, draft)]],
    ]);
  }

  function wizardDates(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return editField(ctx, actor, draft, criterionField('departureDates'), {
      question: 'Когда хотите вылететь? Например: «15 марта 2027», «с 10 по 22 марта 2027» или «апрель 2027». '
        + '«-» — даты пока не важны.',
      next: wizardNights,
    });
  }

  function departureEditor(ctx: C, actor: BotUxActor, draft: ProfileDraft, tier: 'hard' | 'preferred', done: Step<C>): Promise<void> {
    const profile = draft.value.profile;
    const current = profile[tier].departureDates;
    const summary = 'Даты вылета: ' + (current ? dateWindow(current) : 'любые');
    const finish = (c: C, a: BotUxActor, window: typeof current) => done(c, a, {
      ...draft, value: { ...draft.value, profile: { ...profile, [tier]: { ...profile[tier], departureDates: window } } },
    });
    const back: Action<C> = (c, a) => departureEditor(c, a, draft, tier, done);
    const ask = (mode: 'from' | 'to' | 'exact' | 'range', question: string): Action<C> => {
      const entry = (c: C, a: BotUxActor, notice?: string): Promise<void> => prompt(c, a,
        summary + '\n' + question + (notice ? '\n' + notice : ''),
        async (x, y, text) => {
          let window;
          try {
            if (mode === 'range') {
              window = dates(text);
              if (window?.from && window.from === window.to) throw new FieldError('Для одного дня выберите «Точная дата».');
            } else {
              const anchor = mode === 'to' ? current?.to ?? current?.from : current?.from ?? current?.to;
              const day = departureDay(text, anchor);
              window = mode === 'exact' ? { from: day, to: day } : { ...current, [mode]: day };
            }
          } catch (error) {
            if (!(error instanceof FieldError)) throw error;
            return entry(x, y, error.message);
          }
          if (window?.from && window.to && window.from > window.to) {
            return entry(x, y, 'Начало периода позже конца. Прежние даты не изменены.');
          }
          return finish(x, y, window);
        }, back);
      return entry;
    };
    return screen(ctx, actor, summary + '\nОбе границы относятся только к вылету, не к обратному рейсу.', [
      [['Вылет с', ask('from', 'Укажите первый допустимый день вылета, например «20 февраля».')],
        ['Вылет по', ask('to', 'Укажите последний допустимый день вылета, например «20 февраля».')]],
      [['Точная дата', ask('exact', 'Укажите единственный день вылета, например «20 февраля».')],
        ['Весь период', ask('range', 'Введите весь период вылета, например «с 10 по 22 марта 2027» или «апрель 2027».')]],
      [['Очистить', (c, a) => finish(c, a, undefined)], ['Отмена', (c, a) => done(c, a, draft)]],
    ]);
  }

  function wizardNights(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return editField(ctx, actor, draft, criterionField('nights'), {
      question: 'На сколько ночей? Например: «7», «10–14» или «две недели». «-» — не важно.', next: wizardTravelers,
    });
  }

  function wizardTravelers(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    return travelers(ctx, actor, draft, { done: editor, back: wizardNights });
  }

  interface PartyFlow {
    /** Continues with the accepted travelers and rooms. */
    readonly done: Step<C>;
    readonly notice?: string;
    readonly back?: Step<C>;
  }

  const ageRows = [[0, 1, 2, 3, 4, 5], [6, 7, 8, 9, 10, 11], [12, 13, 14, 15, 16, 17]];

  function partyList({ adults, children }: PartyInputs): string {
    return [
      'Взрослых: ' + adults.length,
      'Детей: ' + children.length,
      ...children.map(({ age }, index) => 'Ребёнок ' + (index + 1) + ': ' + (age ? ageText(age) : 'возраст не выбран')),
    ].join('\n');
  }

  async function travelers(ctx: C, actor: BotUxActor, draft: ProfileDraft, flow: PartyFlow,
    inputs = partyInputs(draft), focus?: number): Promise<void> {
    const { adults, children } = inputs;
    const asked = focus;
    const show = (next: PartyInputs = inputs, picked?: number, notice = flow.notice) =>
      travelers(ctx, actor, draft, { ...flow, notice }, next, picked);
    const rescale = (role: 'adults' | 'children', delta: 1 | -1): PartyInputs => {
      const size = Math.min(role === 'adults' ? 12 : 8, Math.max(role === 'adults' ? 1 : 0, inputs[role].length + delta));
      return { ...inputs, [role]: Array.from({ length: size }, (_, index): TravelerInput => inputs[role][index] ?? {}) };
    };
    const rows: Button<C>[][] = [
      [['Взрослых: ' + adults.length, () => show()], ['−', () => show(rescale('adults', -1))], ['+', () => show(rescale('adults', 1))]],
      [['Детей: ' + children.length, () => show()], ['−', (c, a) => children.length <= 1 ? show(rescale('children', -1))
        : stepper(c, a, 'Кто из детей не едет?', [
          ...children.map(({ age, id }, index): Button<C>[] => [[
            'Ребёнок ' + (index + 1) + (age ? ': ' + ageText(age) : '') + (id ? ' · ' + id : ''),
            () => show({ ...inputs, children: children.filter((_, at) => at !== index) }),
          ]]),
          [['Назад', () => show()]],
        ])], ['+', () => show(rescale('children', 1))]],
    ];
    if (asked !== undefined) {
      for (const ages of ageRows) rows.push(ages.map((age): Button<C> => [String(age), () => show({ ...inputs,
        children: children.map((child, index) => index === asked ? { ...child, age: { kind: 'age', years: age, asOf: ageToday(draft.value.profile) } } : child),
      })]));
      rows.push([['Дата рождения ребёнка ' + (asked + 1), (c, a) => childBirth(c, a, draft, flow, inputs, asked)]]);
    }
    rows.push(...rowsOf(children.flatMap(({ age }, index): Button<C>[] => index === asked ? []
      : [['Ребёнок ' + (index + 1) + ': ' + (age && age.kind !== 'unknown' ? ageText(age) : 'указать возраст'), () => show(inputs, index)]]), 2));
    rows.push([
      ['Дальше ⌄', async (c, a) => {
        let accepted: ProfileDraft;
        try { accepted = autoParty(draft, inputs); }
        catch (error) {
          return show(inputs, undefined, error instanceof FieldError ? error.message : 'Не удалось принять состав. Проверьте возраст и даты рождения.');
        }
        return flow.done(c, a, accepted);
      }],
      ...(flow.back ? [['Назад', (c: C, a: BotUxActor) => flow.back!(c, a, draft)] as Button<C>] : []),
      ['Отмена', menuButton[1]],
    ]);
    await stepper(ctx, actor, (flow.notice ? flow.notice + '\n\n' : '') + 'Кто едет?\n' + partyList(inputs)
      + (asked === undefined ? '' : '\n\nСколько лет ребёнку ' + (asked + 1) + '? Можно указать точную дату рождения.'), rows);
  }

  async function childBirth(ctx: C, actor: BotUxActor, draft: ProfileDraft, flow: PartyFlow, inputs: PartyInputs,
    index: number, retry?: string): Promise<void> {
    await prompt(ctx, actor, (retry ? retry + '\n\n' : '') + 'Отправьте дату рождения ребёнка ' + (index + 1)
      + ': например, 2018-08-12 или 12.08.2018.', async (c, a, value) => {
      const age = birthDate(draft.value.profile, value);
      if (!age) return childBirth(c, a, draft, flow, inputs, index,
        'Не удалось принять дату рождения. Это должна быть настоящая дата не позже даты вылета.');
      return travelers(c, a, draft, flow, { ...inputs, children: inputs.children.map((child, at) => at === index ? { ...child, age } : child) });
    }, (c, a) => travelers(c, a, draft, flow, inputs));
  }

  async function rooms(ctx: C, actor: BotUxActor, draft: ProfileDraft, flow: PartyFlow, picked?: number,
    assignment?: SearchProfile['rooms'], notice?: string): Promise<void> {
    const { travelers: people, rooms: current } = draft.value.profile;
    const adults = people.filter(({ role }) => role === 'adult').length;
    const count = picked ?? current.length;
    const split = assignment ?? (picked === undefined && current.length === count && !needsRooms(draft.value.profile)
      ? current : arrangeRooms(people, count, current));
    const show = (nextCount = count, next = split, text = notice) => rooms(ctx, actor, draft, flow, nextCount, next, text);
    const counts = Array.from({ length: Math.max(adults, count) }, (_, index): Button<C> =>
      [index + 1 === count ? '● ' + (index + 1) : String(index + 1), () => show(index + 1, index + 1 === count ? split : arrangeRooms(people, index + 1, current))]);
    const rows: Button<C>[][] = [
      ...rowsOf(counts, 4),
      ...(flightOnly(draft.value.profile) ? [[['Без номеров', async (c, a) => flow.done(c, a, setRooms(draft, []))]] as Button<C>[]] : []),
      ...rowsOf(people.flatMap((person): Button<C>[] => {
        const moved = moveTraveler(split, person.id);
        const room = moved?.findIndex(({ travelerIds }) => travelerIds.includes(person.id)) ?? -1;
        return moved && room !== -1 ? [[travelerLabel(person, people) + ' → в номер ' + (room + 1), () => show(count, moved)]] : [];
      }), 2),
      [['Дальше ⌄', async (c, a) => {
        try { return await flow.done(c, a, setRooms(draft, split)); }
        catch (error) {
          return show(count, split, error instanceof FieldError ? error.message : 'Не удалось распределить по номерам.');
        }
      }], ['Назад', (c, a) => flow.done(c, a, draft)], ['Отмена', menuButton[1]]],
    ];
    await stepper(ctx, actor, (notice ? notice + '\n\n' : '') + 'Сколько номеров нужно?\nНомеров: ' + count + '\n'
      + roomsText(people, split) + '\n\nЧтобы перенести человека в другой номер, нажмите на него.', rows);
  }

  function navigation<T>(page: Page<T>, request: PageRequest, load: (cursor?: string) => Action<C>): Rows<C> {
    const buttons: Button<C>[] = [];
    if (request.cursor !== undefined) buttons.push(['Первая страница', load()]);
    if (page.nextCursor && page.nextCursor !== request.cursor && page.nextCursor.length <= 1024) {
      buttons.push(['Следующая ›', load(page.nextCursor)]);
    }
    return buttons.length ? [buttons] : [];
  }

  async function confirmation(
    ctx: C, actor: BotUxActor, description: string, mutation: BotUxMutation, back: Action<C>,
    more: Rows<C> = [], saved = 'Готово.',
  ): Promise<void> {
    const search = travel && mutation.kind === 'save-profile';
    const label = !search ? 'Подтвердить' : mutation.value.enabled ? 'Включить поиск' : 'Выключить поиск';
    await screen(ctx, actor, description, [
      [[label, applyMutation(mutation, saved)], ['Отмена', back]],
      ...more,
    ]);
  }

  function applyMutation(mutation: BotUxMutation, saved: string): Action<C> {
    const requestId = randomUUID();
    return async (c, a) => {
      if (!authorized(a)) return;
      const result = await ports.mutate(a, mutation, requestId);
      const status = result.status === 'applied' ? (result.message ? shortened(result.message, 1200) : saved)
        : result.status === 'conflict' ? 'Данные изменились. Откройте список и повторите действие.'
          : 'Действие отклонено.';
      await screen(c, a, status, mutation.kind === 'save-profile' || mutation.kind === 'delete-profile'
        ? [[profilesButton], [menuButton]] : mutation.kind.endsWith('-source') || mutation.kind === 'set-source-enabled'
          ? [[sourceButton, menuButton]] : [[menuButton]]);
    };
  }

  async function profiles(ctx: C, actor: BotUxActor, cursor?: string): Promise<void> {
    const request = { limit: pageLimit, cursor };
    const page = await ports.profiles.list(actor, request);
    const rows: Rows<C> = page.items.slice(0, pageLimit).map(({ enabled, name, profile: { id } }) => [[
      (enabled ? '● ' : '○ ') + name, (c, a) => profileDetails(c, a, id),
    ]]);
    const title = page.items.length ? 'Мои поездки' : 'Поисков пока нет.';
    const cards = page.items.map(saved => {
      const facts = ports.profiles.facts?.(actor,saved.profile.id);
      const tez = travel?.sourceSearchResults?.(saved.profile.id)?.summary ?? noTezResults;
      return [saved.name + ' · ' + (saved.enabled ? 'включён' : 'выключен'), describeTrip(saved.profile),
        facts && `Найдено: ${facts.found} · Требуют уточнения: ${facts.indicative}`,
        facts && 'Минимум на состав: ' + (facts.familyMinima.join('; ') || 'пока нет'),
        facts?.sourceMinima.length && 'Минимум источника: ' + facts.sourceMinima.join('; '),
        travel && 'Telegram · ' + (!saved.enabled ? 'поиск выключен' : travel.monitoring() ? 'мониторинг работает' : 'мониторинг недоступен'),
        travel && 'TEZ TOUR · ' + tez.status,
        tez.placement,
        tez.minimum && `${tez.minimum.amount} ${tez.minimum.currency} · ориентир ${tez.minimum.party} · ${tez.minimum.terms}`,
      ].filter(Boolean).join('\n');
    });
    await screen(ctx, actor, [title, ...cards].join('\n\n'), [
      ...rows, ...navigation(page, request, (next) => (c, a) => profiles(c, a, next)),
      [['Создать поиск', createSearch]], [menuButton],
    ]);
  }

  function describeTrip(profile: SearchProfile) {
    const adults = profile.travelers.filter(({role}) => role === 'adult').length;
    const children = profile.travelers.length - adults;
    return [searchSummary(profile), `${adults} взр. + ${children} дет. · ${profile.rooms.length} ном.`,
      profile.hard.departureDates && dateWindow(profile.hard.departureDates)].filter(Boolean).join('\n');
  }

  async function profileDetails(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const saved = await ports.profiles.get(actor, id);
    if (!saved) return screen(ctx, actor, 'Поиск уже недоступен.', [[profilesButton, menuButton]]);
    const draft = editProfile(saved, false);
    const sourceResults = travel?.sourceSearchResults?.(id);
    await screen(ctx, actor, shortened(describeProfile(draft), 6500), [
      [[travel ? 'Изменить параметры' : 'Изменить', (c, a) => editor(c, a, draft)], ['Копировать', (c, a) => editor(c, a, editProfile(saved, true))]],
      ...(travel?.searchAi ? [[['Уточнить словами', (c, a) => describeSearch(c, a, { draft, rooms: saved.profile.rooms.length || 1 }, 'Что изменить в поиске?')] as Button<C>]] : []),
      [[saved.enabled ? 'Выключить' : 'Включить', (c, a) => profilePreview(c, a, {
        ...draft, value: { ...draft.value, enabled: !saved.enabled },
      })]],
      ...(travel?.searchAi ? [[['Ключевые слова',(c,a) => keywords(c,a,saved.profile.id)] as Button<C>]] : []),
      ...(sourceResults ? [[['Результаты TEZ', (c, a) => screen(c, a,
        travel?.sourceSearchResults?.(id)?.details ?? 'Результаты источников недоступны.',
        [[['К поиску', (cc, aa) => profileDetails(cc, aa, id)], menuButton]])] as Button<C>]] : []),
      [['Удалить поиск', (c, a) => confirmation(c, a, 'Удалить поиск «' + saved.name + '»?',
        { kind: 'delete-profile', id, expectedRevision: saved.revision },
        (cc, aa) => profileDetails(cc, aa, id), [], 'Поиск удалён.')]],
      [['Предложения поиска', (c, a) => offerList(c,a,'best',undefined,id)]],
      [profilesButton, menuButton],
    ]);
  }

  async function keywords(ctx: C, actor: BotUxActor, id: string) {
    const ai = travel?.searchAi;
    const saved = await ports.profiles.get(actor,id);
    if (!ai || !saved) return profiles(ctx,actor);
    const owner = String(actor.ownerUserId), destinations = destinationsOf(saved.profile);
    const words = ai.get(owner,id,destinations,saved.profile.intent?.keywords);
    await screen(ctx,actor,words.length ? `Слова направления: ${words.join(', ')}\n\nДля разбора достаточно совпадения по направлению или городу вылета. Условия поиска проверяются отдельно.` : 'Ключевых слов пока нет. Объявления проходят без этого фильтра.',[
      [['Сгенерировать', async (c,a) => {
        const generated = await ai.generate(destinations,true);
        if (generated.length) ai.set(owner,id,destinations,generated);
        await keywords(c,a,id);
      }],['Изменить',(c,a) => prompt(c,a,'Введите слова через запятую или «-», чтобы отключить фильтр.',async (cc,aa,text) => {
        ai.set(owner,id,destinations,text === '-' ? [] : text.split(','));
        await keywords(cc,aa,id);
      })]],
      [profilesButton,menuButton],
    ]);
  }

  async function editor(ctx: C, actor: BotUxActor, draft: ProfileDraft, notice?: string): Promise<void> {
    const field = (key: Parameters<typeof criterionField>[0]): Button<C> => {
      const criterion = criterionField(key);
      return [criteriaFields[criterion.index].label, (c, a) => editField(c, a, draft, criterion, { next: editor, back: editor })];
    };
    const flow: PartyFlow = { done: editor, back: editor };
    const value = validateProfile(draft);
    const infantNotice = needsInfantAge(draft) ? 'Укажите возраст или дату рождения младенца в разделе «Кто едет».' : undefined;
    const save = value
      ? applyMutation({ kind: 'save-profile', value, expectedRevision: draft.expectedRevision }, 'Поиск сохранён.')
      : (c: C, a: BotUxActor) => editor(c, a, draft, infantNotice ?? 'Проверьте название, даты и состав путешественников.');
    const notes = [...new Set([infantNotice, notice].filter(Boolean))];
    await screen(ctx, actor, shortened(describeProfile(draft), 7000) + (notes.length ? '\n\n' + notes.join('\n') : ''), [
      [[draft.expectedRevision === null && draft.value.enabled ? 'Начать поиск' : 'Сохранить поиск', save]],
      ...(travel?.searchAi ? [[['Уточнить словами', (c, a) => describeSearch(c, a, { draft, rooms: draft.value.profile.rooms.length || 1 }, 'Что изменить в поиске?')] as Button<C>]] : []),
      [['Откуда', (c, a) => originChooser(c, a, draft, editor, editor)], field('destinationIds')],
      [['Даты вылета', (c, a) => departureEditor(c, a, draft, 'hard', editor)], field('nights')],
      [['Кто едет', (c, a) => travelers(c, a, draft, flow)], field('totalBudget')],
      ...(draft.value.profile.travelers.length ? [[['Изменить расселение', (c, a) => rooms(c, a, draft, flow)] as Button<C>]] : []),
      [['Дополнительно', (c, a) => additional(c, a, draft)], ['Отменить изменения', profilesButton[1]]],
    ]);
  }

  function additional(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    const consent = draft.value.profile.tezFamilyConsent === true;
    return screen(ctx, actor, 'Дополнительно\n\nПо желанию можно разрешить передачу даты рождения ребёнка в TEZ TOUR для поиска цены на семью. Без согласия анонимный поиск продолжится.', [
      [['Название', (c, a) => editField(c, a, draft, 'name', { next: additional, back: additional })]],
      [['Обязательные условия', (c, a) => criteria(c, a, draft, 'hard')]],
      [['Предпочтения', (c, a) => criteria(c, a, draft, 'preferred')]],
      [['Настройки уведомлений', (c, a) => notificationSettings(c, a, draft)]],
      [[consent ? 'TEZ: отозвать согласие' : 'TEZ: разрешить передачу даты рождения', (c, a) => additional(c, a, {
        ...draft, value: { ...draft.value, profile: { ...draft.value.profile, tezFamilyConsent: !consent } },
      })]],
      [['К поиску', (c, a) => editor(c, a, draft)]],
    ]);
  }

  function notificationSettings(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    const fields: ProfileField[] = ['delivery', 'quiet', 'potential'];
    return screen(ctx, actor, 'Настройки уведомлений', [
      ...fields.map((key): Button<C>[] => [[profileFields[key].label,
        (c, a) => editField(c, a, draft, key, { next: notificationSettings, back: notificationSettings })]]),
      [['Назад', (c, a) => additional(c, a, draft)]],
    ]);
  }

  async function criteria(ctx: C, actor: BotUxActor, draft: ProfileDraft, tier: 'hard' | 'preferred'): Promise<void> {
    const rows: Button<C>[][] = [];
    for (let index = 0; index < criteriaFields.length; index += 2) {
      rows.push(criteriaFields.slice(index, index + 2).map(({ label, key }, offset) => [
        label, (c, a) => key === 'departureDates'
          ? departureEditor(c, a, draft, tier, (x, y, updated) => criteria(x, y, updated, tier))
          : editField(c, a, draft, { tier, index: index + offset }),
      ]));
    }
    await screen(ctx, actor, tier === 'hard' ? 'Обязательные условия' : 'Предпочтения', [
      ...rows, [['К черновику', (c, a) => editor(c, a, draft)]],
    ]);
  }

  interface Ask { question?: string; retry?: string; next?: Step<C>; back?: Step<C> }

  /** Asks for one field. A guided step continues with `next`; an editor field returns to where it was opened. */
  async function editField(ctx: C, actor: BotUxActor, draft: ProfileDraft, field: DraftField, { question, retry, next, back: previous }: Ask = {}): Promise<void> {
    if (typeof field !== 'string' && ['destinationIds', 'destinationAirports'].includes(criteriaFields[field.index].key) && draft.value.profile.intent) {
      return editor(ctx, actor, draft, 'Направление связано с описанием. Измените его через «Уточнить словами».');
    }
    const text = question ?? fieldHint(field);
    const back: Action<C> = previous ? (c, a) => previous(c, a, draft) : next ? menuButton[1] : typeof field === 'string' ? (c, a) => editor(c, a, draft)
      : (c, a) => criteria(c, a, draft, field.tier);
    await prompt(ctx, actor, (retry ? shortened(retry, 1300) + '\n\n' : '') + text, async (c, a, value) => {
      let updated: ProfileDraft;
      try {
        if (value.length > 400) throw new Error('Field too long');
        updated = setProfileField(draft, field, value);
      } catch (error) {
        return editField(c, a, draft, field, { question, next, back: previous,
          retry: error instanceof FieldError ? error.message : 'Не удалось принять значение. Проверьте формат.' });
      }
      return (next ?? (typeof field === 'string' ? editor : (x, y, accepted) => criteria(x, y, accepted, field.tier)))(c, a, updated);
    }, back);
  }

  async function profilePreview(ctx: C, actor: BotUxActor, draft: ProfileDraft, notice?: string): Promise<void> {
    const value = validateProfile(draft);
    const description = describeProfile(draft);
    if (!value) return editor(ctx, actor, draft, draft.pendingParty ? 'Сначала укажите возраст детей — нажмите «Кто едет».'
      : 'Проверьте название, даты, данные путешественников и распределение по номерам.');
    if (description.length > 9000) return editor(ctx, actor, draft, 'Сократите условия, чтобы просмотреть их целиком.');
    const name = draft.value.name;
    const saved = !travel ? 'Готово.' : draft.value.enabled
      ? 'Поиск «' + name + '» включён. Подходящие предложения будут приходить по настройкам уведомлений.'
      : 'Поиск «' + name + '» сохранён и выключен.';
    await confirmation(ctx, actor, (notice ? shortened(notice, 1200) + '\n\n' : '') + 'Проверьте поиск\n\n' + description,
      { kind: 'save-profile', value, expectedRevision: draft.expectedRevision },
      (c, a) => editor(c, a, draft), [[['Изменить условия', (c, a) => editor(c, a, draft)]]], saved);
  }

  async function sources(ctx: C, actor: BotUxActor, cursor?: string): Promise<void> {
    const request = { limit: pageLimit, cursor };
    const page = await ports.sources.list(actor, request);
    const rows: Rows<C> = page.items.slice(0, pageLimit).map((source) => [[
      (source.enabled ? '● ' : '○ ') + source.locator, (c, a) => sourceDetails(c, a, source.id),
    ]]);
    await screen(ctx, actor, (page.items.length ? 'Каналы мониторинга · ● включён, ○ выключен' : 'Каналов пока нет.')
      + '\nВыберите канал, чтобы включить, выключить или удалить его. AI-разбор доступен только для разрешённых публичных каналов.', [
      ...rows, ...navigation(page, request, (next) => (c, a) => sources(c, a, next)),
      [['Добавить источник', addSource], menuButton],
    ]);
  }

  async function addSource(ctx: C, actor: BotUxActor): Promise<void> {
    await prompt(ctx, actor, 'Укажите @имя канала или ссылку https://t.me/имя.', async (c, a, text) => {
      const locator = text.length <= sourceLimit && channelLocator(text);
      if (!locator) return screen(c, a, 'Проверьте имя или ссылку источника.', [
        [['Попробовать ещё раз', addSource], sourceButton],
      ]);
      await confirmation(c, a, 'Добавить источник?\n\n' + locator, { kind: 'add-source', locator }, sourceButton[1]);
    }, sourceButton[1]);
  }

  async function sourceDetails(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const source = await ports.sources.get(actor, id);
    if (!source) return screen(ctx, actor, 'Источник уже недоступен.', [[sourceButton, menuButton]]);
    const label = source.enabled ? 'Выключить' : 'Включить';
    const locator = shortened(source.locator, sourceLimit);
    const identity = { id: source.id, expectedRevision: source.revision };
    const back: Action<C> = (c, a) => sourceDetails(c, a, id);
    await screen(ctx, actor, locator + '\n' + (source.enabled ? 'Включён' : 'Выключен'), [
      [[label, (c, a) => confirmation(c, a, label + ' источник?\n\n' + locator,
        { kind: 'set-source-enabled', ...identity, enabled: !source.enabled }, back)]],
      [['Удалить источник', (c, a) => confirmation(c, a, 'Удалить источник?\n\n' + locator,
        { kind: 'remove-source', ...identity }, back)]],
      [sourceButton, menuButton],
    ]);
  }

  async function manualImport(ctx: C, actor: BotUxActor): Promise<void> {
    await prompt(ctx, actor, 'Пришлите текст объявления, подпись к медиа или ссылку.',
      async (c, a, value) => {
        if (value.length > contentLimit) return screen(c, a, 'Сократите объявление до 3000 символов.', [
          [['Попробовать ещё раз', manualImport], menuButton],
        ]);
        let input: ManualImport = { kind: 'text', value };
        if (/^https?:\/\/\S+$/i.test(value)) {
          if (!boundedUrl(value, contentLimit)) return screen(c, a, 'Не удалось принять ссылку.', [
            [['Попробовать ещё раз', manualImport], menuButton],
          ]);
          input = { kind: 'link', value };
        }
        let summary = 'Ссылка сохранится без загрузки страницы. Для разбора пришлите текст объявления.';
        let revisionKey: string | undefined;
        if (ports.previewAdmission || input.kind === 'text') {
          try {
            const result = ports.previewAdmission ? await ports.previewAdmission(a, input)
              : await ports.previewManualImport(a, input.value);
            if (ports.previewAdmission) {
              revisionKey = 'revisionKey' in result && typeof result.revisionKey === 'string' ? result.revisionKey : undefined;
              if (!revisionKey) return screen(c, a, 'Объявление недоступно. Проверьте источник или пришлите текст.', [
                [['Попробовать ещё раз', manualImport], menuButton],
              ]);
            }
            const { fields, gaps } = result;
            summary = [
              'Предварительный разбор',
              ...fields.slice(0, 10).map(({ label, value }) => shortened(label, 80) + ' — ' + shortened(value, 200)),
              ...gaps.slice(0, 8).map((gap) => 'Нужно уточнить: ' + shortened(gap, 160)),
              ...(fields.length || gaps.length ? [] : ['Данные не распознаны.']),
              ...(fields.length > 10 || gaps.length > 8 ? ['Показана часть результатов разбора.'] : []),
            ].join('\n');
          } catch {
            if (ports.previewAdmission) return screen(c, a, 'Предварительный разбор недоступен.', [
              [['Попробовать ещё раз', manualImport], menuButton],
            ]);
            summary = 'Предварительный разбор недоступен. Можно сохранить исходный текст.';
          }
        }
        await confirmation(c, a, 'Добавить объявление?\n\n' + summary + '\n\nИсходное содержимое\n' + input.value,
          { kind: 'manual-import', input, ...(revisionKey ? { revisionKey } : {}) }, menu);
      }, menu, true);
  }

  async function offerMenu(ctx: C, actor: BotUxActor): Promise<void> {
    await screen(ctx, actor, 'Предложения', [
      ...Object.entries(offerLabels).map(([view, label]): Button<C>[] => [[
        label, (c, a) => offerList(c, a, view as OfferView),
      ]]), [['Сравнение', compare], menuButton],
    ]);
  }

  async function offerList(ctx: C, actor: BotUxActor, view: OfferView, cursor?: string, profileId?: string): Promise<void> {
    const request = { limit: pageLimit, cursor, profileId };
    const page = await ports.offers.list(actor, view, request);
    const cards = page.items.slice(0, pageLimit).map((item) => ports.offers.render(item));
    const indicative = cards.filter(card => card.indicative);
    const direct = cards.filter(card => !card.indicative);
    await screen(ctx, actor, offerLabels[view] + (view === 'cheapest' ? ' · по оценке на состав в RUB' : '')
      + (cards.length ? '' : '\nПока нет предложений.')
      + (indicative.length ? `\nТребуют уточнения: ${indicative.length} на этой странице (помечены «≈»).` : ''), [
      ...[...direct, ...indicative].map((card): Button<C>[] => [[(card.indicative ? '≈ ' : '') + card.title, (c, a) => offerDetails(c, a, card.id)]]),
      ...navigation(page, request, (next) => (c, a) => offerList(c, a, view, next, profileId)),
      ...(profileId ? [(['cheapest','best','recent'] as const).map((sort): Button<C> => [
        (sort === view ? '✓ ' : '') + offerLabels[sort], (c,a) => offerList(c,a,sort,undefined,profileId),
      ])] : []),
      [['К предложениям', offerMenu], menuButton],
    ]);
  }

  async function getCard(actor: BotUxActor, id: string): Promise<OfferCard | null> {
    const projection = await ports.offers.get(actor, id);
    if (projection === null) return null;
    const card = ports.offers.render(projection);
    return card.id === id ? card : null;
  }

  function offerActions(id: string): Record<OfferAction, Action<C>> {
    return {
      open: (c, a) => offerDetails(c, a, id),
      favorite: async (c, a) => {
        const card = await getCard(a,id);
        return disposition(c,a,id,card?.favorite ? 'unfavorite' : 'favorite');
      },
      dismiss: (c, a) => disposition(c, a, id, 'dismiss'),
      details: async (c, a) => {
        const explanation = await ports.offers.explain(a, id);
        await screen(c, a, shortened(explanation, 6500), [[['К карточке', (x, y) => offerDetails(x, y, id)], menuButton]]);
      },
      compare: (c, a) => selectForCompare(c, a, id),
    };
  }

  async function offerDetails(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const card = await getCard(actor, id);
    if (!card) return screen(ctx, actor, 'Предложение уже недоступно.', [[['К предложениям', offerMenu], menuButton]]);
    const url = card.link && boundedUrl(card.link, cardLinkLimit);
    const actions = offerActions(card.id);
    await screen(ctx, actor, shortened(card.title, 350) + '\n\n' + shortened(card.body, 6200) + (url ? '\n\n' + url : ''), [
      [
        ...(card.favorite || !card.unavailable ? [[card.favorite ? 'Убрать из избранного' : 'В избранное', actions.favorite] as Button<C>] : []),
        ...(card.hidden || !card.unavailable ? [[card.hidden ? 'Восстановить' : 'Скрыть',
          card.hidden ? (c: C, a: BotUxActor) => disposition(c,a,id,'restore') : actions.dismiss] as Button<C>] : []),
      ],
      ...(!card.unavailable ? [[['Почему подходит', actions.details] as Button<C>,
        ...(!card.hidden ? [['К сравнению', actions.compare] as Button<C>] : [])]] : []),
      [['К предложениям', offerMenu], menuButton],
    ]);
  }

  async function disposition(ctx: C, actor: BotUxActor, id: string, change: OfferDisposition): Promise<void> {
    const card = await getCard(actor, id);
    if (!card) return screen(ctx, actor, 'Предложение уже недоступно.', [[menuButton]]);
    const label = { favorite:'Добавить в избранное?', unfavorite:'Убрать из избранного?',
      dismiss:'Скрыть предложение?', restore:'Восстановить предложение?' }[change];
    await confirmation(ctx, actor, label + '\n\n' + shortened(card.title, 350) + '\n\n' + shortened(card.body, 6200),
      { kind: 'offer-disposition', id, disposition: change }, (c, a) => offerDetails(c, a, id));
  }

  async function selectForCompare(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const card = await getCard(actor, id);
    if (!card || card.unavailable || card.hidden) return screen(ctx, actor, 'Предложение уже недоступно для сравнения.', [[menuButton]]);
    const selection = sessionFor(actor).comparison;
    if (selection.size >= comparisonLimit && !selection.has(id)) {
      return compare(ctx, actor, 'Уберите один вариант, чтобы добавить новый.');
    }
    selection.set(id, shortened(card.title, 100));
    await compare(ctx, actor);
  }

  async function compare(ctx: C, actor: BotUxActor, notice?: string): Promise<void> {
    const selection = sessionFor(actor).comparison;
    const ids = [...selection.keys()];
    const text = ids.length < 2 ? 'Добавьте от 2 до 4 предложений через кнопку «К сравнению» в карточке.'
      : shortened(await ports.offers.compare(actor, ids), 6500);
    const rows = [...selection].map(([id, label]): Button<C>[] => [[
      'Убрать: ' + label, async (c, a) => {
        sessionFor(a).comparison.delete(id);
        await compare(c, a);
      },
    ]]);
    await screen(ctx, actor, (notice ? notice + '\n\n' : '') + text, [
      ...rows, [['К предложениям', offerMenu], menuButton],
    ]);
  }

  async function run(ctx: C, actor: BotUxActor, action: Action<C>): Promise<void> {
    if (busy.has(actor.ownerUserId)) return;
    busy.add(actor.ownerUserId);
    try {
      await action(ctx, actor);
    } catch {
      if (authorized(actor)) {
        await screen(ctx, actor, 'Не удалось выполнить действие. Проверьте состояние в меню.', [[menuButton]])
          .catch(() => undefined);
      }
    } finally {
      busy.delete(actor.ownerUserId);
    }
  }

  composer.use(async (ctx, next) => {
    const callback = ctx.update.callback_query;
    if (!callback) return next();
    const data = callback.data;
    if (data === undefined) return next();
    if (typeof data !== 'string') return;
    if (!data.startsWith(botUxCallbackPrefix)) return next();
    const message = callback.message;
    if (typeof callback.id !== 'string' || !callback.id || !message || message.chat?.type !== 'private'
        || callback.from?.is_bot !== false
        || callback.inline_message_id !== undefined || callback.game_short_name !== undefined
        || !('from' in message) || message.from?.id !== ctx.me.id || message.from.is_bot !== true
        || message.sender_chat || !Number.isSafeInteger(message.message_id) || message.message_id <= 0
        || !currentDate(message.date, offerLifetime)) return;
    const actor = { ownerUserId: callback.from.id, chatId: message.chat.id };
    if (!authorized(actor)) return;
    sweep();
    const token = parseBotUxCallbackData(data);
    const group = token ? tokens.get(token) : undefined;
    if (!group || !token || group.owner.ownerUserId !== actor.ownerUserId || group.owner.chatId !== actor.chatId
        || message.date !== group.messageDate && message.date * 1000 < group.issuedAt - timeSkew
        || (group.origin === 'screen' && group.messageId !== message.message_id)) {
      // A stepper redraws its keyboard, so a button pressed twice is simply gone from the current screen.
      const redrawn = sessions.get(actor.ownerUserId)?.screen?.messageId === message.message_id;
      await ctx.answerCallbackQuery({ text: redrawn ? 'Экран уже обновлён. Нажмите кнопку ещё раз.' : 'Кнопка устарела. Откройте меню.' })
        .catch(() => undefined);
      return;
    }
    if (busy.has(actor.ownerUserId)) {
      await ctx.answerCallbackQuery({ text: 'Подождите, предыдущее действие ещё выполняется.' }).catch(() => undefined);
      return;
    }
    const action = group.actions.get(token);
    if (!action) return;
    remove(group);
    await run(ctx, actor, async (c, a) => {
      await c.answerCallbackQuery().catch(() => undefined);
      if (authorized(a)) await action(c, a);
    });
  });

  composer.use(async (ctx, next) => {
    const actor = messageActor(ctx);
    const message = ctx.update.message;
    if (!actor || !message) return next();
    const fromCaption = message.text === undefined;
    const input = fromCaption ? message.caption : message.text;
    if (typeof input !== 'string' || /^\s*\/\w/u.test(input)) return next();
    const target = message.reply_to_message;

    sweep();
    const session = sessions.get(actor.ownerUserId);
    const pending = session?.prompt;
    if (!session || !pending || (fromCaption && !pending.acceptCaption)
        || ((!pending.plain || target) && (!target || target.from?.id !== ctx.me.id || target.from.is_bot !== true
           || target.chat?.type !== 'private' || target.chat.id !== actor.chatId
           || pending.messageId !== target.message_id || pending.timestamp !== target.date))
        || !currentDate(message.date, screenLifetime) || message.date < pending.timestamp
        || !Number.isSafeInteger(message.message_id) || message.message_id <= pending.messageId) {
      return next();
    }
    if (busy.has(actor.ownerUserId)) return;
    delete session.prompt;
    const text = input.trim();
    await run(ctx, actor, (c, a) => !text || text.toLowerCase() === 'отмена'
      ? pending.cancel(c, a) : pending.accept(c, a, text));
  });

  const outboundRows = [
    [['Открыть', 'open']], [['В избранное', 'favorite'], ['Скрыть', 'dismiss']],
    [['Почему подходит', 'details'], ['К сравнению', 'compare']],
  ] as const satisfies readonly (readonly (readonly [string, OfferAction])[])[];

  function issueOfferActions(actor: BotUxActor, versionId: string) {
    if (!authorized(actor) || !versionId || versionId.length > 1024) return null;
    sweep();
    const actions = offerActions(versionId);
    const { keyboard, group } = controls(actor,
      outboundRows.map((row) => row.map(([label, key]) => [label, actions[key]])), 'offer');
    const callbacks: Partial<Record<OfferAction, string>> = {};
    const issuedTokens = group.actions.keys();
    for (const row of outboundRows) for (const [, key] of row) {
      const token = issuedTokens.next().value;
      if (token) callbacks[key] = buildBotUxCallbackData(token);
    }
    return { keyboard, callbacks };
  }

  return {
    composer,
    async open(ctx) {
      const callback = ctx.update.callback_query;
      const actor = callback?.message?.chat.type === 'private' && callback.from.is_bot === false
        ? { ownerUserId: callback.from.id, chatId: callback.message.chat.id } : messageActor(ctx);
      if (!actor || !authorized(actor)) return;
      sweep();
      const previous = sessions.get(actor.ownerUserId)?.prompt;
      if (travel && previous && !previous.plain) {
        clear(sessionFor(actor));
        await ctx.api.deleteMessage(actor.chatId,previous.messageId).catch(() => undefined);
      }
      await run(ctx, actor, menu);
    },
    buildOfferKeyboard(actor, offerId) {
      return issueOfferActions(actor, offerId)?.keyboard ?? null;
    },
    buildOfferActionCallbacks(actor, versionId) {
      return issueOfferActions(actor, versionId)?.callbacks ?? {};
    },
  };
}

export function registerBotUx<Projection, C extends Context>(host: Composer<C>, ports: BotUxPorts<Projection>, openReports?: (ctx: C) => Promise<void>, travel?: TravelHome): BotUx<C> {
  const ux = createBotUx<Projection, C>(ports, openReports, travel);
  host.use(ux.composer);
  return ux;
}

export default registerBotUx;
