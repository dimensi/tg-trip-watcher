import { createHash } from 'node:crypto';
import type { AttributedCandidate } from '../domain';
import { compareDecimal, type Money } from '../domain/price';
import { normalizeStage1Geo } from '../parser/stage1Vocabulary';

export interface TezQuote {
  hotel: string;
  tour: string;
  /** tour plus every earlier id of the same tour under other search scopes; quotes stored before the stable id lack it. */
  tourKeys?: string[];
  name: string;
  resort?: string;
  stayCountry?: string;
  stayRegion?: string;
  stayArea?: string;
  origin?: string;
  adults?: number;
  /** Verified quoted children; absent in quotes stored before composition joined the stable id. */
  children?: number;
  stars?: number;
  meal?: string;
  room?: string;
  url: string;
  checkIn: string;
  nights: number;
  price: Money;
  external: boolean;
  observedAt: string;
}

export function tezHotelUrl(hotel: string): string | undefined {
  const id = /^tez:([1-9]\d*)$/u.exec(hotel)?.[1];
  return id && `https://www.tez-tour.com/hotel.html?id=${id}`;
}

const checkInFormat = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
});
const nightPlural = new Intl.PluralRules('ru-RU');

export function tezStay({ checkIn, nights }: TezQuote): string {
  const date = checkInFormat.format(new Date(checkIn)).replace(/\s+г\.$/u, '');
  const plural = nightPlural.select(nights);
  return `${date} · ${nights} ${plural === 'one' ? 'ночь' : plural === 'few' ? 'ночи' : 'ночей'}`;
}

export function tezMeal({ meal }: TezQuote): string {
  return meal?.replace(/^размещение без питания$/iu, 'Без питания') ?? 'Питание не указано';
}

export function tezHotelName({ name, stars }: TezQuote): string {
  const suffix = /\s+([1-5])\s*\*$/u.exec(name);
  const rating = stars ?? suffix?.[1];
  return rating ? `${name.replace(/\s+[1-5]\s*\*$/u, '')} ${rating}*` : name;
}

export const tezFlightNote = (external: boolean) => external
  ? 'Перелёт подбирается отдельно.'
  : 'Пакет · рейс не подтверждён.';

const tezTourHash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const tezScopeId = (place: unknown) => typeof place === 'string' ? normalizeStage1Geo(place, 'route')?.id : undefined;

export function tezQuote({ terms }: AttributedCandidate['candidate'], facts: Record<string, unknown>, observedAt: string): TezQuote | undefined {
  const { propertyId, roomId, mealPlanId, checkInDate, nights, originId, destinationId, transferIncluded, hotelStars, quote } = terms;
  const external = facts['price.externalFlights'];
  const url = propertyId && tezHotelUrl(propertyId);
  if (!propertyId || !url || !roomId || !mealPlanId || !checkInDate || nights === undefined || quote?.original.kind !== 'exact'
    || typeof external !== 'boolean') return;
  const adults = quote.quotedParty?.adults;
  const children = quote.quotedParty?.children;
  // Key the observed route, stay and party, not the scope (e.g. HKT vs TH) that found them.
  const stay = [propertyId, roomId, mealPlanId, checkInDate, nights];
  const variant = [facts['tour.typeId'], external, transferIncluded, facts['price.insurance'],
    ...(adults === 1 ? ['SGL'] : [])];
  const countryId = facts['route.countryId'];
  const destination = typeof countryId === 'number'
    ? typeof facts['tour.regionId'] === 'number' ? [countryId, facts['tour.regionId']] : [countryId]
    : destinationId;
  const tour = tezTourHash([...stay, typeof facts['route.cityId'] === 'number' ? facts['route.cityId'] : originId,
    destination, adults, children, ...variant]);
  // Only anonymous adult alerts existed before stable IDs. A family never inherits a DBL hide.
  const scopes = new Set(children ? [] : [destinationId, tezScopeId(facts['stay.region']), tezScopeId(facts['stay.country']),
    typeof facts['stay.country'] === 'string' ? facts['stay.country'] : undefined]
    .filter((scope): scope is string => typeof scope === 'string'));
  const tourKeys = [...new Set([tour,
    ...[...scopes].map(scope => tezTourHash([...stay, originId, scope, ...variant]))])];
  const name = facts['hotel.name'];
  const resort = typeof facts['stay.region'] === 'string' ? facts['stay.region']
    : typeof facts['tour.regionName'] === 'string' ? facts['tour.regionName'] : undefined;
  return { hotel: propertyId, tour, tourKeys, name: typeof name === 'string' ? name : `Отель TEZ №${propertyId.slice(4)}`,
    resort, adults, children, origin: typeof facts['route.cityName'] === 'string' ? facts['route.cityName'] : originId,
    stayCountry: typeof facts['stay.country'] === 'string' ? facts['stay.country'] : undefined,
    stayRegion: typeof facts['stay.region'] === 'string' ? facts['stay.region'] : undefined,
    stayArea: typeof facts['stay.area'] === 'string' ? facts['stay.area'] : undefined,
    stars: hotelStars, meal: typeof facts['meal.name'] === 'string' ? facts['meal.name'] : undefined,
    room: typeof facts['room.name'] === 'string' ? facts['room.name'] : undefined,
    url, checkIn: checkInDate, nights,
    price: quote.original.amount, external, observedAt };
}

export function tezPrice({ amount, currency }: Money): string {
  const [whole, fraction] = amount.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ' ')}${fraction ? ',' + fraction : ''} `
    + (currency === 'RUB' ? '₽' : currency);
}

export function compareTezQuotes(a: TezQuote, b: TezQuote): number {
  return Number(a.external) - Number(b.external) || compareDecimal(a.price.amount, b.price.amount)
    || a.tour.localeCompare(b.tour);
}
