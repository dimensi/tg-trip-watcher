import { isDeepStrictEqual } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { TravelStore as SQLiteStore, type JobClaim, type StorageOptions } from '../storage';
import type { ProjectionDisposition } from '../storage';
import type { ParsedTour } from '../types/tour';
import type { TelegramSourceSink } from '../telegram/sourceRunner';
import { createTravelPipeline, resolveTravelPipelineOptions, type TravelPipelineDependencies, type TravelPipelineOptions } from './travelPipeline';
import type { EvaluationInput, TravelStore, WorkClaim } from './travelPorts';

const iso = (time: number) => new Date(time).toISOString();
const evaluationOverlapMs = 250;
const checkpointBusyBudgetMs = 5_000;

async function retrySQLiteWriter<T>(write: () => T | Promise<T>, remaining: () => number, expired?: () => T): Promise<T> {
  for (;;) {
    if (expired && remaining() <= 0) return expired();
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof Database.SqliteError) || !/^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(error.code)) throw error;
      const wait = remaining();
      if (wait <= 0) {
        if (expired) return expired();
        throw error;
      }
      await pause(Math.min(10, wait));
    }
  }
}

function settleBeforeExpiry(write: () => boolean | Promise<boolean>, expiresAt: number, clock: () => number): Promise<boolean> {
  return retrySQLiteWriter(write, () => expiresAt - clock(), () => false);
}

type LegacyTourReader = (input: Readonly<EvaluationInput>, storage: Pick<SQLiteStore, 'resolveVariantCandidate' | 'getMessage'>) => ParsedTour | undefined;

type IndicativeReader = (input: Readonly<EvaluationInput>,
  storage: Pick<SQLiteStore, 'resolveVariantCandidate' | 'listRawObservations' | 'getParseResult'>, asOf: string) => EvaluationInput['indicative'];

type FamilyPricingReader = (input: Readonly<EvaluationInput>,
  storage: Pick<SQLiteStore, 'resolveVariantCandidate' | 'listRawObservations' | 'getParseResult'>, asOf: string) => EvaluationInput['familyPricing'];

function lease(job: JobClaim) {
  return { id: job.id, token: job.token, attempt: job.chargedAttempt, expiresAt: Date.parse(job.expiresAt) };
}

