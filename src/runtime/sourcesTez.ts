import { createHash } from 'node:crypto';
import type { SearchProfile } from '../domain';
import { TEZ_MAPPING_VERSION, TEZ_PHUKET_REGION, TezQuerySchema, type TezQuery, type TezFamilyAccommodation } from '../sources';

export const tezParserVersion = 'structured:' + TEZ_MAPPING_VERSION;
const origins = new Map([['MOW', 345], ['LED', 521]]);
const destinations = new Map([['TR', 1104], ['EG', 5732], ['ES', 5733], ['TH', 12695]]);
const dayMs = 86_400_000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
export const isTezIndicative = (query: TezQuery) => query.countryId === 12695 && query.accommodationId === 2 && !query.familyParty;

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
  const partyStatus = rooms.length > 1 ? 'multi-room-unsupported'
    : rooms.length !== 1 || party.adults < 1 || party.adults > (family ? 4 : 2) || party.children > 2
      ? 'unsupported-party' : family && profile.tezFamilyConsent !== true ? 'family-consent-required'
      : family && travelers.some(({ role, age }) => role === 'child' && age.kind !== 'dob')
        ? 'family-birth-date-required' : undefined;
  const thailand = hard.destinationIds?.some(code => code === 'TH' || code === 'HKT');
  if (partyStatus && !thailand) return { status: partyStatus } as const;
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
  const cityIds = new Set(hard.originIds.map(code => origins.get(code)));
  const routes = new Map(hard.destinationIds.map(code => [code, code === 'HKT' ? 12695 : destinations.get(code)]));
  let clipped = cityIds.delete(undefined);
  if (!cityIds.size || ![...routes.values()].some(Boolean)) return { status: 'unsupported-route' } as const;
  if (nightsMax > 540) return { status: 'unsupported-bounds' } as const;
  const firstPageEnd = Math.min(Date.parse(before), Date.parse(start) + 19 * dayMs);
  const queries: TezQuery[] = [];
  const placement = new Set<NonNullable<typeof partyStatus> | 'family-accommodation-unsupported'>();
  for (const cityId of cityIds) {
    for (const [destination, countryId] of routes) {
      if (!countryId) { clipped = true; continue; }
      const scopes = family && !partyStatus ? accommodations.filter(scope => scope.cityId === cityId && scope.countryId === countryId
        && scope.adults === party.adults && scope.children === party.children) : [];
      const exact = !partyStatus && (!family || scopes.length === 1);
      if (!exact) placement.add(partyStatus ?? 'family-accommodation-unsupported');
      const thai = countryId === 12695;
      if (!exact && !thai) {
        clipped = true;
        continue;
      }
      const routeEnd = thai ? Date.parse(before) : firstPageEnd;
      const routeNightsMax = thai ? nightsMax : Math.min(nightsMax, nightsMin + 8);
      if (routeEnd < Date.parse(before) || routeNightsMax < nightsMax) clipped = true;
      const firstPage = thai
        ? Date.parse(after) + Math.floor((Date.parse(start) - Date.parse(after)) / (20 * dayMs)) * 20 * dayMs
        : Date.parse(start);
      for (let time = firstPage; time <= routeEnd; time += 20 * dayMs) {
        for (let lo = nightsMin; lo <= routeNightsMax; lo += 9) {
          const input = TezQuerySchema.safeParse({
            ...filters, cityId, countryId, accommodationId: exact ? scopes[0]?.accommodationId ?? party.adults : 2,
            familyParty: exact && family ? party : undefined,
            tourId: destination === 'HKT' ? TEZ_PHUKET_REGION : undefined,
            after: isoDay(Math.max(time, Date.parse(start))), before: isoDay(Math.min(routeEnd, time + 19 * dayMs)),
            nightsMin: lo, nightsMax: Math.min(routeNightsMax, lo + 8),
          });
          if (!input.success) return { status: 'unsupported-bounds' } as const;
          queries.push(input.data);
          if (thai && exact && family) queries.push({ ...input.data, accommodationId: 2, familyParty: undefined });
        }
      }
    }
  }
  if (!queries.length) return { status: 'family-accommodation-unsupported' } as const;
  return { status: 'planned', queries, clipped, placement: [...placement] } as const;
}
