import { createHash } from 'node:crypto';
import type { AttributedCandidate } from '../domain';
import { compareDecimal, type Money } from '../domain/price';

export interface TezQuote {
  hotel: string;
  tour: string;
  name: string;
  url: string;
  checkIn: string;
  nights: number;
  price: Money;
  external: boolean;
  observedAt: string;
}

export function tezQuote({ terms }: AttributedCandidate['candidate'], facts: Record<string, unknown>, observedAt: string): TezQuote | undefined {
  const { propertyId, roomId, mealPlanId, checkInDate, nights, originId, destinationId, transferIncluded, quote } = terms;
  const external = facts['price.externalFlights'];
  if (!propertyId || !roomId || !mealPlanId || !checkInDate || nights === undefined || quote?.original.kind !== 'exact'
    || typeof external !== 'boolean') return;
  const tour = createHash('sha256').update(JSON.stringify([propertyId, roomId, mealPlanId, checkInDate, nights,
    originId, destinationId, facts['tour.typeId'], external, transferIncluded, facts['price.insurance']])).digest('hex');
  const name = facts['hotel.name'];
  return { hotel: propertyId, tour, name: typeof name === 'string' ? name : `Отель TEZ №${propertyId.slice(4)}`,
    url: `https://www.tez-tour.com/hotel.html?id=${propertyId.slice(4)}`, checkIn: checkInDate, nights,
    price: quote.original.amount, external, observedAt };
}

export function compareTezQuotes(a: TezQuote, b: TezQuote): number {
  return Number(a.external) - Number(b.external) || compareDecimal(a.price.amount, b.price.amount)
    || a.tour.localeCompare(b.tour);
}
