import { z } from 'zod';
import { ResolvedCanonicalIdSchema, count, date, geoId, id, link, positiveCount } from './common';
import { type RawSourceMessage, SourcePostIdSchema, SourceRevisionSchema, StructuredFactKeySchema,
  Utf16SpanSchema, isUtf16Span, sourceRevisionKey } from './ingestion';
import { PriceQuoteSchema, sameOriginalAmount } from './price';

export const SourceOfferIdentitySchema = z.strictObject({
  post: SourcePostIdSchema,
  anchor: id,
});
export type SourceOfferIdentity = z.infer<typeof SourceOfferIdentitySchema>;

const tripType = z.enum(['package', 'flight', 'hotel']);
const airport = z.string().regex(/^[A-Z]{3}$/);
const provenance = z.strictObject({
  revision: SourceRevisionSchema,
  links: z.array(link),
  // Asserted only after verifying membership against source metadata.
  verifiedAlbumId: id.optional(),
});

const termFields = z.strictObject({
  tripType,
  originId: geoId.optional(),
  destinationId: geoId.optional(),
  stayCountry: geoId.optional(),
  stayRegion: geoId.optional(),
  stayArea: geoId.optional(),
  hotelName: id.optional(),
  departureMonth: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).optional(),
  originAirport: airport.optional(),
  destinationAirport: airport.optional(),
  departureDate: date.optional(),
  returnDate: date.optional(),
  checkInDate: date.optional(),
  checkOutDate: date.optional(),
  nights: positiveCount.optional(),
  propertyId: id.optional(),
  roomId: id.optional(),
  occupancyId: id.optional(),
  mealPlanId: id.optional(),
  hotelStars: z.number().int().min(1).max(5).optional(),
  flightStops: count.optional(),
  checkedBags: count.optional(),
  transferIncluded: z.boolean().optional(),
  itineraryId: id.optional(),
  boardAndExtrasId: id.optional(),
  quote: PriceQuoteSchema.optional(),
});

function validChronology(terms: Partial<z.infer<typeof termFields>>): boolean {
  const { departureDate, returnDate, checkInDate, checkOutDate } = terms;
  return (!departureDate || !returnDate || departureDate <= returnDate)
    && (!checkInDate || !checkOutDate || checkInDate < checkOutDate);
}
const materialTerms = termFields.refine(validChronology, 'Reversed trip or stay dates')
  .refine(({ checkInDate, checkOutDate, nights }) => !checkInDate || !checkOutDate || nights === undefined
    || (Date.parse(checkOutDate) - Date.parse(checkInDate)) / 86_400_000 === nights,
  { path: ['nights'], message: 'Lodging nights must equal the calendar-day difference' });

export const EvidenceLocatorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), revision: SourceRevisionSchema,
    field: z.enum(['text', 'caption']), span: Utf16SpanSchema }),
  z.strictObject({ kind: z.literal('structured'), revision: SourceRevisionSchema,
    field: StructuredFactKeySchema }),
]);
export type EvidenceLocator = z.infer<typeof EvidenceLocatorSchema>;

export function resolvesEvidenceLocator(locator: EvidenceLocator, message: RawSourceMessage): boolean {
  if (sourceRevisionKey(locator.revision) !== sourceRevisionKey(message.revision)) return false;
  if (locator.kind === 'structured') return message.structuredFacts !== undefined
    && Object.hasOwn(message.structuredFacts, locator.field);
  return isUtf16Span(message[locator.field] ?? '', locator.span);
}

function locatorKey(locator: EvidenceLocator): string {
  return JSON.stringify([sourceRevisionKey(locator.revision), locator.kind, locator.field,
    ...(locator.kind === 'text' ? [locator.span.start, locator.span.end] : [])]);
}

const locators = z.array(EvidenceLocatorSchema);
export const FieldEvidenceSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('observed'), locators: locators.min(1) }),
  z.strictObject({ state: z.literal('uncertain'), locators: locators.min(1), reason: id }),
  z.strictObject({ state: z.enum(['derived', 'unknown']), locators, reason: id }),
]);
type FieldEvidence = z.infer<typeof FieldEvidenceSchema>;

