import type { SearchProfile } from '../domain';
import { normalizeStage1Geo, stage1CityWithinCountry } from '../parser/stage1Vocabulary';
import type { createTezSource, TezLocation, TezRoute } from '../sources';

type Source = ReturnType<typeof createTezSource>;
type References = Awaited<ReturnType<Source['references']>>;
type Resorts = Awaited<ReturnType<Source['byCountry']>>;
const regionNames = new Intl.DisplayNames('ru', { type: 'region' });
const routeKey = (route: TezRoute) => `${route.cityId}:${route.countryId}`;
const geo = (name: string) => normalizeStage1Geo(name, 'route')?.id;
const normalized = (name: string) => name.trim().toLowerCase().replaceAll('ё', 'е').replace(/[\s-]+/gu, ' ');

export function sameTezPlace(a: string, b: string) {
  if (normalized(a) === normalized(b)) return true;
  const id = geo(a);
  return id !== undefined && id === geo(b);
}

function unique<T>(items: T[]) {
  return items.length === 1 ? items[0] : undefined;
}

/** One provider snapshot for both planning and interpreting the route echoed by getResult. */
export class TezCatalog {
  private refs?: References;
  private refreshed = 0;
  private resorts = new Map<string, Resorts>();

  private targets(profile: SearchProfile) {
    const { hard, intent } = profile;
    const places = intent?.places.length ? intent.places : (hard.destinationIds ?? []).map(id => {
      const country = this.refs?.countries.find(c => stage1CityWithinCountry(id, geo(c.name) ?? ''));
      return country ? { country: country.name, region: id }
        : { country: /^[A-Z]{2}$/.test(id) ? regionNames.of(id) ?? id : id, region: null };
    });
    return (hard.originIds ?? []).flatMap(origin => places.map(place => {
      const city = unique(this.refs?.cities.filter(c => sameTezPlace(c.name, origin)) ?? []);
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
    const attempted = new Set<string>();
    for (const profile of profiles) {
      for (const target of this.targets(profile)) {
        if (!target?.region) continue;
        const key = routeKey(target);
        if (this.resorts.has(key) || attempted.has(key)) continue;
        if (attempted.size >= 4) { count('catalog-cycle-limit'); return; }
        attempted.add(key);
        try {
          const { cityId, countryId } = target;
          this.resorts.set(key, await source.byCountry({ cityId, countryId }));
        } catch { count('resorts-failed'); }
      }
    }
  }

  resolve(profile: SearchProfile) {
    const routes = new Map<string, TezRoute & { tourId?: number }>();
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
      const resort = unique(resorts.filter(r => sameTezPlace(r.name, region)));
      if (!resort || !unique(resorts.filter(r => r.tourId === resort.tourId))) {
        unknownRegion = clipped = true;
        continue;
      }
      routes.set(`${key}:${resort.tourId}`, { cityId, countryId, tourId: resort.tourId });
    }
    const status = missing ? 'catalog-unavailable' : unknownRegion ? 'unsupported-region' : 'unsupported-route';
    return { routes: [...routes.values()], clipped, status } as const;
  }

  location(route: TezRoute & { tourId?: number }): TezLocation | undefined {
    const city = unique(this.refs?.cities.filter(c => c.cityId === route.cityId) ?? []);
    const country = unique(this.refs?.countries.filter(c => c.countryId === route.countryId) ?? []);
    const region = route.tourId && unique(this.resorts.get(routeKey(route))?.filter(r => r.tourId === route.tourId) ?? [])?.name;
    if (!city || !country || (route.tourId && !region)) return;
    return { cityId: city.cityId, countryId: country.countryId, tourId: route.tourId, region: region || undefined,
      origin: city.name, originId: geo(city.name) ?? city.name, country: country.name,
      destinationId: (region && geo(region)) || geo(country.name) || country.name };
  }
}
