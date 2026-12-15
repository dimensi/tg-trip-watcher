import { openSync, closeSync, fstatSync, readSync } from 'node:fs';
import Database from 'better-sqlite3';
import { OfferVersionSchema, ParseResultSchema, RawSourceMessageSchema, sourceRevisionKey } from '../domain';
import { familyCandidateDigest, parseFamilyReviews, resolveFamilyReviews } from '../runtime/productionPricing';

function readManifest(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size > 262_144) throw new Error();
    const bytes = Buffer.alloc(size + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    if (read !== size) throw new Error();
    return bytes.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function auditQuotes(path: string, version: string, manifest?: string, asOf = new Date().toISOString()) {
  if (version !== 'recent' && !/^[0-9a-f]{64}$/.test(version)) throw new Error();
  const reviews = manifest ? parseFamilyReviews(readManifest(manifest)) : [];
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 500 });
  try {
    return db.transaction(() => {
      const rows = (version === 'recent'
        ? db.prepare(`SELECT a.offer FROM appearances a JOIN versions v ON v.id=a.version
          WHERE a.active=1 AND json_extract(a.offer,'$.contributions[0].ref.revision.post.source')='telegram.mtproto'
          AND json_extract(a.offer,'$.quoteEvidence.original.state')='observed'
          ORDER BY v.created DESC,a.version,a.offer LIMIT 12`).pluck().all()
        : db.prepare('SELECT offer FROM appearances WHERE version=? AND active=1 ORDER BY offer LIMIT 9')
          .pluck().all(version)) as string[];
      if (version !== 'recent' && rows.length > 8) throw new Error();
      return rows.flatMap(row => {
        const offer = OfferVersionSchema.parse(JSON.parse(row));
        const source = offer.contributions[0];
        const quote = source.candidate.terms.quote;
        const anchor = source.candidate.quoteEvidence?.original;
        if (offer.contributions.length !== 1 || source.ref.revision.post.source !== 'telegram.mtproto'
          || !quote || anchor?.state !== 'observed' || anchor.locators.length !== 1 || anchor.locators[0].kind !== 'text') return [];
        const key = sourceRevisionKey(source.ref.revision);
        const raw = db.prepare('SELECT result FROM parse_results WHERE revision=? AND parser=?').pluck()
          .get(key, source.ref.parserVersion) as string | undefined;
        const result = raw ? ParseResultSchema.parse(JSON.parse(raw)) : undefined;
        const captures = db.prepare('SELECT message FROM raw_observations WHERE revision=? ORDER BY observed DESC LIMIT 64')
          .pluck().all(key).map(message => RawSourceMessageSchema.parse(JSON.parse(String(message))));
        const digest = familyCandidateDigest(source);
        return [{
          versionId: offer.versionId, candidateDigest: digest,
          quoteLocator: { kind: 'text', field: anchor.locators[0].field, span: anchor.locators[0].span },
          original: quote.original,
          basis: quote.basis, period: quote.period, direction: quote.flightDirection,
          candidatesInCapture: result?.status !== 'retryable-failure' ? result?.candidates.length : undefined,
          validationScope: 'committed-structure-only',
          reviews: resolveFamilyReviews(source, result, captures, reviews.filter(review => review.candidateDigest === digest), asOf)
            .map(({ result }) => ({
              evidence: result.status,
              ...(result.status === 'resolved' && { validUntil: result.quote.validUntil }),
            })),
        }];
      });
    })();
  } finally {
    db.close();
  }
}
