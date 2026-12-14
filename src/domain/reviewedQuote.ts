import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { count, instant } from './common';
import { AttributedCandidateSchema, EvidenceLocatorSchema, type AttributedCandidate } from './parsing';
import { sourceRevisionKey } from './ingestion';

const textLocator = EvidenceLocatorSchema.options[0];
const party = z.strictObject({ adults: count, children: count });
export const ReviewedQuoteSchema = z.strictObject({
  reviewId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  original: textLocator,
  validUntil: instant,
  applicability: textLocator,
  party: z.strictObject({ value: party, evidence: textLocator }).optional(),
  allChargesIncluded: textLocator.optional(),
  direction: z.strictObject({
    value: z.enum(['one-way', 'round-trip', 'not-applicable']), evidence: textLocator,
  }).optional(),
});
export type ReviewedQuote = z.infer<typeof ReviewedQuoteSchema>;

/** Build a private calculator view. The durable attributed candidate stays intact. */
export function applyReviewedQuote(source: AttributedCandidate, review: ReviewedQuote): AttributedCandidate | undefined {
  const { candidate } = source;
  const quote = candidate.terms.quote;
  const proof = candidate.quoteEvidence;
  if (!quote || proof?.original.state !== 'observed' || proof.original.locators.length !== 1
    || !isDeepStrictEqual(proof.original.locators[0], review.original)) return;
  const { applicability, party, allChargesIncluded, direction } = review;
  if ([applicability, party?.evidence, allChargesIncluded, direction?.evidence].some(locator => locator &&
    (locator.field !== review.original.field || sourceRevisionKey(locator.revision) !== sourceRevisionKey(review.original.revision)
      || (locator.span.start < review.original.span.end && locator.span.end > review.original.span.start)))) return;
  if (quote.eligibility.kind === 'conditional' || proof.eligibility?.state === 'uncertain'
    || (party && (quote.basis.kind !== 'group' || proof.quotedParty?.state === 'uncertain' ||
      (quote.quotedParty && !isDeepStrictEqual(quote.quotedParty, party.value))))
    || (allChargesIncluded && (quote.supplements.length || proof.feeCoverage?.state === 'uncertain'))
    || (direction && (proof.flightDirection?.state === 'uncertain'
      || (quote.flightDirection !== 'unknown' && quote.flightDirection !== direction.value)
      || (direction.value === 'one-way' && candidate.terms.returnDate)
      || ((direction.value === 'not-applicable') !== (candidate.terms.tripType === 'hotel'))))) return;

  const observed = (locator: typeof review.original) => ({ state: 'observed' as const, locators: [locator] });
  const parsed = AttributedCandidateSchema.safeParse({
    ...source, candidate: { ...candidate, terms: { ...candidate.terms, quote: {
      ...quote, eligibility: { kind: 'unrestricted' },
      ...(party && { quotedParty: party.value }),
      ...(allChargesIncluded && { feeCoverage: 'complete' }),
      ...(direction && { flightDirection: direction.value }),
    } }, quoteEvidence: {
      ...proof, eligibility: proof.eligibility?.state === 'observed' ? proof.eligibility : observed(applicability),
      ...(party && { quotedParty: observed(party.evidence) }),
      ...(allChargesIncluded && { feeCoverage: observed(allChargesIncluded) }),
      ...(direction && { flightDirection: observed(direction.evidence) }),
    } },
  });
  return parsed.success ? parsed.data : undefined;
}
