import { dirname, join } from 'node:path';
import { Bot } from 'grammy';
import { envConfig, getStoredChatId, getTelegramOwnerUserId, initJsonConfig, loadRuntimeEnv,
  onConfigChange, watchConfigFile, type JsonConfig } from '../config';
import { createLogger } from '../logging/logger';
import { shouldReloadChannels } from '../telegram/channelsDiff';
import type { TravelHostOptions } from './host';
import { createTelegramTravelHost, type TelegramTravelHostFactory } from './hostTelegram';
import { createTravelProvider, type TravelProviderOptions, type TravelProviderParseModel,
  type TravelProviderParseRequest } from './provider';
import type { TelegramClient } from 'telegram';
import type { RevisionParser } from '../services/travelPorts';

type HostOptions = TravelHostOptions<TelegramClient>;
type Parse = RevisionParser['parse'];

export interface TravelBootstrapOptions {
  /** A2 supplies a side-effect-free parser and its matching geographies. */
  stage1: {
    version: RevisionParser['version'];
    parse(message: Parameters<Parse>[0], context: Parameters<Parse>[1] & {
      model?: TravelProviderParseModel;
      modelState: ReturnType<ReturnType<typeof createTravelProvider>['diagnostics']>['A'];
      modelPreviouslyAvailable: boolean;
    }):
      ReturnType<Parse>;
    /** Verify the allowlisted public revision, exact masked input and exact provider schema. */
    approveA(request: TravelProviderParseRequest): boolean;
  };
  openAiCosts?: HostOptions['openAiCosts'];
  searchAi?: HostOptions['searchAi'];
  miniApp?: HostOptions['miniApp'];
  primaryParser?: (fallback: RevisionParser, local: RevisionParser) => RevisionParser;
  matching: HostOptions['matching'];
  itinerary: HostOptions['itinerary'];
  verifyCanonicalIdentity?: HostOptions['parsing']['verifyCanonicalIdentity'];
  /** E2 can supply structured authorization, manual preview, FX and joined source scheduling. */
  createHostWithSources: TelegramTravelHostFactory;
  llmProbe?: boolean;
}

type Transport = Pick<TravelProviderOptions, 'acquireCatalog' | 'transport'> & {
  botClient?: NonNullable<ConstructorParameters<typeof Bot>[1]>['client'];
};

const logger = createLogger('travel-bootstrap');
const signals = ['SIGINT', 'SIGTERM'] as const;

function sourceConfig(config: JsonConfig) {
  return {
    owner: getTelegramOwnerUserId(),
    chat: getStoredChatId(),
    sessionPath: config.telegram.sessionPath,
    channels: [...new Set(config.telegram.channels)].sort(),
  };
}

/** Run one owner runtime per process. Call again with fresh components after joined shutdown. */
export async function runTravelRuntime(options: TravelBootstrapOptions, transport: Transport = {}): Promise<void> {
  loadRuntimeEnv();
  if (getTelegramOwnerUserId() === null) {
    throw new Error('TELEGRAM_OWNER_USER_ID must be a positive safe integer');
  }
  let previousSource = sourceConfig(initJsonConfig());

  const bot = new Bot(envConfig.botToken, { client: { ...transport.botClient, sensitiveLogs: false } });
  bot.catch(() => { logger.error('Travel bot handler failed'); });

  const databasePath = process.env.SQLITE_PATH ?? './data/tours.db';
  const provider = createTravelProvider({
    settings: process.env,
    apiKey: process.env.OPENROUTER_COHERE_API_KEY,
    dbPath: process.env.TRIP_COHERE_LEDGER_PATH ?? join(dirname(databasePath), 'cohere-ledger.db'),
    acquireCatalog: transport.acquireCatalog,
    transport: transport.transport,
    approveA: options.stage1.approveA,
  });

  let host: ReturnType<typeof createTelegramTravelHost> | undefined;
  let stopWatching: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let shutdown: Promise<void> | undefined;
  let interrupted = false;

  function stop() {
    if (shutdown) return shutdown;
    stopWatching?.();
    unsubscribe?.();
    shutdown = Promise.allSettled([host?.stop(), provider.close()]).then(([runtime, llm]) => {
      if (runtime.status === 'rejected' || runtime.value === 'cleanup-failed' || llm.status === 'rejected') {
        throw new Error('Travel runtime cleanup failed');
      }
    });
    return shutdown;
  }

  function onSignal() {
    interrupted = true;
    void stop().catch(() => {});
  }

  const errors: unknown[] = [];
  try {
    const fallback: RevisionParser = {
      version: options.stage1.version,
      parse: (message, { signal }) => {
        let modelPreviouslyAvailable = false;
        return provider.withStage1(({ model }) => {
          const result = options.stage1.parse(message, { signal, model,
            modelState: provider.diagnostics().A, modelPreviouslyAvailable });
          modelPreviouslyAvailable ||= model !== undefined;
          return result;
        });
      },
    };
    const local: RevisionParser = {
      version: options.stage1.version,
      parse: async (message, { signal }) => options.stage1.parse(message, {
        signal, modelState: 'opt-in-required', modelPreviouslyAvailable: false,
      }),
    };
    host = createTelegramTravelHost(bot, {
      databasePath, openAiCosts: options.openAiCosts, searchAi: options.searchAi, miniApp: options.miniApp,
      source: { initialLookbackIds: 100 },
      parsing: {
        parser: options.primaryParser?.(fallback, local) ?? fallback,
        verifyCanonicalIdentity: options.verifyCanonicalIdentity,
      },
      matching: options.matching,
      itinerary: options.itinerary,
      llm: provider.bot,
      operations: {
        required: ['db', 'queue', 'parser', 'notifications', 'source'],
        allowDisabled: ['source'],
        probes: {
          notifications: () => {
            const health = host?.health();
            if (!health?.ownerAvailable) return 'unavailable';
            if (health.polling === 'running') return 'ok';
            return health.polling === 'retrying' ? 'degraded' : 'unavailable';
          },
          llm: options.llmProbe ? provider.probe : undefined,
        },
      },
    }, options.createHostWithSources);
    const runningHost = host;
    unsubscribe = onConfigChange(config => {
      const next = sourceConfig(config);
      const previous = previousSource;
      previousSource = next;
      if (next.owner === previous.owner && next.chat === previous.chat && next.sessionPath === previous.sessionPath &&
        !shouldReloadChannels(previous.channels, next.channels)) return;
      void runningHost.reloadSources({ replaceSession: next.sessionPath !== previous.sessionPath })
        .catch(() => { logger.warn('Travel source reload failed'); });
    });
    stopWatching = watchConfigFile();
    for (const signal of signals) process.on(signal, onSignal);
    void provider.start().catch(() => { logger.warn('Travel provider startup failed'); });
    await host.start();
    if (!interrupted) await host.poll();
  } catch (error) {
    errors.push(error);
  }
  try {
    await stop();
  } catch (error) {
    errors.push(error);
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Travel runtime startup or polling and cleanup failed');
}
