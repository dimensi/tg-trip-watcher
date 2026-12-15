import { isDeepStrictEqual } from 'node:util';
import { postKey, type eventChronology, type EventPosition } from './chronology';
import { canonicalDecimal, displayPercent, places, scaled } from './arithmetic';
import type { ComparableObservation } from './cohort';
import type { VerifiedObservation } from './evidence';

export type DropAssessment =
  | { status: 'unavailable'; reason: string }
  | { status: 'no-drop' }
  | { status: 'below-threshold' | 'detected'; percent: string };

export interface HistoryEntry extends VerifiedObservation {
  comparable?: ComparableObservation;
}

export function samePriceState(a: ComparableObservation, b: ComparableObservation): boolean {
  return isDeepStrictEqual(a.cohort, b.cohort)
    && canonicalDecimal(a.price.amount) === canonicalDecimal(b.price.amount);
}

function unavailable(reason: string): { drop: DropAssessment } {
  return { drop: { status: 'unavailable', reason } };
}

type EventChronology = ReturnType<typeof eventChronology>;

export function sameSyndicatedEvent(
  a: ComparableObservation, b: ComparableObservation, chronology: EventChronology,
): boolean {
  return Boolean(a.origin || b.origin) && a.eventAnchor !== undefined && a.eventAnchor === b.eventAnchor
    && a.publishedVersionKey === b.publishedVersionKey && samePriceState(a, b)
    && chronology.sameMaterialEvent(a, b);
}

export function sameEconomicQuote(a: ComparableObservation, b: ComparableObservation, chronology: EventChronology): boolean {
  if (a.refKey === b.refKey) return true;
  if (a.origin || b.origin) return sameSyndicatedEvent(a, b, chronology);
  return a.logicalKey !== undefined && a.logicalKey === b.logicalKey && samePriceState(a, b)
    && chronology.sameMaterialEvent(a, b);
}

export function disputesQuote(
  quote: HistoryEntry, entry: HistoryEntry, asOf: number, chronology: EventChronology,
): boolean {
  if (entry.at > asOf || quote.refKey === entry.refKey) return false;
  const sameOffer = quote.logicalKey !== undefined && quote.logicalKey === entry.logicalKey;
  const sameOrigin = Boolean(quote.origin || entry.origin) && quote.eventAnchor !== undefined
    && quote.eventAnchor === entry.eventAnchor && quote.publishedVersionKey === entry.publishedVersionKey;
  if (!sameOffer && !sameOrigin) return false;

  const leftPrice = quote.originalPrice;
  const rightPrice = entry.originalPrice;
  const disagrees = quote.comparable && entry.comparable ? !samePriceState(quote.comparable, entry.comparable)
    : leftPrice && rightPrice && (leftPrice.currency !== rightPrice.currency
      || canonicalDecimal(leftPrice.amount) !== canonicalDecimal(rightPrice.amount));
  if (!disagrees) return false;

  const left = chronology.position(quote);
  const right = chronology.position(entry);
  return Boolean(left && right && chronology.compare(left, right) === 0);
}