/** The caller supplies one clock for both the pipeline and the SQLite store. */
export function sqliteTravelStore(storage: SQLiteStore): TravelStore {
  return {
    admit: (message, parserVersion, _now, structured) => {
      if (structured) storage.ingestStructured(message, structured);
      else storage.ingest(message, parserVersion);
    },
    rawObservations: (revision) => storage.listRawObservations(revision),
    claimWork(request): WorkClaim | undefined {
      const { kind, leaseMs } = request;
      if (kind === 'parse') {
        const job = storage.claimJob('parse', { leaseMs, parserVersion: request.parserVersion });
        if (!job) return undefined;
        const message = storage.getMessage(job.payload.revisionKey);
        if (!message) throw new Error('Parse job has no inbox revision');
        return { ...lease(job), kind, message, parserVersion: job.payload.parserVersion };
      }
      if (kind === 'project') {
        // Committed structured results can have a separate version from the installed text parser.
        const job = storage.claimJob('publish', { leaseMs });
        if (!job) return undefined;
        const snapshot = storage.getProjectionSnapshot(job.payload.revisionKey, job.payload.parserVersion);
        if (!snapshot || snapshot.result.status === 'retryable-failure') throw new Error('Publish job has no committed result');
        return { ...lease(job), kind, result: snapshot.result, raw: snapshot.raw, revisions: snapshot.revisions,
          snapshotFence: snapshot.fence };
      }
      for (;;) {
        const job = storage.claimJob('evaluate', { leaseMs });
        if (!job) return undefined;
        const snapshot = storage.getEvaluationSnapshot(job.payload);
        if (!snapshot) {
          storage.discardObsoleteEvaluation(job);
          continue;
        }
        const { profile, current, previous, fence } = snapshot;
        const rubBudgetFx = job.payload.budgetFx ? storage.budgetFxContext(job.payload) : undefined;
        if (job.payload.budgetFx && !rubBudgetFx) {
          storage.releaseBudgetFxEvaluation(job);
          return undefined;
        }
        const facts = new Map(snapshot.observationFacts.map((entry) => [entry.observation.id, entry]));
        const input: EvaluationInput = {
          ownerId: profile.ownerId, profileId: profile.profileId, profile: profile.data, profileRevision: profile.revision,
          profileGeneration: storage.getProfileGeneration(profile.ownerId),
          offer: current.offer, observations: current.observations, previous, rubBudgetFx,
          history: { reference: snapshot.historyReference, truncated: snapshot.historyTruncated,
            context: snapshot.historyContext, sourceHeads: snapshot.sourceHeads, comparisonLimitations: snapshot.comparisonLimitations,
            committed(observation) {
              const found = facts.get(observation.id);
              return found && isDeepStrictEqual(found.observation, observation) ? structuredClone(found) : undefined;
            } },
        };
        return { ...lease(job), kind, snapshotFence: fence, input };
      }
    },
    settleWork(claim, disposition) {
      switch (disposition.status) {
        case 'parsed': return claim.kind === 'parse' && storage.finishParse(claim, disposition.result);
        case 'projected': {
          if (claim.kind !== 'project') return false;
          const { projection } = disposition;
          const offers = projection.status === 'reconcile' ? [] : projection.offers.map((entry) => ({
            offer: entry.offer, strongKey: entry.strongKey, syndicationKey: entry.syndicationKey,
            observations: entry.observation ? [entry.observation] : [],
          }));
          const status: ProjectionDisposition = projection.status !== 'current' ? { ...projection }
            : projection.completeness === 'partial' ? { status: 'partial', invalidCandidates: projection.invalidCandidates }
              : { status: 'success' };
          return storage.finishPublish(claim, offers, claim.snapshotFence, status);
        }
        case 'evaluated': {
          if (claim.kind !== 'evaluate') return false;
          const { intent } = disposition;
          return storage.finishEvaluation(claim, { ...disposition.evaluation,
            delivery: intent && { ...intent, availableAt: iso(intent.availableAt) },
          }, claim.snapshotFence);
        }
        case 'retry': return storage.retryJob(claim, disposition.reason, iso(disposition.availableAt));
        case 'parked': return storage.parkJob(claim);
        case 'dead': return storage.failJob(claim, disposition.reason);
      }
    },
    resumeBudget: () => storage.resumeBudget(),
    claimDelivery({ quietUntil, leaseMs, maxCards, globalIntervalMs, recipientIntervalMs }) {
      const claims = storage.claimDeliveryBatch({ leaseMs, maxCards, globalIntervalMs, recipientIntervalMs, evaluationOverlapMs,
        quietUntil: (profiles, now) => quietUntil(profiles.flatMap(({ data }) => data.kind === 'native' ? [data.profile] : []), now),
      });
      const first = claims[0];
      if (!first) return undefined;
      return { recipient: first.recipient,
        payload: { kind: first.priority === 'digest' ? 'digest' : 'single', cards: claims.map((claim) => ({
          offer: claim.offer, matches: claim.matches, priority: claim.priority,
          lease: { itemId: claim.itemId, token: claim.token, expiresAt: claim.expiresAt },
        })) },
        leases: claims.map(({ itemId, token, expiresAt, attempts, priorUnknownAcceptance }) =>
          ({ itemId, token, expiresAt, attempt: attempts, priorUnknownAcceptance })),
      };
    },
    settleDelivery: (batch, outcome, _now, limit) => storage.settleDeliveryBatch(batch.leases, outcome, limit),
    changeProfile: (owner, change) => change.kind === 'upsert'
      ? Boolean(storage.saveProfile(owner, change.expectedRevision, { kind: 'native', profile: change.profile }))
      : storage.deleteProfile(owner, change.profileId, change.expectedRevision),
    listProfiles: (owner) => storage.listProfiles(owner),
    bindRecipient: (owner, chat) => { storage.bindRecipient(owner, chat); },
    setPreference: (owner, logical, change, profile) => storage.setOwnerPreference(owner, logical, change, profile),
    priceHistory: (owner, logical, query) => storage.pageOwnerPriceHistory(owner, logical, query),
    getOffer(owner, logical, profile) {
      const card = storage.getOwnerOffer(owner, logical, profile);
      return card && { offer: card.offer, appearanceLinks: card.links };
    },
    listOffers(owner, query) {
      const page = storage.listOwnerOffers(owner, query);
      return { offers: page.offers.map(({ offer, links }) => ({ offer, appearanceLinks: links })), nextCursor: page.nextCursor };
    },
    health() {
      const health = storage.health();
      const parse = (state: string) => health.jobs.find((row) => row.kind === 'parse' && row.state === state)?.count ?? 0;
      const delivery = (state: string) => health.delivery.find((row) => row.state === state)?.count ?? 0;
      const reasons = (state: string, allowed: readonly string[]) => health.parseReasons
        .filter((row) => row.state === state && allowed.includes(row.reason));
      const retryReasons = ['quota', 'timeout', 'provider', 'parser-degraded'];
      const pending = reasons('pending', retryReasons);
      const terminal = reasons('degraded', [...retryReasons, 'invalid-output', 'terminal-failure', 'worker-error']);
      const ages = [...health.jobs.filter(({ state }) => ['parked', 'leased', 'pending'].includes(state)),
        ...health.delivery.filter(({ state }) => state === 'leased')].map(({ oldestAgeMs }) => oldestAgeMs);
      if (health.actionableWaiting.oldestAgeMs !== null) ages.push(health.actionableWaiting.oldestAgeMs);
      if (health.actionablePending.oldestAgeMs !== null) ages.push(health.actionablePending.oldestAgeMs);
      return {
        parsePending: parse('pending') + parse('leased'),
        parseRetrying: pending.reduce((count, row) => count + row.count, 0),
        parseExhausted: health.exhaustedParses, parseEmpty: health.emptyParses,
        budgetParked: parse('parked'),
        budgetFxWaiting: health.jobs.find(row => row.kind === 'evaluate' && row.state === 'fx-wait')?.count ?? 0,
        quarantined: terminal.find(({ reason }) => reason === 'invalid-output')?.count ?? 0,
        partial: health.partialParses, projectionPartial: health.incompleteProjections,
        projectionFailed: health.terminalProjections + (health.jobs.find(({ kind, state }) => kind === 'publish' && state === 'degraded')?.count ?? 0),
        evaluationErrors: health.jobs.filter(({ kind, state }) => kind === 'evaluate' && ['pending', 'degraded'].includes(state))
          .reduce((sum, row) => sum + row.errors, 0),
        reconciliation: Math.max(health.revisionConflicts, health.reconciliationProjections),
        deliveryPending: health.actionablePending.count + delivery('leased'), deliveryUnbound: health.actionableWaiting.count,
        deliveryDead: delivery('terminal'), unknownAcceptance: health.unknownAcceptance,
        parserReasons: Object.fromEntries(pending.map(({ reason, count }) => [reason, count])),
        terminalParseReasons: Object.fromEntries(terminal.map(({ reason, count }) => [reason, count])),
        oldestPendingAgeMs: ages.length ? Math.max(...ages) : undefined,
      };
    },
  };
}

