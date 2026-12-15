import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EvidenceLocatorSchema, resolvesEvidenceLocator, sourceRevisionKey, type AttributedCandidate, type RawSourceMessage, type ParseResult } from '../domain';
import { count, id, instant } from '../domain/common';
import { PricingAllocationSchema, PricingTripSchema, type PricingCheckpoint } from '../pricing';
import { ReviewedQuoteSchema, applyReviewedQuote, type ReviewedQuote } from '../domain/reviewedQuote';
import { ageIntervalAt, verifyOccupancy } from '../pricing/occupancy';
import { familyCandidateDigest, indicativePricingPolicyKey, stableJson } from '../storage/identity';
import { readIndicativeQuote } from './indicativeQuote';
import type { MatchingDependencies } from './matching';

const ageBand = z.strictObject({ min: count.max(130), max: count.max(130) })
  .refine(({ min, max }) => min <= max);
const text = EvidenceLocatorSchema.options[0].extend({ revision: EvidenceLocatorSchema.options[0].shape.revision.optional() });
const manifestQuote = ReviewedQuoteSchema.omit({ reviewId: true }).extend({
  original: text, applicability: text, allChargesIncluded: text.optional(),
  party: ReviewedQuoteSchema.shape.party.unwrap().extend({ evidence: text }).optional(),
  direction: ReviewedQuoteSchema.shape.direction.unwrap().extend({ evidence: text }).optional(),
});
const attestation = z.strictObject({
  publicPost: z.string().regex(/^https:\/\/t\.me\/[a-z][a-z0-9_]{3,31}\/[1-9]\d*$/),
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  reviewedAt: instant,
  quote: manifestQuote,
  household: z.strictObject({ adults: count, children: count, evidence: text }),
  inventory: text,
  adultAge: ageBand.extend({ evidence: text }),
  childAge: ageBand.extend({ evidence: text }).optional(),
  rooms: z.array(PricingAllocationSchema.shape.rooms.element.omit({
    profileRoomId: true, evidenceId: true, capacity: true,
  }).extend({ adults: count, children: count, evidence: text })).max(6),
  quoteScopeId: id,
}).refine(({ reviewedAt, quote, household, childAge, rooms }) =>
  Date.parse(reviewedAt) < Date.parse(quote.validUntil)
  && Date.parse(quote.validUntil) - Date.parse(reviewedAt) <= 72 * 3600_000
  && household.adults > 0 && (household.children > 0) === (childAge !== undefined)
  && (!quote.party || (quote.party.value.adults === household.adults && quote.party.value.children === household.children))
  && (!rooms.length || (rooms.reduce((n, r) => n + r.adults, 0) === household.adults
    && rooms.reduce((n, r) => n + r.children, 0) === household.children)));

type Attestation = z.infer<typeof attestation>;

export function parseFamilyReviews(raw: string | undefined): Attestation[] {
  try {
    return z.array(attestation).max(100).parse(JSON.parse(raw ?? '[]'));
  } catch {
    throw new Error('Invalid TRIP_FAMILY_PRICE_EVIDENCE');
  }
}

type Locator = z.infer<typeof text>;
type ReviewResult = { status: 'expired' | 'unresolved' | 'alias-conflict' | 'conflict' }
  | { status: 'resolved'; quote: ReviewedQuote };
type PublicPeer = (username: string) => string | undefined;

const publicAlias = (row: Attestation) => new URL(row.publicPost).pathname.split('/')[1];

