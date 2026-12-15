import type { DealScore, Money, PriceObservation } from '../../domain';
import { compare, displayPercent, format, places, scaled } from './arithmetic';
import { prepareObservation, type ComparableObservation } from './cohort';
import { eventChronology, postKey, type EventPosition } from './chronology';
import { analyzeDrop, disputesQuote, sameEconomicQuote, samePriceState, sameSyndicatedEvent, type DropAssessment, type HistoryEntry } from './drop';
import { sameObservation, verifyObservation, type HistoryAuthority } from './evidence';

export type { DropAssessment } from './drop';
export type { CommittedObservationFacts, HistoryAuthority, HistoryClaim, SyndicationOrigin } from './evidence';

export interface HistoryOptions {
  /** At least two distinct earlier samples by default. */
  minimumSamples?: number;
  /** Inclusive lookback boundary in elapsed milliseconds. Omit to use all supplied history. */
  lookbackMs?: number;
  /** A profile percentage from (0, 100]. Omit to disable drop detection. */
  minimumDropPercent?: number;
}

export interface HistoryAnalysis {
  score: DealScore;
  method: 'exact-date-original-quote-midrank-v1';
  window: { from: string | null; before: string; minimumSamples: number };
  samples: readonly PriceObservation[];
  excluded: readonly { observationId: string; reason: string }[];
  median?: Money;
  /** Midrank of the current price among earlier prices, in [0, 100]. */
  pricePercentile?: number;
  /** Below-median percentage, truncated to hundredths; present for a positive baseline only. */
  belowMedianPercent?: string;
  /** Latest sample in the deduplicated market cohort. */
  latestPrior?: PriceObservation;
  /** Latest comparable predecessor used for this logical offer's drop check. */
  dropPrior?: PriceObservation;
  drop?: DropAssessment;
}

function byTime(a: HistoryEntry, b: HistoryEntry): number {
  return a.at - b.at || byId(a.observation.id, b.observation.id);
}

