import type { SearchProfile } from '../domain';
import { sameTezPlace } from './tezCatalog';

/** Match only explicit, provider-grounded stay location facts, never hotel names. */
export function tezIntentFits(profile: SearchProfile, facts: Record<string, unknown>): boolean {
  const intent = profile.intent;
  if (!intent) return true;
  // Free-form requirements cannot be proven by the structured TEZ search response.
  if (intent.must.length) return false;
  const equal = (actual: unknown, expected: string) =>
    typeof actual === 'string' && actual.trim().toLocaleLowerCase('ru-RU') === expected.trim().toLocaleLowerCase('ru-RU');
  return !intent.places.length || intent.places.some(place =>
    typeof facts['stay.country'] === 'string' && sameTezPlace(facts['stay.country'], place.country)
    && (!place.region || (typeof facts['stay.region'] === 'string' && sameTezPlace(facts['stay.region'], place.region)))
    && (!place.area || equal(facts['stay.area'], place.area)));
}
