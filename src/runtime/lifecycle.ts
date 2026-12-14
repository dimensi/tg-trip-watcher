import type {
  activateAutoConnectedSession, releaseAutoConnectedSession, settleSessionConnection, shutdownSessionConnection, tryAutoConnect,
} from '../bot/onboarding';
import { components, createOperations, publishOperations, type Component, type Outcome, type Probe, type Status } from '../ops/health';
import { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import { resolveTravelPipelineOptions, type TravelPipeline } from '../services/travelPipeline';
import type { TravelMetricLabel } from '../services/travelPorts';
import type { TelegramSourceClient, TelegramSourceMetric } from '../telegram/sourceAdapter';
import { TelegramSourceRunner, type TelegramRunnerOptions } from '../telegram/sourceRunner';

type SQLiteRuntime = ReturnType<typeof openSQLiteTravelRuntime>;
type RuntimeArgs = Parameters<typeof openSQLiteTravelRuntime>;
type State = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

/** Bind G's key and authorization at the integration boundary. */
export interface TravelSession<Client extends TelegramSourceClient> {
  acquire(): Promise<Client | null>;
  activate(client: Client, authorized: (client: Client) => Promise<void>): Promise<void>;
  release(client: Client): Promise<void>;
  shutdown(): Promise<void>;
  settled(): Promise<boolean>;
}

export interface TravelLifecycleOptions<Client extends TelegramSourceClient> {
  databasePath: RuntimeArgs[0];
  dependencies: RuntimeArgs[1];
  pipeline?: RuntimeArgs[2];
  storage?: Omit<NonNullable<RuntimeArgs[3]>, 'busyTimeoutMs'>;
  /** Attach after SQLite opens. Detach synchronously before draining or closing it, including on startup failure. */
  botAttachment?: { attach(storage: SQLiteRuntime['storage']): void; detach(): void;
    tick?(): Promise<void>; close?(): void | Promise<void> };
  session: TravelSession<Client>;
  channels?: readonly string[];
  /** Read the latest catalog after asynchronous startup, before acquiring a session. */
  startupChannels?: () => readonly string[];
  source: Omit<TelegramRunnerOptions, 'onMetric' | 'trackConnectionState'>;
  tickIntervalMs?: number;
  stopTimeoutMs?: number;
  sourceDrainGraceMs?: number;
  queueMaxAgeMs?: number;
  operations?: {
    socketPath?: string;
    required?: readonly Component[];
    allowDisabled?: readonly Component[];
    /** Local status callbacks. Readiness requests may invoke these repeatedly. */
    probes?: Partial<Record<Component, Probe>>;
    probeTimeoutMs?: number;
  };
}

export type TravelStopResult = 'stopped' | 'cleanup-in-progress' | 'cleanup-failed';

type ApplicationPipeline = Pick<TravelPipeline,
  'acceptMessage' | 'acceptStructured' | 'resumeBudget' | 'changeProfile' | 'bindRecipient' | 'queries'>;

type Attachment<Client> = {
  client: Client;
  runner: TelegramSourceRunner;
  previousThreshold: number;
  appliedChannels?: readonly string[];
  reloadFailed: boolean;
  cancelActivation: AbortController;
  drain?: Promise<void>;
  disposal?: Promise<void>;
};

const workOutcomes = {
  'parse-success': 'success', 'parse-empty': 'success', 'parse-partial': 'success',
  evaluated: 'success', current: 'success', superseded: 'skipped', stale: 'skipped', budget: 'skipped',
  reconcile: 'retry', quota: 'retry', timeout: 'retry', provider: 'retry', 'parser-degraded': 'retry',
  'worker-error': 'failure', 'store-error': 'failure', 'invalid-output': 'failure', 'terminal-failure': 'failure',
  receipt: 'success', retry: 'retry', terminal: 'failure',
} satisfies Record<TravelMetricLabel, Outcome>;

const sourceOutcomes = {
  reload: 'success', 'reload-failure': 'failure', 'live-overflow': 'failure', 'live-admit-failure': 'failure',
  quarantine: 'failure', 'difference-gap': 'failure', 'reconcile-requested': 'retry', retry: 'retry',
  'flood-wait': 'retry', 'checkpoint-busy': 'retry',
} satisfies Record<TelegramSourceMetric, Outcome>;

function duration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0x7fffffff) throw new Error('Invalid lifecycle duration');
  return value;
}

