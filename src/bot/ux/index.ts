import { randomBytes, randomUUID } from 'node:crypto';
import { Composer, type Context, type InlineKeyboard } from 'grammy';
import { safeUserFacingUrl, telegramNoPreview } from '../../security/telegram';
import { botUxCallbackPrefix, buildBotUxCallbackData, buildBotUxKeyboard, parseBotUxCallbackData, type BotUxButton } from './callbacks';
import { destinationsOf, type SearchAi, type SearchDraftChoice } from '../../runtime/searchAi';
import { interpretSearch } from './natural';
import type {
  BotUxActor, BotUxMutation, BotUxPorts, ManualImport, OfferAction, OfferActionCallbacks, OfferCard,
  OfferDisposition, OfferView, Page, PageRequest,
} from './ports';
import {
  criteriaFields, describeProfile, editProfile, fieldHint, newProfile, profileFields, setProfileField, validateProfile,
  AmbiguousTravelerError, type DraftField, type ProfileDraft,
} from './profile';

export * from './ports';
export * from './callbacks';
export { SearchIntentSchema, isCanonicalSearchIntentInput } from './natural';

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
  recent: 'Недавние', best: 'Лучшие', history: 'История', favorites: 'Избранное',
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

  async function screen(ctx: C, actor: BotUxActor, text: string, rows: Rows<C>, webApp?: string): Promise<void> {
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
    } catch (error) {
      remove(group);
      throw error;
    }
  }

  async function prompt(
    ctx: C, actor: BotUxActor, text: string, accept: TextAction<C>, cancel: Action<C> = menu,
    acceptCaption = false, plain = false,
  ): Promise<void> {
    if (!authorized(actor)) return;
    const session = sessionFor(actor);
    clear(session);
    const suffix = plain ? '\n\nОтправьте текст. Для отмены напишите «отмена».' : '\n\nОтветьте на это сообщение. Для отмены напишите «отмена».';
    const sent = await ctx.reply(text + suffix, {
      ...telegramNoPreview, reply_markup: plain ? undefined : { force_reply: true },
    });
    session.prompt = { messageId: sent.message_id, timestamp: sent.date, accept, cancel, acceptCaption, plain };
  }

  const menuButton: Button<C> = ['Меню', menu];
  const profilesButton: Button<C> = ['К профилям', (ctx, actor) => profiles(ctx, actor)];
  const sourceButton: Button<C> = ['К источникам', (ctx, actor) => sources(ctx, actor)];

  async function menu(ctx: C, actor: BotUxActor): Promise<void> {
    if (travel) {
      const overview = ports.profiles.overview?.(actor);
      const count = overview?.active ?? (await ports.profiles.list(actor,{limit:100})).items.filter(item => item.enabled).length;
      const status = travel.monitoringText?.() ?? (travel.monitoring() ? '✅ Мониторинг запущен.' : 'Мониторинг пока не запущен.');
      const legacy = overview?.legacy && '\nПрежний фильтр: ' + (overview.legacy.active ? 'включён' : 'выключен') + ' · /filters';
      const sources = travel.sourceCount?.();
      return screen(ctx,actor,status + '\nАктивные поиски: ' + count + (legacy || '')
        + (sources === undefined ? '' : '\nКаналы мониторинга: ' + sources),[
        [['Создать поиск', createSearch], ['Мои поиски', profiles]],
        [['Лучшие предложения', (c,a) => offerList(c,a,'best')], ['Избранное', (c,a) => offerList(c,a,'favorites')]],
        [['Настройки', settings], ...(openReports ? [['Отчёты',openReports] as Button<C>] : [])],
      ],travel.webApp);
    }
    await screen(ctx, actor, 'Поиск поездок', [
      [['Профили', (c, a) => profiles(c, a)], ['Поиск своими словами', naturalSearch]],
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

  async function createSearch(ctx: C, actor: BotUxActor) {
    const ai = travel?.searchAi;
    await screen(ctx,actor,'Как создать поиск?',[
      [['Ввести параметры вручную',(c,a) => editor(c,a,newProfile())]],
      ...(ai ? [[['Описать своими словами', async (c,a) => screen(c,a,
        'Чтобы подготовить черновик, OpenAI получит ваше описание. Не указывайте имена, контакты и другие личные сведения. Дату рождения можно внести вручную после черновика.',
        [[['Согласен, продолжить',(next,who) => prompt(next,who,'Опишите маршрут, даты и состав поездки.',async (message, selected, text) => {
          try {
            const choices = await ai.draft(text);
            if (!choices.length) return screen(message,selected,'Не удалось выделить параметры поиска.',[[['Повторить',createSearch]],[menuButton]]);
            await screen(message,selected,'Выберите состав поездки. Затем можно изменить параметры.',choices.map(choice => {
              const { adults, children } = choice.draft.pendingParty!;
              return [[adults + ' взр., ' + children + ' дет., номеров: ' + choice.rooms,
                (cc,aa) => draftTravelers(cc,aa,choice)]];
            }));
          } catch { await screen(message,selected,'Черновик сейчас недоступен.',[[['Повторить',createSearch]],[menuButton]]); }
        },menu,false,true)]],[menuButton]])] as Button<C>]] : []),
      [menuButton],
    ]);
  }

  async function draftTravelers(ctx: C, actor: BotUxActor, choice: SearchDraftChoice): Promise<void> {
    const { adults, children } = choice.draft.pendingParty!;
    await prompt(ctx,actor,'Введите возраст или дату рождения для ' + adults + ' взрослых и ' + children +
      ' детей. Взрослых и детей разделите знаком |, значения разделяйте запятыми.' +
      (choice.childDob ? ' Ранее указанная дата рождения первого ребёнка подставится при вводе «*».' : ''),
    async (c,a,text) => {
      try {
        const roster = (choice.childDob ? text.replace('*',choice.childDob) : text)
          .replace(/(?<![\d@-])\b\d{1,3}\b(?![\d@-])/g, years => years + '@' + new Date().toISOString().slice(0,10));
        let next = setProfileField(choice.draft,'party',roster);
        if (choice.rooms > 1) {
          const assignments = next.value.profile.travelers.map((_, index) => String(index < adults
            ? Math.floor(index * choice.rooms / adults) + 1 : 1));
          next = setProfileField(next,'rooms',assignments.join(','));
        }
        await editor(c,a,next);
      } catch { await draftTravelers(c,a,choice); }
    },menu,false,true);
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
  ): Promise<void> {
    const requestId = randomUUID();
    const change = structuredClone(mutation);
    await screen(ctx, actor, description, [
      [[travel && mutation.kind === 'save-profile' ? 'Подтвердить и начать поиск' : 'Подтвердить', async (c, a) => {
        if (!authorized(a)) return;
        const result = await ports.mutate(a, change, requestId);
        const status = result.status === 'applied' ? (result.message ? shortened(result.message, 1200) : 'Готово.')
          : result.status === 'conflict' ? 'Данные изменились. Откройте список и повторите действие.'
            : 'Действие отклонено.';
        await screen(c, a, status, [[menuButton]]);
      }], ['Отмена', back]],
    ]);
  }

  async function profiles(ctx: C, actor: BotUxActor, cursor?: string): Promise<void> {
    const request = { limit: pageLimit, cursor };
    const page = await ports.profiles.list(actor, request);
    const rows: Rows<C> = page.items.slice(0, pageLimit).map(({ enabled, name, profile: { id } }) => [[
      (enabled ? '● ' : '○ ') + name, (c, a) => profileDetails(c, a, id),
    ]]);
    const legacy = travel && ports.profiles.overview?.(actor).legacy;
    const title = legacy ? 'Мои поиски\n\nПрежний фильтр: ' + (legacy.active ? 'включён' : 'выключен') + '\n'
      + legacy.conditions + '\n\nПросмотр: /filters. Изменение: /setprice, /nights, /dates, /addcity, /rmcity, /addarrcity, /rmarrcity.'
      : page.items.length ? 'Профили поиска' : 'Профилей пока нет.';
    await screen(ctx, actor, title, [
      ...rows, ...navigation(page, request, (next) => (c, a) => profiles(c, a, next)),
      [['Создать профиль', (c, a) => editField(c, a, newProfile(), 'name')]], [menuButton],
    ]);
  }

  async function profileDetails(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const saved = await ports.profiles.get(actor, id);
    if (!saved) return screen(ctx, actor, 'Профиль уже недоступен.', [[profilesButton, menuButton]]);
    const draft = editProfile(saved, false);
    await screen(ctx, actor, shortened(describeProfile(draft), 6500), [
      [[travel ? 'Изменить параметры' : 'Изменить', (c, a) => editor(c, a, draft)], ['Копировать', (c, a) => editor(c, a, editProfile(saved, true))]],
      [[saved.enabled ? 'Выключить' : 'Включить', (c, a) => profilePreview(c, a, {
        ...draft, value: { ...draft.value, enabled: !saved.enabled },
      })]],
      ...(travel?.searchAi ? [[['Ключевые слова',(c,a) => keywords(c,a,saved.profile.id)] as Button<C>]] : []),
      [profilesButton, menuButton],
    ]);
  }

  async function keywords(ctx: C, actor: BotUxActor, id: string) {
    const ai = travel?.searchAi;
    const saved = await ports.profiles.get(actor,id);
    if (!ai || !saved) return profiles(ctx,actor);
    const owner = String(actor.ownerUserId), destinations = destinationsOf(saved.profile);
    const words = ai.get(owner,id,destinations);
    await screen(ctx,actor,words.length ? words.join(', ') : 'Ключевых слов пока нет. Объявления проходят без этого фильтра.',[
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
    const ready = Boolean(draft.value.profile.travelers.length) && !draft.pendingParty;
    const text = (notice ? notice + '\n\n' : '') + 'Черновик профиля\n\n' + shortened(describeProfile(draft), 7000)
      + (ready ? '' : '\n\nСледующий шаг — укажите возраст на дату поездки или дату рождения каждого путешественника.');
    const field = (key: keyof typeof profileFields): Button<C> => [profileFields[key].label, (c, a) => editField(c, a, draft, key)];
    await screen(ctx, actor, text, [
      [field('name'), field('party'), field('rooms')],
      ...(draft.pendingParty ? [[['Уточнить состав', (c: C, a: BotUxActor) =>
        editField(c, a, { ...draft, pendingParty: undefined }, 'party')] as Button<C>]] : []),
      [['Обязательные условия', (c, a) => criteria(c, a, draft, 'hard')]],
      [['Предпочтения', (c, a) => criteria(c, a, draft, 'preferred')]],
      [field('zone'), field('delivery'), field('quiet')],
      [field('exceptional'), field('drops')],
      [field('potential'), field('tezFamily')],
      [['Предпросмотр', (c, a) => profilePreview(c, a, draft)], ['Отменить черновик', profilesButton[1]]],
    ]);
  }

  async function criteria(ctx: C, actor: BotUxActor, draft: ProfileDraft, tier: 'hard' | 'preferred'): Promise<void> {
    const rows: Button<C>[][] = [];
    for (let index = 0; index < criteriaFields.length; index += 2) {
      rows.push(criteriaFields.slice(index, index + 2).map(({ label }, offset) => [
        label, (c, a) => editField(c, a, draft, { tier, index: index + offset }),
      ]));
    }
    await screen(ctx, actor, tier === 'hard' ? 'Обязательные условия' : 'Предпочтения', [
      ...rows, [['К черновику', (c, a) => editor(c, a, draft)]],
    ]);
  }

  async function editField(ctx: C, actor: BotUxActor, draft: ProfileDraft, field: DraftField, retry?: string): Promise<void> {
    const back: Action<C> = typeof field === 'string' ? (c, a) => editor(c, a, draft)
      : (c, a) => criteria(c, a, draft, field.tier);
    await prompt(ctx, actor, (retry ? shortened(retry, 1300) + '\n\n' : '') + fieldHint(field),
      async (c, a, value) => {
        let next: ProfileDraft;
        try {
          if (value.length > 400) throw new Error('Field too long');
          next = setProfileField(draft, field, value);
        } catch (error) {
          return editField(c, a, draft, field, error instanceof AmbiguousTravelerError
            ? error.message : 'Не удалось принять значение. Проверьте формат.');
        }
        if (field === 'name' && !draft.value.name && !next.value.profile.travelers.length) {
          return editField(c, a, next, 'party');
        }
        if (typeof field !== 'string') return criteria(c, a, next, field.tier);
        return editor(c, a, next);
      }, back);
  }

  async function profilePreview(ctx: C, actor: BotUxActor, draft: ProfileDraft): Promise<void> {
    const value = validateProfile(draft);
    const description = describeProfile(draft);
    if (!value) return editor(ctx, actor, draft,
      'Проверьте название, даты, данные путешественников и распределение по номерам.');
    if (description.length > 9000) return editor(ctx, actor, draft, 'Сократите условия, чтобы просмотреть их целиком.');
    await confirmation(ctx, actor, 'Проверьте профиль перед сохранением\n\n' + description,
      { kind: 'save-profile', value, expectedRevision: draft.expectedRevision }, (c, a) => editor(c, a, draft));
  }

  async function naturalSearch(ctx: C, actor: BotUxActor): Promise<void> {
    await prompt(ctx, actor, 'Опишите поездку своими словами: куда, откуда, на сколько ночей, кто едет.',
      async (c, a, text) => {
        if (text.length > 1500) return screen(c, a, 'Сократите описание до 1500 символов.', [
          [['Попробовать ещё раз', naturalSearch]], [menuButton],
        ]);
        const { draft, warnings } = await interpretSearch(text, ports.llm);
        await editor(c, a, draft, warnings.join('\n'));
      });
  }

  async function sources(ctx: C, actor: BotUxActor, cursor?: string): Promise<void> {
    const request = { limit: pageLimit, cursor };
    const page = await ports.sources.list(actor, request);
    const rows: Rows<C> = page.items.slice(0, pageLimit).map((source) => [[
      (source.enabled ? '● ' : '○ ') + source.locator, (c, a) => sourceDetails(c, a, source.id),
    ]]);
    await screen(ctx, actor, page.items.length ? 'Источники наблюдения' : 'Источников пока нет.', [
      ...rows, ...navigation(page, request, (next) => (c, a) => sources(c, a, next)),
      [['Добавить источник', addSource], menuButton],
    ]);
  }

  async function addSource(ctx: C, actor: BotUxActor): Promise<void> {
    await prompt(ctx, actor, 'Укажите @имя канала или ссылку http(s).', async (c, a, text) => {
      const locator = /^@[a-zA-Z0-9_]{5,32}$/.test(text) ? text.toLowerCase() : boundedUrl(text, sourceLimit);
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

  async function offerList(ctx: C, actor: BotUxActor, view: OfferView, cursor?: string): Promise<void> {
    const request = { limit: pageLimit, cursor };
    const page = await ports.offers.list(actor, view, request);
    const cards = page.items.slice(0, pageLimit).map((item) => ports.offers.render(item));
    await screen(ctx, actor, offerLabels[view] + (cards.length ? '' : '\nПока нет предложений.'), [
      ...cards.map((card): Button<C>[] => [[card.title, (c, a) => offerDetails(c, a, card.id)]]),
      ...navigation(page, request, (next) => (c, a) => offerList(c, a, view, next)),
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
      favorite: (c, a) => disposition(c, a, id, 'favorite'),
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
      [['В избранное', actions.favorite], ['Скрыть', actions.dismiss]],
      [['Почему подходит', actions.details], ['К сравнению', actions.compare]],
      [['К предложениям', offerMenu], menuButton],
    ]);
  }

  async function disposition(ctx: C, actor: BotUxActor, id: string, change: OfferDisposition): Promise<void> {
    const card = await getCard(actor, id);
    if (!card) return screen(ctx, actor, 'Предложение уже недоступно.', [[menuButton]]);
    const label = change === 'favorite' ? 'Добавить в избранное?' : 'Скрыть предложение?';
    await confirmation(ctx, actor, label + '\n\n' + shortened(card.title, 350) + '\n\n' + shortened(card.body, 6200),
      { kind: 'offer-disposition', id, disposition: change }, (c, a) => offerDetails(c, a, id));
  }

  async function selectForCompare(ctx: C, actor: BotUxActor, id: string): Promise<void> {
    const card = await getCard(actor, id);
    if (!card) return screen(ctx, actor, 'Предложение уже недоступно.', [[menuButton]]);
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
        || message.date * 1000 < group.issuedAt - timeSkew
        || (group.origin === 'screen' && group.messageId !== message.message_id)) {
      await ctx.answerCallbackQuery({ text: 'Кнопка устарела. Откройте меню.' }).catch(() => undefined);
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
