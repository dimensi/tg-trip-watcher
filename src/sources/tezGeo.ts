import { normalizeStage1Geo } from '../parser/stage1Vocabulary';

const normalized = (name: string) => name.trim().toLowerCase().replaceAll('ё', 'е').replace(/[\s-]+/gu, ' ');
export const tezGeo = (name: string) => normalizeStage1Geo(name, 'catalog')?.id;

export function sameTezPlace(a: string, b: string) {
  if (normalized(a) === normalized(b)) return true;
  const id = tezGeo(a);
  return id !== undefined && id === tezGeo(b);
}

// Stage 1 sometimes routes an island to its country. That is never proof of a resort.
export function tezRegionId(name: string) {
  const id = tezGeo(name);
  return id?.length === 3 ? id : name;
}

export function sameTezRegion(a: string, b: string) {
  return normalized(a) === normalized(b) || tezRegionId(a) === tezRegionId(b);
}

// Keep a spaced catalog separator distinct from hyphens inside place names.
const separator = /\s+[-–—]\s+/u;
export function tezZoneParent(name: string, resorts: readonly { name: string }[]) {
  const [city, zone, other] = name.split(separator);
  if (!zone || other) return;
  // A combined resort or airport label alone is not a hierarchy.
  return resorts.some(r => r.name.toLowerCase() === `${city.toLowerCase()} - город`) ? city : undefined;
}

export function tezRegionSuggestion(name: string, requested: string) {
  const spelling = (value: string) => normalized(value).replace(/ья$/u, 'ия');
  return name.split(separator).some(part => spelling(part) === spelling(requested));
}
