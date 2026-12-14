import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { resolvesEvidenceLocator, sourceRevisionKey, type OfferVersion, type PriceObservation, type SourcePostId } from '../domain';
import type { TravelStore } from '../storage';

export type ListingHistoryStore = Pick<TravelStore,
  'pageOwnerPriceHistory' | 'resolveObservationCandidate' | 'listRawObservations' | 'getRevisionHead'>;

export function createListingReader(db: Database.Database) {
  const query = db.prepare(`SELECT o.data FROM observations o
      JOIN (SELECT DISTINCT version FROM appearance_sources WHERE post=?) lineage ON lineage.version=o.version
      WHERE o.observed BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM observation_duplicates d WHERE d.observation=o.id)
        AND EXISTS (SELECT 1 FROM matches m JOIN profiles p
          ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
          WHERE m.version=o.version AND m.owner=? AND (? IS NULL OR m.profile=?)
            AND p.data IS NOT NULL AND json_extract(p.data,'$.preferences.enabled') IS NOT 0
            AND json_extract(m.match,'$.status')='eligible')
      ORDER BY o.observed DESC,o.id LIMIT 60`);
  return (owner: string, { source, peerId, messageId }: SourcePostId, since: number, now: number, profile?: string) =>
    (query.all(JSON.stringify([source, peerId, messageId]), since, now, owner, profile ?? null, profile ?? null) as { data: string }[])
      .map(({ data }) => JSON.parse(data) as PriceObservation);
}
export type ListingReader = ReturnType<typeof createListingReader>;

function snapshot(store: ListingHistoryStore, sample: PriceObservation) {
  const { source, observedAt } = sample;
  const { ref, candidate } = source;
  const { quote, ...terms } = candidate.terms;
  const evidence = candidate.quoteEvidence;
  if (quote?.original.kind !== 'exact' || quote.certainty !== 'observed' || quote.basis.kind === 'unknown'
    || evidence?.basis?.state !== 'observed' || evidence.original.state !== 'observed'
    || candidate.sources.length !== 1 || quote.original.amount.amount.length > 64) return;
  const [locator, extra] = evidence.original.locators;
  const revision = sourceRevisionKey(ref.revision);
  if (extra || locator?.kind !== 'text' || sourceRevisionKey(locator.revision) !== revision
    || !isDeepStrictEqual(store.resolveObservationCandidate(sample.id)?.source, source)) return;

  const captures = store.listRawObservations(revision, 16).filter(raw => Date.parse(raw.observedAt) <= Date.parse(observedAt));
  const raw = captures[0];
  const text = raw?.[locator.field];
  if (!raw || !text || text.length > 16_384 || !resolvesEvidenceLocator(locator, raw)
    || captures.some(other => other[locator.field] !== text || other.postedAt !== raw.postedAt)
    || raw.entities.some(entity => entity.kind === 'MessageEntityStrike' && entity.field === locator.field)) return;
  const printed = text.slice(locator.span.start, locator.span.end).match(/\d(?:[\d   ]*\d)?(?:[.,]\d+)?/g);
  const value = Number(quote.original.amount.amount);
  if (printed?.length !== 1 || Number(printed[0].replace(/\s/gu, '').replace(',', '.')) !== value) return;
  if (!Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) return;
  const { original, ...quoteTerms } = quote;
  return {
    observedAt, revision, value, quote, terms, quoteTerms,
    currency: original.amount.currency, field: locator.field,
    before: text.slice(0, locator.span.start), after: text.slice(locator.span.end),
    otherField: raw[locator.field === 'text' ? 'caption' : 'text'],
    post: ref.revision.post, postedAt: raw.postedAt, revisionTime: Date.parse(ref.revision.editedAt ?? raw.postedAt),
  };
}

export function sameListingHistory(store: ListingHistoryStore, ownerId: string, offer: OfferVersion,
  since: number, now: number, profileId?: string, read?: ListingReader) {
  const post = offer.contributions[0]?.ref.revision.post;
  const samples = (post && read ? read(ownerId, post, since, now, profileId)
    : store.pageOwnerPriceHistory(ownerId, offer.logicalOfferId, { limit: 60, profileId }).observations)
    .filter(sample => Date.parse(sample.observedAt) >= since && Date.parse(sample.observedAt) <= now);
  const current = samples.find(sample => sample.versionId === offer.versionId &&
    offer.contributions.some(contribution => isDeepStrictEqual(contribution, sample.source)));
  const anchor = current && snapshot(store, current);
  const head = anchor && store.getRevisionHead(anchor.post);
  if (!anchor || !head || head.conflict || head.revision !== anchor.revision) return [];
  const points = [anchor];
  const revisions = new Set([anchor.revision]);
  for (const sample of samples) {
    if (!isDeepStrictEqual(sample.source.ref.revision.post, anchor.post)) continue;
    const point = snapshot(store, sample);
    if (!point || point.revisionTime >= anchor.revisionTime || Date.parse(point.observedAt) >= Date.parse(anchor.observedAt) ||
      point.currency !== anchor.currency || point.field !== anchor.field || point.postedAt !== anchor.postedAt ||
      point.before !== anchor.before || point.after !== anchor.after || point.otherField !== anchor.otherField ||
      !isDeepStrictEqual(point.terms, anchor.terms) || !isDeepStrictEqual(point.quoteTerms, anchor.quoteTerms) ||
      revisions.has(point.revision)) continue;
    revisions.add(point.revision);
    points.push(point);
    if (points.length === 10) break;
  }
  return points.sort((a, b) => a.revisionTime - b.revisionTime);
}
