import { evaluateItinerary, type EvaluatedItinerary } from './evaluate';
import { absoluteDifference, compareAmounts } from './money';
import type { Itinerary, ItineraryPricing, ItineraryRequest, PackageItinerary, SeparateItinerary } from './types';

export * from './types';
export { commercialSnapshot } from './binding';
export { evaluateItinerary } from './evaluate';
export type { Dimension, EvaluatedItinerary, ItineraryIssue } from './evaluate';

export function compareItineraries(
  request: ItineraryRequest, packageOption: PackageItinerary, separateOption: SeparateItinerary,
  pricing?: ItineraryPricing,
) {
  if (packageOption.id === separateOption.id) throw new TypeError('Comparison requires distinct itinerary IDs');
  const packageResult = evaluateItinerary(packageOption, request, pricing);
  const separateResult = evaluateItinerary(separateOption, request, pricing);
  const dimensions = packageResult.dimensions.map(({ name, value, route }, index) => {
    const other = separateResult.dimensions[index].value;
    const result = value === undefined || other === undefined ? 'unknown' as const
      : value === other ? 'aligned' as const : 'different' as const;
    return { name, route, package: value, separate: other, result };
  });

  const alignment = dimensions.some(({ result, route }) => result === 'different' && !route) ? 'incompatible'
    : dimensions.some(({ result }) => result === 'unknown') ? 'unresolved'
      : dimensions.some(({ result }) => result === 'different') ? 'route-alternative' : 'like-for-like';
  const reasons = dimensions.filter(({ result }) => result !== 'aligned')
    .map(({ name, result }) => `${name}: ${result}`);
  for (const [label, result] of [['Package', packageResult], ['Separate', separateResult]] as const) {
    for (const issue of result.issues) reasons.push(`${label}: ${issue.reason}`);
    for (const issue of result.price.issues) reasons.push(`${label}: ${issue}`);
  }

  const left = packageResult.price.total;
  const right = separateResult.price.total;
  if (left && right && left.currency !== right.currency) reasons.push('Totals use different currencies');
  const canCompare = alignment === 'like-for-like' && packageResult.status === 'eligible'
    && separateResult.status === 'eligible' && left && right && left.currency === right.currency;
  const comparison = canCompare ? compareAmounts(left, right) : undefined;
  const price = comparison === undefined || !left || !right ? { status: 'unresolved' as const }
    : { status: 'compared' as const, cheaper: comparison === 0n ? 'neither' as const
      : comparison < 0n ? 'package' as const : 'separate' as const, difference: absoluteDifference(left, right) };
  return { alignment, dimensions, package: packageResult, separate: separateResult, price, reasons };
}

type RankCriterion = 'observed-preferences' | 'deal-score' | 'exact-total' | 'stable-id';
export interface RankedItinerary {
  evaluation: EvaluatedItinerary;
  rationale: {
    /** Positions apply only within the comparable group. */
    withinGroup: number;
    criteria: readonly RankCriterion[];
    reasons: readonly string[];
  };
}

export interface ItineraryRankGroup {
  status: EvaluatedItinerary['status'];
  comparable: boolean;
  entries: RankedItinerary[];
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function observedPreferences(option: EvaluatedItinerary) {
  const observed = new Map<string, boolean>();
  const seen = new Set<string>();
  for (const { constraint, priority, outcome } of (option.match?.reasons ?? [])) {
    if (priority !== 'preferred') continue;
    if (seen.has(constraint)) observed.delete(constraint);
    else if (outcome !== 'unknown') observed.set(constraint, outcome === 'met');
    seen.add(constraint);
  }
  return observed;
}

/** Groups are ordered by eligibility and stable ID; value comparisons stay inside a group. */
export function rankItineraries(
  request: ItineraryRequest, candidates: readonly Itinerary[], pricing?: ItineraryPricing,
): ItineraryRankGroup[] {
  const ids = new Set<string>();
  const groups = new Map<string, { comparable: boolean; options: EvaluatedItinerary[] }>();
  for (const candidate of candidates) {
    if (!candidate.id.trim() || ids.has(candidate.id)) throw new TypeError('Itinerary IDs must be nonempty and unique');
    ids.add(candidate.id);
    const option = evaluateItinerary(candidate, request, pricing);
    const comparable = option.status === 'eligible' && option.price.total !== undefined;
    const key = JSON.stringify(comparable
      ? ['comparable', option.price.total?.currency, option.dimensions.map(({ value }) => value)]
      : ['individual', candidate.id]);
    const group = groups.get(key) ?? { comparable, options: [] };
    group.options.push(option);
    groups.set(key, group);
  }

  const priority = { eligible: 0, 'needs-evidence': 1, ineligible: 2 };
  return [...groups.values()].map(({ comparable, options }) => {
    const preferences = options.map(observedPreferences);
    const sharedPreferences = [...preferences[0].keys()].filter((key) => preferences.every((map) => map.has(key)));
    const preferenceCount = preferences.map((map) => sharedPreferences.filter((key) => map.get(key)).length);
    const scores = options.map(({ dealScore }) => dealScore?.status === 'scored' ? dealScore.score : undefined);
    const usePreferences = comparable && options.length > 1 && sharedPreferences.length > 0;
    const useScores = comparable && options.length > 1 && scores.every((score) => score !== undefined);
    const usePrice = comparable && options.length > 1;
    const criteria: RankCriterion[] = [
      ...(usePreferences ? ['observed-preferences' as const] : []),
      ...(useScores ? ['deal-score' as const] : []),
      ...(usePrice ? ['exact-total' as const] : []),
      'stable-id',
    ];

    const ordered = options.map((option, index) => ({
      option, preferences: preferenceCount[index], score: scores[index],
    })).sort((a, b) => {
      if (usePreferences && a.preferences !== b.preferences) return b.preferences - a.preferences;
      if (useScores && a.score !== b.score) return b.score! - a.score!;
      if (usePrice) {
        const delta = compareAmounts(a.option.price.total!, b.option.price.total!);
        if (delta !== 0n) return delta < 0n ? -1 : 1;
      }
      return compareIds(a.option.candidate.id, b.option.candidate.id);
    });
    return {
      status: options[0].status, comparable,
      anchor: options.map(({ candidate }) => candidate.id).sort(compareIds)[0],
      entries: ordered.map(({ option }, index) => ({
        evaluation: option,
        rationale: {
          withinGroup: index + 1,
          criteria,
          reasons: [
            ...(option.match?.reasons ?? [])
              .filter(({ priority, outcome }) => priority === 'preferred' || outcome === 'met')
              .map(({ outcome, explanation }) => `${outcome}: ${explanation}`),
            ...option.issues.map(({ reason }) => reason),
            ...option.price.issues,
            ...(option.valueIssue ? [option.valueIssue] : []),
            ...(option.dealScore ? [option.dealScore.explanation] : []),
          ],
        },
      })),
    };
  }).sort((a, b) => priority[a.status] - priority[b.status] || compareIds(a.anchor, b.anchor))
    .map(({ status, comparable, entries }) => ({ status, comparable, entries }));
}
