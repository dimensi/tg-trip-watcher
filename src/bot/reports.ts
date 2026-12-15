import { randomBytes } from 'node:crypto';
import { GrammyError, InlineKeyboard, InputFile, type Api, type Composer, type Context } from 'grammy';
import type { BotOwnerAccess } from './access';
import type { TravelStore } from '../storage';
import { families, filters, initialReport, projectReport, reportProfiles, reportText,
  type ReportFamily, type ReportFilter, type ReportSelection } from '../reports/projection';
import type { OpenAiCosts } from '../reports/openAiCosts';
import type { renderReport } from '../reports/render';
import type { Cadence, ReportOutcome, ReportSchedule } from '../reports/schedule';

const lifetime = 30 * 60_000;
const expired = 'Кнопка устарела. Откройте /reports.';
const timeout = 12_000;
const prefix = 'report:';
type Renderer = typeof renderReport;
type Action = { selection: ReportSelection } | { cadence: Cadence; enable: boolean } | { menu: true };
type ReportState = {
  actor: number;
  generation: number;
  messageId?: number;
  kind?: 'photo' | 'text';
  selection: ReportSelection;
  actions: Map<string, Action>;
  expires: number;
  busy: boolean;
};

export interface ReportsOptions<C extends Context> {
  access: BotOwnerAccess;
  store: TravelStore;
  api: Api;
  schedule?: ReportSchedule;
  costSchedule?: ReportSchedule;
  costs?: OpenAiCosts;
  skipped?: () => number;
  renderer?: Renderer;
  clock?: () => number;
  globalIntervalMs: number;
  recipientIntervalMs: number;
  menu: (ctx: C) => Promise<void>;
}