/** Recognize every line in one supplier package. Unclaimed text cannot silently qualify a price. */
function verifySupplierBlock(source: AttributedCandidate, message: RawSourceMessage, row: Attestation, quote: ReviewedQuote) {
  const { original } = quote;
  const content = message[original.field];
  if (!content || content.length > 1600 || message[original.field === 'text' ? 'caption' : 'text']?.trim()
    || !resolvesEvidenceLocator(original, message)) return;
  const lines = [...content.matchAll(/[^\r\n]+/gu)];
  if (!lines.length || content.trimEnd().split(/\r?\n/u).length !== lines.length) return;
  // Every nonempty line participates in the verified block, including the price header and optional cutoff.
  // Telegram entity offsets and JS string indices both count UTF-16 code units.
  if (message.entities.some(({ field, kind, span }) => field === original.field && kind === 'MessageEntityStrike'
    && lines.some(line => span.start < line.index + line[0].length && span.end > line.index))) return;
  const [header, ...rest] = lines;
  const trip = /^(?:Тур: [А-ЯЁа-яё]+); вылет (\d{4}-\d{2}-\d{2}); обратно (\d{4}-\d{2}-\d{2}); туда-обратно; заезд (\d{4}-\d{2}-\d{2}); выезд (\d{4}-\d{2}-\d{2}); ((?:0|[1-9]\d{0,2}(?: \d{3})*|[1-9]\d*) [₽€]) за (группу|взрослого) за весь период$/du.exec(header[0]);
  const { terms } = source.candidate;
  const price = terms.quote;
  if (!trip || terms.tripType !== 'package' || price?.original.kind !== 'exact' || price.period !== 'stay'
    || price.flightDirection !== 'round-trip'
    || trip[1] !== terms.departureDate || trip[2] !== terms.returnDate
    || trip[3] !== terms.checkInDate || trip[4] !== terms.checkOutDate
    || [trip[1], trip[2], trip[3], trip[4]].some(day => !instant.safeParse(day + 'T00:00:00Z').success)
    || price.basis.kind !== (trip[6] === 'группу' ? 'group' : 'adult')
    || (price.basis.kind === 'group' && !quote.party)
    || original.span.start !== trip.indices![5]![0] || original.span.end !== trip.indices![5]![1]
    || trip[5].slice(0, -2).replaceAll(' ', '') !== price.original.amount.amount
    || (trip[5].endsWith('₽') ? 'RUB' : 'EUR') !== price.original.amount.currency) return;

  const remaining = new Set(rest);
  function consume(locator: Locator, expected: string | RegExp) {
    const bound = { ...locator, revision: locator.revision ?? source.ref.revision };
    if (bound.field !== original.field || !resolvesEvidenceLocator(bound, message)) return false;
    const line = [...remaining].find(line => line.index === locator.span.start && line.index + line[0].length === locator.span.end);
    if (!line || !(typeof expected === 'string' ? line[0] === expected : expected.test(line[0]))) return false;
    return remaining.delete(line);
  }

  const partyText = ({ adults, children }: { adults: number; children: number }) =>
    adults + (adults === 1 ? ' взрослого' : ' взрослых')
    + (children === 0 ? ' без детей' : ' и ' + children + (children === 1 ? ' ребёнка' : ' детей'));
  const household = 'Группа из ' + partyText(row.household) + '.';
  if (!consume(row.household.evidence, household)
    || (quote.party && (quote.party.evidence.span.start !== row.household.evidence.span.start
      || quote.party.evidence.span.end !== row.household.evidence.span.end))
    || !consume(quote.applicability, 'Тариф общедоступен и применим к указанному размещению.')
    || !consume(row.inventory, row.rooms.length === 1 ? 'Номер доступен по этому тарифу.'
      : 'Оба номера доступны вместе по этому тарифу.')
    || !consume(row.adultAge.evidence, new RegExp(`^Допустимый возраст взрослых ${row.adultAge.min}[-–—]${row.adultAge.max} лет на протяжении поездки\\.$`, 'u'))
    || (row.childAge && !consume(row.childAge.evidence, new RegExp(`^Допустимый возраст детей ${row.childAge.min}[-–—]${row.childAge.max} лет на протяжении поездки\\.$`, 'u')))
    || row.rooms.length < 1 || row.rooms.length > 2
    || ![...row.rooms].sort((a, b) => a.evidence.span.start - b.evidence.span.start).every((room, index) => consume(room.evidence,
      (index === 0 ? 'Семейный' : 'Второй') + ' номер для ' + partyText(room) + '.'))
    || (quote.direction && !consume(quote.direction.evidence, 'Тариф включает перелёт туда-обратно.'))) return;

  const complete = 'Цена включает все сборы. Дополнительных платежей в рамках предложения нет.';
  if (quote.allChargesIncluded && !consume(quote.allChargesIncluded, complete)) return;
  let supplierUntil: string | undefined;
  let feeStatement = Boolean(quote.allChargesIncluded);
  for (const [line] of remaining) {
    if (line === 'Сборы уточняйте.' || line === complete) {
      if (feeStatement) return;
      feeStatement = true;
      continue;
    }
    const expiry = /^Предложение действует до (\d{2})\.(\d{2})\.(\d{4}) (\d{2}:\d{2}) UTC\.$/u.exec(line);
    if (!expiry || supplierUntil) return;
    const date = `${expiry[3]}-${expiry[2]}-${expiry[1]}T${expiry[4]}:00Z`;
    if (!instant.safeParse(date).success) return;
    supplierUntil = date;
  }
  // The capture carries dates but no reliable trip timezone or time-of-day. Close at the UTC start
  // of the earliest stated trip date, with the supplier and review deadlines also exclusive.
  const tripUntil = [trip[1], trip[2], trip[3], trip[4]].sort()[0] + 'T00:00:00Z';
  return [tripUntil, supplierUntil].reduce<string>((cutoff, candidate) =>
    candidate && Date.parse(candidate) < Date.parse(cutoff) ? candidate : cutoff, quote.validUntil);
}

