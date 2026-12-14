import { z } from 'zod';
import { snapshotRequestData } from './requestSnapshot';
import { presetSignalAborted } from './presetCancellation';
import { abortable } from '../domain/llm';
import type { StructuredLlmRequest } from '../domain/llm';
import { approved, createOpenRouterRuntime } from './index';
import type { OpenRouterStructuredLlmOptions } from './index';
import {
  acquirePublicCohereCatalog, cohereCatalogEligible, cohereCatalogMaxAgeMs, coherePin, cohereReplyMatches,
} from './cohereCatalog';
import type { AcquireCohereCatalog } from './cohereCatalog';
import { cohereWireSchema, decodeCohereOutput } from './cohereSchema';

export { coherePin, cohereCatalogMaxAgeMs } from './cohereCatalog';
export type { AcquireCohereCatalog, CohereCatalogSnapshot } from './cohereCatalog';

type Purpose = StructuredLlmRequest['purpose'];
type Caller = Purpose['caller'];

export interface CohereReservationRequest<C extends Caller = Caller> {
  purpose: Extract<Purpose, { caller: C }>;
  input: string;
  schema: z.ZodType;
  maxInputTokens: number;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export const coherePurposeLimits = Object.freeze({
  A: Object.freeze({ maxInputTokens: 4096, maxOutputTokens: 1024, maxDebitUsd: 0.039936 }),
  F: Object.freeze({ maxInputTokens: 512, maxOutputTokens: 384, maxDebitUsd: 0.038976 }),
});

const flag = z.string().pipe(z.enum(['0', '1'])).optional();
const money = z.string().regex(/^\d+(\.\d{1,9})?$/).transform(Number).pipe(z.number().positive().max(1_000_000));
const attempts = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive());
const configSchema = z.strictObject({
  A: flag,
  F: flag,
  accountAttested: flag,
  dailyUsd: money.optional(),
  monthlyUsd: money.optional(),
  dailyAttempts: attempts.pipe(z.number().max(100_000)).optional(),
  monthlyAttempts: attempts.pipe(z.number().max(1_000_000)).optional(),
});
export type CohereRouteConfig = z.input<typeof configSchema>;

/** Reads explicit settings only. The trusted caller supplies credentials separately. */
export function readCohereRouteConfig(env: Readonly<Record<string, string | undefined>>): CohereRouteConfig {
  return {
    A: env.TRIP_COHERE_A,
    F: env.TRIP_COHERE_F,
    accountAttested: env.TRIP_COHERE_ACCOUNT_ATTESTED,
    dailyUsd: env.TRIP_COHERE_DAILY_USD,
    monthlyUsd: env.TRIP_COHERE_MONTHLY_USD,
    dailyAttempts: env.TRIP_COHERE_DAILY_ATTEMPTS,
    monthlyAttempts: env.TRIP_COHERE_MONTHLY_ATTEMPTS,
  };
}

type ABridgeRequest = CohereReservationRequest | CohereReservationRequest<'A'>;

export interface BuiltInCohereOptions<ARequest extends ABridgeRequest> {
  config: CohereRouteConfig;
  apiKey?: string;
  dbPath: string;
  /** A supplies its real masked-window request and checks revision/source provenance here. */
  approveA?: (request: Readonly<ARequest>) => boolean;
  /** F supplies its exact exported schema and strict canonical cue validator. */
  F?: { schema: z.ZodType; validateInput: (input: string) => boolean };
  acquireCatalog?: AcquireCohereCatalog;
  transport?: OpenRouterStructuredLlmOptions['transport'];
  onMetric?: OpenRouterStructuredLlmOptions['onMetric'];
  now?: () => number;
  monotonicNow?: () => number;
  signal?: AbortSignal;
}

type DisabledReason = 'invalid-config' | 'opt-in-required' | 'missing-key' | 'account-attestation-required'
  | 'missing-purpose-policy' | 'aborted' | 'catalog-unavailable' | 'catalog-ineligible' | 'catalog-stale'
  | 'ledger-unavailable' | 'billing-halted';

const disabled = (reason: DisabledReason) => ({ status: 'disabled', reason }) as const;

