import { z } from 'zod';
import { id, instant } from './common';
import { FxProvenanceSchema, PriceQuoteSchema } from './price';
import { AttributedCandidateSchema } from './parsing';
import { FamilyEstimateSchema } from './estimate';

export const OfferMatchRefSchema = z.strictObject({
  matchId: id,
  profileId: id,
  versionId: id,
});

const quoteCard = {
  quote: PriceQuoteSchema,
  validUntil: instant,
  postUrl: z.string().regex(/^https:\/\/t\.me\/c\/[1-9]\d*\/[1-9]\d*$/),
};
export const IndicativeQuoteSchema = z.strictObject({
  ...quoteCard,
  childPriceUnresolved: z.boolean(),
  sourceChildPriceUnresolved: z.literal(true).optional(),
}).refine(({ quote }) => quote.certainty === 'observed'
  && ['adult', 'person', 'pair', 'room', 'group', 'specified-party'].includes(quote.basis.kind));
export type IndicativeQuote = z.infer<typeof IndicativeQuoteSchema>;

const BudgetReviewSchema = z.strictObject({
  ...quoteCard,
  reason: z.enum(['unknown-price-basis', 'multi-offer-post']),
}).refine(({ quote }) => quote.certainty === 'observed' && quote.original.kind !== 'unknown');
export type BudgetReview = z.infer<typeof BudgetReviewSchema>;

export const OfferMatchSchema = OfferMatchRefSchema.extend({
  status: z.enum(['eligible', 'ineligible', 'needs-evidence']),
  reasons: z.array(z.strictObject({
    constraint: id,
    priority: z.enum(['hard', 'preferred']),
    outcome: z.enum(['met', 'unmet', 'unknown']),
    explanation: id,
  })),
  estimate: FamilyEstimateSchema,
  indicative: IndicativeQuoteSchema.optional(),
  budgetReview: BudgetReviewSchema.optional(),
}).refine(({ status, reasons, estimate, indicative, budgetReview }) => {
  const hard = reasons.filter(({ priority }) => priority === 'hard');
  if (indicative && budgetReview || budgetReview && !hard.some(({ constraint, outcome }) => constraint === 'totalBudget' && outcome === 'unknown')) return false;
  if ((indicative || budgetReview) && (status !== 'needs-evidence' || estimate.status !== 'unknown'
    || hard.some(({ constraint, outcome }) => outcome !== 'met'
      && (outcome !== 'unknown' || !['totalBudget', 'familySuitability'].includes(constraint))))) return false;
  if (hard.some(({ outcome }) => outcome === 'unmet')) return status === 'ineligible';
  if (hard.some(({ outcome }) => outcome === 'unknown')) return status === 'needs-evidence';
  return status === 'eligible';
}, { path: ['status'], message: 'Match status must agree with hard constraint outcomes' });
export type OfferMatch = z.infer<typeof OfferMatchSchema>;

export const areaWarning = (match: OfferMatch) =>
  match.reasons.find(reason => reason.constraint === 'areaFallback')?.explanation;
export const confirmedMatch = (match: OfferMatch) => match.status === 'eligible' && !areaWarning(match);

export const PriceObservationSchema = z.strictObject({
  id,
  versionId: id,
  observedAt: instant,
  source: AttributedCandidateSchema,
}).refine(({ source }) => source.candidate.terms.quote?.certainty === 'observed'
  && source.candidate.quoteEvidence?.original.state === 'observed',
'Price observation requires an attributed, observed original quote');
export type PriceObservation = z.infer<typeof PriceObservationSchema>;

const observations = {
  observationIds: z.array(id).refine((ids) => new Set(ids).size === ids.length),
  explanation: id,
};
export const DealScoreSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('scored'), ...observations, score: z.number().min(0).max(100),
    fx: z.array(FxProvenanceSchema) }).refine(({ observationIds }) => observationIds.length >= 2),
  z.strictObject({ status: z.enum(['sparse', 'incomparable']), ...observations }),
]);
export type DealScore = z.infer<typeof DealScoreSchema>;