function channelList(channels: readonly string[]): string[] {
  if (channels.some(alias => typeof alias !== 'string' || !alias.trim() || alias.trim() !== alias)) {
    throw new Error('Invalid Telegram channel configuration');
  }
  return [...new Set(channels)];
}

async function within<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<F>(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Final index wiring: inject the existing C parser/intelligence, F delivery and local G probes.
 * Bind G's tryAutoConnect, activateAutoConnectedSession, releaseAutoConnectedSession and
 * shutdownSessionConnection to session, and bind settleSessionConnection to session.settled.
 * Await start(), pass onAuthorized to setupOnboarding,
 * and call configureChannels from the config reload handler. Use application() from authenticated F
 * handlers. Use health().source.monitoring for user-facing monitoring status after authorization.
 * On shutdown, stop accepting external application calls and await stop(). Join with closed()
 * if cleanup is still running. G owns the local session file and authorization.
 */
export function createTravelLifecycle<Client extends TelegramSourceClient>(options: TravelLifecycleOptions<Client>) {
  const tickMs = duration(options.tickIntervalMs ?? 250);
  const stopMs = duration(options.stopTimeoutMs ?? resolveTravelPipelineOptions(options.pipeline).stopTimeoutMs);
  const sourceGraceMs = duration(options.sourceDrainGraceMs ?? Math.min(250, stopMs));
  const queueMaxAgeMs = duration(options.queueMaxAgeMs ?? 300_000);
  const deps = options.dependencies;
  const session = options.session;
  let channels = channelList(options.channels ?? []);
  let state: State = 'idle';
  let runtime: SQLiteRuntime | undefined;
  let startup: Promise<void> | undefined;
  let boot: { epoch: number; done: Promise<void> } | undefined;
  let sourceEpoch = 0;
  let channelConfigRejected = false;
  let pendingChannels: { epoch: number; aliases: readonly string[]; fenceRemoved: boolean; done: Promise<void> } | undefined;
  let shutdown: Promise<'stopped' | 'cleanup-failed'> | undefined;
  let closeOperations: (() => Promise<void>) | undefined;
  let attachment: Attachment<Client> | undefined;
  let transition = Promise.resolve();
  let tick: Promise<void> | undefined;
  let reportTick: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickFailed = false;
  let cleanupFailed = false;
  let detachBot: (() => void) | undefined;
  const releases = new WeakMap<Client, Promise<void>>();
  const providers = new Set<Promise<unknown>>();

  function pipelineHealth() {
    if (state !== 'running') return undefined;
    try {
      return runtime!.pipeline.health();
    } catch {
      return undefined;
    }
  }

  function sourceHealth() {
    const source = attachment?.drain ? undefined : attachment?.runner.readiness();
    return {
      authorization: state !== 'running' ? 'unavailable' as const
        : attachment && !attachment.drain ? 'authorized' as const : 'waiting' as const,
      attached: Boolean(attachment),
      monitoring: source?.monitoring ?? false,
      desired: channels.length > 0,
      applied: attachment?.appliedChannels === channels && !attachment.drain,
      connected: source?.connected ?? false,
      checkpointed: source?.settled ?? false,
      reloadFailed: attachment?.reloadFailed ?? false,
      coverageGap: source?.coverageGap ?? false,
      degraded: Boolean(source?.degraded || source?.retrying),
    };
  }

  function localStatus(component: Component): Status {
    if (state !== 'running') return 'unavailable';
    if (component === 'llm') return options.operations?.probes?.llm ? 'ok' : 'disabled';
    if (component === 'source') {
      const source = sourceHealth();
      if (channelConfigRejected || source.reloadFailed) return 'degraded';
      if (source.attached && !source.applied) return 'unavailable';
      if (source.monitoring) {
        if (!source.connected) return 'unavailable';
        if (source.degraded) return 'degraded';
        return source.checkpointed ? 'ok' : 'unknown';
      }
      return source.desired ? 'unavailable' : 'disabled';
    }
    const health = pipelineHealth();
    if (!health) return 'unavailable';
    const { queue } = health;
    if (component === 'db') return 'ok';
    if (component === 'queue') {
      return tickFailed || (queue.oldestPendingAgeMs ?? 0) >= queueMaxAgeMs ||
        queue.projectionFailed || queue.evaluationErrors || queue.reconciliation ? 'degraded' : 'ok';
    }
    if (component === 'parser') {
      // Settled per-publication quality stays in pipeline diagnostics. Readiness
      // reflects work that cannot currently proceed.
      return queue.parseRetrying || queue.budgetParked || health.detachedCalls.parse ? 'degraded' : 'ok';
    }
    return queue.deliveryDead || queue.deliveryUnbound || queue.unknownAcceptance || health.detachedCalls.delivery
      ? 'degraded' : 'ok';
  }

  const probes: Partial<Record<Component, Probe>> = {};
  let lastSourceProbe: { runner: TelegramSourceRunner; epoch: number } | undefined;
  for (const component of components) {
    const probe = options.operations?.probes?.[component];
    if (!probe) continue;
    probes[component] = async signal => {
      if (localStatus(component) !== 'ok') return 'unknown';
      const runner = component === 'source' ? attachment?.runner : undefined;
      const epoch = runner?.readiness().epoch;
      const observed = await probe(signal);
      if (!signal.aborted && runner && epoch !== undefined) lastSourceProbe = { runner, epoch };
      return observed;
    };
  }
  const ops = createOperations(probes, options.operations?.required ??
    components.filter(component => component !== 'llm' || !!options.operations?.probes?.llm),
  duration(options.operations?.probeTimeoutMs ?? 500), (component, observed) => {
    const local = localStatus(component);
    if (local !== 'ok' || !probes[component]) return local;
    if (component === 'source' && observed === 'ok') {
      const runner = attachment?.runner;
      if (!lastSourceProbe || lastSourceProbe.runner !== runner || lastSourceProbe.epoch !== runner?.readiness().epoch) {
        return 'unknown';
      }
    }
    return observed;
  }, options.operations?.allowDisabled);

  function failure(component: Component): void {
    cleanupFailed = true;
    ops.record(component, 'failure');
  }

  function track<T>(call: () => Promise<T>): Promise<T> {
    const work = Promise.resolve().then(call);
    providers.add(work);
    const done = () => { providers.delete(work); };
    void work.then(done, done);
    return work;
  }

  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = transition.then(action);
    transition = result.then(() => {}, () => {});
    return result;
  }

  function release(client: Client): Promise<void> {
    const existing = releases.get(client);
    if (existing) return existing;
    // Invoke G synchronously so it fences this slot before its callback rejects.
    let work: Promise<void>;
    try {
      work = session.release(client);
    } catch {
      failure('source');
      work = Promise.resolve();
    }
    const settled = work.catch(() => failure('source'));
    releases.set(client, settled);
    return settled;
  }

  async function reload(current: Attachment<Client>, aliases: readonly string[]): Promise<void> {
    try {
      await current.runner.reload(aliases);
      if (current.drain) throw new Error('Telegram session unavailable');
      current.appliedChannels = aliases;
      current.reloadFailed = false;
    } catch {
      current.reloadFailed = true;
      throw new Error('Telegram source configuration failed');
    }
  }

  function dispose(current: Attachment<Client>): Promise<void> {
    if (current.disposal) return current.disposal;
    const drainFailed = () => {
      failure('source');
      // A failed unsubscribe leaves no proof the generation can no longer touch SQLite.
      return new Promise<void>(() => {});
    };
    // Runner stop synchronously fences new Telegram intake and aborts alias resolution.
    try {
      current.drain = current.runner.stop().catch(drainFailed);
    } catch {
      current.drain = drainFailed();
    }
    current.disposal = (async () => {
      const restored = current.drain!.then(() => {
        if (current.runner.checkpointSettlementFailed()) failure('source');
        try {
          current.client.floodSleepThreshold = current.previousThreshold;
        } catch {
          failure('source');
        }
      });
      await within(restored, sourceGraceMs, undefined);
      // Release may wait for G's activation callback. Exit that callback even if
      // the runner is stuck in GramJS, then still join the original runner work.
      const released = release(current.client);
      current.cancelActivation.abort();
      await Promise.all([restored, released]);
      if (attachment === current) attachment = undefined;
    })();
    return current.disposal;
  }

  // This callback must run inside G activate, including when setupOnboarding owns the call.
  function onAuthorized(client: Client): Promise<void> {
    // Reserve before queuing: stop can always see and interrupt an attaching client.
    if (state !== 'running' || releases.has(client) || (attachment && attachment.client !== client)) {
      if (attachment?.client !== client) void release(client);
      return Promise.reject(new Error('Telegram session unavailable'));
    }
    if (!attachment) {
      try {
        const runner = new TelegramSourceRunner(client, runtime!.sourceSink, {
          ...options.source,
          trackConnectionState: true,
          onMetric: metric => ops.record('source', sourceOutcomes[metric]),
        });
        const previousThreshold = client.floodSleepThreshold;
        client.floodSleepThreshold = 0;
        const current: Attachment<Client> = { client, runner, previousThreshold,
          reloadFailed: false, cancelActivation: new AbortController() };
        attachment = current;
      } catch {
        ops.record('source', 'failure');
        void release(client);
        return Promise.reject(new Error('Telegram source initialization failed'));
      }
    }
    const current = attachment;
    const configuring = serialize(async () => {
      if (state !== 'running' || current.drain) throw new Error('Telegram session unavailable');
      if (channelConfigRejected || current.appliedChannels === channels) return;
      try {
        await reload(current, channels);
      } catch (error) {
        // G release awaits this callback. Disposal runs independently.
        void dispose(current);
        throw error;
      }
      if (current.drain) throw new Error('Telegram session unavailable');
    });
    const signal = current.cancelActivation.signal;
    return new Promise<void>((resolve, reject) => {
      const cancel = () => reject(new Error('Telegram session unavailable'));
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
      void configuring.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  async function configureChannels(aliases: readonly string[], { fenceRemoved = false } = {}): Promise<void> {
    const unique = channelList(aliases);
    const same = (other: readonly string[]) => other.length === unique.length && unique.every(alias => other.includes(alias));
    if (state === 'stopping' || state === 'stopped') throw new Error('Travel runtime is stopping');
    const epoch = sourceEpoch;
    const pending = pendingChannels;
    if (pending?.epoch === epoch && pending.fenceRemoved === fenceRemoved && same(pending.aliases)) return pending.done;
    const requested = same(channels) ? channels : unique;
    const current = attachment;
    // Host catalog removals must take effect before an obsolete alias RPC returns.
    const fenced = fenceRemoved && current && !current.drain && channels.some(alias => !requested.includes(alias))
      ? current.runner.fenceRemovedAliases(requested) : undefined;
    void fenced?.catch(() => {});
    if (fenceRemoved) channels = requested;
    const done = serialize(async () => {
      if (fenced) await fenced;
      if (state === 'stopping' || state === 'stopped') throw new Error('Travel runtime is stopping');
      if (epoch !== sourceEpoch || (fenceRemoved && channels !== requested)) {
        throw new Error('Telegram source configuration superseded');
      }
      channels = requested;
      if (attachment && !attachment.drain) await reload(attachment, requested);
      if (epoch !== sourceEpoch || (fenceRemoved && channels !== requested)) {
        throw new Error('Telegram source configuration superseded');
      }
      channelConfigRejected = false;
    }).finally(() => {
      if (pendingChannels?.done === done) pendingChannels = undefined;
    });
    pendingChannels = { epoch, aliases: requested, fenceRemoved, done };
    return done;
  }

  /** Fence the current owned client before G can authorize a replacement. */
  function detachSession(client: Client): Promise<void> {
    return attachment?.client === client ? dispose(attachment) : Promise.resolve();
  }

  /** Reject the edit and fence pending application without adopting any of its aliases. */
  function rejectChannels() {
    channelConfigRejected = true;
    sourceEpoch++;
    if (attachment && !attachment.drain) {
      void attachment.runner.fenceRemovedAliases(channels).catch(() => failure('source'));
    }
  }

  /** Revoke the current intake generation before any queued source transition can resume. */
  function suspendSource() {
    sourceEpoch++;
    channelConfigRejected = false;
    channels = [];
    return attachment ? dispose(attachment) : Promise.resolve();
  }

  async function acquire(epoch: number): Promise<void> {
    let client: Client | null = null;
    try {
      client = await session.acquire();
      if (!client) return;
      if (state !== 'running' || epoch !== sourceEpoch) {
        await release(client);
        return;
      }
      await session.activate(client, authorized => {
        if (epoch !== sourceEpoch) throw new Error('Telegram source configuration superseded');
        return onAuthorized(authorized);
      });
    } catch {
      if (state === 'running') ops.record('source', 'failure');
      if (client && attachment?.client !== client) await release(client);
    }
  }

  async function refreshSession(): Promise<void> {
    while (state === 'running' && !channelConfigRejected) {
      if (attachment?.disposal) {
        await attachment.disposal;
        continue;
      }
      const pending = boot;
      if (pending) {
        await pending.done;
        if (pending.epoch !== sourceEpoch || attachment?.disposal) continue;
        return;
      }
      if (attachment) return;
      const epoch = sourceEpoch;
      const done = acquire(epoch).finally(() => { boot = undefined; });
      boot = { epoch, done };
      return done;
    }
  }

  function schedule(): void {
    if (state !== 'running') return;
    timer = setTimeout(() => {
      timer = undefined;
      if (state === 'running') tick = runTick();
    }, tickMs);
  }

  async function runTick(): Promise<void> {
    const pipeline = runtime!.pipeline;
    try {
      await pipeline.tick();
      tickFailed = false;
      if (!reportTick && state === 'running' && options.botAttachment?.tick) {
        reportTick = options.botAttachment.tick().catch(() => ops.record('notifications', 'failure'))
          .finally(() => { reportTick = undefined; });
      }
    } catch {
      ops.record('queue', 'failure');
      tickFailed = true;
      // A failed claim can follow successful launches earlier in the same tick.
      while (state === 'running' && !await pipeline.drain(stopMs)) { /* join before claiming again */ }
    } finally {
      tick = undefined;
      schedule();
    }
  }

  function start(): Promise<void> {
    if (state === 'stopping' || state === 'stopped') return Promise.reject(new Error('Travel runtime is stopping'));
    if (startup) return startup;
    state = 'starting';
    startup = Promise.resolve().then(async () => {
      if (state !== 'starting') return;
      try {
        runtime = openSQLiteTravelRuntime(options.databasePath, {
          ...deps,
          parser: { version: deps.parser.version, parse: (message, context) => track(() => deps.parser.parse(message, context)) },
          delivery: { send: input => track(() => deps.delivery.send(input)) },
          metrics: {
            count(metric, label) {
              ops.record(metric === 'delivery' ? 'notifications' : 'queue', workOutcomes[label]);
              deps.metrics?.count(metric, label);
            },
            duration: (metric, elapsed) => deps.metrics?.duration(metric, elapsed),
          },
        }, options.pipeline, { ...options.storage, busyTimeoutMs: 0 });
      } catch {
        ops.record('db', 'failure');
        throw new Error('Travel database startup failed');
      }
      const botAttachment = options.botAttachment;
      if (botAttachment) {
        detachBot = () => botAttachment.detach();
        try {
          botAttachment.attach(runtime.storage);
        } catch {
          throw new Error('Travel bot attachment failed');
        }
      }
      try {
        if (options.operations?.socketPath !== undefined) {
          closeOperations = await publishOperations(options.operations.socketPath, ops);
        }
      } catch {
        throw new Error('Travel operations startup failed');
      }
      if (state !== 'starting') return;
      if (options.startupChannels) channels = channelList(options.startupChannels());
      runtime.pipeline.start();
      state = 'running';
      ops.setRunning(true);
      schedule();
      void refreshSession();
    });
    // Partial startup has the same cleanup path as normal shutdown.
    void startup.catch(() => { beginShutdown(); });
    return startup;
  }

  function beginShutdown(): Promise<'stopped' | 'cleanup-failed'> {
    if (shutdown) return shutdown;
    const wasStarted = state !== 'idle';
    state = 'stopping';
    ops.setRunning(false);
    clearTimeout(timer);
    const detach = detachBot;
    detachBot = undefined;
    try {
      detach?.();
    } catch {
      failure('notifications');
    }
    // Stop C immediately, including when the current tick is awaiting a provider.
    const pipeline = runtime?.pipeline;
    const stopping = pipeline?.stop(stopMs);
    const inFlightTick = tick;
    const disposing = attachment && dispose(attachment);
    const shutdownSession = async () => {
      try {
        await session.shutdown();
        if (!await session.settled()) failure('source');
      } catch {
        failure('source');
      }
    };
    const sessionDone = wasStarted ? (disposing ? disposing.then(shutdownSession) : shutdownSession()) : undefined;
    shutdown = (async () => {
      await startup?.catch(() => {});
      await Promise.all([sessionDone, boot?.done, transition, stopping, inFlightTick, reportTick]);
      try {
        await options.botAttachment?.close?.();
      } catch {
        failure('notifications');
      }
      // stop(false) aborts active C work; a tick can also reject before its launched
      // work settles. Join C's active set and provider promises before closing SQLite.
      if (runtime) {
        while (!await runtime.pipeline.drain(stopMs)) { /* keep SQLite alive */ }
        await Promise.allSettled(providers);
        try {
          runtime.storage.close();
        } catch {
          failure('db');
        }
        runtime = undefined;
      }
      try {
        await closeOperations?.();
      } catch {
        failure('source');
      }
      state = 'stopped';
      return cleanupFailed ? 'cleanup-failed' : 'stopped';
    })();
    return shutdown;
  }

  function runningPipeline(): TravelPipeline {
    if (state !== 'running') throw new Error('Travel runtime is not running');
    return runtime!.pipeline;
  }

  const app: ApplicationPipeline = {
    acceptMessage: (...args) => runningPipeline().acceptMessage(...args),
    acceptStructured: (...args) => runningPipeline().acceptStructured(...args),
    resumeBudget: () => runningPipeline().resumeBudget(),
    changeProfile: (...args) => runningPipeline().changeProfile(...args),
    bindRecipient: (...args) => runningPipeline().bindRecipient(...args),
    queries: {
      listOffers: (...args) => runningPipeline().queries.listOffers(...args),
      getOffer: (...args) => runningPipeline().queries.getOffer(...args),
      priceHistory: (...args) => runningPipeline().queries.priceHistory(...args),
      setPreference: (...args) => runningPipeline().queries.setPreference(...args),
      listProfiles: (...args) => runningPipeline().queries.listProfiles(...args),
    },
  };

  return {
    lookupTelegram(target: Parameters<TelegramSourceRunner['lookupPeer']>[0]) {
      const current = attachment;
      const epoch = sourceEpoch;
      const authorized = () => state === 'running' && !channelConfigRejected && sourceEpoch === epoch &&
        current !== undefined && attachment === current && !current.drain && !current.reloadFailed &&
        current.appliedChannels === channels;
      if (!current || !authorized()) return undefined;
      const result = current.runner.lookupPeer(target);
      if (!result) return undefined;
      return { peer: result.peer, client: current.client, authorized: () => authorized() && result.authorized() };
    },
    /** Starts SQLite and operations. Optional session acquisition continues in the background. */
    start,
    onAuthorized,
    configureChannels,
    rejectChannels,
    suspendSource,
    refreshSession,
    detachSession,
    stop(timeoutMs = stopMs): Promise<TravelStopResult> {
      const bounded = duration(timeoutMs);
      return within(beginShutdown(), bounded, 'cleanup-in-progress');
    },
    closed(): Promise<'stopped' | 'cleanup-failed'> {
      return shutdown ?? Promise.reject(new Error('Travel runtime shutdown has not started'));
    },
    /** C application calls remain fenced even if the caller retains a callback. */
    application(): ApplicationPipeline {
      runningPipeline();
      return app;
    },
    operations: { live: ops.live, readiness: ops.readiness, metrics: ops.metrics },
    health() {
      const pipeline = pipelineHealth();
      const queuePressure = tickFailed ? 'tick-failed'
        : (pipeline?.queue.oldestPendingAgeMs ?? 0) >= queueMaxAgeMs ? 'aged' : 'normal';
      return { state, source: sourceHealth(), queuePressure, pipeline };
    },
  };
}

// Compile-time compatibility with G's onboarding exports without importing its singleton.
type OnboardingSession = {
  acquire: typeof tryAutoConnect;
  activate: typeof activateAutoConnectedSession;
  release: typeof releaseAutoConnectedSession;
  shutdown: typeof shutdownSessionConnection;
  settled: typeof settleSessionConnection;
};
export type OnboardingTravelSession = OnboardingSession & TravelSession<NonNullable<Awaited<ReturnType<OnboardingSession['acquire']>>>>;
