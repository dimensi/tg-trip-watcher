import type { DeliveryLease, DeliveryOutcome } from '../domain/delivery';
import type { DeliveryMatchRef, ProfileData, UnsubmittedDelivery } from '../storage/contracts';
export type { ProfileData } from '../storage/contracts';
import type { RawSourceMessage, SourcePostId, SourceRevision } from '../domain/ingestion';
import type { DealScore, OfferMatch, PriceObservation } from '../domain/matching';
import type { AttributedCandidate, OfferVersion, ParseResult } from '../domain/parsing';
import type { SearchProfile } from '../domain/profile';
import type { FxProvenance } from '../domain/price';

export type ReadyParse = Exclude<ParseResult, { status: 'retryable-failure' }>;
export type ParseRetryReason = 'quota' | 'timeout' | 'provider' | 'parser-degraded';
export type ParseResponse =
  | { status: 'result'; result: ParseResult }
  | { status: 'budget-rejected' }
  | { status: 'retry'; reason: ParseRetryReason; retryAfterMs?: number }
  | { status: 'invalid-output' | 'terminal-failure' };

export interface ParseTrace {
  id: string;
  attempt: number;
}

export interface RevisionParser {
  readonly version: string;
  parse(message: RawSourceMessage, context: { signal: AbortSignal; trace?: ParseTrace }): Promise<ParseResponse>;
}

export interface Lease {
  readonly id: string;
  readonly token: string;
  /** One-based charged attempt. A budget refusal returns its charge when parked. */
  readonly attempt: number;
  readonly expiresAt: number;
}

export type Work =
  | { kind: 'parse'; message: RawSourceMessage; parserVersion: string; trace?: ParseTrace }
  | { kind: 'project'; result: ReadyParse; snapshotFence: string; revisions: readonly SourceRevision[];
    raw: readonly RawSourceMessage[] }
  | { kind: 'evaluate'; snapshotFence: string; input: EvaluationInput };

export type WorkClaim = Lease & Work;
export interface EvaluationInput {
  ownerId: string;
  profileId: string;
  profile: ProfileData;
  profileRevision: number;
  profileGeneration: number;
  offer: OfferVersion;
  intentSource?: RawSourceMessage;
  intentReasons?: OfferMatch['reasons'];
  observations: readonly PriceObservation[];
  previous: readonly PriceObservation[];
  rubBudgetFx?: { asOf: string; rates: Readonly<Partial<Record<string, FxProvenance | null>>> };
  /** SQLite snapshots expose the exact reference and whether the earlier window was clipped. */
  history?: {
    reference?: PriceObservation;
    truncated: boolean;
    context?: readonly PriceObservation[];
    sourceHeads?: readonly RawSourceMessage[];
    comparisonLimitations?: readonly ('missing-reference' | 'truncated-history' | 'conflicting-captures'
      | 'unresolved-source-order' | 'unverified-captures')[];
    committed(observation: PriceObservation): {
      observation: PriceObservation; parse: ReadyParse; version: OfferVersion;
      revisions: readonly RawSourceMessage[]; active: boolean; storageRef?: PriceObservation['source']['ref'];
    } | undefined;
  };
  /** Production-only evidence resolved against the exact SQLite snapshot before evaluation. */
  familyPricing?: Omit<import('../pricing').FamilyPricingOperand, 'profile' | 'rateDate'> | 'incompatible';
  indicative?: import('../domain').IndicativeQuote | import('../domain').BudgetReview | 'incompatible' | 'unresolved';
}

export interface Evaluation {
  match: OfferMatch;
  score: DealScore;
  rank?: number;
  drop: DropVerdict;
}

export type DropVerdict =
  | { status: 'detected' | 'below-threshold'; percent: string }
  | { status: 'incomparable' };

/** A trusted resolver checks the proposed tuple against the captured facts and its canonical registry. */
export type CanonicalIdentityVerifier = (input: {
  attribution: AttributedCandidate;
  captures: readonly RawSourceMessage[];
  proposedStrongKey: string;
}) => boolean;

