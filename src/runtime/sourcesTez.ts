import { createHash } from 'node:crypto';
import type { SearchProfile } from '../domain';
import { TEZ_MAPPING_VERSION, TezQuerySchema, type TezQuery, type TezFamilyAccommodation } from '../sources';

export const tezParserVersion = 'structured:' + TEZ_MAPPING_VERSION;
const origins = new Map([['MOW', 345], ['LED', 521]]);
const destinations = new Map([['TR', 1104], ['EG', 5732], ['ES', 5733], ['TH', 12695]]);
const dayMs = 86_400_000;

export type TezSearchFilters = Pick<TezQuery, 'currency' | 'priceMin' | 'priceMax' | 'hotelClassId' |
  'rAndBId' | 'hotelClassBetter' | 'rAndBBetter'>;

export function tezFamilyScope(ownerId: string, profileId: string, revision: number): string {
  return createHash('sha256').update(JSON.stringify(['tez-quote-scope-v1', ownerId, profileId, revision])).digest('hex');
}

export function tezFamilyParty(profile: SearchProfile) {
  const adults = profile.travelers.filter(({ role }) => role === 'adult').length;
  const children = profile.travelers.length - adults;
  return { adults, children };
}

export function tezQueries(profile: SearchProfile, today: string, filters: TezSearchFilters,
  accommodations: readonly TezFamilyAccommodation[] = []) {
  const { hard, travelers, rooms } = profile;
  const party = tezFamilyParty(profile);
  const family = party.children > 0;
  if (rooms.length !== 1 || party.adults < 1 || party.adults > (family ? 4 : 2) || party.children > 2) {
    return { status: 'unsupported-party' } as const;
  }
  if (family && profile.tezFamilyConsent !== true) return { status: 'family-consent-required' } as const;
  if (family && travelers.some(({ role, age }) => role === 'child' && age.kind !== 'dob')) {
    return { status: 'family-birth-date-required' } as const;
  }
  if (hard.tripTypes && !hard.tripTypes.includes('package')) return { status: 'unsupported-trip' } as const;
  const after = hard.departureDates?.from;
  const before = hard.departureDates?.to;
  const nightsMin = hard.nights?.min;
  const nightsMax = hard.nights?.max;
  if (!after || !before || !nightsMin || !nightsMax || !hard.originIds || !hard.destinationIds) {
    return { status: 'unbounded-profile' } as const;
  }
  if (before < today) return { status: 'expired-profile' } as const;
  const start = after < today ? today : after;
  const windowEnd = new Date(Math.min(Date.parse(before), Date.parse(start) + 19 * dayMs)).toISOString().slice(0, 10);
  const endNights = Math.min(nightsMax, nightsMin + 8, 540);
  const cityIds = new Set(hard.originIds.map(code => origins.get(code)));
  const countryIds = new Set(hard.destinationIds.map(code => destinations.get(code)));
  let clipped = windowEnd !== before || endNights !== nightsMax;
  const missingOrigin = cityIds.delete(undefined);
  const missingDestination = countryIds.delete(undefined);
  if (!cityIds.size || !countryIds.size) return { status: 'unsupported-route' } as const;
  const queries: TezQuery[] = [];
  for (const cityId of cityIds) {
    for (const countryId of countryIds) {
      const scopes = family ? accommodations.filter(scope => scope.cityId === cityId && scope.countryId === countryId
        && scope.adults === party.adults && scope.children === party.children) : [];
      if (family && scopes.length !== 1) {
        clipped = true;
        continue;
      }
      const input = TezQuerySchema.safeParse({
        ...filters, cityId, countryId, accommodationId: scopes[0]?.accommodationId ?? party.adults,
        familyParty: family ? party : undefined,
        after: start, before: windowEnd, nightsMin, nightsMax: endNights,
      });
      if (!input.success) return { status: 'unsupported-bounds' } as const;
      queries.push(input.data);
    }
  }
  if (!queries.length) return { status: 'family-accommodation-unsupported' } as const;
  return { status: 'planned', queries, clipped: clipped || missingOrigin || missingDestination } as const;
}