export function analyzeDrop(
  current: ComparableObservation,
  entries: readonly HistoryEntry[],
  from: number | null,
  minimumPercent: number,
  chronology: EventChronology,
): { prior?: ComparableObservation; drop: DropAssessment } {
  if (!current.logicalKey) return unavailable('No verified logical offer identity');
  const currentPosition = chronology.prove(current, true);
  if (!currentPosition) return unavailable('Current quote evidence has unresolved or superseded source chronology');
  const currentEntry = { ...current, comparable: current };
  if (entries.some((entry) => disputesQuote(currentEntry, entry, current.at, chronology))) {
    return unavailable('Current source position has conflicting quotes');
  }
  const usable = entries.filter((entry) => !entry.origin || chronology.valid(chronology.local(entry)));
  if (usable.some((entry) => entry.at <= current.at && (entry.refKey === current.refKey
    || (entry.comparable && sameEconomicQuote(current, entry.comparable, chronology))))) {
    return unavailable('Current economic quote was already observed');
  }
  const related = usable.filter((entry) => entry.at <= current.at
    && (entry.logicalKey === current.logicalKey || (entry.comparable !== undefined
      && sameSyndicatedEvent(current, entry.comparable, chronology))));
  const timeline: HistoryEntry[] = [...related, currentEntry];
  const ticks = new Map<number, HistoryEntry[]>();
  for (const entry of timeline) {
    const tick = ticks.get(entry.at) ?? [];
    tick.push(entry);
    ticks.set(entry.at, tick);
  }
  for (const [at, sameTick] of ticks) {
    if ((from !== null && at < from) || sameTick.length < 2) continue;
    const reference = sameTick.find(({ comparable }) =>
      comparable && isDeepStrictEqual(comparable.cohort, current.cohort))?.comparable;
    if (reference && sameTick.some(({ comparable }) => !comparable || !samePriceState(reference, comparable))) {
      return unavailable('Conflicting same-instant observations of this logical offer');
    }
  }

  const candidates: { quote: ComparableObservation; position: EventPosition }[] = [];
  for (const entry of related) {
    // Even an unpriceable linked event can establish that the current quote is no longer latest.
    const position = chronology.position(entry);
    if (!position) return unavailable('Prior quote evidence requires source chronology reconciliation');
    if (chronology.maySupersede(position, currentPosition, chronology.local(current))) {
      return unavailable('A linked material source head may supersede the current quote');
    }
    const relation = chronology.compare(position, currentPosition);
    if (relation === undefined || relation > 0) {
      return unavailable('Current source position is unresolved or superseded');
    }
    if (relation === 0 && (!entry.comparable || !samePriceState(entry.comparable, current))) {
      return unavailable('Current source position has conflicting quotes');
    }
    if (chronology.staleIntegrity(entry)) continue;
    if (!chronology.prove(entry)) return unavailable('Prior quote evidence requires source chronology reconciliation');
    if (relation < 0 && entry.at < current.at && entry.comparable
      && isDeepStrictEqual(entry.comparable.cohort, current.cohort)) {
      candidates.push({ quote: entry.comparable, position });
    }
  }
  const linkedPosts = new Set([currentPosition, ...candidates.map(({ position }) => position)]
    .map(({ primary }) => postKey(primary)));
  if (linkedPosts.size > 1 && candidates.some((a) => candidates.some((b) => {
    if (postKey(a.position.primary) !== postKey(b.position.primary)) return false;
    const order = chronology.compare(a.position, b.position);
    const left = chronology.time(a.position);
    const right = chronology.time(b.position);
    return order === undefined || left === undefined || right === undefined || order * (left - right) < 0;
  }))) return unavailable('Material publication time contradicts source ordering');
  const maximal = candidates.filter(({ position }) => !candidates.some((other) =>
    (chronology.compare(other.position, position) ?? 0) > 0));
  maximal.sort((a, b) => b.quote.at - a.quote.at
    || (a.quote.observation.id < b.quote.observation.id ? -1 : 1));
  const best = maximal[0];
  if (best && maximal.some((other) => chronology.compare(other.position, best.position) !== 0
    || !samePriceState(best.quote, other.quote))) {
    return unavailable('Comparable predecessor provenance is ambiguous');
  }
  if (best && (entries.some((entry) => disputesQuote({ ...best.quote, comparable: best.quote }, entry, current.at, chronology))
    || related.some((entry) => {
      const position = chronology.position(entry);
      return position && chronology.compare(position, best.position) === 0
        && (!entry.comparable || !samePriceState(best.quote, entry.comparable));
    }))) return unavailable('Conflicting quotes at the comparable predecessor');
  const prior = best?.quote;
  if (!prior || (from !== null && prior.at < from)) {
    return unavailable('No earlier comparable quote for this logical offer in the window');
  }
  const scale = Math.max(places(current.price.amount), places(prior.price.amount));
  return { prior, drop: assessDrop(scaled(current.price.amount, scale), scaled(prior.price.amount, scale), minimumPercent) };
}

function assessDrop(current: bigint, prior: bigint, minimum: number): DropAssessment {
  if (prior === 0n) return { status: 'unavailable', reason: 'The latest comparable prior price is zero' };
  if (current >= prior) return { status: 'no-drop' };
  const difference = prior - current;
  const [mantissa, exponent = '0'] = String(minimum).split('e');
  const scale = places(mantissa) - Number(exponent);
  const units = scaled(mantissa, places(mantissa));
  const detected = difference * 100n * 10n ** BigInt(scale) >= prior * units;
  return { status: detected ? 'detected' : 'below-threshold', percent: displayPercent(difference, prior) };
}