/** Verify a transport metadata occurrence in raw.links. Authored entity URLs are always retained. */
export type TransportPermalinkVerifier = (message: RawSourceMessage, url: string) => boolean;

export interface OfferIntelligence {
  evaluate(input: EvaluationInput): Evaluation;
  assess?(input: EvaluationInput, signal: AbortSignal): Promise<OfferMatch['reasons'] | 'budget'>;
}

export interface ProjectedOffer {
  offer: OfferVersion;
  materialKey: string;
  sourceKey: string;
  strongKey?: string;
  syndicationKey?: string;
  observation?: PriceObservation;
}

export type Projection =
  | { status: 'superseded'; offers: readonly ProjectedOffer[] }
  | { status: 'reconcile'; reason: 'mixed-metadata' | 'conflicting-revisions' | 'different-posts' }
  | { status: 'current'; completeness: 'success' | 'partial'; invalidCandidates: number;
    offers: readonly ProjectedOffer[] };

export type WorkDisposition =
  | { status: 'parsed'; result: ReadyParse }
  | { status: 'projected'; projection: Projection }
  | { status: 'evaluated'; evaluation: Omit<Evaluation, 'drop'>; intent?: NotificationSchedule }
  | { status: 'retry'; reason: ParseRetryReason | 'worker-error'; availableAt: number }
  | { status: 'parked'; reason: 'budget' }
  | { status: 'dead'; reason: ParseRetryReason | 'worker-error' | 'invalid-output' | 'terminal-failure' };

export type DeliveryPriority = 'urgent' | 'instant' | 'digest';
export interface NotificationSchedule {
  priority: DeliveryPriority;
  availableAt: number;
  digestWindow?: number;
}

export interface DeliveryCard {
  offer: OfferVersion;
  matches: readonly DeliveryMatchRef[];
  lease?: DeliveryLease;
  priority: DeliveryPriority;
}

export interface DeliveryPayload {
  readonly kind: 'single' | 'digest';
  readonly cards: readonly DeliveryCard[];
}

export interface DeliveryBatch {
  readonly recipient: { readonly chatId: string };
  readonly payload: DeliveryPayload;
  readonly leases: readonly (DeliveryLease & { attempt: number; priorUnknownAcceptance: boolean })[];
}

export type DeliveryResponse =
  | Extract<DeliveryOutcome, { status: 'receipt' }> | UnsubmittedDelivery
  | { status: 'retry'; reason: 'rate-limit' | 'network' | 'server' | 'timeout';
    retryAfterMs?: number; rateScope?: 'global' | 'recipient'; acceptance: 'rejected' | 'unknown' }
  | { status: 'terminal'; reason: 'blocked' | 'invalid-request' | 'unauthorized';
    acceptance: 'rejected' | 'unknown' };

export interface DeliveryTransport {
  send(input: { recipient: DeliveryBatch['recipient']; payload: DeliveryPayload;
    signal: AbortSignal; timeoutMs: number }): Promise<DeliveryResponse>;
}

