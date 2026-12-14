import { resolve } from 'node:path';
import { SearchIntentSchema, isCanonicalSearchIntentInput } from '../bot/ux';
import type { BotUxLlm } from '../bot/ux/ports';
import type { RawSourceMessage } from '../domain/ingestion';
import type { StructuredLlm, StructuredLlmRequest } from '../domain/llm';
import {
  cohereCatalogMaxAgeMs, createBuiltInCohereRoute, readCohereRouteConfig,
  type BuiltInCohereOptions, type CohereReservationRequest,
} from '../llm/cohere';
import { snapshotRequestData } from '../llm/requestSnapshot';
import type { Probe } from '../ops/health';

export type TravelProviderParseRequest = Readonly<Omit<StructuredLlmRequest, 'budget'> &
  Pick<CohereReservationRequest, 'schema' | 'maxInputTokens' | 'maxOutputTokens'> & {
    revision: RawSourceMessage['revision'];
    callIndex: number;
  }>;

export interface TravelProviderParseModel {
  llm: StructuredLlm;
  reserve(request: TravelProviderParseRequest): Promise<string | null>;
}

export interface TravelProviderOptions extends Pick<BuiltInCohereOptions<TravelProviderParseRequest>,
  'apiKey' | 'dbPath' | 'acquireCatalog' | 'transport' | 'now' | 'monotonicNow'> {
  /** Approve the public revision, exact masked input and A's exact provider schema. */
  approveA?: (request: TravelProviderParseRequest) => boolean;
  settings: Readonly<Record<string, string | undefined>>;
}

type Result = Awaited<ReturnType<typeof createBuiltInCohereRoute<TravelProviderParseRequest>>>;
type Route = Extract<Result, { status: 'ready' }>;
type DisabledReason = Extract<Result, { status: 'disabled' }>['reason'];
type Eligibility = DisabledReason | 'ready' | 'closed' | 'starting' | 'not-started';
type Caller = StructuredLlmRequest['purpose']['caller'];
type Generation = { route: Route; work: Set<Promise<unknown>> };

const refreshLeadMs = 30_000;
const retryMs = 10_000;
const denied = { status: 'budget-rejected' } as const;

/**
 * Wrap each A parse with withStage1 and inject bot as the host's llm. If wiring the probe,
 * keep llm optional in operations.required so local processing can stay ready.
 * Start beside the host and close during host shutdown.
 */
