import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Composer, GrammyError, type Bot, type Context } from 'grammy';
import type { SearchAi } from './searchAi';
import type { MiniAppConfig } from './miniApp';
import type { OpenAiCosts } from '../reports/openAiCosts';
import { BOT_COMMANDS, setupCommands } from '../bot/commands';
import type { JsonConfig } from '../config';
import { tezDiagnosticCode } from '../domain/profile';
import { ownerPrivateGate, type BotOwnerAccess } from '../bot/access';
import { resolveOperationsSocketPath } from '../ops/socketPath';
import type { TravelPipeline, TravelPipelineDependencies } from '../services/travelPipeline';
import type { TravelStore } from '../storage';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { telegramSource } from '../telegram/sourceMessage';
import type { TourFilters } from '../types/tour';
import { createBotRuntimeAttachment, type BotRuntimePorts } from './bot';
import { createTravelLifecycle, type TravelLifecycleOptions } from './lifecycle';
import { createMatchingRuntime, matchingRate, migrateLegacyFilters, updateLegacyProfile, type MatchingDependencies } from './matching';
import { tezFamilyScope } from './sourcesTez';
import { createMatchingItineraries, type ItineraryEvidence } from './matchingItineraries';

const interactiveTimeoutMs = 10_000;
const offsetConfirmationTimeoutMs = 1_000;
const pollWaitSeconds = 30;
const pollAttemptTimeoutMs = (pollWaitSeconds + 10) * 1_000;

type BotSignal = NonNullable<Parameters<Bot['api']['getUpdates']>[1]>;

async function withRequestDeadline<T>(ms: number, parent: BotSignal | undefined,
  request: (signal: BotSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ms);
  try {
    // grammY only uses the AbortSignal event API, typed with its Node polyfill.
    deadline.signal.throwIfAborted();
    const result = await request(deadline.signal as unknown as BotSignal);
    deadline.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}
const channelAlias = /^(?:-100[1-9]\d*|(?:@|https:\/\/(?:t\.me|telegram\.me)\/)?[a-z][a-z0-9_]{3,31}\/?|https:\/\/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)[a-z0-9_-]+\/?)$/i;

export interface TravelHostConfig {
  authorization: BotOwnerAccess;
  /** Persist the private chat using the configuration owner's current authorization. */
  bindPrivateChat(chatId: number): void;
  channels(): readonly string[];
  legacyFilters(): TourFilters;
  commands?: { read(): JsonConfig; updateChannels(channels: string[]): void };
}

export interface TravelHostOptions<Client extends TelegramSourceClient>
  extends Omit<TravelLifecycleOptions<Client>, 'dependencies' | 'channels' | 'startupChannels' | 'botAttachment'> {
  openAiCosts?: OpenAiCosts;
  searchAi?: SearchAi;
  miniApp?: MiniAppConfig;
  config: TravelHostConfig;
  parsing: Pick<TravelPipelineDependencies, 'parser' | 'authorizeStructured' | 'verifyCanonicalIdentity'>;
  matching: Omit<MatchingDependencies, 'clock'>;
  itinerary: Pick<ItineraryEvidence, 'airport' | 'verify'>;
  manual: Pick<BotRuntimePorts, 'previewManualImport' | 'previewAdmission' | 'importAdmission'>;
  sourceDiagnostics?: () => string;
  llm?: BotRuntimePorts['llm'];
  clock?: () => number;
}

