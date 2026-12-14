import { hasActiveFilters, matchesFilters } from '../filters/tourFilters';
import type { ParsedTour, TourFilters } from '../types/tour';
import { freezeSnapshot, type Immutable } from './revisions';

export interface LegacyProfile {
  readonly kind: 'legacy';
  readonly state: 'active' | 'disabled';
  readonly original: Immutable<TourFilters>;
}

export function convertLegacyFilters(filters: TourFilters): LegacyProfile {
  return freezeSnapshot({
    kind: 'legacy',
    state: hasActiveFilters(filters) ? 'active' : 'disabled',
    original: structuredClone(filters),
  } satisfies LegacyProfile);
}

export function evaluateLegacyProfile(
  profile: LegacyProfile, tour: ParsedTour,
): 'disabled' | 'matched' | 'unmatched' {
  if (profile.state === 'disabled') return 'disabled';
  const { departureCities, arrivalCities, ...other } = profile.original;
  return matchesFilters(tour, { ...other, departureCities: [...departureCities], arrivalCities: [...arrivalCities] })
    ? 'matched' : 'unmatched';
}
