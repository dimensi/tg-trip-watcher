import type { SearchProfile } from '../domain';
import { normalizeStage1Geo, stage1CityWithinCountry } from '../parser/stage1Vocabulary';
import { sameTezPlace, sameTezRegion, tezGeo as geo, tezRegionId, tezRegionSuggestion, tezZoneParent } from '../sources/tezGeo';
import type { createTezSource, TezLocation, TezRoute } from '../sources';
import { TezRotation } from './tezRotation';

type Source = ReturnType<typeof createTezSource>;
type References = Awaited<ReturnType<Source['references']>>;
type Resorts = Awaited<ReturnType<Source['byCountry']>>;
const regionNames = new Intl.DisplayNames('ru', { type: 'region' });
const routeKey = (route: TezRoute) => `${route.cityId}:${route.countryId}`;
type StayRoute = TezRoute & { tourId?: number };

function unique<T>(items: T[]) {
  return items.length === 1 ? items[0] : undefined;
}

/** One provider snapshot for both planning and interpreting the route echoed by getResult. */
export class TezCatalog {
  private refs?: References;
  private refreshed = 0;
  private resorts = new Map<string, Resorts>();
  private readonly rotation = new TezRotation();

  private targets(profile: SearchProfile) {
    const { hard, intent } = profile;
    const places = intent?.places.length ? intent.places : (hard.destinationIds ?? []).map(id => {
      const country = this.refs?.countries.find(c => stage1CityWithinCountry(id, geo(c.name) ?? ''));
      return country ? { country: country.name, region: id }
        : { country: /^[A-Z]{2}$/.test(id) ? regionNames.of(id) ?? id : id, region: null };
    });
    return (hard.originIds ?? []).flatMap(origin => places.map(place => {
      const departure = normalizeStage1Geo(origin, 'route')?.id ?? origin;
      const city = unique(this.refs?.cities.filter(c => sameTezPlace(c.name, departure)) ?? []);
      const country = unique(this.refs?.countries.filter(c => sameTezPlace(c.name, place.country)) ?? []);
      if (!city || !country) return;
      return { cityId: city.cityId, countryId: country.countryId, region: place.region };
    }));
  }

  async refresh(source: Pick<Source, 'references' | 'byCountry'>, profiles: SearchProfile[], now: number,
    count: (code: string) => void) {
    if (!profiles.length) return;
    if (!this.refs || now - this.refreshed >= 6 * 3_600_000) {
      try {
        this.refs = await source.references();
        this.refreshed = now;
        this.resorts.clear();
      } catch {
        count('references-failed');
        if (!this.refs || now - this.refreshed >= 86_400_000) { this.refs = undefined; return; }
      }
    }
    // Only request the city/country pairs needed for a specific stay. Never send profile text or DOB.
    const pending = new Map<string, TezRoute>();
    for (const profile of profiles) {
      for (const target of this.targets(profile)) {
        if (!target?.region) continue;
        const key = routeKey(target);
        if (!this.resorts.has(key)) pending.set(key, { cityId: target.cityId, countryId: target.countryId });
      }
    }
    if (pending.size > 4) count('catalog-cycle-limit');
    for (const route of this.rotation.ordered([...pending.values()], routeKey).slice(0, 4)) {
      const key = routeKey(route);
      this.rotation.attempted(key);
      try {
        this.resorts.set(key, await source.byCountry(route));
      } catch { count('resorts-failed'); }
    }
  }

  resolve(profile: SearchProfile) {
    const routes = new Map<string, StayRoute>();
    const suggestions = new Set<string>();
    let clipped = false;
    let missing = !this.refs;
    let unknownRegion = false;
    for (const target of this.targets(profile)) {
      if (!target) { clipped = true; continue; }
      const { cityId, countryId, region } = target;
      const key = routeKey(target);
      if (!region) { routes.set(key, { cityId, countryId }); continue; }
      const resorts = this.resorts.get(key);
      if (!resorts) { missing = clipped = true; continue; }
      const exact = resorts.filter(r => sameTezRegion(r.name, region));
      const matches = exact.length ? exact : resorts.filter(r => {
        const parent = tezZoneParent(r.name, resorts);
        return parent && sameTezRegion(parent, region);
      });
      if (exact.length > 1 || !matches.length || matches.some(match => !unique(resorts.filter(r => r.tourId === match.tourId)))) {
        unknownRegion = clipped = true;
        for (const { name } of resorts) if (tezRegionSuggestion(name, region)) suggestions.add(name);
        continue;
      }
      for (const { tourId } of matches) routes.set(`${key}:${tourId}`, { cityId, countryId, tourId });
    }
    const status = missing ? 'catalog-unavailable' : unknownRegion ? 'unsupported-region' : 'unsupported-route';
    return { routes: [...routes.values()], clipped, status, suggestions: [...suggestions].slice(0, 3) } as const;
  }

  location(route: StayRoute): TezLocation | undefined {
    const city = unique(this.refs?.cities.filter(c => c.cityId === route.cityId) ?? []);
    const country = unique(this.refs?.countries.filter(c => c.countryId === route.countryId) ?? []);
    const resorts = this.resorts.get(routeKey(route)) ?? [];
    const region = route.tourId && unique(resorts.filter(r => r.tourId === route.tourId))?.name;
    if (!city || !country || (route.tourId && !region)) return;
    const parentRegion = region ? tezZoneParent(region, resorts) : undefined;
    return { cityId: city.cityId, countryId: country.countryId, tourId: route.tourId, region: region || undefined,
      origin: city.name, originId: geo(city.name) ?? city.name, country: country.name, parentRegion,
      destinationId: region ? tezRegionId(region) : geo(country.name) ?? country.name };
  }
}
