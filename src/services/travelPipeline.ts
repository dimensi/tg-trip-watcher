import { z } from 'zod';
import { instant } from '../domain/common';
import type { DeliveryOutcome } from '../domain/delivery';
import { RawSourceMessageSchema, sourceRevisionKey, type RawSourceMessage } from '../domain/ingestion';
import { areaWarning, DealScoreSchema, OfferMatchSchema } from '../domain/matching';
import { isKeywordLocalVersion, keywordLocalVersion, ParseResultSchema, type ParseResult } from '../domain/parsing';
import { SearchProfileSchema } from '../domain/profile';
import { projectParse, verifyParseEvidence } from './travelProjection';
import { deferQuiet, scheduleNotification } from './travelSchedule';
import type { CanonicalIdentityVerifier, DeliveryBatch, DeliveryTransport, OfferIntelligence, ParseRetryReason,
  ProfileChange, RevisionParser, StructuredAuthorization, TransportPermalinkVerifier, TravelMetricLabel, TravelMetrics, TravelStore, Work, WorkClaim,
  WorkDisposition } from './travelPorts';

export type {
  CanonicalIdentityVerifier, DeliveryBatch, DeliveryPayload, DeliveryResponse, DeliveryTransport, DropVerdict, Evaluation, EvaluationInput,
  HistoryPage, HistoryQuery, OfferDetails, TransportPermalinkVerifier,
  NotificationSchedule, OfferIntelligence, OfferPage, OfferQuery, ProfileChange, ProfileData, ProjectedOffer,
  QueueHealth, RevisionParser, StructuredAuthorization, TravelMetrics, TravelStore, WorkClaim, WorkDisposition,
} from './travelPorts';
export { coalesceSchedules } from './travelSchedule';

export interface TravelPipelineDependencies {
  store: TravelStore;
  parser: RevisionParser;
  intelligence: OfferIntelligence;
  delivery: DeliveryTransport;
  authorizeStructured?: StructuredAuthorization;
  verifyCanonicalIdentity?: CanonicalIdentityVerifier;
  verifyTransportPermalink?: TransportPermalinkVerifier;
  clock?: () => number;
  jitter?: () => number;
  metrics?: TravelMetrics;
}

const defaults = {
  parseConcurrency: 1, evaluationConcurrency: 1, projectionConcurrency: 1, deliveryConcurrency: 1,
  leaseMs: 120_000, parseTimeoutMs: 60_000, deliveryTimeoutMs: 20_000, stopTimeoutMs: 10_000,
  maxAttempts: 5, baseRetryMs: 1_000, maxRetryMs: 300_000,
  maxDigestCards: 10, globalIntervalMs: 50, recipientIntervalMs: 1_000,
};

export type TravelPipelineOptions = Partial<typeof defaults>;

export function resolveTravelPipelineOptions(options: TravelPipelineOptions = {}) {
  const resolved = { ...defaults, ...options };
  for (const value of Object.values(resolved)) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('Invalid pipeline options');
  }
  if (resolved.leaseMs <= Math.max(resolved.parseTimeoutMs, resolved.deliveryTimeoutMs)
    || resolved.maxRetryMs < resolved.baseRetryMs) throw new Error('Invalid lease or retry bounds');
  return resolved;
}
type Lane = Work['kind'] | 'delivery';
type Active = { lane: Lane; controller: AbortController; done: Promise<void> };
type ProviderLane = 'parse' | 'delivery';
type ProviderOutcome<T> =
  | { status: 'response'; value: T }
  | { status: 'timeout' | 'aborted' | 'threw' };