export interface OfferQuery {
  profileId?: string;
  order?: 'recent' | 'best';
  favoritesOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface OfferPage {
  offers: readonly OfferDetails[];
  nextCursor?: string;
}

export interface OfferDetails {
  offer: OfferVersion;
  appearanceLinks: readonly string[];
}

export interface HistoryQuery {
  profileId?: string;
  limit?: number;
  cursor?: string;
}

export interface HistoryPage {
  observations: readonly PriceObservation[];
  nextCursor?: string;
}

export type ProfileChange =
  | { kind: 'upsert'; profile: SearchProfile; expectedRevision: number | null }
  | { kind: 'remove'; profileId: string; expectedRevision: number };

export interface TravelQueries {
  /** Apply owner/profile access before sorting, cursor or limit. Use a stable unique tie-breaker. */
  listOffers(ownerId: string, query: OfferQuery): OfferPage;
  getOffer(ownerId: string, logicalOfferId: string, profileId?: string): OfferDetails | undefined;
  priceHistory(ownerId: string, logicalOfferId: string, query?: HistoryQuery): HistoryPage;
  setPreference(ownerId: string, logicalOfferId: string, change: { favorite?: boolean; dismissed?: boolean }, profileId?: string): boolean;
  listProfiles(ownerId: string): readonly { profileId: string; data: ProfileData; revision: number }[];
  changeProfile(ownerId: string, change: ProfileChange, now: number): boolean;
  bindRecipient(ownerId: string, chatId: string, now: number): void;
}

export interface QueueHealth {
  parsePending: number;
  parseRetrying: number;
  parseExhausted: number;
  parseEmpty: number;
  budgetParked: number;
  budgetFxWaiting?: number;
  quarantined: number;
  partial: number;
  projectionPartial: number;
  projectionFailed?: number;
  evaluationErrors?: number;
  reconciliation: number;
  deliveryPending: number;
  deliveryUnbound: number;
  deliveryDead: number;
  unknownAcceptance: number;
  parserReasons?: Readonly<Partial<Record<ParseRetryReason, number>>>;
  terminalParseReasons?: Readonly<Partial<Record<ParseRetryReason | 'invalid-output' | 'terminal-failure' | 'worker-error', number>>>;
  oldestPendingAgeMs?: number;
}

export interface TravelStore extends TravelQueries {
  /**
   * Each mutating operation is a synchronous atomic transaction. A repeated admission is idempotent.
   * Structured admission commits the provided result and queues projection in the same transaction,
   * with no parse job claimable for that revision/version. Conflicting committed results are rejected.
   */
  admit(message: RawSourceMessage, parserVersion: string, now: number, structured?: ReadyParse): void;
  rawObservations(revisionKey: string): readonly RawSourceMessage[];
  claimWork(input: { now: number; leaseMs: number } & (
    { kind: 'parse'; parserVersion: string } | { kind: 'project' | 'evaluate' }
  )): WorkClaim | undefined;
  /**
   * Compare token, expiry and snapshot currency inside the transaction. Projection guards the post
   * head and contributing revision snapshot. Evaluation guards profile revision and active version.
   * For one revision, structured projections take precedence over text projections. Order versions
   * within each namespace by configured precedence, with parser labels treated as opaque.
   * A stale snapshot is discarded or refreshed durably. Parse commit queues projection. Projection
   * commits appearances, observations and reevaluation jobs. Evaluation commits match and intent.
   */
  settleWork(claim: WorkClaim, disposition: WorkDisposition, now: number): boolean | Promise<boolean>;
  resumeBudget(now: number): number;
  /**
   * Filter to current, eligible, non-dismissed matches and honor persisted owner/chat bindings.
   * Apply quietUntil to all participating active notification policies, including on retries.
   * Atomically exclude exhausted items under the persisted per-item cap, reserve rate capacity,
   * and lease a single item or a digest window. Recompute readiness separately from retry barriers.
   */
  claimDelivery(input: { now: number; leaseMs: number; maxCards: number;
    globalIntervalMs: number; recipientIntervalMs: number;
    quietUntil: (profiles: readonly SearchProfile[], now: number) => number | undefined }): DeliveryBatch | undefined;
  /**
   * All tokens must still be live. Consume the whole batch, persist any limit, and retain each
   * item's prior ambiguity even on receipt. A retry moves exhausted items to the dead letter state.
   */
  settleDelivery(batch: DeliveryBatch, outcome: DeliveryOutcome | UnsubmittedDelivery, now: number,
    rateLimit?: { scope: 'global' | 'recipient'; until: number }): boolean | Promise<boolean>;
  health(now: number): QueueHealth;
}

export type StructuredAuthorization = (input: { post: SourcePostId; parserVersion: string }) => boolean;

export type TravelMetricLabel =
  | ParseRetryReason | 'worker-error' | 'invalid-output' | 'terminal-failure' | 'store-error' | 'stale'
  | 'parse-partial' | 'parse-empty' | 'parse-success' | 'budget' | 'evaluated'
  | Projection['status'] | DeliveryOutcome['status'];

export interface TravelMetrics {
  count(metric: 'work' | 'delivery', label: TravelMetricLabel): void;
  duration(metric: Work['kind'] | 'delivery', milliseconds: number): void;
}