function byId(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function collect(
  current: ComparableObservation,
  history: readonly PriceObservation[],
  authority: HistoryAuthority,
  exclude: (id: string, reason: string) => void,
): HistoryEntry[] | undefined {
  const historyById = new Map<string, NonNullable<ReturnType<typeof verifyObservation>>>();
  const collisions = new Set<string>();
  for (const entry of history) {
    const verified = verifyObservation(entry, authority);
    if (!verified) {
      exclude(entry.id, 'No matching persisted observation or committed source evidence');
      continue;
    }
    const previous = entry.id === current.observation.id ? current : historyById.get(entry.id);
    if (previous) {
      if (!sameObservation(previous.observation, verified.observation)) collisions.add(entry.id);
      continue;
    }
    historyById.set(entry.id, verified);
  }
  if (collisions.has(current.observation.id)) return undefined;
  const entries: HistoryEntry[] = [];
  for (const [id, verified] of historyById) {
    if (collisions.has(id)) {
      exclude(id, 'Conflicting authenticated observation ID');
      continue;
    }
    if (verified.at > current.at) {
      exclude(id, 'Later than current observation');
      continue;
    }
    const prepared = prepareObservation(verified);
    if (verified.refKey === current.refKey) {
      exclude(id, 'Replay of the current economic quote');
    } else if (verified.at === current.at) exclude(id, 'Same instant as current observation');
    else if ('reason' in prepared) exclude(id, prepared.reason);
    entries.push({ ...verified, comparable: 'comparable' in prepared ? prepared.comparable : undefined });
  }
  return entries;
}

function cohortChanges(
  current: ComparableObservation,
  entries: readonly HistoryEntry[],
  from: number | null,
  chronology: ReturnType<typeof eventChronology>,
  exclude: (id: string, reason: string) => void,
): ComparableObservation[] {
  const positions = new Map<ComparableObservation, EventPosition>();
  const timelines = new Map<string, { entry: HistoryEntry; position: EventPosition; quote?: ComparableObservation }[]>();
  function addToTimeline(entry: HistoryEntry, position: EventPosition, quote?: ComparableObservation) {
    const key = JSON.stringify([postKey(position.primary), entry.logicalKey ?? entry.refKey]);
    const timeline = timelines.get(key) ?? [];
    timeline.push({ entry, position, quote });
    timelines.set(key, timeline);
  }
  const earlier = entries.flatMap((entry) => {
    const { at, comparable } = entry;
    if (at >= current.at || current.refKey === entry.refKey) return [];
    if (comparable && sameEconomicQuote(current, comparable, chronology)) {
      exclude(comparable.observation.id, 'Replay of the current economic quote');
      return [];
    }
    const event = chronology.position(entry);
    if (event && entries.some((other) => disputesQuote(entry, other, current.at, chronology))) {
      exclude(entry.observation.id, 'Conflicting quotes at one source position');
      // An authenticated dispute marks a break in the source price history.
      addToTimeline(entry, event);
      return [];
    }
    if (!comparable) return [];
    const position = chronology.prove(comparable);
    if (!position) {
      exclude(comparable.observation.id, 'Quote evidence is stale or requires source chronology reconciliation');
      // Keep an authenticated stale quote visible to same-instant conflict detection only.
      return chronology.staleIntegrity(comparable) ? [comparable] : [];
    }
    positions.set(comparable, position);
    return [comparable];
  }).sort(byTime);
  const refs = new Set<string>();
  const ticks = new Map<string, ComparableObservation[]>();
  for (const entry of earlier) {
    if (refs.has(entry.refKey)) {
      exclude(entry.observation.id, 'Replay of an earlier committed candidate');
      continue;
    }
    refs.add(entry.refKey);
    const key = JSON.stringify([entry.at, entry.logicalKey ?? entry.refKey]);
    const tick = ticks.get(key) ?? [];
    tick.push(entry);
    ticks.set(key, tick);
  }
  const blocked = new Set<string>();
  for (const [entry, ...sameTick] of ticks.values()) {
    if (sameTick.some((other) => !samePriceState(entry, other))) {
      for (const other of [entry, ...sameTick]) {
        exclude(other.observation.id, 'Conflicting source prices or terms at the same instant');
        blocked.add(other.refKey);
      }
    }
  }
  const acceptedRefs = new Set<string>();
  for (const entry of earlier) {
    if (blocked.has(entry.refKey) || acceptedRefs.has(entry.refKey)) continue;
    const position = positions.get(entry);
    if (!position) continue;
    acceptedRefs.add(entry.refKey);
    addToTimeline(entry, position, entry);
  }

  const changes: ComparableObservation[] = [];
  for (const timeline of timelines.values()) {
    if (timeline.some((a) => timeline.some((b) => chronology.compare(a.position, b.position) === undefined))) {
      for (const { entry } of timeline) exclude(entry.observation.id, 'Material source positions are incomparable');
      continue;
    }
    timeline.sort((a, b) => chronology.compare(a.position, b.position)! || byTime(a.entry, b.entry));
    if (timeline.some((a, i) => timeline.slice(i + 1).some((b) => chronology.compare(a.position, b.position)! > 0))) {
      for (const { entry } of timeline) exclude(entry.observation.id, 'Material source positions disagree on order');
      continue;
    }
    let last: ComparableObservation | undefined;
    for (let start = 0; start < timeline.length;) {
      const { position } = timeline[start];
      let end = start + 1;
      while (end < timeline.length && chronology.compare(timeline[end].position, position) === 0) end++;
      const group = timeline.slice(start, end).flatMap(({ quote }) => quote ? [quote] : []);
      const [quote] = group;
      if (group.length !== end - start || group.some((other) => !samePriceState(quote, other))) {
        for (const other of group) {
          exclude(other.observation.id, 'Conflicting quotes at one source revision');
        }
        last = undefined;
      } else {
        const representative = from !== null && quote.at < from
          ? group.find((other) => other.at >= from && sameSyndicatedEvent(quote, other, chronology)) ?? quote : quote;
        for (const other of group) {
          if (other !== representative) exclude(other.observation.id, 'Repeated equal source revision');
        }
        if (last && samePriceState(last, representative)) {
          exclude(representative.observation.id, 'Repeated equal source observation');
        } else changes.push(representative);
        last = representative;
      }
      start = end;
    }
  }
  return changes.sort(byTime);
}

/**
 * Analyze committed source observations in supplied history, without I/O.
 * The cohort key uses exact local calendar dates and verified canonical terms.
 * Scores and drops measure the original quote unit under an identical evidenced fee schedule.
 */
export function analyzePriceHistory(
  current: PriceObservation,
  history: readonly PriceObservation[],
  authority: HistoryAuthority,
  options: HistoryOptions = {},
): HistoryAnalysis {
  const { minimumSamples = 2, lookbackMs, minimumDropPercent } = options;
  if (!Number.isSafeInteger(minimumSamples) || minimumSamples < 1
    || (lookbackMs !== undefined && (!Number.isSafeInteger(lookbackMs) || lookbackMs <= 0))
    || (minimumDropPercent !== undefined && !(minimumDropPercent >= 0 && minimumDropPercent <= 100))) {
    throw new RangeError('Invalid history policy');
  }
  const verified = verifyObservation(current, authority);
  const prepared = verified ? prepareObservation(verified)
    : { reason: 'No matching persisted observation or committed source evidence' };
  const at = verified?.at ?? Date.parse(current.observedAt);
  const from = lookbackMs === undefined ? null : Math.max(-8.64e15, at - lookbackMs);
  const excluded: HistoryAnalysis['excluded'][number][] = [];
  const result: HistoryAnalysis = {
    method: 'exact-date-original-quote-midrank-v1',
    window: { from: from === null || !Number.isFinite(from) ? null : new Date(from).toISOString(),
      before: Number.isFinite(at) ? new Date(at).toISOString() : current.observedAt, minimumSamples },
    samples: [],
    excluded,
    score: { status: 'incomparable', observationIds: [], explanation: 'No verified current observation' },
  };
  if ('reason' in prepared) {
    result.score.explanation = prepared.reason;
    if (verified) result.score.observationIds = [verified.observation.id];
    if (minimumDropPercent !== undefined) result.drop = { status: 'unavailable', reason: prepared.reason };
    return result;
  }
  const exclude = (observationId: string, reason: string) => excluded.push({ observationId, reason });
  const sortExclusions = () => excluded.sort((a, b) => byId(a.observationId, b.observationId) || byId(a.reason, b.reason));
  const collected = collect(prepared.comparable, history, authority, exclude);
  if (!collected) {
    sortExclusions();
    result.score.explanation = 'Current observation ID conflicts with a historical observation';
    if (minimumDropPercent !== undefined) result.drop = { status: 'unavailable', reason: result.score.explanation };
    return result;
  }

  const { cohort, price } = prepared.comparable;
  const chronology = eventChronology([prepared.comparable, ...collected], at);
  if (!chronology.prove(prepared.comparable)) {
    sortExclusions();
    const reason = 'Current quote evidence has unresolved or superseded source chronology';
    result.score = { status: 'incomparable', observationIds: [current.id], explanation: reason };
    if (minimumDropPercent !== undefined) result.drop = { status: 'unavailable', reason };
    return result;
  }
  const currentEntry = { ...prepared.comparable, comparable: prepared.comparable };
  if (collected.some((entry) => disputesQuote(currentEntry, entry, at, chronology))) {
    sortExclusions();
    const reason = 'Current source position has conflicting quotes';
    result.score = { status: 'incomparable', observationIds: [current.id], explanation: reason };
    if (minimumDropPercent !== undefined) result.drop = { status: 'unavailable', reason };
    return result;
  }
  let incompatible = false;
  const attestations = new Map<string, ComparableObservation[]>();
  for (const { comparable } of collected) {
    if (!comparable?.syndicatedEvent || !chronology.prove(comparable)) continue;
    const group = attestations.get(comparable.publishedVersionKey) ?? [];
    group.push(comparable);
    attestations.set(comparable.publishedVersionKey, group);
  }
  const syndicated = new Map<string, ComparableObservation[]>();
  const samples = cohortChanges(prepared.comparable, collected, from, chronology, exclude).filter((entry) => {
    if (from !== null && entry.at < from) {
      exclude(entry.observation.id, 'Outside lookback window');
      return false;
    }
    const mismatch = [...new Set([...Object.keys(cohort), ...Object.keys(entry.cohort)])]
      .find((field) => cohort[field] !== entry.cohort[field]);
    if (mismatch) {
      incompatible = true;
      exclude(entry.observation.id, `Different ${mismatch}`);
      return false;
    }
    if (attestations.get(entry.publishedVersionKey)?.some((copy) => sameSyndicatedEvent(copy, entry, chronology))) {
      const copies = syndicated.get(entry.publishedVersionKey) ?? [];
      if (copies.some((copy) => sameSyndicatedEvent(copy, entry, chronology))) {
        exclude(entry.observation.id, 'Verified syndicated copy of an earlier source event');
        return false;
      }
      copies.push(entry);
      syndicated.set(entry.publishedVersionKey, copies);
    }
    return true;
  });
  sortExclusions();
  result.samples = samples.map(({ observation }) => observation);
  const observationIds = [current.id, ...result.samples.map(({ id }) => id)];
  const prior = samples.at(-1);
  if (prior) result.latestPrior = prior.observation;

  if (minimumDropPercent !== undefined) {
    const drop = analyzeDrop(prepared.comparable, collected, from, minimumDropPercent, chronology);
    result.drop = drop.drop;
    if (drop.prior) result.dropPrior = drop.prior.observation;
  }
  if (samples.length < minimumSamples) {
    result.score = { status: samples.length === 0 && incompatible ? 'incomparable' : 'sparse', observationIds,
      explanation: `Found ${samples.length} earlier comparable observations; ${minimumSamples} required for scoring` };
    return result;
  }

  const scale = samples.reduce((max, entry) => Math.max(max, places(entry.price.amount)), places(price.amount));
  const currentAmount = scaled(price.amount, scale);
  const sorted = samples.map((entry) => scaled(entry.price.amount, scale)).sort(compare);
  const middle = Math.floor(sorted.length / 2);
  const medianPairSum = sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)];
  const median = format(medianPairSum * 5n, scale + 1);
  result.median = { currency: price.currency, amount: median };
  const below = sorted.filter((value) => value < currentAmount).length;
  const ties = sorted.filter((value) => value === currentAmount).length;
  result.pricePercentile = (below + ties / 2) / sorted.length * 100;
  if (medianPairSum > 0n && currentAmount * 2n < medianPairSum) {
    result.belowMedianPercent = displayPercent(medianPairSum - currentAmount * 2n, medianPairSum);
  }
  result.score = { status: 'scored', score: 100 - result.pricePercentile, observationIds, fx: [],
    explanation: `Observed ${price.currency} ${price.amount}; median ${price.currency} ${median} across ${samples.length} earlier quotes with matching travel dates, terms, quote unit and fees. Score is 100 minus the price midrank percentile.` };
  return result;
}
