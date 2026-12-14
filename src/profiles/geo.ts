export type GeoPlace = Readonly<
  | { kind: 'country'; iso2: string }
  | { kind: 'city'; id: string }
  | { kind: 'metro'; id: string }
  | { kind: 'airport'; iata: string }
>;

export interface GeoResolver {
  /** Resolve an alias or canonical geo ID. Ambiguous and unrecognized IDs return undefined. */
  resolve(id: string): GeoPlace | undefined;
  /** True certifies full membership. False can include partial overlap. */
  contains(area: GeoPlace, place: GeoPlace): boolean | undefined;
  /** Symmetric evidence that two locations have no overlap. */
  disjoint?(a: GeoPlace, b: GeoPlace): boolean | undefined;
}

export type Outcome = 'met' | 'unmet' | 'unknown';

export function compareGeo(
  requested: GeoPlace | undefined, actual: GeoPlace, resolver: GeoResolver,
): Outcome {
  if (!requested) return 'unknown';
  switch (actual.kind) {
    case 'country':
      if (requested.kind === 'country') return actual.iso2 === requested.iso2 ? 'met' : 'unmet';
      break;
    case 'city':
      if (requested.kind === 'city') return actual.id === requested.id ? 'met' : 'unmet';
      break;
    case 'metro':
      if (requested.kind === 'metro') return actual.id === requested.id ? 'met' : 'unmet';
      break;
    case 'airport':
      if (requested.kind === 'airport') return actual.iata === requested.iata ? 'met' : 'unmet';
      break;
  }
  if (resolver.contains(requested, actual) === true) return 'met';
  if (resolver.disjoint?.(requested, actual) === true) return 'unmet';
  return 'unknown';
}

export function validateGeo(place: GeoPlace | undefined): GeoPlace | undefined {
  if (place?.kind === 'country' && !/^[A-Z]{2}$/.test(place.iso2)) return undefined;
  if (place?.kind === 'airport' && !/^[A-Z]{3}$/.test(place.iata)) return undefined;
  return place;
}
