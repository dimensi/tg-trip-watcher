import { createHash } from 'node:crypto';
import type { Money, OfferMatch, OfferVersion, SearchProfile } from '../domain';
import { stableJson } from '../storage/identity';
import { compareHistory, type MatchingHistoryEvidence } from './matchingHistory';
import {
  createProfileRevision, evaluateLegacyProfile, evaluateProfile, convertLegacyFilters, type GeoResolver,
} from '../profiles';
import { estimateFamilyPrice, type FamilyPricingOperand, type PricingPolicy } from '../pricing';
import { validRateAt } from '../intelligence/itineraries/money';
import type { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import type { EvaluationInput, OfferIntelligence } from '../services/travelPorts';
import type { TourFilters } from '../types/tour';

export type { ProfileData } from '../services/travelPorts';

type Runtime = ReturnType<typeof openSQLiteTravelRuntime>;
type LegacyReader = Parameters<typeof openSQLiteTravelRuntime>[1]['readLegacyTour'];
export type MatchingFx = (request: { baseCurrency: string; quoteCurrency: string; asOf: string }) =>
  ReturnType<NonNullable<PricingPolicy['rateFor']>>;

export interface MatchingDependencies {
  geo: GeoResolver;
  /** Supplier evidence for the exact profile revision and committed offer, valid at asOf. */
  pricingFor?: (input: Readonly<EvaluationInput>, asOf: string) => Omit<FamilyPricingOperand, 'profile' | 'rateDate'> | undefined;
  verifyCondition?: PricingPolicy['verifyCondition'];
  historyEvidence?: MatchingHistoryEvidence;
  rateFor?: MatchingFx;
  /** Clock shared with the SQLite runtime. */
  clock?: () => number;
  readLegacyTour?: LegacyReader;
  readFamilyPricing?: Parameters<typeof openSQLiteTravelRuntime>[1]['readFamilyPricing'];
  readIndicative?: Parameters<typeof openSQLiteTravelRuntime>[1]['readIndicative'];
  familyPricingPolicy?: string;
  familyReviewCurrent?: (reviewId: string, peerId: string) => boolean;
}

export function matchingId(ownerId: string, profileId: string, profileRevision: number, versionId: string): string {
  return createHash('sha256').update(JSON.stringify(['runtime-match-v1', ownerId, profileId, profileRevision, versionId])).digest('hex');
}

export function isBudgetOnlyMatch(match: OfferMatch): boolean {
  const unresolved = match.reasons.filter(({ priority, outcome }) => priority === 'hard' && outcome !== 'met');
  return match.status === 'needs-evidence' && unresolved.length === 1
    && unresolved[0].constraint === 'totalBudget' && unresolved[0].outcome === 'unknown';
}

/** Persist the exact evaluated variant in the match identity without changing C's row schema. */
export function budgetVariantMatchId(ownerId: string, profileId: string, revision: number, offer: OfferVersion): string {
  return createHash('sha256').update(stableJson(['runtime-budget-match-v1', ownerId, profileId, revision, offer])).digest('hex');
}

export function matchingRate(rateFor: MatchingFx | undefined, base: Money['currency'], target: Money['currency'], asOf: string) {
  const rate = rateFor?.({ baseCurrency: base, quoteCurrency: target, asOf });
  return rate && validRateAt(rate, asOf) && rate.baseCurrency === base && rate.quoteCurrency === target
    ? rate : undefined;
}

export function createMatchingRuntime(deps: MatchingDependencies): {
  intelligence: OfferIntelligence;
  readLegacyTour?: LegacyReader;
  readFamilyPricing?: MatchingDependencies['readFamilyPricing'];
  readIndicative?: MatchingDependencies['readIndicative'];
  familyPricingPolicy?: string;
  familyReviewCurrent?: MatchingDependencies['familyReviewCurrent'];
} {
  return {
    readLegacyTour: deps.readLegacyTour,
    readFamilyPricing: deps.readFamilyPricing,
    readIndicative: deps.readIndicative,
    familyPricingPolicy: deps.familyPricingPolicy,
    familyReviewCurrent: deps.familyReviewCurrent,
    intelligence: {
      evaluate(input) {
        const { ownerId, profileId, profileRevision, profile: data, offer } = input;
        const matchId = matchingId(ownerId, profileId, profileRevision, offer.versionId);
        if (data.kind === 'legacy') {
          const legacy = convertLegacyFilters(data.filters);
          const outcome = legacy.state === 'disabled' ? 'disabled' : input.legacySource?.status === 'original'
            ? evaluateLegacyProfile(legacy, input.legacySource.tour) : 'needs-evidence';
          return {
            match: {
              matchId, profileId, versionId: offer.versionId,
              status: outcome === 'matched' ? 'eligible' : outcome === 'needs-evidence' ? outcome : 'ineligible',
              reasons: [{ constraint: 'legacyFilters', priority: 'hard',
                outcome: outcome === 'matched' ? 'met' : outcome === 'needs-evidence' ? 'unknown' : 'unmet',
                explanation: outcome === 'needs-evidence' ? 'The original legacy tour is unavailable.'
                  : outcome === 'disabled' ? 'The legacy filters are inactive.'
                    : outcome === 'matched' ? 'The original tour passes the legacy filters.'
                      : 'The original tour fails the legacy filters.' }],
              estimate: { status: 'unknown', explanation: 'Legacy filters do not describe a priced family.' },
            },
            score: { status: 'sparse', observationIds: [], explanation: 'Legacy filters do not request deal scoring.' },
            drop: { status: 'incomparable' },
          };
        }
        const revision = createProfileRevision(data.profile, profileRevision);
        const asOf = input.rubBudgetFx?.asOf ?? new Date((deps.clock ?? Date.now)()).toISOString();
        const evidence = input.familyPricing ?? deps.pricingFor?.(input, asOf);
        const estimate = evidence && evidence !== 'incompatible' ? estimateFamilyPrice({
          ...evidence, profile: data.profile, rateDate: asOf.slice(0, 10),
        }, {
          verifyCondition: deps.verifyCondition,
          rateFor: ({ baseCurrency, quoteCurrency }) =>
            quoteCurrency === 'RUB' && input.rubBudgetFx && Object.hasOwn(input.rubBudgetFx.rates, baseCurrency)
              ? input.rubBudgetFx.rates[baseCurrency] ?? undefined
              : matchingRate(deps.rateFor, baseCurrency, quoteCurrency, asOf),
        }) : undefined;
        const match = evaluateProfile(revision, offer, estimate && {
          profileId, profileRevision, logicalOfferId: offer.logicalOfferId, versionId: offer.versionId, estimate,
        }, { geo: deps.geo, matchId: () => matchId });
        const incompatible = evidence === 'incompatible' || input.indicative === 'incompatible';
        const indicative = !evidence && typeof input.indicative === 'object' ? input.indicative : undefined;
        if (incompatible || (!evidence && (input.indicative !== undefined
          || (data.profile.hard.totalBudget && deps.readFamilyPricing)))) {
          const outcome = incompatible ? 'unmet' : 'unknown';
          match.reasons.push({ constraint: 'familySuitability', priority: 'hard', outcome,
            explanation: outcome === 'unmet' ? 'The quote conflicts with the requested household or applicable terms.'
              : 'A supported estimate for the household and its requested rooms is unavailable.' });
          if (outcome === 'unmet') match.status = 'ineligible';
          else if (match.status === 'eligible') match.status = 'needs-evidence';
        }
        if (indicative && match.status === 'needs-evidence'
          && match.reasons.every(({ priority, outcome, constraint }) => priority !== 'hard' || outcome === 'met'
            || (outcome === 'unknown' && ['familySuitability', 'totalBudget'].includes(constraint)))) {
          match.indicative = indicative;
        }
        if (!match.indicative && offer.terms.tripType === 'package' && isBudgetOnlyMatch(match)) {
          match.matchId = budgetVariantMatchId(ownerId, profileId, profileRevision, offer);
        }
        const history = compareHistory(input, asOf, data.profile.notifications.priceDrops?.minimumPercent, deps.historyEvidence);
        const preferred = match.reasons.filter(({ priority, outcome }) => priority === 'preferred' && outcome === 'met').length;
        // C uses rank for best. Recent remains chronological. Keep a full score range below one verified preference.
        const rank = preferred * 101 + (history.score.status === 'scored' ? history.score.score : 0);
        return { match, rank, ...history };
      },
    },
  };
}

/** Import the original settings through C's durable one-time seed. */
export function migrateLegacyFilters(
  storage: Pick<Runtime['storage'], 'seedLegacyProfile'>, ownerId: string, filters: TourFilters, profileId = 'legacy',
) {
  return storage.seedLegacyProfile(ownerId, filters, profileId);
}

/** Replace a legacy snapshot with an explicitly supplied native profile through C's CAS. */
export function updateLegacyProfile(
  store: Pick<Runtime['store'], 'listProfiles' | 'changeProfile'>, ownerId: string,
  profile: SearchProfile, expectedRevision: number, now: number,
): boolean {
  const current = store.listProfiles(ownerId).find(({ profileId }) => profileId === profile.id);
  return current?.data.kind === 'legacy' && current.revision === expectedRevision
    && store.changeProfile(ownerId, { kind: 'upsert', profile, expectedRevision }, now);
}