const quoteEvidence = z.strictObject({
  original: FieldEvidenceSchema,
  basis: FieldEvidenceSchema.optional(),
  quotedParty: FieldEvidenceSchema.optional(),
  period: FieldEvidenceSchema.optional(),
  flightDirection: FieldEvidenceSchema.optional(),
  eligibility: FieldEvidenceSchema.optional(),
  feeCoverage: FieldEvidenceSchema.optional(),
  supplements: z.array(z.strictObject({ id, amount: FieldEvidenceSchema,
    status: FieldEvidenceSchema.optional(), basis: FieldEvidenceSchema.optional(),
    period: FieldEvidenceSchema.optional() })).optional(),
});

const evidenceFields = {
  evidence: z.partialRecord(termFields.omit({ quote: true }).keyof(), FieldEvidenceSchema),
  quoteEvidence: quoteEvidence.optional(),
};

function evidenceProblems(
  value: { terms: Partial<z.infer<typeof termFields>>; sources: z.infer<typeof provenance>[];
    evidence: Partial<Record<keyof z.infer<typeof termFields>, FieldEvidence>>;
    quoteEvidence?: z.infer<typeof quoteEvidence> },
  ctx: z.RefinementCtx,
): void {
  const { terms, evidence, sources, quoteEvidence } = value;
  const revisions = new Set(sources.map(({ revision }) => sourceRevisionKey(revision)));
  const checkLocators = (field: FieldEvidence | undefined, path: (string | number)[]) => {
    if (field?.locators.some(({ revision }) => !revisions.has(sourceRevisionKey(revision)))) {
      ctx.addIssue({ code: 'custom', path, message: 'Evidence must refer to a contributing revision' });
    }
  };
  for (const field of termFields.omit({ quote: true }).keyof().options) {
    const state = evidence[field]?.state;
    if ((terms[field] !== undefined && (!state || state === 'unknown'))
      || (terms[field] === undefined && (state === 'observed' || state === 'derived'))) {
      ctx.addIssue({ code: 'custom', path: ['evidence', field], message: 'Evidence state must agree with term availability' });
    }
    checkLocators(evidence[field], ['evidence', field]);
  }
  const quote = terms.quote;
  const feeEvidence = quoteEvidence?.supplements ?? [];
  if (quote?.certainty !== quoteEvidence?.original.state
    || feeEvidence.length !== (quote?.supplements.length ?? 0)
    || new Set(feeEvidence.map((fee) => fee.id)).size !== feeEvidence.length
    || feeEvidence.some(({ id, amount }) => {
      const fee = quote?.supplements.find((fee) => fee.id === id);
      return !fee || (fee.amount.kind === 'unknown') !== (amount.state === 'unknown');
    })) {
    ctx.addIssue({ code: 'custom', path: ['quoteEvidence'], message: 'Original quote and supplement evidence must agree with the quote' });
  }
  if (quoteEvidence) {
    const { supplements, ...fields } = quoteEvidence;
    for (const [key, field] of Object.entries(fields)) checkLocators(field, ['quoteEvidence', key]);
    const requireKnown = (known: boolean, evidence: FieldEvidence | undefined, path: (string | number)[]) => {
      if (known && (!evidence || evidence.state === 'unknown')) {
        ctx.addIssue({ code: 'custom', path, message: 'Known quote component requires field evidence' });
      }
    };
    if (quote) {
      requireKnown(quote.basis.kind !== 'unknown', fields.basis, ['quoteEvidence', 'basis']);
      requireKnown(Boolean(quote.quotedParty), fields.quotedParty, ['quoteEvidence', 'quotedParty']);
      requireKnown(quote.period !== 'unknown', fields.period, ['quoteEvidence', 'period']);
      requireKnown(quote.flightDirection !== 'unknown', fields.flightDirection, ['quoteEvidence', 'flightDirection']);
      requireKnown(quote.eligibility.kind !== 'unknown', fields.eligibility, ['quoteEvidence', 'eligibility']);
      if (quote.feeCoverage === 'complete' && fields.feeCoverage?.state !== 'observed') {
        ctx.addIssue({ code: 'custom', path: ['quoteEvidence', 'feeCoverage'],
          message: 'Complete fee coverage requires observed source evidence' });
      }
    }
    supplements?.forEach((fee, index) => {
      const quotedFee = quote?.supplements.find(({ id }) => fee.id === id);
      for (const key of ['amount', 'status', 'basis', 'period'] as const) {
        checkLocators(fee[key], ['quoteEvidence', 'supplements', index, key]);
      }
      if (quotedFee) {
        requireKnown(quotedFee.status !== 'unknown', fee.status, ['quoteEvidence', 'supplements', index, 'status']);
        requireKnown(quotedFee.basis.kind !== 'unknown', fee.basis, ['quoteEvidence', 'supplements', index, 'basis']);
        requireKnown(quotedFee.period !== 'unknown', fee.period, ['quoteEvidence', 'supplements', index, 'period']);
      }
    });
  }
}