export function createTravelProvider(options: TravelProviderOptions) {
  const { settings, approveA, apiKey, acquireCatalog, transport, now = Date.now,
    monotonicNow = () => performance.now() } = options;
  const config = readCohereRouteConfig(settings);
  const requested = { A: config.A === '1', F: config.F === '1' };
  // F can ship while the trusted A public-source and masked schema policy is pending.
  const pendingA = requested.A && !approveA;
  if (pendingA && requested.F) config.A = '0';
  const dbPath = options.dbPath && options.dbPath !== ':memory:' ? resolve(options.dbPath) : '';
  const shutdown = new AbortController();
  const generations = new Set<Generation>();
  let current: Generation | undefined;
  let last: Eligibility = 'not-started';
  let refresh: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  function release(generation: Generation) {
    if (generation !== current && generation.work.size === 0) {
      generations.delete(generation);
      generation.route.close();
    }
  }

  function replace(route?: Route) {
    const previous = current;
    current = route && { route, work: new Set() };
    if (current) generations.add(current);
    if (previous) release(previous);
  }

  function schedule(delay: number) {
    timer = setTimeout(() => { void refreshCatalog(); }, delay).unref();
  }

  async function revalidate() {
    const wallStart = now();
    const elapsedStart = monotonicNow();
    const result = await createBuiltInCohereRoute({
      config, apiKey, dbPath, approveA, F: { schema: SearchIntentSchema, validateInput: isCanonicalSearchIntentInput },
      acquireCatalog, transport, now, monotonicNow, signal: shutdown.signal,
    });
    if (shutdown.signal.aborted) {
      if (result.status === 'ready') result.close();
      return;
    }
    if (result.status === 'disabled') {
      last = result.reason;
      // A failed combined read cannot rule out a withdrawal in either document.
      replace();
      if (last === 'catalog-unavailable' || last === 'catalog-ineligible' || last === 'catalog-stale'
        || last === 'ledger-unavailable') schedule(retryMs);
      return;
    }
    replace(result);
    last = 'ready';
    const remaining = Math.min(result.catalogExpiresAt - now(),
      Math.min(cohereCatalogMaxAgeMs, result.catalogExpiresAt - wallStart) - (monotonicNow() - elapsedStart));
    schedule(Math.max(retryMs, remaining - refreshLeadMs));
  }

  function refreshCatalog(): Promise<void> {
    if (shutdown.signal.aborted) return Promise.resolve();
    if (refresh) return refresh;
    clearTimeout(timer);
    refresh = Promise.resolve().then(revalidate).finally(() => { refresh = undefined; });
    return refresh;
  }

  function start(): Promise<void> {
    if (last !== 'not-started' || shutdown.signal.aborted) return refresh ?? Promise.resolve();
    last = 'starting';
    return refreshCatalog();
  }

  function eligibility(caller: Caller): Eligibility {
    if (shutdown.signal.aborted) return 'closed';
    if (last === 'invalid-config') return last;
    if (!requested[caller]) return 'opt-in-required';
    if (caller === 'A' && pendingA) return 'missing-purpose-policy';
    try {
      return current?.route.getRoutingStatus() ?? last;
    } catch {
      return 'ledger-unavailable';
    }
  }

  function snapshotFor<T extends { purpose: StructuredLlmRequest['purpose'] }>(caller: Caller, request: T) {
    try {
      const operation = snapshotRequestData(request, ['schema', 'signal']) as T;
      return operation?.purpose?.caller === caller ? operation : undefined;
    } catch {
      return undefined;
    }
  }

  function ready(caller: Caller) {
    return eligibility(caller) === 'ready' ? current : undefined;
  }

  async function reserve(caller: Caller, select: () => Generation | undefined,
    request: TravelProviderParseRequest | Parameters<BotUxLlm['reserve']>[0]) {
    const operation = snapshotFor(caller, request);
    if (!operation) return null;
    const generation = select();
    if (!generation) return null;
    const id = await generation.route.reserve(operation);
    return generation === select() ? id : null;
  }

  function llmFor(caller: Caller, select: () => Generation | undefined): StructuredLlm {
    return {
      async generate(request, schema) {
        const operation = snapshotFor(caller, request);
        if (!operation) return denied;
        const generation = select();
        if (!generation) return denied;
        const work = Promise.resolve().then(() => generation === select()
          ? generation.route.llm.generate(operation, schema) : denied);
        generation.work.add(work);
        try {
          const result = await work;
          if (caller === 'A' && result.status === 'budget-rejected') select();
          return result;
        } finally {
          generation.work.delete(work);
          release(generation);
        }
      },
    };
  }

  /** The callback must only parse. Commit its returned result after this wrapper finishes. */
  async function withStage1<T>(parse: (options: { model?: TravelProviderParseModel }) => Promise<T>): Promise<T> {
    const generation = ready('A');
    if (!generation) return parse({});
    let unavailable = false;
    const select = () => {
      if (!unavailable && generation === ready('A')) return generation;
      unavailable = true;
      return undefined;
    };
    const result = await parse({ model: { llm: llmFor('A', select), reserve: request => reserve('A', select, request) } });
    // A local rerun removes model-unavailable issues from the parse result. G's
    // denials still stand while the selected route is ready. Dispatched work keeps its debit.
    return unavailable ? parse({}) : result;
  }

  const selectF = () => ready('F');
  const bot: BotUxLlm = { provider: llmFor('F', selectF), reserve: request => reserve('F', selectF, request) };
  const probe: Probe = () => {
    const states = [eligibility('A'), eligibility('F')];
    if (states.every(state => state === 'opt-in-required')) return 'disabled';
    if (states.every(state => state === 'ready' || state === 'opt-in-required')) return 'ok';
    return states.includes('ready') ? 'degraded' : 'unavailable';
  };

  function close(): Promise<void> {
    if (closing) return closing;
    const pending = [...generations].flatMap(generation => [...generation.work]);
    // Fence the ports immediately. Closing the adapters aborts transport waits and
    // leaves ambiguous usage to G's durable settlement, including late replies.
    closing = Promise.resolve().then(async () => {
      for (const generation of generations) generation.route.close();
      await Promise.allSettled([...pending, refresh]);
      generations.clear();
    });
    shutdown.abort();
    clearTimeout(timer);
    current = undefined;
    return closing;
  }

  return {
    withStage1, bot, start, close, probe,
    diagnostics: () => ({ A: eligibility('A'), F: eligibility('F'), refresh: refresh ? 'pending' : 'idle' } as const),
  };
}
