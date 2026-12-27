import type { SearchProfile } from '../domain';
import { sameTezPlace, sameTezRegion } from '../sources/tezGeo';

/** Match only explicit, provider-grounded stay location facts, never hotel names. */
export function tezIntentFits(profile: SearchProfile, facts: Record<string, unknown>): boolean {
  const intent = profile.intent;
  if (!intent) return true;
  // Free-form requirements cannot be proven by the structured TEZ search response.
  if (intent.must.length) return false;
  const equal = (actual: unknown, expected: string) =>
    typeof actual === 'string' && actual.trim().toLocaleLowerCase('ru-RU') === expected.trim().toLocaleLowerCase('ru-RU');
  const country = facts['stay.country'];
  const region = facts['stay.region'];
  const parent = facts['stay.parentRegion'];
  const matchesRegion = (expected: string) => typeof region === 'string' && (sameTezRegion(region, expected)
    || (typeof parent === 'string' && sameTezRegion(parent, expected)));
  return !intent.places.length || intent.places.some(place =>
    typeof country === 'string' && sameTezPlace(country, place.country)
    && (!place.region || matchesRegion(place.region))
    && (!place.area || equal(facts['stay.area'], place.area)));
}
