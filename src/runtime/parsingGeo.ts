import { normalizeStage1Geo, stage1CityWithinCountry } from '../parser/stage1Vocabulary';
import type { GeoPlace, GeoResolver } from '../profiles';
import type { ItineraryEvidence } from './matchingItineraries';

const metros = new Set(['MOW', 'LED', 'IST', 'BKK', 'DXB', 'BJS', 'LON', 'PAR', 'HKT']);
const extraCountries = new Set(['GB', 'FR']);
const countries = ['TR', 'EG', 'AE', 'TH', 'VN', 'RU', 'CN', 'MV', 'LK', 'TZ', 'GE', 'AM', 'GB', 'FR'];
const zones = new Map([
  ['MOW', 'Europe/Moscow'], ['LED', 'Europe/Moscow'], ['IST', 'Europe/Istanbul'],
  ['BKK', 'Asia/Bangkok'], ['HKT', 'Asia/Bangkok'], ['DXB', 'Asia/Dubai'], ['FUJ', 'Asia/Dubai'],
  ['BJS', 'Asia/Shanghai'], ['LON', 'Europe/London'], ['PAR', 'Europe/Paris'],
]);

function airportCity(iata: string): string | undefined {
  const place = normalizeStage1Geo(iata, 'route');
  return place?.airport === iata ? place.id : undefined;
}

function placeCity(place: Exclude<GeoPlace, { kind: 'country' }>): string | undefined {
  return place.kind === 'airport' ? airportCity(place.iata) : place.id;
}

function countryOf(place: GeoPlace): string | undefined {
  if (place.kind === 'country') return countries.includes(place.iso2) ? place.iso2 : undefined;
  const city = placeCity(place);
  return city && countries.find(country => stage1CityWithinCountry(city, country)) || undefined;
}

export const stage1Geo: GeoResolver = {
  resolve(raw) {
    const [prefix, suffix] = raw.trim().split(':');
    if (suffix !== undefined) {
      if (raw.trim() !== prefix + ':' + suffix) return;
      if (prefix === 'airport' && airportCity(suffix)) return { kind: 'airport', iata: suffix };
      if (prefix === 'metro' && metros.has(suffix)) return { kind: 'metro', id: suffix };
      if (prefix === 'city' && normalizeStage1Geo(suffix)?.id === suffix && suffix.length === 3) {
        return { kind: 'city', id: suffix };
      }
      return undefined;
    }
    const code = prefix.toUpperCase();
    const place = normalizeStage1Geo(prefix) ?? normalizeStage1Geo(code);
    if (extraCountries.has(code) || place?.id.length === 2) return { kind: 'country', iso2: place?.id ?? code };
    if (place) return metros.has(place.id) ? { kind: 'metro', id: place.id } : { kind: 'city', id: place.id };
    if (airportCity(code)) return { kind: 'airport', iata: code };
    return undefined;
  },
  contains(area, place) {
    if (place.kind === 'country') return undefined;
    const city = placeCity(place);
    if (!city) return undefined;
    if (area.kind === 'country' && countryOf(place) === area.iso2) return true;
    if (area.kind === 'metro' && metros.has(area.id) && place.kind !== 'metro' && area.id === city) return true;
    return undefined;
  },
  disjoint(a, b) {
    const left = countryOf(a);
    const right = countryOf(b);
    return left && right && left !== right ? true : undefined;
  },
};

export const stage1Airport: ItineraryEvidence['airport'] = iata => {
  const metro = airportCity(iata);
  const timeZone = metro && zones.get(metro);
  if (metro && timeZone) return { metro, timeZone, provenance: 'Stage 1 airport/metro vocabulary and IANA time zone' };
  return undefined;
};
