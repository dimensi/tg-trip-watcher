import { isDeepStrictEqual } from 'node:util';
import { sameOriginalAmount, sourceRevisionKey, type OfferVersion, type PriceObservation } from '../domain';
import { analyzePriceHistory, type CommittedObservationFacts, type HistoryAuthority } from '../intelligence/history';
import type { BookingBinding, VerifiedItinerary } from '../intelligence/itineraries';
import type { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import type { Evaluation, EvaluationInput } from '../services/travelPorts';

type HistorySnapshot = NonNullable<EvaluationInput['history']>;
type SQLiteFacts = NonNullable<ReturnType<HistorySnapshot['committed']>>;

/** Semantic authority only. Parse, version and priced captures always come from C. */
export interface MatchingHistoryEvidence extends Omit<HistoryAuthority, 'committed'> {
  attest?(facts: Readonly<SQLiteFacts>): Pick<CommittedObservationFacts,
    'anchorVerified' | 'logicalOfferVerified' | 'economicRevisions' | 'syndicationOrigin'> | undefined;
  /** Additional authenticated first captures, including unpriced revisions where available. */
  revisions?(facts: Readonly<SQLiteFacts>): CommittedObservationFacts['revisions'];
}

export type ItineraryHistoryStore = Pick<ReturnType<typeof openSQLiteTravelRuntime>['storage'],
  'listPriceHistory' | 'getOffer' | 'resolveObservationCandidate' | 'getProjectionSnapshot' | 'listRawObservations' | 'getMessage'>;

/** Reproduce the entire score from exact C observations. Restrict this read path to single-source all-in quotes. */
export function verifyItineraryScore(storage: ItineraryHistoryStore, variant: OfferVersion, binding: BookingBinding,
  value: NonNullable<VerifiedItinerary['value']>, evidence?: MatchingHistoryEvidence): boolean {
  if (!evidence || value.score.status !== 'scored' || binding.quotes.length !== 1 || !Number.isFinite(Date.parse(value.asOf))) return false;
  const [quote] = binding.quotes;
  const original = quote.source.candidate.terms.quote?.original;
  if (!original || !sameOriginalAmount(original, { kind: 'exact', amount: value.total })) return false;
  const history = storage.listPriceHistory(variant.logicalOfferId, 250);
  if (history.length === 250) return false;
  const asOf = Date.parse(value.asOf);
  const observations = history.filter(({ observedAt }) => Date.parse(observedAt) <= asOf);
  const current = observations.find(({ versionId, source }) => versionId === variant.versionId && isDeepStrictEqual(source, quote.source));
  if (!current || observations.some(({ observedAt }) => Date.parse(observedAt) > Date.parse(current.observedAt))) return false;
  const facts = new Map<string, CommittedObservationFacts>();
  for (const observation of observations) {
    const { source } = observation;
    if (source.candidate.sources.length !== 1) return false;
    const stored = storage.resolveObservationCandidate(observation.id);
    const version = storage.getOffer(observation.versionId)?.variants.find((entry) =>
      entry.logicalOfferId === variant.logicalOfferId && entry.contributions.some((item) => isDeepStrictEqual(item, source)));
    if (!stored || !version || !isDeepStrictEqual(stored.source, source)) return false;
    const key = sourceRevisionKey(stored.storageRef.revision);
    const projection = storage.getProjectionSnapshot(key, stored.storageRef.parserVersion);
    if (!projection || projection.result.status === 'retryable-failure') return false;
    const captures = storage.listRawObservations(key).filter(({ observedAt }) => Date.parse(observedAt) <= Date.parse(observation.observedAt));
    const raw = captures.at(-1);
    const competing = captures.at(-2);
    if (!raw || (competing && Date.parse(raw.observedAt) === Date.parse(competing.observedAt))) return false;
    const other = projection.revisions.filter((revision) => sourceRevisionKey(revision) !== key)
      .map((revision) => storage.getMessage(sourceRevisionKey(revision)));
    if (other.some((entry) => !entry)) return false;
    const committed = { observation, version, active: observation.id === current.id, storageRef: stored.storageRef,
      parse: { ...projection.result, parserVersion: source.ref.parserVersion }, revisions: [raw] };
    facts.set(observation.id, { ...evidence.attest?.(committed), ...committed,
      revisions: [raw, ...other.filter((entry) => entry !== undefined)] });
  }
  const analysis = analyzePriceHistory(current, observations, {
    committed: (observation) => facts.get(observation.id),
    verifyClaim: (claim) => evidence.verifyClaim(claim),
    normalizeId: (claim) => evidence.normalizeId(claim),
  });
  return isDeepStrictEqual(analysis.score, value.score);
}

export function compareHistory(input: EvaluationInput, asOf: string, minimum?: number,
  evidence?: MatchingHistoryEvidence): Pick<Evaluation, 'score' | 'drop'> {
  const { history } = input;
  const current = history?.reference;
  if (!evidence || !history || !current || Date.parse(current.observedAt) > Date.parse(asOf)
    || history.truncated || history.comparisonLimitations?.length
    || current.versionId !== input.offer.versionId || !history.committed(current)?.active) {
    return { score: { status: 'incomparable', observationIds: [],
      explanation: 'A complete and authenticated comparison snapshot is unavailable.' },
    drop: { status: 'incomparable' } };
  }
  const observations = new Map<string, PriceObservation>();
  for (const entry of [...input.previous, ...(history.context ?? []), ...input.observations]) observations.set(entry.id, entry);
  const heads = history.sourceHeads ?? [];
  const atHeads = current.source.candidate.sources.every(({ revision }) =>
    heads.some((head) => sourceRevisionKey(head.revision) === sourceRevisionKey(revision)));
  const result = analyzePriceHistory(current, [...observations.values()], {
    verifyClaim: (claim) => evidence.verifyClaim(claim),
    normalizeId: (claim) => evidence.normalizeId(claim),
    committed(observation) {
      const facts = history.committed(observation);
      if (!facts || facts.version.logicalOfferId !== input.offer.logicalOfferId) return;
      const trusted = evidence.attest?.(facts);
      const pricedRevisions = new Set(facts.revisions.map(({ revision }) => sourceRevisionKey(revision)));
      const additional = [...heads, ...evidence.revisions?.(facts) ?? []]
        .filter(({ revision }) => !pricedRevisions.has(sourceRevisionKey(revision)));
      return { ...trusted, ...facts, revisions: [...facts.revisions, ...additional] };
    },
  }, { minimumDropPercent: atHeads ? minimum : undefined });
  const drop = result.drop;
  return { score: result.score, drop: drop?.status === 'detected' || drop?.status === 'below-threshold' ? drop
    : drop?.status === 'no-drop' ? { status: 'below-threshold', percent: '0' } : { status: 'incomparable' } };
}
