import { createHash } from 'node:crypto';
import type { SearchProfile } from '../domain';
import { TEZ_MAPPING_VERSION, TezQuerySchema, type TezQuery, type TezFamilyAccommodation } from '../sources';
import { currencyIds, type TezSearchFilters } from '../sources/tez';
import type { TezCatalog } from './tezCatalog';

export const tezParserVersion = 'structured:' + TEZ_MAPPING_VERSION;
const dayMs = 86_400_000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
export const isTezIndicative = (query: TezQuery) => !query.familyParty;

export function tezFamilyScope(ownerId: string, profileId: string, revision: number): string {
  return createHash('sha256').update(JSON.stringify(['tez-quote-scope-v1', ownerId, profileId, revision])).digest('hex');
}

export function tezFamilyParty(profile: SearchProfile) {
  const adults = profile.travelers.filter(({ role }) => role === 'adult').length;
  const children = profile.travelers.length - adults;
  return { adults, children };
}

export function tezQueries(profile: SearchProfile, today: string, filters: TezSearchFilters, catalog: TezCatalog,
  accommodations: readonly TezFamilyAccommodation[] = []) {
  const { hard, travelers, rooms } = profile;
  const party = tezFamilyParty(profile);
  const family = party.children > 0;
  const partyStatus = rooms.length > 1 ? 'multi-room-unsupported'
    : rooms.length !== 1 || party.adults < 1 || party.adults > (family ? 4 : 2) || party.children > 2
      ? 'unsupported-party' : family && profile.tezFamilyConsent !== true ? 'family-consent-required'
      : family && travelers.some(({ role, age }) => role === 'child' && age.kind !== 'dob')
        ? 'family-birth-date-required' : undefined;
  if (hard.tripTypes && !hard.tripTypes.includes('package')) return { status: 'unsupported-trip' } as const;
  const after = hard.departureDates?.from;
  const before = hard.departureDates?.to;
  const nightsMin = hard.nights?.min;
  const nightsMax = hard.nights?.max;
  if (!after || !before || !nightsMin || !nightsMax || !hard.originIds || !(hard.destinationIds || profile.intent?.places.length)) {
    return { status: 'unbounded-profile' } as const;
  }
  if (before < today) return { status: 'expired-profile' } as const;
  const start = after < today ? today : after;
  const { routes, clipped, status } = catalog.resolve(profile);
  if (!routes.length) return { status } as const;
  const budget = hard.totalBudget;
  if (budget && budget.currency !== currencyIds[filters.currency]) return { status: 'budget-currency' } as const;
  const priceMax = budget ? Math.min(filters.priceMax, Math.ceil(Number(budget.amount))) : filters.priceMax;
  if (!priceMax || priceMax < filters.priceMin) return { status: 'budget-range' } as const;
  if (nightsMax > 540) return { status: 'unsupported-bounds' } as const;
  const firstPage = Date.parse(after) + Math.floor((Date.parse(start) - Date.parse(after)) / (20 * dayMs)) * 20 * dayMs;
  const end = Date.parse(before);
  const queries: TezQuery[] = [];
  const placement = new Set<NonNullable<typeof partyStatus> | 'family-accommodation-unsupported'>();
  for (let time = firstPage; time <= end; time += 20 * dayMs) {
    for (const { cityId, countryId, tourId } of routes) {
      const scopes = family && !partyStatus ? accommodations.filter(scope => scope.cityId === cityId && scope.countryId === countryId
        && scope.adults === party.adults && scope.children === party.children) : [];
      const exact = !partyStatus && (!family || scopes.length === 1);
      if (!exact) placement.add(partyStatus ?? 'family-accommodation-unsupported');
      for (let lo = nightsMin; lo <= nightsMax; lo += 9) {
        const input = TezQuerySchema.safeParse({
          ...filters, priceMax, cityId, countryId, tourId, accommodationId: exact ? scopes[0]?.accommodationId ?? party.adults : 2,
          familyParty: exact && family ? party : undefined,
          after: isoDay(Math.max(time, Date.parse(start))), before: isoDay(Math.min(end, time + 19 * dayMs)),
          nightsMin: lo, nightsMax: Math.min(nightsMax, lo + 8),
        });
        if (!input.success || queries.length >= 256) return { status: 'unsupported-bounds' } as const;
        queries.push(input.data);
        if (exact && family) queries.push({ ...input.data, accommodationId: 2, familyParty: undefined });
      }
    }
  }
  return { status: 'planned', queries, clipped, placement: [...placement] } as const;
}