const retryAfterMs = z.number().int().nonnegative().optional();
const latestRetryTime = Date.parse('9999-12-31T23:59:59.999Z');
const acceptance = z.enum(['rejected', 'unknown']);
const parseEnvelope = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('result'), result: ParseResultSchema }),
  z.strictObject({ status: z.literal('retry'), reason: z.enum(['quota', 'timeout', 'provider', 'parser-degraded']), retryAfterMs }),
  z.strictObject({ status: z.enum(['budget-rejected', 'invalid-output', 'terminal-failure']) }),
]);
const deliveryEnvelope = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unsubmitted') }),
  z.strictObject({ status: z.literal('receipt'), messageId: z.string().regex(/^[1-9]\d*$/), receivedAt: instant }),
  z.strictObject({ status: z.literal('retry'), reason: z.enum(['rate-limit', 'network', 'server', 'timeout']),
    retryAfterMs, rateScope: z.enum(['global', 'recipient']).optional(), acceptance }),
  z.strictObject({ status: z.literal('terminal'), reason: z.enum(['blocked', 'invalid-request', 'unauthorized']), acceptance }),
]);
const evaluationEnvelope = z.strictObject({
  match: OfferMatchSchema, score: DealScoreSchema, rank: z.number().optional(),
  drop: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('incomparable') }),
    z.strictObject({ status: z.enum(['detected', 'below-threshold']), percent: z.string().regex(/^\d+(?:\.\d+)?$/) }),
  ]),
});

const structuredNamespace = /^structured:[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function validIdentity(result: ParseResult, message: RawSourceMessage, parserVersion: string): boolean {
  return (result.parserVersion === parserVersion || result.parserVersion === keywordLocalVersion(parserVersion))
    && sourceRevisionKey(result.revision) === sourceRevisionKey(message.revision);
}

function freezePayload<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const field of Object.values(value)) freezePayload(field);
    Object.freeze(value);
  }
  return value;
}

function owner(value: string): string {
  if (typeof value !== 'string' || value.trim() !== value || !value) throw new Error('Invalid owner scope');
  return value;
}

export class TravelPipeline {
  private state: 'idle' | 'running' | 'stopping' | 'stopped' = 'idle';
  private readonly active = new Set<Active>();
  private readonly providerCalls: Record<ProviderLane, number> = { parse: 0, delivery: 0 };
  private readonly detachedCalls: Record<ProviderLane, number> = { parse: 0, delivery: 0 };
  private readonly clock: () => number;
  private readonly jitter: () => number;
  private readonly options: typeof defaults;
  private readonly parserVersion: string;

  constructor(private readonly deps: TravelPipelineDependencies, options: TravelPipelineOptions = {}) {
    this.options = resolveTravelPipelineOptions(options);
    this.parserVersion = deps.parser.version;
    if (!this.parserVersion.trim() || this.parserVersion.startsWith('structured:')) throw new Error('Invalid text parser namespace');
    this.clock = deps.clock ?? Date.now;
    this.jitter = deps.jitter ?? Math.random;
  }

  /** Start accepting. Integration owns the tick timer and can also tick after admission. */
  start(): void {
    if (this.state === 'running') return;
    if (this.state === 'stopping' || this.active.size) throw new Error('Pipeline is still draining');
    this.state = 'running';
  }

  private requireRunning(): void {
    if (this.state !== 'running') throw new Error('Pipeline is not accepting work');
  }

  acceptMessage(message: RawSourceMessage): void {
    this.requireRunning();
    this.deps.store.admit(RawSourceMessageSchema.parse(message), this.parserVersion, this.clock());
  }

  acceptStructured(message: RawSourceMessage, result: ParseResult): void {
    this.requireRunning();
    const raw = RawSourceMessageSchema.parse(message);
    const parsed = ParseResultSchema.parse(result);
    if (!structuredNamespace.test(parsed.parserVersion)
      || this.deps.authorizeStructured?.({ post: raw.revision.post, parserVersion: parsed.parserVersion }) !== true
      || !raw.structuredFacts || !Object.keys(raw.structuredFacts).length
      || !validIdentity(parsed, raw, parsed.parserVersion) || parsed.status === 'retryable-failure') {
      throw new Error('Structured admission rejected');
    }
    const validated = verifyParseEvidence(parsed, (revision) => revision === sourceRevisionKey(raw.revision)
      ? [raw, ...this.deps.store.rawObservations(revision)] : this.deps.store.rawObservations(revision));
    if (!validated) throw new Error('Structured evidence rejected');
    this.deps.store.admit(raw, validated.parserVersion, this.clock(), validated);
  }

