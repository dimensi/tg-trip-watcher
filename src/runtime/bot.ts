import { Composer, GrammyError, type Api, type Bot, type Context } from 'grammy';
import { ownerPrivateGate, type BotOwnerAccess } from '../bot/access';
import { registerReports, type ReportsOptions } from '../bot/reports';
import type { OpenAiCosts } from '../reports/openAiCosts';
import { openReportSchedule, type ReportSchedule } from '../reports/schedule';
import { registerBotUx, type BotUx } from '../bot/ux';
import type { SourceSearchResults } from '../bot/ux/sourceSummary';
import { installTelegramClaimTransport } from '../notifier/claimTransport';
import type { TelegramSendMethod } from '../notifier/transport';
import { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import { resolveTravelPipelineOptions, type TravelPipelineOptions } from '../services/travelPipeline';
import type { TravelStore } from '../storage';
import { createSQLiteBotPorts, offerCardInput, type BotRuntimePorts } from './botPorts';

import { destinationsOf, type SearchAi } from './searchAi';
import { startMiniApp, type MiniAppConfig } from './miniApp';
import { projectReport } from '../reports/projection';

export { createSQLiteBotPorts } from './botPorts';
export type { BotRuntimePorts } from './botPorts';

export interface BotRuntimeAttachmentOptions {
  authorization: BotOwnerAccess;
  local: BotRuntimePorts;
  pipeline?: TravelPipelineOptions;
  clock?: () => number;
  reportDatabasePath?: string;
  openAiCosts?: OpenAiCosts;
  searchAi?: SearchAi;
  miniApp?: MiniAppConfig;
  monitoring?: () => boolean;
  monitoringText?: () => string;
  sourceCount?: () => number;
  sourceSearchResults?: SourceSearchResults;
  reportRenderer?: ReportsOptions<Context>['renderer'];
  runInteractive?: (handle: (pass: () => Promise<void>) => Promise<void>, next: () => Promise<void>) => Promise<void>;
}

export interface BotRuntimeOptions extends Omit<BotRuntimeAttachmentOptions, 'clock'> {
  path: string;
  travel: Omit<Parameters<typeof openSQLiteTravelRuntime>[1], 'delivery'>;
  storage?: Parameters<typeof openSQLiteTravelRuntime>[3];
}

export function telegramSend(api: Api): TelegramSendMethod {
  return async ({ chat_id, text, reply_markup, ...options }, signal) => {
    try {
      // grammY's Node declarations use its polyfill type. The client reads
      // aborted and subscribes to abort events, both supported by the native signal.
      const result = await api.sendMessage(chat_id, text, {
        ...options, reply_markup: reply_markup && { inline_keyboard: reply_markup.inline_keyboard.map((row) => [...row]) },
      }, signal as unknown as Parameters<Api['sendMessage']>[3]);
      return { body: { ok: true, result } };
    } catch (error) {
      if (!(error instanceof GrammyError)) throw error;
      return { body: { ok: false, error_code: error.error_code, parameters: error.parameters } };
    }
  };
}

/** Create the transport before opening SQLite, then attach once before polling. */
export function createBotRuntimeAttachment<C extends Context>(bot: Bot<C>, options: BotRuntimeAttachmentOptions) {
  const { authorization, local, clock = Date.now } = options;
  let storage: TravelStore | undefined;
  let ux: BotUx<C> | undefined;
  let reports: ReturnType<typeof registerReports<C>> | undefined;
  let schedule: ReportSchedule | undefined;
  let costSchedule: ReportSchedule | undefined;
  let app: ReturnType<typeof startMiniApp> | undefined;
  let menuOwner: number | undefined;
  let lastBudgetDay: number | undefined;
  const { miniApp, searchAi } = options;
  const monitoring = options.monitoring ?? (() => false);
  const bound = (actor: { ownerUserId: number; chatId: number }) =>
    storage?.hasRecipientBinding(String(actor.ownerUserId),String(actor.chatId)) === true;
  const costs = () => options.openAiCosts?.summary(clock()) ?? 'Учёт расходов OpenAI недоступен.';

  const recipientActor = ({ chatId }: { chatId: string }) => {
    const owner = authorization.ownerUserId();
    return owner !== null && Number.isSafeInteger(owner) && owner > 0 && owner === authorization.configuredChatId()
      && String(owner) === chatId ? { ownerUserId: owner, chatId: owner } : undefined;
  };
  const { delivery, pipeline } = installTelegramClaimTransport({
    send: telegramSend(bot.api),
    isAvailable: () => storage !== undefined,
    now: () => new Date(clock()),
    authorizeRecipient(recipient) {
      const actor = recipientActor(recipient);
      return actor !== undefined && storage?.hasRecipientBinding(String(actor.ownerUserId), recipient.chatId) === true;
    },
    hydrateCard(card, recipient) {
      const actor = recipientActor(recipient);
      const details = actor && card.lease && storage?.hydrateDeliveryOffer(
        String(actor.ownerUserId), recipient.chatId, card.lease, card.offer.versionId, card.matches,
      );
      if (details === null) return null;
      if (!details) return undefined;
      const { actionId, source, deal, profileNames } = offerCardInput(details);
      return { actionId, source, deal, profileNames, matches: details.matches.map(({ match }) => match) };
    },
    confirmDeliverySubmission(cards, recipient) {
      const actor = recipientActor(recipient);
      if (!actor || !storage) return false;
      const captures = cards.flatMap(({ card, matches }) => card.lease
        ? [{ lease: card.lease, versionId: card.offer.versionId, refs: card.matches, matches }] : []);
      return captures.length === cards.length &&
        storage.confirmDeliverySubmission(String(actor.ownerUserId), recipient.chatId, captures);
    },
    keyboardForRecipient(recipient) {
      const actor = recipientActor(recipient);
      return ({ actionId }) => actor && actionId ? ux?.buildOfferActionCallbacks(actor, actionId) ?? {} : {};
    },
  }, options.pipeline ?? {}, (delivery, pipeline) => ({ delivery, pipeline }));

  return {
    delivery, pipeline,
    attach(instance: TravelStore): BotUx<C> {
      if (ux) throw new Error('Bot runtime attachment already used');
      const access: BotOwnerAccess = {
        ownerUserId: () => storage ? authorization.ownerUserId() : null,
        configuredChatId: () => storage ? authorization.configuredChatId() : null,
      };
      const host = new Composer<C>();
      host.use(ownerPrivateGate(access));
      const ports = createSQLiteBotPorts(instance, access, local, clock);
      if (options.reportDatabasePath) schedule = openReportSchedule(options.reportDatabasePath);
      if (options.reportDatabasePath && options.openAiCosts) costSchedule = openReportSchedule(options.reportDatabasePath, true);
      reports = registerReports(host, { access, store: instance, api: bot.api, clock, schedule, costSchedule, costs: options.openAiCosts,
        renderer: options.reportRenderer, ...resolveTravelPipelineOptions(pipeline),
        skipped: searchAi?.skipped,
        menu: async ctx => { await ux?.open(ctx); },
      });
      const registered = registerBotUx(host, ports, reports.open, options.monitoring && {
        monitoring, monitoringText: options.monitoringText, sourceCount: options.sourceCount, searchAi, costs, webApp: miniApp?.menu ? miniApp.url : undefined,
        sourceSearchResults: options.sourceSearchResults,
      });
      if (miniApp) app = startMiniApp(miniApp,{ports, token:bot.token, bound, monitoring, clock, costs, searchAi, sourceCount: options.sourceCount,
        sourceSearchResults: options.sourceSearchResults,
        report: ({ownerUserId},selection) => projectReport(instance,String(ownerUserId),selection,clock(),schedule?.readListingHistory),
      });
      host.command('travel', (ctx) => registered.open(ctx));
      const middleware = host.middleware();
      bot.use((ctx, next) => {
        if (!storage) return next();
        const { runInteractive } = options;
        return runInteractive ? runInteractive(async pass => { await middleware(ctx, pass); }, next) : middleware(ctx, next);
      });
      ux = registered;
      storage = instance;
      searchAi?.setActive(() => {
        const owner = access.ownerUserId();
        if (owner === null || !recipientActor({chatId:String(owner)}) || !instance.hasRecipientBinding(String(owner), String(owner))) return [];
        return instance.listProfiles(String(owner)).flatMap(({ profileId, data }) =>
          data.preferences?.enabled === false ? [] : [{
            owner: String(owner), id: profileId, destinations: destinationsOf(data.profile), terms: data.profile.intent?.keywords,
            origins: data.profile.hard.originIds ?? data.profile.hard.originAirports,
          }]);
      });
      return registered;
    },
    openHome: async (ctx: C) => { await ux?.open(ctx); },
    tickReports: async () => {
      const day = Math.floor((clock() + 3 * 3600000) / 86400000);
      if (storage && searchAi && day !== lastBudgetDay) {
        storage.resumeBudget();
        lastBudgetDay = day;
      }
      await reports?.tick();
      if (miniApp?.menu && app) {
        await app.ready;
        const owner = authorization.ownerUserId();
        if (owner !== null && owner !== menuOwner && recipientActor({chatId:String(owner)}) &&
          bound({ownerUserId:owner,chatId:owner})) {
          await bot.api.setChatMenuButton({chat_id:owner,menu_button:{type:'web_app',text:'Поездки',web_app:{url:miniApp.url}}});
          menuOwner = owner;
        }
      }
      await searchAi?.sync();
      if (storage) searchAi?.replayChanged(relevant => storage?.replayKeywordSkipped(relevant));
    },
    invalidateReports: () => reports?.invalidate(),
    detach(): void { storage = undefined; reports?.detach(); },
    closeReports(): void | Promise<void> {
      schedule?.close(); schedule = undefined; costSchedule?.close(); costSchedule = undefined;
      return app?.close();
    },
  };
}

/** Standalone composition. The caller owns startup, onboarding and shutdown. */
export function openBotRuntime<C extends Context>(bot: Bot<C>, options: BotRuntimeOptions) {
  const { travel } = options;
  const attachment = createBotRuntimeAttachment(bot, { ...options, clock: travel.clock });
  const runtime = openSQLiteTravelRuntime(options.path, { ...travel, delivery: attachment.delivery },
    attachment.pipeline, options.storage);
  try {
    return { ...runtime, ux: attachment.attach(runtime.storage), detach() { attachment.detach(); attachment.closeReports(); } };
  } catch (error) {
    attachment.detach();
    attachment.closeReports();
    runtime.storage.close();
    throw error;
  }
}