export function createTravelHost<C extends Context, Client extends TelegramSourceClient>(
  bot: Bot<C>, options: TravelHostOptions<Client>,
) {
  const { config, clock = Date.now, matching, manual, llm, parsing } = options;
  if (!options.databasePath || options.databasePath !== options.databasePath.trim() ||
    options.databasePath.includes('\0') || options.databasePath === ':memory:') {
    throw new Error('Travel host requires a persistent SQLite path');
  }
  const databasePath = resolve(options.databasePath);
  const configuredOwner = config.authorization.ownerUserId();
  if (typeof configuredOwner !== 'number' || !Number.isSafeInteger(configuredOwner) || configuredOwner <= 0) {
    throw new Error('TELEGRAM_OWNER_USER_ID must be a positive safe integer');
  }
  const owner = configuredOwner;
  let storage: TravelStore | undefined;
  let boundOwner: number | undefined;
  let stopping = false;
  const authorization: BotOwnerAccess = {
    ownerUserId: () => !stopping && owner === config.authorization.ownerUserId() ? owner : null,
    configuredChatId: () => config.authorization.configuredChatId(),
  };
  const ownerAvailable = () => {
    const chat = authorization.configuredChatId();
    return authorization.ownerUserId() !== null && (chat === null || chat === owner);
  };
  const privateOwner = () => {
    const current = authorization.ownerUserId();
    return current !== null && current === authorization.configuredChatId() ? current : null;
  };
  const ownerStorage = () => {
    lifecycle.application();
    const current = privateOwner();
    if (!storage || current === null || current !== boundOwner) throw new Error('Travel owner unavailable');
    return { db: storage, ownerId: String(current) };
  };

  const itineraries = (db: TravelStore) => createMatchingItineraries(db, {
    ...options.itinerary, geo: matching.geo, rateFor: matching.rateFor,
    historyEvidence: matching.historyEvidence, matchDatabasePath: databasePath,
    familyReviewCurrent: matching.familyReviewCurrent, clock,
  });

  function desiredChannels() {
    const channels = config.channels();
    if (channels.some(alias => !channelAlias.test(alias) || alias !== alias.trim())) {
      throw new Error('Invalid Telegram channel configuration');
    }
    const current = privateOwner();
    if (current === null || !storage) return [];
    const catalog = storage.ownerSourceSnapshot(String(current)).sources;
    const telegramLocators = catalog.filter(({ enabled, locator }) => enabled && channelAlias.test(locator))
      .map(({ locator }) => locator);
    return [...channels, ...telegramLocators];
  }

  function initializeOwner() {
    const current = privateOwner();
    if (current === null || !storage || current === boundOwner) return;
    migrateLegacyFilters(storage, String(current), config.legacyFilters());
    storage.bindRecipient(String(current), String(current));
    boundOwner = current;
  }

  async function reloadSources({ replaceSession = false } = {}) {
    // Startup reads the latest catalog after the async socket setup.
    if (lifecycle.health().state === 'starting') return;
    lifecycle.application();
    // Revoke intake immediately even if the same edit invalidated the channel list.
    const ownerRevoked = privateOwner() === null;
    if (ownerRevoked || replaceSession) attachment.invalidateReports();
    const suspended = ownerRevoked || replaceSession ? lifecycle.suspendSource() : undefined;
    let channels: string[];
    try {
      channels = desiredChannels();
      if (suspended) {
        await suspended;
        if (ownerRevoked || privateOwner() === null) return;
        channels = desiredChannels();
      }
    } catch (error) {
      lifecycle.rejectChannels();
      await suspended;
      throw error;
    }
    initializeOwner();
    await lifecycle.configureChannels(channels, { fenceRemoved: true });
    if (privateOwner() !== null && lifecycle.health().source.desired) await lifecycle.refreshSession();
  }

  function activateSession(client: Client, activate: (authorized: Client) => Promise<void>) {
    return options.session.activate(client, async authorized => {
      if (privateOwner() === null) throw new Error('Travel owner unavailable');
      await activate(authorized);
    });
  }

  const pollAbort = new AbortController();
  const interactive = new AsyncLocalStorage<boolean>();
  function runInteractive(handle: (pass: () => Promise<void>) => Promise<void>, next: () => Promise<void>) {
    return interactive.run(true, () => handle(() => interactive.exit(next)));
  }

  const attachment = createBotRuntimeAttachment(bot, {
    authorization, clock, pipeline: options.pipeline, runInteractive, reportDatabasePath: databasePath, openAiCosts: options.openAiCosts,
    searchAi: options.searchAi, miniApp: options.miniApp, monitoring: (): boolean => lifecycle.health().source.monitoring,
    sourceCount: (): number => new Set(desiredChannels().map(alias => alias.toLowerCase().replace(/^@/, ''))).size,
    monitoringText: (): string => {
      const source = lifecycle.health().source;
      return source.monitoring ? '✅ Мониторинг запущен.' : source.attached ? 'Telegram подключён.'
        : 'Мониторинг пока не запущен. Подключите Telegram локально командой npm run login.';
    },
    local: {
      ...manual, llm,
      async diagnostics(): Promise<string> {
        const result = await lifecycle.operations.readiness();
        const readiness = result.ready ? 'Система готова.' : 'Система ещё не готова.';
        const sources = options.sourceDiagnostics?.();
        return sources ? readiness + '\n' + sources : readiness;
      },
      reloadSources: async () => { await reloadSources(); },
    },
  });

  const lifecycle = createTravelLifecycle({
    ...options, databasePath,
    storage: {
      ...options.storage,
      authorizeBudgetRefresh(ownerId) {
        const current = privateOwner();
        return current !== null && String(current) === ownerId;
      },
      rubBudgetRate: matching.rateFor && ((currency, asOf) => matchingRate(matching.rateFor, currency, 'RUB', asOf)),
    },
    startupChannels() {
      const channels = desiredChannels();
      initializeOwner();
      return channels;
    },
    session: {
      ...options.session,
      acquire: () => privateOwner() === null ? Promise.resolve(null) : options.session.acquire(),
      activate: activateSession,
    },
    operations: { ...options.operations, socketPath: resolveOperationsSocketPath(options.operations?.socketPath) },
    pipeline: attachment.pipeline,
    dependencies: {
      ...parsing, ...createMatchingRuntime({ ...matching, clock }), clock, delivery: attachment.delivery,
      verifyTransportPermalink({ revision: { post }, links }, url) {
        return post.source === telegramSource && /^-100[1-9]\d*$/.test(post.peerId) && /^[1-9]\d*$/.test(post.messageId)
          && url === `https://t.me/c/${post.peerId.slice(4)}/${post.messageId}` && links.includes(url);
      },
    },
    botAttachment: {
      tick: attachment.tickReports,
      close: attachment.closeReports,
      attach(db) {
        storage = db;
        attachment.attach(db);
      },
      detach() {
        attachment.detach();
        storage = undefined;
      },
    },
  });

  const commands = new Composer<C>();
  commands.use(ownerPrivateGate(authorization));
  commands.command('start', async ctx => {
    lifecycle.application();
    const chatId = ctx.chat.id;
    if (authorization.configuredChatId() === null) config.bindPrivateChat(chatId);
    if (privateOwner() !== chatId) return;
    await reloadSources();
    if (privateOwner() !== chatId) return;
    await lifecycle.refreshSession();
    if (privateOwner() === chatId && !stopping) {
      await attachment.openHome(ctx);
    }
  });
  commands.command('reload', async ctx => {
    let message: string;
    try {
      await reloadSources();
      const source = lifecycle.health().source;
      message = source.monitoring ? '✅ Подписки перезагружены.'
        : source.desired ? 'Мониторинг пока недоступен.' : 'Нет каналов для мониторинга.';
    } catch {
      message = '❌ Не удалось обновить подписки.';
    }
    if (privateOwner() === ctx.chat.id) await ctx.reply(message);
  });
  commands.command('resetfilters', async ctx => {
    const { db, ownerId } = ownerStorage();
    const legacy = db.getProfile(ownerId, 'legacy');
    if (legacy?.data.kind === 'legacy' && !db.deleteProfile(ownerId, legacy.profileId, legacy.revision)) {
      throw new Error('Legacy profile changed');
    }
    await ctx.reply('✅ Старые фильтры сброшены.');
  });
  if (config.commands) {
    const settings = config.commands;
    function readCommandConfig() {
      const { db, ownerId } = ownerStorage();
      const legacy = db.getProfile(ownerId, 'legacy');
      return { ...settings.read(), filters: legacy?.data.kind === 'legacy'
        ? legacy.data.filters : { departureCities: [], arrivalCities: [] } };
    }
    setupCommands(commands, () => {
      const source = lifecycle.health().source;
      return { authorized: source.attached, watching: source.monitoring };
    }, readCommandConfig, update => {
      const previous = readCommandConfig();
      const next = structuredClone(previous);
      update(next);
      if (JSON.stringify(previous.filters) !== JSON.stringify(next.filters)) {
        const { db, ownerId } = ownerStorage();
        if (!db.saveLegacyFilters(ownerId, next.filters)) throw new Error('Legacy profile was converted');
      }
      if (JSON.stringify(previous.telegram.channels) !== JSON.stringify(next.telegram.channels)) {
        if (next.telegram.channels.some(alias => !channelAlias.test(alias))) throw new Error('Invalid Telegram channel');
        settings.updateChannels(next.telegram.channels);
      }
    });
  }
  // Fence the host commands when its storage detaches.
  const handleCommand = commands.middleware();
  bot.use((ctx, next) => storage && !stopping ? runInteractive(async pass => { await handleCommand(ctx, pass); }, next) : next());

  let polling: Promise<void> | undefined;
  let pollingState: 'idle' | 'initializing' | 'running' | 'retrying' | 'failed' | 'stopped' = 'idle';
  const offsetConfirmation = new AsyncLocalStorage<{ pending: boolean }>();
  let shutdown: Promise<'stopped' | 'cleanup-failed'> | undefined;

  // Keep retry waits inside the cancellable getUpdates call. grammY's own
  // long-poll backoff does not use its controller. Offset confirmation has no signal.
  bot.api.config.use(async (previous, method, payload, signal) => {
    if (!signal && interactive.getStore() && (method === 'sendMessage' || method === 'answerCallbackQuery')) {
      return withRequestDeadline(interactiveTimeoutMs, pollAbort.signal as unknown as BotSignal,
        deadline => previous(method, payload, deadline));
    }
    if (method !== 'getUpdates') return previous(method, payload, signal);
    const confirmation = offsetConfirmation.getStore();
    if (confirmation?.pending && !signal && (payload as { limit?: number }).limit === 1) {
      confirmation.pending = false;
      return withRequestDeadline(offsetConfirmationTimeoutMs, undefined, deadline => previous(method, payload, deadline));
    }
    if (!signal || stopping || !polling) return previous(method, payload, signal);
    for (;;) {
      pollAbort.signal.throwIfAborted();
      let retryAfter = 3;
      try {
        const response = await withRequestDeadline(pollAttemptTimeoutMs, signal,
          deadline => previous(method, payload, deadline));
        if (response.ok) {
          if (!stopping) pollingState = 'running';
          return response;
        }
        if (response.error_code === 401 || response.error_code === 409) return response;
        if (response.error_code === 429) retryAfter = response.parameters?.retry_after ?? retryAfter;
      } catch (error) {
        if (error instanceof GrammyError) {
          if (error.error_code === 401 || error.error_code === 409) throw error;
          if (error.error_code === 429) retryAfter = error.parameters.retry_after ?? retryAfter;
        }
      }
      if (!stopping) pollingState = 'retrying';
      await delay(Math.min(0x7fffffff, retryAfter * 1_000), undefined, { signal: pollAbort.signal });
    }
  });

  async function runPolling() {
    pollingState = 'initializing';
    try {
      // grammY installs its internal polling controller after starting getMe.
      await bot.init(pollAbort.signal as unknown as Parameters<Bot<C>['init']>[0]);
      if (config.commands && !stopping) {
        await withRequestDeadline(1_000, pollAbort.signal as unknown as BotSignal, signal =>
          bot.api.setMyCommands([...BOT_COMMANDS],
            {}, signal)).catch(() => {});
      }
      if (stopping) return;
      await bot.start({
        allowed_updates: ['message', 'callback_query'], drop_pending_updates: true, timeout: pollWaitSeconds,
      });
      if (!stopping) throw new Error('Travel bot polling exited');
    } catch (error) {
      if (!stopping) {
        pollingState = 'failed';
        throw error;
      }
    } finally {
      if (pollingState !== 'failed') pollingState = 'stopped';
    }
  }

  function stop() {
    if (shutdown) return shutdown;
    stopping = true;
    pollAbort.abort();
    const runtime = lifecycle.stop();
    const confirmation = { pending: true };
    const confirming = polling && bot.isRunning()
      ? offsetConfirmation.run(confirmation, () => bot.stop()).finally(() => { confirmation.pending = false; })
      : undefined;
    const botDone = polling && Promise.allSettled([polling, confirming]);
    shutdown = (async () => {
      const result = await runtime;
      const [closed, botResults] = await Promise.all([
        result === 'cleanup-in-progress' ? lifecycle.closed() : result, botDone,
      ]);
      return botResults?.some(item => item.status === 'rejected') ? 'cleanup-failed' : closed;
    })();
    return shutdown;
  }

  return {
    start: lifecycle.start,
    poll() {
      lifecycle.application();
      if (stopping) throw new Error('Travel host is stopping');
      if (!polling) {
        polling = runPolling();
        // Fatal polling ends this host. Recreate the host to restart polling.
        void polling.catch(() => { void stop(); });
      }
      return polling;
    },
    stop,
    reloadSources,
    lookupTelegram(target: Parameters<typeof lifecycle.lookupTelegram>[0]) {
      if (privateOwner() === null) return undefined;
      const lease = lifecycle.lookupTelegram(target);
      return lease && { ...lease, authorized: () => privateOwner() !== null && lease.authorized() };
    },
    operations: lifecycle.operations,
    health: () => ({ ...lifecycle.health(), polling: pollingState, ownerAvailable: ownerAvailable() }),
    ingest: {
      acceptMessage: (...args: Parameters<ReturnType<typeof lifecycle.application>['acceptMessage']>) =>
        lifecycle.application().acceptMessage(...args),
      acceptStructured: (...args: Parameters<ReturnType<typeof lifecycle.application>['acceptStructured']>) =>
        lifecycle.application().acceptStructured(...args),
      resumeBudget: () => lifecycle.application().resumeBudget(),
    },
    owner: {
      listProfiles() {
        const { db, ownerId } = ownerStorage();
        return db.listProfiles(ownerId);
      },
      tezFamilyQuotes(queryScopes: (profile: import('../domain').SearchProfile) => readonly string[]) {
        const { db, ownerId } = ownerStorage();
        const scopes = new Map(db.listProfiles(ownerId).flatMap(({ profileId, revision, data }) =>
          data.kind === 'native' && data.preferences?.enabled !== false && data.profile.tezFamilyConsent === true
            ? [[tezFamilyScope(ownerId, profileId, revision), {
              label: tezDiagnosticCode(profileId), queries: queryScopes(data.profile),
            }] as const] : []));
        const keys = [...scopes].flatMap(([scope, { queries }]) => queries.map(query => ({ scope, query })));
        return db.listTezFamilyQuotes(keys).map(({ scope, ...quote }) => ({
          profile: scopes.get(scope)!.label, ...quote,
        }));
      },
      refreshRubBudgets(rates: Parameters<TravelStore['refreshRubBudgets']>[1]) {
        const { db, ownerId } = ownerStorage();
        return db.refreshRubBudgets(ownerId, rates);
      },
      listOffers(query: Parameters<TravelStore['listOwnerOffers']>[1]) {
        const { db, ownerId } = ownerStorage();
        return db.listOwnerOffers(ownerId, query);
      },
      changeProfile(change: Parameters<TravelPipeline['changeProfile']>[1]) {
        const { ownerId } = ownerStorage();
        return lifecycle.application().changeProfile(ownerId, change);
      },
      replaceLegacyProfile(profile: Parameters<typeof updateLegacyProfile>[2], expectedRevision: number) {
        const { ownerId } = ownerStorage();
        const { queries, changeProfile } = lifecycle.application();
        return updateLegacyProfile({ listProfiles: queries.listProfiles, changeProfile }, ownerId, profile, expectedRevision, clock());
      },
      rankItineraries(...args: Parameters<ReturnType<typeof itineraries>['rank']> extends
        [string, ...infer Input] ? Input : never) {
        const { db, ownerId } = ownerStorage();
        return itineraries(db).rank(ownerId, ...args);
      },
      compareItineraries(...args: Parameters<ReturnType<typeof itineraries>['compare']> extends
        [string, ...infer Input] ? Input : never) {
        const { db, ownerId } = ownerStorage();
        return itineraries(db).compare(ownerId, ...args);
      },
    },
  };
}
