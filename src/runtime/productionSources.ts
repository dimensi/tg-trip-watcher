import { z } from 'zod';
import { SourceRevisionSchema, sourceRevisionKey, type RawSourceMessage, type SourceRevision } from '../domain';
import { TezFamilyAccommodationSchema, TezQuerySchema } from '../sources';
import { channelPeerId, telegramSource } from '../telegram/sourceMessage';
import type { TravelSourcesOptions } from './sources';
import type { ApprovedTelegramPostLookup } from './sourcesManual';

type Settings = Readonly<Record<string, string | undefined>>;

function flag(env: Settings, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw new Error(`${name} must be 0 or 1`);
}

function number(env: Settings, name: string, fallback?: number): number {
  const value = env[name];
  if (value === undefined && fallback !== undefined) return fallback;
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  throw new Error(`${name} must be a nonnegative integer`);
}

export function readProductionSources(env: Settings): TravelSourcesOptions {
  const cbr = flag(env, 'TRIP_CBR') ? { maxAgeDays: number(env, 'TRIP_CBR_MAX_AGE_DAYS', 0) } : undefined;
  const intervalMs = number(env, 'TRIP_SOURCE_INTERVAL_MINUTES', 15) * 60_000;
  if (!flag(env, 'TRIP_TEZ')) return { cbr, intervalMs };
  const parsed = TezQuerySchema.safeParse({
    cityId: 345, countryId: 1104, accommodationId: 1, after: '2026-01-01', before: '2026-01-01',
    nightsMin: 1, nightsMax: 1, currency: number(env, 'TRIP_TEZ_CURRENCY', 8390),
    priceMin: number(env, 'TRIP_TEZ_PRICE_MIN', 0), priceMax: number(env, 'TRIP_TEZ_PRICE_MAX'),
    hotelClassId: number(env, 'TRIP_TEZ_HOTEL_CLASS_ID'), rAndBId: number(env, 'TRIP_TEZ_MEAL_ID'),
  });
  if (!parsed.success) throw new Error('Invalid TEZ source filters');
  let familyAccommodations: z.infer<typeof TezFamilyAccommodationSchema>[];
  try {
    familyAccommodations = z.array(TezFamilyAccommodationSchema).max(100)
      .parse(JSON.parse(env.TRIP_TEZ_FAMILY_ACCOMMODATIONS ?? '[]'));
    const scope = familyAccommodations.map(({ cityId, countryId, adults, children }) =>
      JSON.stringify([cityId, countryId, adults, children]));
    const ids = familyAccommodations.map(({ cityId, countryId, accommodationId }) =>
      JSON.stringify([cityId, countryId, accommodationId]));
    if (new Set(scope).size !== scope.length || new Set(ids).size !== ids.length) throw new Error();
  } catch {
    throw new Error('Invalid TRIP_TEZ_FAMILY_ACCOMMODATIONS');
  }
  const { currency, priceMin, priceMax, hotelClassId, rAndBId } = parsed.data;
  return { cbr, intervalMs, tez: { enabled: true, filters: { currency, priceMin, priceMax, hotelClassId, rAndBId,
    hotelClassBetter: true, rAndBBetter: true },
    ...(familyAccommodations.length && { familyAccommodations }),
    maxSearches: number(env, 'TRIP_TEZ_MAX_SEARCHES', 4) } };
}

const approvalSchema = z.strictObject({
  username: z.string().regex(/^[a-z][a-z0-9_]{3,31}$/),
  revision: SourceRevisionSchema,
}).refine(({ revision: { post } }) => post.source === telegramSource &&
  /^-100[1-9]\d*$/.test(post.peerId) && /^[1-9]\d*$/.test(post.messageId));

/** Explicit per-revision authorization plus a live, applied public username-to-peer mapping. */
export function publicPostPolicy(raw: string | undefined, lookup: ApprovedTelegramPostLookup) {
  let approvals: z.infer<typeof approvalSchema>[];
  try {
    approvals = z.array(approvalSchema).max(100).parse(JSON.parse(raw ?? '[]'));
  } catch {
    throw new Error('Invalid TRIP_PUBLIC_TELEGRAM_REVISIONS');
  }
  const byRevision = new Map(approvals.map(({ username, revision }) => [sourceRevisionKey(revision), username]));
  function approveRevision(revision: SourceRevision): boolean {
    const username = byRevision.get(sourceRevisionKey(revision));
    if (!username) return false;
    const lease = lookup({ kind: 'username', value: username });
    return lease !== undefined && lease.authorized() && channelPeerId(lease.peer.channelId) === revision.post.peerId;
  }
  return {
    approveRevision,
    authorizeCapture({ revision, links }: Readonly<RawSourceMessage>) {
      const { peerId, messageId } = revision.post;
      return links.includes(`https://t.me/c/${peerId.slice(4)}/${messageId}`) && approveRevision(revision);
    },
  };
}
