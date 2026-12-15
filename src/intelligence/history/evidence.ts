import { isDeepStrictEqual } from 'node:util';
import {
  candidateOfferKey, PriceObservationSchema,
  resolvesEvidenceLocator, ResolvedCanonicalIdSchema, sourceOfferKey, sourceRevisionKey,
  type EvidenceLocator, type OfferCandidate, type OfferVersion, type ParseResult,
  type PriceObservation, type RawSourceMessage, type SourceOfferIdentity, type SourceRevision,
} from '../../domain';

type FieldEvidence = NonNullable<OfferCandidate['quoteEvidence']>['original'];
type ResolvedId = { kind: 'resolved'; id: string };

export interface SyndicationOrigin {
  offer: SourceOfferIdentity;
  primary: SourceRevision;
  /** Exact attributed revisions from the origin's original-price locators. */
  priceRevisions: readonly SourceRevision[];
  /** Complete verified physical source snapshot, including the primary. */
  snapshotRevisions?: readonly SourceRevision[];
  /** All source revisions that substantiate the origin's comparable quote, including the primary. */
  materialRevisions?: readonly SourceRevision[];
  /** Additional revisions that substantiate scope and omissions for the origin quote. */
  integrityRevisions?: readonly SourceRevision[];
}

function eventKey(offer: SourceOfferIdentity, primary: SourceRevision, snapshot: readonly SourceRevision[]) {
  if (!sameSnapshot(offer.post, primary.post) || snapshot.length === 0) return undefined;
  return JSON.stringify([sourceOfferKey(offer), sourceRevisionKey(primary),
    [...new Set(snapshot.map(sourceRevisionKey))].sort()]);
}

export interface CommittedObservationFacts {
  /** Persisted observation bound to its ID, canonical instant, candidate and version. */
  observation: PriceObservation;
  /** Authoritative immutable snapshots, including the indexed candidate and version membership. */
  parse: Exclude<ParseResult, { status: 'retryable-failure' }>;
  version: OfferVersion;
  revisions: readonly RawSourceMessage[];
  /** C has verified the durable anchor against source facts. */
  anchorVerified?: boolean;
  /** Additional attributable revisions C verified as material to this economic quote. */
  economicRevisions?: readonly SourceRevision[];
  /** The version's logical offer ID is verified across contributions and versions. */
  logicalOfferVerified?: boolean;
  /** C verified this copy against the exact origin event in the same published offer version. */
  syndicationOrigin?: SyndicationOrigin;
}

export interface HistoryClaim {
  observation: PriceObservation;
  path: string;
  value: unknown;
  evidence: FieldEvidence;
  excerpts: readonly {
    locator: EvidenceLocator;
    raw: RawSourceMessage;
    value: string | number | boolean;
  }[];
}

export interface HistoryAuthority {
  committed(observation: PriceObservation): CommittedObservationFacts | undefined;
  /** Confirm the claim's exact meaning, including currency, using the originals and mapping rules. */
  verifyClaim(claim: HistoryClaim): boolean;
  /** Return a verified canonical identity for an already verified claim. */
  normalizeId(claim: HistoryClaim): ResolvedId | undefined;
}

/** Committed JSON snapshots omit optional properties whose value was undefined. */
export function sameSnapshot<T>(a: T, b: T): boolean {
  return isDeepStrictEqual(a, b) || isDeepStrictEqual(JSON.parse(JSON.stringify(a ?? null)),
    JSON.parse(JSON.stringify(b ?? null)));
}

export function candidateRefKey(observation: PriceObservation): string {
  const { revision, parserVersion, candidateIndex } = observation.source.ref;
  return JSON.stringify([sourceRevisionKey(revision), parserVersion, candidateIndex]);
}

export function sameObservation(a: PriceObservation, b: PriceObservation): boolean {
  return a.id === b.id && Date.parse(a.observedAt) === Date.parse(b.observedAt)
    && a.versionId === b.versionId && sameSnapshot(a.source, b.source);
}