export function sqliteTelegramSourceSink(storage: SQLiteStore, parserVersion: string, retryBusy = false): TelegramSourceSink {
  const checkpoint = <T>(write: () => T): T | Promise<T> => {
    if (!retryBusy) return write();
    const deadline = performance.now() + checkpointBusyBudgetMs;
    return retrySQLiteWriter(write, () => deadline - performance.now());
  };
  return {
    async admit(message) { storage.ingest(message, parserVersion); },
    async beginHistory(streamId, reopen) {
      const lease = await checkpoint(() => storage.beginHistory(streamId, reopen));
      return lease?.fenceToken ? { ...lease, fenceToken: lease.fenceToken } : null;
    },
    async commitHistory(commit) { return checkpoint(() => storage.commitHistory(commit, parserVersion)); },
    async releaseHistory(streamId, fenceToken) {
      if (!retryBusy) {
        storage.releaseHistory(streamId, fenceToken);
        return;
      }
      // Writer contention can outlast the CAS budget. Read the current durable
      // expiry on each retry because intermediate page commits renew the fence.
      await retrySQLiteWriter(() => {
        if (storage.hasLiveHistoryFence(streamId, fenceToken)) storage.releaseHistory(streamId, fenceToken);
      }, () => Infinity);
    },
  };
}

