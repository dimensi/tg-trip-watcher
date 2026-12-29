import type { CandidateRef, DealScore, DeliveryLease, FxProvenance, OfferMatch, OfferVersion, ParseResult, PriceObservation, RawSourceMessage, SearchProfile } from '../domain';

export interface StorageOptions {
  familyReviewCurrent?: (reviewId: string, peerId: string) => boolean;
  busyTimeoutMs?: number;
  clock?: () => number;
  leaseMs?: number;
  maxAttempts?: number;
  authorizeBudgetRefresh?: (ownerId: string) => boolean;
  rubBudgetRate?: (currency: string, asOf: string) => FxProvenance | undefined;
}

export interface HistoryLease {
  streamId: string;
  cursor: string | null;
  fenceToken: string | null;
  complete: boolean;
  expiresAt: string | null;
}

export interface ParseWork {
  revisionKey: string;
  parserVersion: string;
}

export interface EvaluationWork {
  ownerId: string;
  profileId: string;
  profileRevision: number;
  versionId: string;
  versionGeneration: number;
  budgetFx?: string;
  budgetFxPairs?: readonly (readonly [string, (string | number)[] | null])[];
}

export interface JobPayloads {
  parse: ParseWork;
  publish: ParseWork;
  evaluate: EvaluationWork;
}

export type JobKind = keyof JobPayloads;
export interface ClaimJobOptions { leaseMs?: number; parserVersion?: string }
export interface JobFence { id: string; token: string }
export type JobClaim<K extends JobKind = JobKind> = {
  [Kind in K]: JobFence & { kind: Kind; expiresAt: string; attempts: number; chargedAttempt: number;
    payload: JobPayloads[Kind]; traceId?: string }
}[K];

export type ProjectionDisposition =
  | { status: 'success' }
  | { status: 'partial'; invalidCandidates?: number }
  | { status: 'superseded' }
  | { status: 'reconcile'; reason: 'mixed-metadata' | 'conflicting-revisions' | 'different-posts' }
  | { status: 'terminal'; reason: string };

export interface ScopedRateLimit { scope: 'global' | 'recipient'; until: number }

export interface OwnerOfferQuery {
  profileId?: string;
  order?: 'recent' | 'best' | 'cheapest';
  favoritesOnly?: boolean;
  hiddenOnly?: boolean;
  retainUnavailable?: boolean;
  tripType?: 'package' | 'flight' | 'hotel';
  observations?: { since: number; until: number; fromDeparture: string };
  history?: boolean;
  limit?: number;
  cursor?: string;
}

export interface OwnerOfferCard {
  offer: OfferVersion;
  links: string[];
}

export interface OwnerOfferPage {
  offers: OwnerOfferCard[];
  nextCursor?: string;
}

export interface OfferSelection {
  versionId: string;
  generation: number;
}

export interface OwnerOfferDetails extends OwnerOfferCard {
  selection: OfferSelection;
  matches: { match: OfferMatch; score?: DealScore; name?: string }[];
  favorite?: boolean;
  hidden?: boolean;
  unavailable?: boolean;
}

export interface Publication {
  offer: OfferVersion;
  strongKey?: string;
  syndicationKey?: string;
  observations?: PriceObservation[];
}
export interface PublishedOffer {
  offer: OfferVersion;
  variants: OfferVersion[];
  observations: PriceObservation[];
}

export interface CommittedObservationFacts {
  storageRef: CandidateRef;
  observation: PriceObservation;
  parse: Exclude<ParseResult, { status: 'retryable-failure' }>;
  version: OfferVersion;
  revisions: readonly RawSourceMessage[];
  active: boolean;
}

export type ComparisonLimitation = 'missing-reference' | 'truncated-history' | 'conflicting-captures'
  | 'unresolved-source-order' | 'unverified-captures';

export interface ProfilePreferences {
  name: string;
  enabled: boolean;
  instantExceptionalDeals: boolean;
}

export type ProfileData = { kind: 'native'; profile: SearchProfile; preferences?: ProfilePreferences };

export type OwnerMutation =
  | { kind: 'save-profile'; profile: SearchProfile; preferences: ProfilePreferences; expectedRevision: number | null }
  | { kind: 'delete-profile'; profileId: string; expectedRevision: number }
  | { kind: 'offer-disposition'; selection: OfferSelection; profileId?: string; disposition: 'favorite' | 'unfavorite' | 'dismiss' | 'restore' }
  | { kind: 'add-source'; locator: string }
  | { kind: 'set-source-enabled'; sourceId: string; enabled: boolean; expectedRevision: number }
  | { kind: 'remove-source'; sourceId: string; expectedRevision: number }
  | { kind: 'manual-import'; input: { kind: 'text' | 'link'; value: string } };

export interface StoredOwnerSource {
  id: string;
  locator: string;
  enabled: boolean;
  revision: number;
}

export interface StoredProfile {
  ownerId: string;
  profileId: string;
  revision: number;
  data: ProfileData;
}

export interface Evaluation {
  match: OfferMatch;
  score?: DealScore;
  rank?: number;
  delivery?: {
    recipient?: { chatId: string }; availableAt: string; links?: string[];
    priority?: DeliveryPriority; digestWindow?: number;
  };
}

export type DeliveryPriority = 'urgent' | 'instant' | 'digest';
export type UnsubmittedDelivery = { status: 'unsubmitted' };

export type DeliveryMatchRef = Pick<OfferMatch, 'matchId' | 'profileId' | 'versionId'> & {
  readonly links: readonly string[];
  readonly revision?: number;
  readonly generation?: number;
  readonly ownerId?: string;
};

export interface DeliveryBatchOptions {
  chatId?: string;
  maxCards?: number;
  leaseMs?: number;
  globalIntervalMs?: number;
  recipientIntervalMs?: number;
  quietUntil?: (profiles: readonly StoredProfile[], now: number) => number | undefined;
  evaluationOverlapMs?: number;
}

export interface DeliveryClaim extends DeliveryLease {
  recipient: { chatId: string };
  batchId: string;
  versionId: string;
  offer: OfferVersion;
  attempts: number;
  priority: DeliveryPriority;
  digestWindow: number | null;
  priorUnknownAcceptance: boolean;
  matches: (DeliveryMatchRef & { links: string[]; ownerId: string; revision: number; generation: number })[];
}
