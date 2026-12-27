import { createHash } from 'node:crypto';
import type { AttributedCandidate } from '../domain';
import { compareDecimal, type Money } from '../domain/price';

export interface TezQuote {
  hotel: string;
  tour: string;
  name: string;
  resort?: string;
  stayCountry?: string;
  stayRegion?: string;
  stayArea?: string;
  origin?: string;
  adults?: number;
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

export function tezQuote({ terms }: AttributedCandidate['candidate'], facts: Record<string, unknown>, observedAt: string): TezQuote | undefined {
  const { propertyId, roomId, mealPlanId, checkInDate, nights, originId, destinationId, transferIncluded, hotelStars, quote } = terms;
  const external = facts['price.externalFlights'];
  const url = propertyId && tezHotelUrl(propertyId);
  if (!propertyId || !url || !roomId || !mealPlanId || !checkInDate || nights === undefined || quote?.original.kind !== 'exact'
    || typeof external !== 'boolean') return;
  const adults = quote.quotedParty?.adults;
  // Keep historical DBL ignores and price-drop keys, but never compare SGL against DBL.
  const tour = createHash('sha256').update(JSON.stringify([propertyId, roomId, mealPlanId, checkInDate, nights,
    originId, destinationId, facts['tour.typeId'], external, transferIncluded, facts['price.insurance'],
    ...(adults === 1 ? ['SGL'] : [])])).digest('hex');
  const name = facts['hotel.name'];
  const resort = typeof facts['stay.region'] === 'string' ? facts['stay.region']
    : typeof facts['tour.regionName'] === 'string' ? facts['tour.regionName'] : undefined;
  return { hotel: propertyId, tour, name: typeof name === 'string' ? name : `Отель TEZ №${propertyId.slice(4)}`,
    resort, adults, origin: typeof facts['route.cityName'] === 'string' ? facts['route.cityName'] : originId,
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