export function openSQLiteTravelRuntime(path: string,
  deps: Omit<TravelPipelineDependencies, 'store'> & {
    readLegacyTour?: LegacyTourReader;
    readFamilyPricing?: FamilyPricingReader;
    readIndicative?: IndicativeReader;
    familyPricingPolicy?: string;
    familyReviewCurrent?: StorageOptions['familyReviewCurrent'];
  },
  options?: TravelPipelineOptions,
  storageOptions?: Omit<StorageOptions, 'clock'>) {
  const resolved = resolveTravelPipelineOptions(options);
  const clock = deps.clock ?? Date.now;
  const version = deps.parser.version;
  if (typeof version !== 'string' || !version.trim() || version.trim() !== version
    || version.startsWith('structured:') || version.startsWith('legacy-storage:')) {
    throw new Error('Invalid text parser namespace');
  }
  if (resolved.maxAttempts > 100 || resolved.maxDigestCards > 250
    || [resolved.leaseMs, resolved.globalIntervalMs, resolved.recipientIntervalMs, storageOptions?.leaseMs ?? resolved.leaseMs]
      .some((value) => !Number.isSafeInteger(value) || value < 1 || value > 86_400_000)
    || (storageOptions?.maxAttempts !== undefined && storageOptions.maxAttempts !== resolved.maxAttempts)) {
    throw new Error('Incompatible SQLite runtime options');
  }
  const storage = new SQLiteStore(path, { leaseMs: storageOptions?.leaseMs ?? resolved.leaseMs, maxAttempts: resolved.maxAttempts,
    clock, busyTimeoutMs: storageOptions?.busyTimeoutMs, authorizeBudgetRefresh: storageOptions?.authorizeBudgetRefresh,
    rubBudgetRate: storageOptions?.rubBudgetRate, familyReviewCurrent: deps.familyReviewCurrent });
  const store = sqliteTravelStore(storage);
  const nonblocking = storageOptions?.busyTimeoutMs === 0;
  const pipelineStore: TravelStore = nonblocking ? {
    ...store,
    settleWork: (claim, disposition, now) =>
      settleBeforeExpiry(() => store.settleWork(claim, disposition, now), claim.expiresAt, clock),
    settleDelivery: (batch, outcome, now, limit) =>
      settleBeforeExpiry(() => store.settleDelivery(batch, outcome, now, limit),
        Math.min(...batch.leases.map(lease => Date.parse(lease.expiresAt))), clock),
  } : store;
  try {
    const pipeline = createTravelPipeline({ ...deps, clock, store: pipelineStore, intelligence: {
      evaluate(input) {
        if (input.profile.kind !== 'legacy') {
          const asOf = input.rubBudgetFx?.asOf ?? iso(clock());
          return deps.intelligence.evaluate({ ...input,
            familyPricing: deps.readFamilyPricing?.(input, storage, asOf),
            indicative: deps.readIndicative?.(input, storage, asOf),
          });
        }
        const original = deps.readLegacyTour?.(input, storage);
        return deps.intelligence.evaluate({ ...input,
          legacySource: original ? { status: 'original', tour: structuredClone(original) } : { status: 'needs-evidence' },
        });
      },
    } }, resolved);
    storage.activateTextParser(version);
    if (deps.familyPricingPolicy) storage.activateFamilyPricing(deps.familyPricingPolicy);
    return { storage, store, pipeline, sourceSink: sqliteTelegramSourceSink(storage, version, nonblocking) };
  } catch (error) {
    storage.close();
    throw error;
  }
}
