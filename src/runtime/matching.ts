import { createHash } from 'node:crypto';
import type { Money, OfferMatch, OfferVersion } from '../domain';
import { stableJson } from '../storage/identity';
import { compareHistory, type MatchingHistoryEvidence } from './matchingHistory';
import {
  createProfileRevision, evaluateProfile, type GeoResolver,
} from '../profiles';
import { estimateFamilyPrice, type FamilyPricingOperand, type PricingPolicy } from '../pricing';
import { validRateAt } from '../intelligence/itineraries/money';
import type { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import type { EvaluationInput, OfferIntelligence } from '../services/travelPorts';
import { tezIntentFits } from './tezIntent';

export type { ProfileData } from '../services/travelPorts';

export type MatchingFx = (request: { baseCurrency: string; quoteCurrency: string; asOf: string }) =>
  ReturnType<NonNullable<PricingPolicy['rateFor']>>;

export interface MatchingDependencies {
  assess?: OfferIntelligence['assess'];
  geo: GeoResolver;
  /** Supplier evidence for the exact profile revision and committed offer, valid at asOf. */
  pricingFor?: (input: Readonly<EvaluationInput>, asOf: string) => Omit<FamilyPricingOperand, 'profile' | 'rateDate'> | undefined;
  verifyCondition?: PricingPolicy['verifyCondition'];
  historyEvidence?: MatchingHistoryEvidence;
  rateFor?: MatchingFx;
  /** Clock shared with the SQLite runtime. */
  clock?: () => number;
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
  readFamilyPricing?: MatchingDependencies['readFamilyPricing'];
  readIndicative?: MatchingDependencies['readIndicative'];
  familyPricingPolicy?: string;
  familyReviewCurrent?: MatchingDependencies['familyReviewCurrent'];
} {
  return {
    readFamilyPricing: deps.readFamilyPricing,
    readIndicative: deps.readIndicative,
    familyPricingPolicy: deps.familyPricingPolicy,
    familyReviewCurrent: deps.familyReviewCurrent,
    intelligence: {
      async assess(input, signal) {
        const facts = input.intentSource?.structuredFacts;
        if (facts && input.offer.contributions[0]?.ref.parserVersion.startsWith('structured:tez-tour-')) {
          const fits = tezIntentFits(input.profile.profile, facts);
          return [{ constraint: 'searchIntent', priority: 'hard', outcome: fits ? 'met' : 'unknown',
            explanation: fits ? 'Место проживания подтверждено TEZ Tour.' : 'TEZ Tour не подтверждает условия поиска.' }];
        }
        return deps.assess?.(input, signal) ?? [];
      },
      evaluate(input) {
        const { ownerId, profileId, profileRevision, profile: data, offer } = input;
        const matchId = matchingId(ownerId, profileId, profileRevision, offer.versionId);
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
        }, { geo: deps.geo, matchId: () => matchId, intentReasons: input.intentReasons });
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
          if ('reason' in indicative) {
            if (match.reasons.some(reason => reason.constraint === 'totalBudget' && reason.outcome === 'unknown'
              && reason.priority === 'hard')) match.budgetReview = indicative;
          } else match.indicative = indicative;
        }
        if (!match.indicative && !match.budgetReview && offer.terms.tripType === 'package' && isBudgetOnlyMatch(match)) {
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