  resumeBudget(): number {
    this.requireRunning();
    return this.deps.store.resumeBudget(this.clock());
  }

  changeProfile(ownerId: string, change: ProfileChange): boolean {
    this.requireRunning();
    const checked = change.kind === 'upsert' ? { ...change, profile: SearchProfileSchema.parse(change.profile) } : change;
    return this.deps.store.changeProfile(owner(ownerId), checked, this.clock());
  }

  bindRecipient(ownerId: string, chatId: string): void {
    this.requireRunning();
    if (!/^-?[1-9]\d*$/.test(chatId)) throw new Error('Invalid recipient');
    this.deps.store.bindRecipient(owner(ownerId), chatId, this.clock());
  }

  /** The caller derives ownerId from the authenticated session, never from user payloads. */
  get queries(): Pick<TravelStore, 'listOffers' | 'getOffer' | 'priceHistory' | 'setPreference' | 'listProfiles'> {
    const store = this.deps.store;
    return {
      listOffers: (id, query) => store.listOffers(owner(id), query),
      getOffer: (id, offer, profile) => store.getOffer(owner(id), offer, profile),
      priceHistory: (id, offer, query) => store.priceHistory(owner(id), offer, query),
      setPreference: (id, offer, change, profile) => {
        this.requireRunning();
        return store.setPreference(owner(id), offer, change, profile);
      },
      listProfiles: (id) => store.listProfiles(owner(id)),
    };
  }

  health() {
    const queue = this.deps.store.health(this.clock());
    const reasons = [
      ...(queue.parseRetrying ? ['parser-retrying'] : []),
      ...(queue.budgetParked ? ['budget-parked'] : []),
      ...(queue.budgetFxWaiting ? ['budget-fx-waiting'] : []),
      ...(queue.partial ? ['partial-parse'] : []),
      ...(queue.quarantined ? ['parse-quarantine'] : []),
      ...(queue.parseExhausted ? ['parse-exhausted'] : []),
      ...(queue.projectionPartial ? ['partial-projection'] : []),
      ...(queue.projectionFailed ? ['projection-error'] : []),
      ...(queue.evaluationErrors ? ['evaluation-error'] : []),
      ...(queue.reconciliation ? ['source-reconciliation'] : []),
      ...(queue.deliveryUnbound ? ['delivery-unbound'] : []),
      ...(queue.deliveryDead ? ['delivery-dead-letter'] : []),
      ...(queue.unknownAcceptance ? ['delivery-unknown-acceptance'] : []),
      ...(this.detachedCalls.parse || this.detachedCalls.delivery ? ['provider-still-running'] : []),
    ];
    return { state: this.state, active: this.active.size, providerCalls: { ...this.providerCalls },
      detachedCalls: { ...this.detachedCalls }, reasons, queue };
  }

  /** Claim at most free local capacity in each lane. Concurrent callers share capacity. */
  async tick(): Promise<void> {
    if (this.state !== 'running') return;
    const jobs: Promise<void>[] = [];
    for (const [lane, capacity] of [
      ['project', this.options.projectionConcurrency], ['evaluate', this.options.evaluationConcurrency],
      ['parse', this.options.parseConcurrency], ['delivery', this.options.deliveryConcurrency],
    ] as const) {
      const tracked = [...this.active].filter((work) => work.lane === lane).length;
      const running = tracked + (lane === 'parse' || lane === 'delivery' ? this.detachedCalls[lane] : 0);
      for (let slot = running; slot < capacity && this.state === 'running'; slot++) {
        const now = this.clock();
        const leaseMs = this.options.leaseMs;
        if (lane === 'delivery') {
          const claim = this.deps.store.claimDelivery({ now, leaseMs, maxCards: this.options.maxDigestCards,
            globalIntervalMs: this.options.globalIntervalMs, recipientIntervalMs: this.options.recipientIntervalMs,
            quietUntil: (profiles, claimTime) => deferQuiet(claimTime, profiles.map(({ notifications }) => notifications)) });
          if (!claim) break;
          jobs.push(this.launch(lane, (signal) => this.deliver(claim, signal)));
        } else {
          const claim = this.deps.store.claimWork(lane === 'parse'
            ? { kind: lane, now, leaseMs, parserVersion: this.parserVersion } : { kind: lane, now, leaseMs });
          if (!claim) break;
          jobs.push(this.launch(lane, (signal) => this.work(claim, signal)));
        }
      }
    }
    await Promise.all(jobs);
  }