function evaluateReview(source: AttributedCandidate, result: ParseResult | undefined, captures: readonly RawSourceMessage[],
  row: Attestation, asOf: string): ReviewResult {
  const { source: channel, peerId, messageId } = source.ref.revision.post;
  if (row.publicPost.split('/').at(-1) !== messageId || familyCandidateDigest(source) !== row.candidateDigest
    || channel !== 'telegram.mtproto' || !/^-100[1-9]\d*$/.test(peerId) || !/^[1-9]\d*$/.test(messageId)
    || source.candidate.sources.length !== 1 || !result || result.status === 'retryable-failure'
    || result.candidates.length !== 1 || source.ref.candidateIndex !== 0
    || sourceRevisionKey(result.revision) !== sourceRevisionKey(source.ref.revision)
    || stableJson(result.candidates[0]) !== stableJson(source.candidate)
    || (result.status === 'partial' && result.issues.some(issue =>
      /contradict|conflict|unresolved-(?:price|flight-direction|basis|period)|invalid-price/u.test(issue)))
    || Date.parse(row.reviewedAt) > Date.parse(asOf)) return { status: 'unresolved' };

  const bind = (locator: Locator) => ({ ...locator, revision: locator.revision ?? source.ref.revision });
  const { original, applicability, party, allChargesIncluded, direction, validUntil } = row.quote;
  const quote: ReviewedQuote = {
    reviewId: reviewId(row), validUntil, original: bind(original), applicability: bind(applicability),
    ...(party && { party: { value: party.value, evidence: bind(party.evidence) } }),
    ...(allChargesIncluded && { allChargesIncluded: bind(allChargesIncluded) }),
    ...(direction && { direction: { value: direction.value, evidence: bind(direction.evidence) } }),
  };
  if (!applyReviewedQuote(source, quote)) return { status: 'unresolved' };
  for (const message of captures) {
    const captured = Date.parse(message.observedAt);
    if (captured > Date.parse(row.reviewedAt) || Date.parse(validUntil) - captured > 72 * 3600_000
      || !message.links.includes(`https://t.me/c/${peerId.slice(4)}/${messageId}`)) continue;
    const effective = verifySupplierBlock(source, message, row, quote);
    if (effective) return Date.parse(effective) <= Date.parse(asOf) ? { status: 'expired' }
      : { status: 'resolved', quote: { ...quote, validUntil: effective } };
  }
  return { status: 'unresolved' };
}

