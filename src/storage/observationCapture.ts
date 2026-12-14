import type Database from 'better-sqlite3';
import { candidateOfferKey, resolvesEvidenceLocator, sourceRevisionKey,
  type AttributedCandidate, type RawSourceMessage } from '../domain';
import { key } from './identity';

export function priceCaptureKey(db: Database.Database, version: string, source: AttributedCandidate, at: number): string | undefined {
  const read = db.prepare('SELECT message FROM raw_observations WHERE revision=? AND observed=?');
  const verified = source.candidate.quoteEvidence?.original.locators.some((locator) => {
    const revision = sourceRevisionKey(locator.revision);
    const album = source.candidate.sources.find((entry) => sourceRevisionKey(entry.revision) === revision)?.verifiedAlbumId;
    return (read.all(revision, at) as { message: string }[]).map(({ message }) => JSON.parse(message) as RawSourceMessage)
      .some((capture) => (album === undefined || capture.albumId === album) && resolvesEvidenceLocator(locator, capture));
  });
  return verified ? key('observed-price', version, candidateOfferKey(source), sourceRevisionKey(source.ref.revision), at) : undefined;
}