export async function createBuiltInCohereRoute<ARequest extends ABridgeRequest = CohereReservationRequest<'A'>>(
  options: BuiltInCohereOptions<ARequest>,
) {
  const parsed = configSchema.safeParse(options.config);
  if (!parsed.success) return disabled('invalid-config');
  const { A, F, accountAttested, dailyUsd, monthlyUsd, dailyAttempts, monthlyAttempts } = parsed.data;
  if (A !== '1' && F !== '1') return disabled('opt-in-required');
  if (accountAttested !== '1') return disabled('account-attestation-required');
  const { apiKey, dbPath, approveA, signal, now = Date.now, monotonicNow = () => performance.now() } = options;
  const fPolicy = options.F && { ...options.F };
  if (!apiKey?.trim()) return disabled('missing-key');
  if (!dbPath || !dailyUsd || !monthlyUsd || !dailyAttempts || !monthlyAttempts
    || dailyUsd > monthlyUsd || dailyAttempts > monthlyAttempts) return disabled('invalid-config');
  if ((A === '1' && typeof approveA !== 'function')
    || (F === '1' && (!fPolicy?.schema || typeof fPolicy.validateInput !== 'function'))) return disabled('missing-purpose-policy');
  const callers: readonly Caller[] = Object.freeze([
    ...(A === '1' ? ['A' as const] : []), ...(F === '1' ? ['F' as const] : []),
  ]);
  const allowPurpose = (purpose: Purpose) => callers.includes(purpose.caller);
  const wallStart = now();
  const elapsedStart = monotonicNow();
  const acquisition = new AbortController();
  const discoverySignal = AbortSignal.any([acquisition.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  let observedAt: number;
  try {
    const acquire = options.acquireCatalog ?? (signal => acquirePublicCohereCatalog(signal, now));
    const catalog = await abortable(discoverySignal, () => acquire(discoverySignal));
    if (signal?.aborted) return disabled('aborted');
    if (!cohereCatalogEligible(catalog)) return disabled('catalog-ineligible');
    observedAt = catalog.observedAt;
  } catch {
    return disabled(signal?.aborted ? 'aborted' : 'catalog-unavailable');
  } finally {
    acquisition.abort();
  }
  const expiresAt = observedAt + cohereCatalogMaxAgeMs;
  const elapsedExpiry = elapsedStart + cohereCatalogMaxAgeMs - Math.max(0, wallStart - observedAt);
  let lastWall = wallStart;
  let lastElapsed = elapsedStart;
  let stale = false;
  function fresh(): boolean {
    const wall = now();
    const elapsed = monotonicNow();
    stale ||= !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > wall
      || !Number.isSafeInteger(wall) || wall < lastWall || wall >= expiresAt
      || !Number.isFinite(elapsed) || elapsed < lastElapsed || elapsed >= elapsedExpiry;
    lastWall = wall;
    lastElapsed = elapsed;
    return !stale;
  }
  if (!fresh()) return disabled('catalog-stale');
  let instance: ReturnType<typeof createOpenRouterRuntime> | undefined;
  try {
    instance = createOpenRouterRuntime({
      apiKey, dbPath, model: coherePin.model, contextWindowTokens: coherePin.contextWindowTokens,
      now, monotonicNow, transport: options.transport, onMetric: options.onMetric,
      maxAttempts: 1, maxDailyAttempts: dailyAttempts, maxMonthlyAttempts: monthlyAttempts,
      limits: {
        maxInputTokens: coherePurposeLimits.A.maxInputTokens,
        maxOutputTokens: coherePurposeLimits.A.maxOutputTokens,
        maxRequestUsd: coherePurposeLimits.A.maxDebitUsd,
        maxDailyUsd: dailyUsd, maxMonthlyUsd: monthlyUsd,
        inputUsdPerMillion: coherePin.inputUsdPerMillion, outputUsdPerMillion: coherePin.outputUsdPerMillion,
      },
      route: {
        ...coherePin, maxTotalOutputTokens: coherePurposeLimits.A.maxOutputTokens,
        billing: 'openrouter-credits', verified: fresh,
        verifyEndpointSelection: (selector, model) => selector === coherePin.provider && model === coherePin.model,
        // The preset uses a local payload bound and the separate documented billing ceiling.
        boundInputTokens: () => undefined,
        // The bridge authorizes the exact trusted schema and payload before issuing a bound reservation.
        supportsSchema: () => true, approvePublicSchema: () => true, approvePublicInput: () => true,
      },
    }, {
      billableInputTokens: coherePin.billableInputTokens, allowPurpose, verifyReply: cohereReplyMatches,
      wireSchema: cohereWireSchema, decodeOutput: decodeCohereOutput,
    });
    if (instance.routingState() === 'billing-halted') {
      instance.close();
      return disabled('billing-halted');
    }
  } catch {
    instance?.close();
    return disabled('ledger-unavailable');
  }
  const runtime = instance;

  type Request = ARequest | CohereReservationRequest<'F'>;
  function admit(request: Request) {
    const operation = snapshotRequestData(request, ['schema', 'signal']) as Request;
    const { purpose, input, schema, maxInputTokens, maxOutputTokens, signal } = operation;
    if (!purpose || !allowPurpose(purpose) || (signal !== undefined && presetSignalAborted(signal))) return;
    const limits = coherePurposeLimits[purpose.caller];
    if (typeof input !== 'string' || maxInputTokens > limits.maxInputTokens || maxOutputTokens > limits.maxOutputTokens) return;
    if (purpose.caller === 'F' && schema !== fPolicy?.schema) return;
    const binding = runtime.reservationBinding(purpose, input, maxInputTokens, maxOutputTokens, schema);
    if (binding === undefined) return;
    const authorized = purpose.caller === 'A'
      ? approved(() => approveA?.(operation as ARequest))
      : approved(() => fPolicy?.validateInput(input));
    return authorized && (signal === undefined || !presetSignalAborted(signal)) ? { operation, binding } : undefined;
  }

  function preflight(request: Request): boolean {
    try {
      const admission = admit(request);
      if (!admission) return false;
      const { purpose, input, maxInputTokens, maxOutputTokens, schema } = admission.operation;
      return admission.binding === runtime.reservationBinding(purpose, input, maxInputTokens, maxOutputTokens, schema);
    } catch {
      return false;
    }
  }

  async function reserve(request: Request): Promise<string | null> {
    try {
      const admission = admit(request);
      if (!admission) return null;
      const { purpose, maxInputTokens, maxOutputTokens, input, schema, signal } = admission.operation;
      return runtime.issueReservation(purpose, maxInputTokens, maxOutputTokens, input, schema, signal, admission.binding).reservationId;
    } catch {
      return null;
    }
  }

  return {
    status: 'ready' as const,
    route: coherePin,
    callers,
    catalogExpiresAt: expiresAt,
    getRoutingStatus() {
      const state = runtime.routingState();
      return state === 'ready' && !fresh() ? 'catalog-stale' as const : state;
    },
    llm: runtime.llm,
    preflight,
    reserve,
    getReservationCostUsd: runtime.getReservationCostUsd,
    getReservationDebitUsd: runtime.getReservationDebitUsd,
    close: runtime.close,
  };
}