export function verifyObservation(observation: PriceObservation, authority: HistoryAuthority) {
  if (!PriceObservationSchema.safeParse(observation).success) return undefined;
  const { candidate, ref } = observation.source;
  const facts = authority.committed(observation);
  if (!facts || !facts.observation || !sameObservation(facts.observation, observation)) return undefined;
  const { parse, version, revisions } = facts;
  if (!['success', 'partial'].includes(parse.status)
    || sourceRevisionKey(parse.revision) !== sourceRevisionKey(ref.revision)
    || parse.parserVersion !== ref.parserVersion
    || !sameSnapshot(parse.candidates[ref.candidateIndex], candidate)
    || version.versionId !== observation.versionId
    || !version.contributions.some((entry) => sameSnapshot(entry, observation.source))) return undefined;

  const at = Date.parse(facts.observation.observedAt);
  const attributable = new Set(candidate.sources.map(({ revision }) => sourceRevisionKey(revision)));
  const rawByRevision = new Map<string, RawSourceMessage>();
  for (const raw of revisions) {
    const key = sourceRevisionKey(raw.revision);
    if (!attributable.has(key) || Date.parse(raw.observedAt) > at) continue;
    const previous = rawByRevision.get(key);
    if (previous && !sameSnapshot(previous, raw)) return undefined;
    rawByRevision.set(key, raw);
  }
  if (candidate.sources.some(({ revision, verifiedAlbumId }) => {
    const raw = rawByRevision.get(sourceRevisionKey(revision));
    return !raw || (verifiedAlbumId !== undefined && raw.albumId !== verifiedAlbumId);
  })) return undefined;
  const primary = rawByRevision.get(sourceRevisionKey(ref.revision));
  if (!primary) return undefined;

  const integrity = new Map<string, RawSourceMessage>();
  const material = new Map([[sourceRevisionKey(primary.revision), primary]]);
  for (const revision of facts.economicRevisions ?? []) {
    const key = sourceRevisionKey(revision);
    const raw = rawByRevision.get(key);
    if (!raw) return undefined;
    material.set(key, raw);
  }
  function verifyExcerpts(path: string, value: unknown, evidence: FieldEvidence) {
    if (evidence.locators.length === 0) return undefined;
    const excerpts: HistoryClaim['excerpts'][number][] = [];
    for (const locator of evidence.locators) {
      const raw = rawByRevision.get(sourceRevisionKey(locator.revision));
      if (!raw || !resolvesEvidenceLocator(locator, raw)) return undefined;
      const value = locator.kind === 'structured' ? raw.structuredFacts?.[locator.field]
        : raw[locator.field]?.slice(locator.span.start, locator.span.end);
      if (value === undefined) return undefined;
      excerpts.push({ locator, raw, value });
    }
    const request = { observation, path, value, evidence, excerpts };
    if (authority.verifyClaim(request) !== true) return undefined;
    return request;
  }

  function claim(path: string, value: unknown, evidence: FieldEvidence | undefined, observed = false) {
    if (!evidence || (evidence.state !== 'observed' && (observed || evidence.state !== 'derived'))) return undefined;
    return verifyExcerpts(path, value, evidence);
  }

  function retain(target: Map<string, RawSourceMessage>, proofs: readonly HistoryClaim[]) {
    for (const { excerpts } of proofs) {
      for (const { raw } of excerpts) target.set(sourceRevisionKey(raw.revision), raw);
    }
  }

  function retainMaterial(...proofs: readonly HistoryClaim[]) {
    retain(material, proofs);
  }

  function retainIntegrity(...proofs: readonly HistoryClaim[]) {
    retain(integrity, proofs);
  }

  function claimMaterial(path: string, value: unknown, evidence: FieldEvidence | undefined, observed = false) {
    const proof = claim(path, value, evidence, observed);
    if (proof) retainMaterial(proof);
    return proof;
  }

  function claimOmission(path: string, evidence: FieldEvidence) {
    return verifyExcerpts(path, undefined, evidence);
  }

  function normalizeVerified(request: HistoryClaim | undefined) {
    const result = ResolvedCanonicalIdSchema.safeParse(request && authority.normalizeId(request));
    return result.success ? result.data.id : undefined;
  }

  function normalize(path: string, value: unknown, evidence: FieldEvidence | undefined) {
    const proof = claim(path, value, evidence);
    const id = normalizeVerified(proof);
    if (id && proof) retainMaterial(proof);
    return id;
  }

  function normalizeFeeIdentity(path: string, value: unknown, evidence: FieldEvidence) {
    // The fee can be identifiable even when the charging status or amount is disputed.
    return normalizeVerified(verifyExcerpts(path, value, evidence));
  }

  const originalQuote = candidate.terms.quote?.original;
  const original = claimMaterial('quote.original', originalQuote, candidate.quoteEvidence?.original, true);
  if (!original) return undefined;
  const anchor = candidate.identity && facts.anchorVerified === true ? candidateOfferKey(observation.source) : undefined;
  const logicalKey = facts.logicalOfferVerified === true
    ? JSON.stringify(['verified-logical', version.logicalOfferId]) : anchor;
  const publishedVersionKey = JSON.stringify([version.logicalOfferId, version.versionId]);
  const snapshot = [...rawByRevision.values()];
  const localEvent = candidate.identity && anchor ? eventKey(candidate.identity, primary.revision, snapshot.map(({ revision }) => revision)) : undefined;
  const origin = facts.syndicationOrigin;
  const eventAnchor = origin ? sourceOfferKey(origin.offer) : anchor;
  const syndicatedEvent = origin && eventKey(origin.offer, origin.primary, origin.snapshotRevisions ?? [origin.primary, ...origin.priceRevisions]);
  return { observation: facts.observation, at, refKey: candidateRefKey(observation),
    claim, claimMaterial, claimOmission, retainMaterial, retainIntegrity, normalize, normalizeFeeIdentity, logicalKey, publishedVersionKey, eventAnchor, localEvent, syndicatedEvent,
    origin, snapshot, materialRevisions: () => [...material.values()], integrityRevisions: () => [...integrity.values()],
    primary, revisions, version, originalPrice: originalQuote?.kind === 'exact' ? originalQuote.amount : undefined };
}

export type VerifiedObservation = NonNullable<ReturnType<typeof verifyObservation>>;