export function resolveFamilyReviews(source: AttributedCandidate, result: ParseResult | undefined,
  captures: readonly RawSourceMessage[], rows: readonly Attestation[], asOf: string, publicPeer?: PublicPeer) {
  const evaluated = rows.map(row => ({ row, result: evaluateReview(source, result, captures, row, asOf) }));
  const active = evaluated.filter(({ result }) => result.status === 'resolved');
  return evaluated.map(({ row, result }) => {
    if (result.status !== 'resolved') return { row, result };
    if (active.some(other =>
      other.row !== row && other.row.household.adults === row.household.adults && other.row.household.children === row.household.children)) {
      return { row, result: { status: 'conflict' } as const };
    }
    const peer = publicPeer?.(publicAlias(row));
    return peer && peer !== source.ref.revision.post.peerId ? { row, result: { status: 'alias-conflict' } as const }
      : { row, result };
  });
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function reviewId(row: Attestation): string {
  return digest(['family-quote-review-v4', row]);
}

export { familyCandidateDigest };

/** An operator attests public supplier terms, never amounts, preferred outcomes or household identities. */
export function readProductionPricing(raw: string | undefined, publicPeer?: (username: string) => string | undefined): Pick<MatchingDependencies, 'readFamilyPricing' | 'readIndicative' | 'familyPricingPolicy' | 'familyReviewCurrent'> {
  const entries = parseFamilyReviews(raw).sort((a, b) => digest(a).localeCompare(digest(b)));
  const byDigest = new Map<string, Attestation[]>();
  for (const row of entries) byDigest.set(row.candidateDigest, [...byDigest.get(row.candidateDigest) ?? [], row]);
  const reviewsById = new Map(entries.map(row => [reviewId(row), row]));
  return {
    familyReviewCurrent(id, peerId) {
      const row = reviewsById.get(id);
      if (!row) return false;
      const applied = publicPeer?.(publicAlias(row));
      return !applied || applied === peerId;
    },
    familyPricingPolicy: stableJson({
      ...Object.fromEntries([...byDigest].map(([key, rows]) => [key, digest(['strict-clauses-v4', rows])])),
      [indicativePricingPolicyKey]: digest('scoped-budget-review-v4'),
    }),
    readIndicative(input, storage, asOf) {
      return readIndicativeQuote(input, storage, asOf, source => byDigest.has(familyCandidateDigest(source)));
    },
    readFamilyPricing({ offer, profile }, storage, asOf) {
      if (profile.kind !== 'native' || offer.contributions.length !== 1) return;
      const committed = storage.resolveVariantCandidate(offer, 0);
      if (!committed) return;
      const { source, storageRef } = committed;
      const options = byDigest.get(familyCandidateDigest(source));
      const { travelers, rooms, hard, preferred } = profile.profile;
      const adults = travelers.filter(({ role }) => role === 'adult').length;
      const children = travelers.length - adults;
      const base = source.candidate.terms.quote;
      const quoted = base?.quotedParty ?? (base?.basis.kind === 'specified-party' ? base.basis : undefined);
      if (quoted && (quoted.adults !== adults || quoted.children !== children)) return 'incompatible';
      if (!options?.length) return;
      const key = sourceRevisionKey(storageRef.revision);
      const result = storage.getParseResult(key, storageRef.parserVersion);
      const captures = storage.listRawObservations(key, 64);
      const active = resolveFamilyReviews(source, result, captures, options, asOf, publicPeer)
        .filter(({ result }) => result.status === 'resolved' || result.status === 'conflict');
      const party = active.filter(({ row }) => row.household.adults === adults && row.household.children === children);
      if (!party.length) return active.length ? 'incompatible' : undefined;
      const [{ row, result: decision }] = party;
      if (decision.status !== 'resolved') return;
      const reviewed = applyReviewedQuote(source, decision.quote);
      const evidenceId = reviewId(row);
      const { terms, evidence } = source.candidate;
      const fact = <K extends keyof typeof evidence>(field: K) => {
        const state = evidence[field]?.state;
        return state === 'observed' || state === 'derived' ? terms[field] : undefined;
      };
      const tripType = fact('tripType');
      const quote = reviewed?.candidate.terms.quote;
      if (!quote || !tripType) return;
      if (tripType === 'flight' ? row.rooms.length : rooms.length !== row.rooms.length) return 'incompatible';
      const departureDate = fact('departureDate');
      const returnDate = fact('returnDate');
      const checkInDate = fact('checkInDate');
      const checkOutDate = fact('checkOutDate');
      const trip = PricingTripSchema.safeParse({
        tripType, originId: fact('originId'), destinationId: fact('destinationId'),
        transferIncluded: fact('transferIncluded'), boardAndExtrasId: fact('boardAndExtrasId'),
        flight: tripType === 'hotel' ? undefined : {
          direction: quote.flightDirection, departureDate, returnDate,
          itineraryId: fact('itineraryId'), originAirport: fact('originAirport'), destinationAirport: fact('destinationAirport'),
          stops: fact('flightStops'), checkedBags: fact('checkedBags'),
        },
        lodging: tripType === 'flight' ? undefined : { checkInDate, checkOutDate, hotelStars: fact('hotelStars') },
      });
      if (!trip.success) return;
      const pendingRooms = [...row.rooms];
      const booked = (trip.data.lodging ? rooms : []).map(room => {
        const adults = travelers.filter(person => person.role === 'adult' && room.travelerIds.includes(person.id)).length;
        const index = pendingRooms.findIndex(value => value.adults === adults && value.children === room.travelerIds.length - adults);
        if (index < 0) return undefined;
        const [{ propertyId, roomId, occupancyId, mealPlanId }] = pendingRooms.splice(index, 1);
        return { profileRoomId: room.id, propertyId, roomId, occupancyId, mealPlanId, evidenceId,
          capacity: { kind: 'verified' as const } };
      });
      if (booked.some(room => room === undefined)) return 'incompatible';
      const checkpoints: [PricingCheckpoint, string | undefined][] = [
        ['departure', trip.data.flight?.departureDate], ['return', trip.data.flight?.returnDate],
        ['check-in', trip.data.lodging?.checkInDate], ['check-out', trip.data.lodging?.checkOutDate],
      ];
      if (travelers.some(({ role, age }) => {
        const band = role === 'adult' ? row.adultAge : row.childAge;
        return band && checkpoints.some(([, at]) => {
          const actual = at && ageIntervalAt(age, at);
          return actual && (actual.min > band.max || actual.max < band.min);
        });
      })) return 'incompatible';
      const original = quote.original;
      const currency = hard.totalBudget?.currency ?? preferred.totalBudget?.currency
        ?? (original.kind === 'exact' ? original.amount.currency : original.kind !== 'unknown' ? original.minimum.currency : undefined);
      if (!currency) return;
      const operand = {
        quoteReview: decision.quote, inputs: [source], trip: trip.data, currency, jointAvailabilityEvidenceId: evidenceId,
        allocations: [{
          id: evidenceId, bookingUnitId: evidenceId, quoteIndex: 0, quoteScopeId: row.quoteScopeId,
          applicabilityEvidenceId: evidenceId,
          travelerIds: travelers.map(({ id }) => id),
          rooms: booked.filter(room => room !== undefined),
          ageCategories: travelers.flatMap(({ role, id }) => {
            const band = role === 'adult' ? row.adultAge : row.childAge;
            return band ? checkpoints.flatMap(([checkpoint, at]) => at ? [{
              travelerId: id, checkpoint, categoryId: role, evidenceId, rule: { kind: 'years' as const, min: band.min, max: band.max },
            }] : []) : [];
          }),
          supplements: [],
        }],
      };
      return verifyOccupancy(profile.profile, operand.trip, operand.allocations) ? operand : undefined;
    },
  };
}