export const OfferCandidateSchema = z.strictObject({
  identity: SourceOfferIdentitySchema.optional(),
  terms: termFields.partial().refine(validChronology, 'Reversed trip or stay dates'),
  ...evidenceFields,
  sources: z.array(provenance).min(1),
}).superRefine(evidenceProblems);
export type OfferCandidate = z.infer<typeof OfferCandidateSchema>;

export function sourceOfferKey({ post, anchor }: SourceOfferIdentity): string {
  return JSON.stringify(['anchor', post.source, post.peerId, post.messageId, anchor]);
}

const parseIdentity = { revision: SourceRevisionSchema, parserVersion: id };
export const CandidateRefSchema = z.strictObject({ ...parseIdentity, candidateIndex: count });
export type CandidateRef = z.infer<typeof CandidateRefSchema>;

function samePeer(a: z.infer<typeof SourcePostIdSchema>, b: z.infer<typeof SourcePostIdSchema>): boolean {
  return a.source === b.source && a.peerId === b.peerId;
}
function matchesCandidateRevision(ref: CandidateRef, candidate: OfferCandidate): boolean {
  const key = sourceRevisionKey(ref.revision);
  const primary = candidate.sources.find(({ revision }) => sourceRevisionKey(revision) === key);
  const anchor = candidate.identity?.post;
  const messageIds = new Set(candidate.sources.map(({ revision }) => revision.post.messageId));
  return Boolean(primary && messageIds.size === candidate.sources.length
    && candidate.sources.every(({ revision, verifiedAlbumId }) =>
    sourceRevisionKey(revision) === key || (verifiedAlbumId && verifiedAlbumId === primary.verifiedAlbumId
      && samePeer(revision.post, primary.revision.post) && revision.post.messageId !== primary.revision.post.messageId))
    && (!anchor || (samePeer(anchor, ref.revision.post) && anchor.messageId === ref.revision.post.messageId)));
}

export const AttributedCandidateSchema = z.strictObject({
  ref: CandidateRefSchema,
  candidate: OfferCandidateSchema,
}).refine(({ ref, candidate }) => matchesCandidateRevision(ref, candidate),
  'Candidate must include its primary revision and verify any additional album members');
export type AttributedCandidate = z.infer<typeof AttributedCandidateSchema>;

export const ParseResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...parseIdentity, status: z.literal('success'), candidates: z.array(OfferCandidateSchema) }),
  z.strictObject({ ...parseIdentity, status: z.literal('partial'), candidates: z.array(OfferCandidateSchema),
    issues: z.array(id).min(1) }),
  z.strictObject({ ...parseIdentity, status: z.literal('retryable-failure'), reason: id }),
]).superRefine((result, ctx) => {
  if (result.status === 'retryable-failure') return;
  const anchors = new Set<string>();
  result.candidates.forEach((candidate, candidateIndex) => {
    if (!matchesCandidateRevision({ ...result, candidateIndex }, candidate)) {
      ctx.addIssue({ code: 'custom', path: ['candidates', candidateIndex, 'sources'],
        message: 'Candidate must include the exact primary revision and verify additional album members' });
    }
    if (candidate.identity) {
      const key = sourceOfferKey(candidate.identity);
      if (anchors.has(key)) ctx.addIssue({ code: 'custom', path: ['candidates', candidateIndex, 'identity'],
        message: 'Duplicate durable anchor in one parse' });
      anchors.add(key);
    }
  });
});
export type ParseResult = z.infer<typeof ParseResultSchema>;