export function registerReports<C extends Context>(host: Composer<C>, options: ReportsOptions<C>) {
  const { store, schedule, costSchedule, costs, api, access, clock = Date.now } = options;
  const renderer: Renderer = options.renderer ?? (async (view, scope) => (await import('../reports/render')).renderReport(view, scope));
  let state: ReportState | undefined;
  let generation = 0;
  let active = true;
  const abort = new AbortController();
  let nextPoll = 0;
  const actor = () => {
    if (!active) return null;
    const owner = access.ownerUserId();
    return owner !== null && owner === access.configuredChatId() && store.hasRecipientBinding(String(owner), String(owner))
      ? owner : null;
  };
  const current = (screen: ReportState) => state === screen && screen.generation === generation && actor() === screen.actor;
  const signal = () => AbortSignal.any([abort.signal, AbortSignal.timeout(timeout)]) as unknown as Parameters<Api['sendPhoto']>[3];
  const defaultSelection = (owner: string, family: ReportFamily): ReportSelection => ({
    ...initialReport, family, profileId: reportProfiles(store, owner)[0]?.id,
  });

  function controls(screen: ReportState) {
    const actions = new Map<string, Action>();
    const keyboard = new InlineKeyboard();
    const add = (text: string, action: Action) => {
      const token = prefix + randomBytes(12).toString('base64url');
      actions.set(token, action);
      keyboard.text(text, token);
    };
    const owner = String(screen.actor);
    const select = (text: string, patch: Partial<ReportSelection>) =>
      add(text, { selection: { ...screen.selection, ...patch } });
    for (const [i, [family, title]] of Object.entries(families).entries()) {
      select(screen.selection.family === family ? `✓ ${title}` : title, { family: family as ReportFamily });
      if (i % 2 === 1) keyboard.row();
    }
    if (screen.selection.family !== 'daily' && screen.selection.family !== 'weekly') {
      for (const days of [7, 30, 90] as const) {
        select(`${screen.selection.days === days ? '✓ ' : ''}${days} сут.`, { days });
      }
      keyboard.row();
    }
    const filterKeys = Object.keys(filters) as ReportFilter[];
    select(`Фильтр: ${filters[screen.selection.filter]} ↻`,
      { filter: filterKeys[(filterKeys.indexOf(screen.selection.filter) + 1) % filterKeys.length] });
    keyboard.row();
    const profiles = reportProfiles(store, owner);
    if (profiles.length) {
      const ids = [undefined, ...profiles.map(({ id }) => id)];
      const profile = profiles.find(({ id }) => id === screen.selection.profileId);
      select(`Состав: ${profile?.name ?? 'все профили'} ↻`,
        { profileId: ids[(ids.indexOf(screen.selection.profileId) + 1) % ids.length] });
      keyboard.row();
    }
    if (schedule) {
      const subscribed = schedule.subscriptions(owner, owner);
      add(subscribed.has('daily') ? 'Выключить отправку раз в день' : 'Отправлять раз в день',
        { cadence: 'daily', enable: !subscribed.has('daily') });
      keyboard.row();
      add(subscribed.has('weekly') ? 'Выключить отправку раз в неделю' : 'Отправлять раз в неделю',
        { cadence: 'weekly', enable: !subscribed.has('weekly') });
      keyboard.row();
    }
    add('Меню', { menu: true });
    return { actions, keyboard };
  }

  async function prepare(ownerId: string, selection: ReportSelection, textOnly = false) {
    const profileGeneration = store.getProfileGeneration(ownerId);
    const view = projectReport(store, ownerId, selection, clock(), schedule?.readListingHistory);
    const text = reportText(view);
    const compact = reportText(view, 900, true);
    const caption = [view.title, view.subtitle, view.freshness].join('\n');
    let buffer: Buffer | undefined;
    try {
      if (!textOnly) buffer = await renderer(view, { ownerId, filter: JSON.stringify(selection), freshness: view.freshness });
    } catch {
      // Keep opening reports and controls when the local renderer is unavailable.
    }
    return { text, compact, caption, buffer, profileGeneration };
  }

  async function show(screen: ReportState) {
    const { actor: chat, messageId } = screen;
    const data = await prepare(String(chat), screen.selection);
    if (!current(screen)) return;
    if (data.profileGeneration !== store.getProfileGeneration(String(chat))) throw new Error('Report profile changed');
    const { actions, keyboard } = controls(screen);
    const reply = { reply_markup: keyboard };
    let kind = screen.kind;
    let id = messageId;
    let uploaded = false;
    if (data.buffer) {
      const media = new InputFile(data.buffer, 'report.png');
      try {
        if (messageId === undefined) id = (await api.sendPhoto(chat, media, { ...reply, caption: data.caption }, signal())).message_id;
        else await api.editMessageMedia(chat, messageId, { type: 'photo', media, caption: data.caption }, reply, signal());
        kind = 'photo';
        uploaded = true;
      } catch (error) {
        // A timeout may have accepted the edit/send. A second message risks a duplicate.
        if (!(error instanceof GrammyError) || ![400, 413].includes(error.error_code)) throw error;
      }
    }
    if (!current(screen)) return;
    if (!uploaded) {
      if (messageId === undefined) {
        id = (await api.sendMessage(chat, data.text, reply, signal())).message_id;
        kind = 'text';
      } else if (kind === 'text') {
        await api.editMessageText(chat, messageId, data.text, reply, signal());
      } else {
        const caption = 'Изображение относится к предыдущему отчёту.\n\n' + data.compact;
        await api.editMessageCaption(chat, messageId, { ...reply, caption }, signal());
      }
    }
    if (!current(screen)) return;
    screen.messageId = id;
    screen.kind = kind;
    screen.actions = actions;
    screen.expires = clock() + lifetime;
  }

  async function open(ctx: C) {
    const owner = actor();
    const message = ctx.update.message ?? ctx.update.callback_query?.message;
    if (owner === null || ctx.from?.id !== owner || message?.chat.id !== owner || message.chat.type !== 'private') return;
    if (state?.busy) return;
    const screen: ReportState = { actor: owner, generation, expires: clock() + lifetime, busy: true,
      selection: defaultSelection(String(owner), 'daily'), actions: new Map() };
    state = screen;
    try {
      await show(screen);
    } catch {
      if (current(screen)) await ctx.reply('Не удалось открыть отчёт. Попробуйте /reports ещё раз.').catch(() => undefined);
    } finally {
      screen.busy = false;
    }
  }
  host.command('reports', open);
  host.command('costs', async ctx => {
    if (actor() === null) return;
    await ctx.reply((costs?.summary(clock()) ?? 'Учёт расходов OpenAI в этом режиме недоступен.')
      + (options.skipped ? '\nПропущено по географическим ключевым словам: ' + options.skipped() : ''));
  });
  host.on('callback_query:data', async (ctx, next) => {
    const { data, from, message } = ctx.callbackQuery;
    if (!data.startsWith(prefix)) return next();
    const owner = actor();
    if (owner === null || from.id !== owner || from.is_bot || message?.chat.id !== owner ||
      message.chat.type !== 'private' || !('from' in message) || message.from?.id !== ctx.me.id) return;
    const screen = state;
    const action = screen?.actions.get(data);
    if (!screen || !action || message.message_id !== screen.messageId || !current(screen) || clock() >= screen.expires) {
      await ctx.answerCallbackQuery({ text: expired }).catch(() => undefined);
      return;
    }
    if (screen.busy) {
      await ctx.answerCallbackQuery({ text: 'Отчёт обновляется.' }).catch(() => undefined);
      return;
    }
    screen.busy = true;
    const previous = screen.selection;
    try {
      if ('cadence' in action) {
        let saved = false;
        try {
          saved = schedule?.set(String(owner), String(owner), action.cadence, action.enable, clock(),
            screen.selection.filter, screen.selection.profileId) === true;
        } catch {
          // Keep this screen and its tokens available after a failed transaction.
        }
        if (!saved) {
          await ctx.answerCallbackQuery({ text: 'Не удалось изменить подписку. Попробуйте ещё раз.', show_alert: true })
            .catch(() => undefined);
          return;
        }
      }
      await ctx.answerCallbackQuery().catch(() => undefined);
      if (!current(screen)) return;
      if ('menu' in action) {
        state = undefined;
        await options.menu(ctx);
      } else {
        if ('selection' in action) screen.selection = action.selection;
        await show(screen);
      }
    } catch {
      screen.selection = previous;
      screen.actions.clear();
    } finally {
      screen.busy = false;
    }
  });

  async function sendScheduled(owner: number, target: ReportSchedule,
    claim: NonNullable<ReturnType<ReportSchedule['claim']>>, text: string,
    photo?: { buffer: Buffer; caption: string }) {
    let outcome: ReportOutcome;
    try {
      const receipt = photo
        ? await api.sendPhoto(owner, new InputFile(photo.buffer, 'report.png'), { caption: photo.caption }, signal())
        : await api.sendMessage(owner, text, undefined, signal());
      outcome = receipt.chat.id === owner && receipt.chat.type === 'private'
        && Number.isSafeInteger(receipt.message_id) && receipt.message_id > 0
        ? { state: 'sent', messageId: receipt.message_id } : { state: 'ambiguous' };
    } catch (error) {
      outcome = photo && error instanceof GrammyError && [400, 413].includes(error.error_code)
        ? { state: 'photo-rejected' } : error instanceof GrammyError && error.error_code === 429
        ? { state: 'retry', until: clock() + Math.max(1, error.parameters.retry_after ?? 5) * 1000 }
        : { state: error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500 ? 'failed' : 'ambiguous' };
    }
    target.finish(claim, outcome);
  }

  async function tick() {
    if (clock() < nextPoll) return;
    nextPoll = clock() + 5_000;
    const owner = actor();
    if (owner === null) return;
    const ownerId = String(owner);
    const epoch = generation;
    const begin = (target: ReportSchedule, claim: NonNullable<ReturnType<ReportSchedule['claim']>>) =>
      generation === epoch && actor() === owner && target.begin(claim, clock(), options.globalIntervalMs, options.recipientIntervalMs);
    if (costSchedule && costs && clock() >= costs.firstMorning) {
      costSchedule.enableCosts(ownerId, costs.firstMorning);
      const claim = costSchedule.claim(ownerId, ownerId, 'daily', clock());
      if (claim) {
        const text = costs.daily(claim.slot);
        if (begin(costSchedule, claim)) await sendScheduled(owner, costSchedule, claim, text);
        else costSchedule.abandon(claim, clock());
      }
    }
    if (!schedule) return;
    for (const cadence of ['daily', 'weekly'] as const) {
      if (generation !== epoch || actor() !== owner) return;
      const claim = schedule.claim(ownerId, ownerId, cadence, clock());
      if (!claim) continue;
      const data = await prepare(ownerId, { ...initialReport, family: cadence, filter: claim.filter, profileId: claim.profileId }, claim.textOnly);
      if (data.profileGeneration !== store.getProfileGeneration(ownerId) || !begin(schedule, claim)) {
        schedule.abandon(claim, clock());
        continue;
      }
      await sendScheduled(owner, schedule, claim, data.text, data.buffer ? { buffer: data.buffer, caption: data.caption } : undefined);
    }
  }

  return { open, tick, invalidate() { generation++; state = undefined; },
    detach() { active = false; generation++; state = undefined; abort.abort(); } };
}
