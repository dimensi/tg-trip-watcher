import Database from 'better-sqlite3';
import { OfferMatchSchema, type OfferVersion } from '../domain';
import { stableJson } from '../storage/identity';
import type { ItineraryScope } from './matchingItineraries';
import { budgetVariantMatchId, isBudgetOnlyMatch } from './matching';

/** C's public owner queries omit needs-evidence matches. Read one current row by its composite key. */
export function hasStoredBudgetMatch(path: string, scope: ItineraryScope, variant: OfferVersion,
  reviewCurrent?: (reviewId: string, peerId: string) => boolean, now = Date.now()): boolean {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') || path.trim() === ':memory:') return false;
  let db: Database.Database;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
  } catch (error) {
    if (error instanceof TypeError || error instanceof Database.SqliteError) return false;
    throw error;
  }
  try {
    const matchId = budgetVariantMatchId(scope.ownerId, scope.profileId, scope.profileRevision, variant);
    const row = db.prepare(`
      SELECT m.match
      FROM profiles p
      JOIN versions v ON v.id = ? AND v.logical = ?
      JOIN matches m ON m.owner = p.owner AND m.profile = p.id AND m.revision = p.revision
        AND m.version = v.id AND m.generation = v.generation AND m.match_id = ?
      LEFT JOIN preferences f ON f.owner = p.owner AND f.logical = v.logical
      WHERE p.owner = ? AND p.id = ? AND p.revision = ?
        AND json_extract(p.data, '$.kind') = 'native'
        AND json_extract(p.data, '$.preferences.enabled') IS NOT 0
        AND coalesce(f.dismissed, 0) = 0
        AND EXISTS (SELECT 1 FROM appearances a WHERE a.version = v.id AND a.active = 1 AND a.offer = ?)
    `).get(variant.versionId, variant.logicalOfferId, matchId, scope.ownerId, scope.profileId, scope.profileRevision,
      stableJson(variant)) as { match: string } | undefined;
    if (!row) return false;
    const { data: match } = OfferMatchSchema.safeParse(JSON.parse(row.match));
    const review = match?.estimate.status !== 'unknown' ? match?.estimate.quoteReview : undefined;
    if (review && (!review.reviewId || Date.parse(review.validUntil) <= now
      || reviewCurrent?.(review.reviewId, variant.contributions[0].ref.revision.post.peerId) !== true)) return false;
    return Boolean(match && match.matchId === matchId && match.profileId === scope.profileId && match.versionId === variant.versionId
      && isBudgetOnlyMatch(match));
  } catch (error) {
    if (error instanceof Database.SqliteError || error instanceof SyntaxError) return false;
    throw error;
  } finally {
    db.close();
  }
}
