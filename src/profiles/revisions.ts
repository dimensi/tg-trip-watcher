import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SearchProfileSchema, type SearchProfile } from '../domain';

export type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;

export function freezeSnapshot<T>(value: T): Immutable<T> {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value as Immutable<T>;
}

export interface ProfileRevision {
  readonly profile: Immutable<SearchProfile>;
  readonly revision: number;
}

function parseProfile(input: unknown): SearchProfile {
  const validated = SearchProfileSchema.parse(input);
  // The schema contains JSON values. Normalize optional undefined to absence for persisted replay.
  return JSON.parse(JSON.stringify(validated)) as SearchProfile;
}

/** Also restores a persisted snapshot at its supplied revision. */
export function createProfileRevision(input: unknown, revision = 1): ProfileRevision {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RangeError('Profile revision must be a positive safe integer');
  }
  return freezeSnapshot({ profile: parseProfile(input), revision });
}

export function updateProfileRevision(
  current: ProfileRevision, expectedRevision: number, input: unknown,
): ProfileRevision {
  if (current.revision !== expectedRevision) throw new Error('Stale profile revision');
  const profile = parseProfile(input);
  if (current.profile.id !== profile.id) throw new Error('Profile ID cannot change');
  if (isDeepStrictEqual(current.profile, profile)) return current;
  return createProfileRevision(profile, current.revision + 1);
}

export type MatchIdentity = (revision: ProfileRevision, versionId: string) => string;

export const stableMatchId: MatchIdentity = ({ profile, revision }, versionId) =>
  createHash('sha256').update(JSON.stringify(['profile-match-v1', profile.id, revision, versionId])).digest('hex');
