import type { OfferCandidate, SearchProfile } from '../domain';
import { compareDecimal, type Money } from '../domain/price';
import type { TezMappedResult } from '../sources';
import { compareTezQuotes, tezQuote } from '../sources/tezQuote';
import { tezIntentFits } from './tezIntent';

function matchesTezStay({ terms }: OfferCandidate, { hard }: SearchProfile): boolean {
  return (!hard.hotelIds || Boolean(terms.propertyId && hard.hotelIds.includes(terms.propertyId)))
    && (!hard.mealPlanIds || Boolean(terms.mealPlanId && hard.mealPlanIds.includes(terms.mealPlanId)))
    && (hard.minHotelStars === undefined || (terms.hotelStars ?? 0) >= hard.minHotelStars)
    && (hard.transferIncluded === undefined || terms.transferIncluded === hard.transferIncluded);
}

export function withinBudget({ hard }: SearchProfile, price: Money) {
  const budget = hard.totalBudget;
  return !budget || (price.currency === budget.currency && compareDecimal(price.amount, budget.amount) <= 0);
}

/** Only a single, available package with a verified group total can replace the anonymous fallback. */
export function selectTezRows(entries: TezMappedResult['entries'], profile: SearchProfile, family: boolean) {
  const ranked = entries.flatMap(entry => {
    const { result, message } = entry;
    const facts = message.structuredFacts ?? {};
    if (result.status !== 'partial' || !tezIntentFits(profile, facts)) return [];
    return result.candidates.flatMap(candidate => {
      const { terms } = candidate;
      if (family && (facts['hotel.reportedAvailability'] !== 'available' || terms.tripType !== 'package'
        || terms.quote?.period !== 'stay' || !terms.originId || !terms.destinationId)) return [];
      if (!matchesTezStay(candidate, profile)) return [];
      const quote = tezQuote(candidate, facts, message.observedAt);
      return quote && withinBudget(profile, quote.price) ? [{ entry, quote }] : [];
    });
  }).sort((a, b) => compareTezQuotes(a.quote, b.quote));
  const unique = new Map<string, typeof ranked[number]>();
  for (const row of ranked) if (!unique.has(row.quote.tour)) unique.set(row.quote.tour, row);
  return [...unique.values()];
}