  private async runProvider<T>(lane: ProviderLane, parent: AbortSignal, timeoutMs: number,
    invoke: (signal: AbortSignal) => Promise<T>): Promise<ProviderOutcome<T>> {
    if (parent.aborted) return { status: 'aborted' };
    const controller = new AbortController();
    let interrupt!: (value: ProviderOutcome<T>) => void;
    const deadline = new Promise<ProviderOutcome<T>>((resolve) => { interrupt = resolve; });
    const abort = () => {
      interrupt({ status: 'aborted' });
      controller.abort();
    };
    parent.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      interrupt({ status: 'timeout' });
      controller.abort();
    }, timeoutMs);
    this.providerCalls[lane]++;
    let settled = false;
    let detached = false;
    const request: Promise<ProviderOutcome<T>> = Promise.resolve()
      .then(() => controller.signal.throwIfAborted())
      .then(() => invoke(controller.signal))
      .then((value) => ({ status: 'response', value }) as const, () => ({ status: 'threw' }) as const)
      .finally(() => {
        settled = true;
        this.providerCalls[lane]--;
        if (detached) this.detachedCalls[lane]--;
      });
    try {
      const outcome = await Promise.race([request, deadline]);
      if (!settled) {
        detached = true;
        this.detachedCalls[lane]++;
      }
      return outcome;
    } finally {
      clearTimeout(timer);
      parent.removeEventListener('abort', abort);
    }
  }

  private launch(lane: Lane, run: (controller: AbortController) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const started = this.clock();
    const entry: Active = { lane, controller, done: Promise.resolve().then(() => {
      if (!controller.signal.aborted) return run(controller);
      return undefined;
    }).catch(() => {
      // A storage failure keeps the claim recoverable. Metrics contain no exception text.
      this.count(lane === 'delivery' ? 'delivery' : 'work', 'store-error');
    }).finally(() => {
      this.active.delete(entry);
      try {
        this.deps.metrics?.duration(lane, Math.max(0, this.clock() - started));
      } catch {
        // Observability is advisory.
      }
    }) };
    this.active.add(entry);
    return entry.done;
  }

  private count(metric: 'work' | 'delivery', label: TravelMetricLabel): void {
    try {
      this.deps.metrics?.count(metric, label);
    } catch {
      // Observability is advisory.
    }
  }

  /** Wait for the active snapshot. Queued work is durable and can remain after drain. */
  async drain(timeoutMs = this.options.stopTimeoutMs): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid drain timeout');
    if (!this.active.size) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all([...this.active].map(({ done }) => done)).then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(timeoutMs = this.options.stopTimeoutMs): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid stop timeout');
    this.state = 'stopping';
    const drained = await this.drain(timeoutMs);
    if (!drained) for (const work of this.active) work.controller.abort();
    this.state = 'stopped';
    return drained;
  }

  private retryAt(now: number, attempt: number, retryAfterMs = 0): number {
    const base = Math.min(this.options.maxRetryMs, this.options.baseRetryMs * 2 ** Math.max(0, attempt - 1));
    const random = this.jitter();
    const jitter = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0;
    const delay = Math.min(this.options.maxRetryMs, Math.ceil(base * (0.5 + jitter)));
    const requested = Number.isFinite(retryAfterMs) ? Math.ceil(retryAfterMs) : 0;
    return Math.min(latestRetryTime, now + Math.max(delay, requested));
  }

  private workRetry(claim: WorkClaim, reason: ParseRetryReason | 'worker-error', retryAfterMs?: number): WorkDisposition {
    if (claim.attempt >= this.options.maxAttempts) return { status: 'dead', reason };
    return { status: 'retry', reason, availableAt: this.retryAt(this.clock(), claim.attempt, retryAfterMs) };
  }

  private async parse(claim: WorkClaim & Extract<Work, { kind: 'parse' }>, controller: AbortController): Promise<WorkDisposition> {
    if (claim.parserVersion !== this.parserVersion) return this.workRetry(claim, 'worker-error');
    const operation = await this.runProvider('parse', controller.signal, this.options.parseTimeoutMs,
      (signal) => this.deps.parser.parse(structuredClone(claim.message), { signal, trace: claim.trace }));
    if (operation.status !== 'response') return this.workRetry(claim, operation.status === 'timeout' ? 'timeout' : 'provider');
    const envelope = parseEnvelope.safeParse(operation.value);
    if (!envelope.success) return { status: 'dead', reason: 'invalid-output' };
    const response = envelope.data;
    switch (response.status) {
      case 'budget-rejected': return { status: 'parked', reason: 'budget' };
      case 'retry': return this.workRetry(claim, response.reason, response.retryAfterMs);
      case 'invalid-output':
      case 'terminal-failure': return { status: 'dead', reason: response.status };
      case 'result': {
        const result = response.result;
        if (!validIdentity(result, claim.message, claim.parserVersion)) {
          return { status: 'dead', reason: 'invalid-output' };
        }
        if (result.status === 'retryable-failure') return this.workRetry(claim, 'parser-degraded');
        if (controller.signal.aborted) return this.workRetry(claim, 'worker-error');
        const validated = verifyParseEvidence(result, (revision) => this.deps.store.rawObservations(revision));
        return validated ? { status: 'parsed', result: validated } : { status: 'dead', reason: 'invalid-output' };
      }
    }
  }

  private async evaluate(input: Extract<Work, { kind: 'evaluate' }>['input'], signal: AbortSignal): Promise<WorkDisposition> {
    const comparisonIncomplete = Boolean(input.history?.truncated || input.history?.comparisonLimitations?.length);
    const { intelligence } = this.deps;
    let result = intelligence.evaluate(input);
    // Reject incompatible dates, households etc. before spending a request.
    if (input.profile.profile.intent && intelligence.assess && !result.match.reasons.some(r =>
      r.priority === 'hard' && (r.outcome === 'unmet' || r.outcome === 'unknown'
        && !['searchIntent','totalBudget','familySuitability'].includes(r.constraint)))) {
      const intentReasons = await intelligence.assess(input, signal);
      if (intentReasons === 'budget') return { status: 'parked', reason: 'budget' };
      result = intelligence.evaluate({ ...input, intentReasons });
    }
    const { drop, ...evaluation } = evaluationEnvelope.parse(result);
    const { match } = evaluation;
    if (match.profileId !== input.profileId || match.versionId !== input.offer.versionId) throw new Error('Invalid evaluation');
    const now = this.clock();
    const policy = input.profile;
    const canNotify = !input.offer.contributions.some(({ ref }) => isKeywordLocalVersion(ref.parserVersion))
      && (match.status === 'eligible' || (match.indicative && policy.profile.showPotentialOffers === true));
    const intent = canNotify ? scheduleNotification(policy.profile.notifications, match.indicative || areaWarning(match)
      || comparisonIncomplete || policy.preferences?.instantExceptionalDeals === false
        ? { status: 'incomparable' } : drop, now)
      : undefined;
    return { status: 'evaluated', evaluation, intent };
  }

  private async work(claim: WorkClaim, controller: AbortController): Promise<void> {
    const minimumLease = claim.kind === 'parse' ? this.options.parseTimeoutMs : 0;
    if (claim.expiresAt - this.clock() <= minimumLease) return;
    let disposition: WorkDisposition;
    try {
      if (claim.attempt > this.options.maxAttempts) disposition = { status: 'dead', reason: 'worker-error' };
      else if (claim.kind === 'parse') disposition = await this.parse(claim, controller);
      else if (claim.kind === 'project') disposition = { status: 'projected', projection: projectParse(claim, this.deps) };
      else disposition = await this.evaluate(claim.input, controller.signal);
    } catch {
      disposition = this.workRetry(claim, 'worker-error');
    }
    if (controller.signal.aborted) return;
    const committed = await this.deps.store.settleWork(claim, disposition, this.clock());
    if (!committed) {
      this.count('work', 'stale');
    } else if (disposition.status === 'parsed') {
      const result = disposition.result;
      this.count('work', result.status === 'partial' ? 'parse-partial'
        : result.candidates.length ? 'parse-success' : 'parse-empty');
    } else if (disposition.status === 'projected') {
      this.count('work', disposition.projection.status);
    } else {
      this.count('work', 'reason' in disposition ? disposition.reason : disposition.status);
    }
  }

  private async deliver(batch: DeliveryBatch, controller: AbortController): Promise<void> {
    const { deliveryTimeoutMs } = this.options;
    const chatId = batch.recipient.chatId;
    const now = this.clock();
    if (!batch.leases.length || batch.leases.some(({ expiresAt }) => Date.parse(expiresAt) - now <= deliveryTimeoutMs)) return;
    const attempt = Math.max(...batch.leases.map((lease) => lease.attempt));
    let response: z.infer<typeof deliveryEnvelope> | { status: 'retry'; reason: 'invalid-response'; acceptance: 'unknown' };
    if (!/^-?[1-9]\d*$/.test(chatId)) {
      response = { status: 'terminal', reason: 'invalid-request', acceptance: 'rejected' };
    } else {
      const operation = await this.runProvider('delivery', controller.signal, deliveryTimeoutMs,
        (signal) => this.deps.delivery.send({ recipient: Object.freeze({ chatId }),
          payload: freezePayload(structuredClone(batch.payload)), signal, timeoutMs: deliveryTimeoutMs }));
      if (operation.status === 'aborted') return;
      if (operation.status === 'response') {
        const parsed = deliveryEnvelope.safeParse(operation.value);
        response = parsed.success ? parsed.data : { status: 'retry', reason: 'invalid-response', acceptance: 'unknown' };
      } else {
        response = { status: 'retry', reason: operation.status === 'timeout' ? 'timeout' : 'network', acceptance: 'unknown' };
      }
    }
    if (response.status === 'receipt') {
      // Once the remote receipt is known, cancellation may no longer discard it.
      await this.settleDelivery(batch, response);
      return;
    }
    if (response.status === 'unsubmitted') {
      await this.deps.store.settleDelivery(batch, response, this.clock());
      this.count('delivery', 'stale');
      return;
    }
    if (controller.signal.aborted) return;
    const { reason, acceptance } = response;
    const retryAfter = 'retryAfterMs' in response ? response.retryAfterMs : undefined;
    const retryAt = this.retryAt(this.clock(), attempt, retryAfter);
    const rateLimit = reason === 'rate-limit'
      ? { scope: 'rateScope' in response ? response.rateScope ?? 'global' : 'global' as const, until: retryAt }
      : undefined;
    if (response.status === 'terminal') {
      await this.settleDelivery(batch, { status: 'terminal', reason, acceptance }, rateLimit);
    } else {
      await this.settleDelivery(batch, { status: 'retry', reason, acceptance,
        availableAt: new Date(retryAt).toISOString() }, rateLimit);
    }
  }

  private async settleDelivery(batch: DeliveryBatch, outcome: DeliveryOutcome,
    rateLimit?: { scope: 'global' | 'recipient'; until: number }): Promise<void> {
    const committed = await this.deps.store.settleDelivery(batch, outcome, this.clock(), rateLimit);
    this.count('delivery', committed ? outcome.status : 'stale');
  }
}

export function createTravelPipeline(deps: TravelPipelineDependencies, options?: TravelPipelineOptions): TravelPipeline {
  return new TravelPipeline(deps, options);
}