const keywordLocalSuffix = ':keyword-local';
export const keywordLocalVersion = (version: string) => version + keywordLocalSuffix;
export const isKeywordLocalVersion = (version: string) => version.endsWith(keywordLocalSuffix);

export function candidateOfferKey({ ref, candidate }: AttributedCandidate): string {
  return candidate.identity ? sourceOfferKey(candidate.identity)
    : JSON.stringify(['revision-candidate', sourceRevisionKey(ref.revision), ref.parserVersion, ref.candidateIndex]);
}

export const OfferVersionSchema = z.strictObject({
  logicalOfferId: id,
  versionId: id,
  terms: materialTerms,
  ...evidenceFields,
  contributions: z.array(AttributedCandidateSchema).min(1),
}).superRefine(({ contributions, ...normalized }, ctx) => {
  evidenceProblems({ ...normalized, sources: contributions.flatMap(({ candidate }) => candidate.sources) }, ctx);
  const quote = normalized.terms.quote;
  const original = normalized.quoteEvidence?.original;
  if (quote && (original?.state === 'observed' || original?.state === 'derived')) {
    const requested = original.locators.map(locatorKey);
    const supported = contributions.some(({ candidate }) => {
      const source = candidate.quoteEvidence?.original;
      const amount = candidate.terms.quote?.original;
      if (!source || !amount) return false;
      const captured = new Set(source.locators.map(locatorKey));
      if (original.state === 'derived') {
        return amount.kind !== 'unknown' && requested.some((locator) => captured.has(locator));
      }
      return source.state === 'observed' && sameOriginalAmount(amount, quote.original)
        && requested.every((locator) => captured.has(locator));
    });
    if (!supported) ctx.addIssue({ code: 'custom', path: ['quoteEvidence', 'original'],
      message: 'Observed normalized original must match an attributed source amount and locator; derivations require a locator from a priced original' });
  }
  const anchorless = contributions.find(({ candidate }) => !candidate.identity);
  if (anchorless && (normalized.logicalOfferId !== candidateOfferKey(anchorless) || contributions.length !== 1)) {
    ctx.addIssue({ code: 'custom', path: ['contributions'], message: 'An anchorless version must stay scoped to its candidate' });
  }
});
export type OfferVersion = z.infer<typeof OfferVersionSchema>;

const crossSourceTerms = z.strictObject({
  tripType,
  destinationId: ResolvedCanonicalIdSchema,
  room: z.strictObject({
    propertyId: ResolvedCanonicalIdSchema, roomId: ResolvedCanonicalIdSchema,
    occupancyId: ResolvedCanonicalIdSchema, mealPlanId: ResolvedCanonicalIdSchema,
    checkInDate: date, checkOutDate: date,
  }).refine(({ checkInDate, checkOutDate }) => checkInDate < checkOutDate).optional(),
  flight: z.strictObject({
    originAirport: ResolvedCanonicalIdSchema.refine(({ id }) => airport.safeParse(id).success),
    destinationAirport: ResolvedCanonicalIdSchema.refine(({ id }) => airport.safeParse(id).success),
    itineraryId: ResolvedCanonicalIdSchema, departureDate: date,
    direction: z.enum(['one-way', 'round-trip']), returnDate: date.optional(),
  }).refine(({ direction, departureDate, returnDate }) => direction === 'one-way' ? !returnDate
    : Boolean(returnDate && departureDate <= returnDate)).optional(),
  boardAndExtrasId: ResolvedCanonicalIdSchema,
  eligibility: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('unrestricted') }),
    z.strictObject({ kind: z.literal('conditional'), conditionId: ResolvedCanonicalIdSchema }),
  ]),
}).refine(({ tripType, room, flight }) => {
  if (tripType === 'package') return Boolean(room && flight);
  return tripType === 'hotel' ? Boolean(room && !flight) : Boolean(flight && !room);
});

/** Input must contain independently normalized, known comparable attributes. */
export function strongCrossSourceKey(input: unknown): string | undefined {
  const result = crossSourceTerms.safeParse(input);
  if (!result.success) return undefined;
  const { tripType, destinationId, room, flight, boardAndExtrasId, eligibility } = result.data;
  return JSON.stringify(['trip-v3', tripType, destinationId, room, flight, boardAndExtrasId, eligibility]);
}
