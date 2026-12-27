import { instant } from '../domain/common';
import { keywordLocalVersion, resolvesEvidenceLocator, sourceRevisionKey, type AttributedCandidate } from '../domain';
import { STAGE1_PARSER_VERSION } from '../parser/stage1';
import { WHOLE_POST_VERSION } from './wholePost';
import { indicativeTerms } from './indicativeTerms';
import type { MatchingDependencies } from './matching';

type Reader = NonNullable<MatchingDependencies['readIndicative']>;
const eligibleParsers = [STAGE1_PARSER_VERSION, 'openai-whole-post-v1', 'openai-whole-post-v2', 'openai-whole-post-v3', WHOLE_POST_VERSION,
  keywordLocalVersion(WHOLE_POST_VERSION)];

const childPriceByRequest = /(?<!\p{L})(?:цен[ау]|стоимость|тариф)\s+(?:для|на|за)\s+(?:реб[её]нка|детей)\s*[:–—-]?\s*(?:уточня(?:йте|ется)|по запросу)(?!\p{L})|(?<!\p{L})детск(?:ая цена|ий тариф)\s*[:–—-]?\s*(?:уточня(?:йте|ется)|по запросу)(?!\p{L})/iu;

const groupTail = /^ из ([1-9]\d?) взрослых и ([1-9]\d?) (?:реб[её]нка|детей)( за весь период)?(?=$|[.;!\r\n])/iu;
// Preserve the ordinary path for truly unscoped advertisements. A recognizable
// pricing unit or party phrase that Stage 1 could not bind still requires evidence.
const unboundScope = /^\s*(?:[,:–—-]\s*)?(?:(?:за|для|на)\s+(?:\d|двоих|двух|групп|гост|человек|взросл|реб|дет|номер)|\/\s*(?:взросл|реб|номер))/iu;

export function readIndicativeQuote(
  { offer, profile }: Parameters<Reader>[0], storage: Parameters<Reader>[1], asOf: string,
  hasReview: (source: AttributedCandidate) => boolean,
): ReturnType<Reader> {
  if (profile.kind !== 'native') return;
  if (offer.contributions.length !== 1) {
    return offer.contributions.some(({ ref, candidate }) => ref.revision.post.source === 'telegram.mtproto'
      && eligibleParsers.includes(ref.parserVersion) && candidate.terms.quote
      && candidate.terms.quote.basis.kind !== 'unknown') ? 'unresolved' : undefined;
  }
  const committed = storage.resolveVariantCandidate(offer, 0);
  if (!committed) return;
  const { source, storageRef } = committed;
  const { source: provider, peerId, messageId } = storageRef.revision.post;
  if (provider !== 'telegram.mtproto' || !/^-100[1-9]\d*$/u.test(peerId) || !/^[1-9]\d*$/u.test(messageId)
    || !eligibleParsers.includes(storageRef.parserVersion)) return;
  const { terms, quoteEvidence } = source.candidate;
  const quote = terms.quote;
  if (!quote) return;
  if (hasReview(source)) return 'unresolved';
  const scoped = quote.basis.kind !== 'unknown';
  const key = sourceRevisionKey(storageRef.revision);
  const result = storage.getParseResult(key, storageRef.parserVersion);
  const original = quoteEvidence?.original.locators[0];
  if (!result || result.status === 'retryable-failure' || original?.kind !== 'text') {
    return scoped ? 'unresolved' : undefined;
  }
  const captures = storage.listRawObservations(key, 64);
  const [capture] = captures;
  const text = capture?.[original.field];
  if (!text || captures.some(value => value.postedAt !== capture.postedAt || value[original.field] !== text
    || !resolvesEvidenceLocator(original, value)
    || value.entities.some(entity => entity.field === original.field && entity.kind === 'MessageEntityStrike'))) {
    return scoped ? 'unresolved' : undefined;
  }
  const { travelers, rooms } = profile.profile;
  const adults = travelers.filter(person => person.role === 'adult').length;
  const children = travelers.length - adults;
  const start = terms.tripType === 'hotel' ? terms.checkInDate : terms.departureDate;
  const earliest = [start, terms.checkInDate].filter(day => day !== undefined).sort()[0];
  const multi = result.candidates.length > 1;
  const bounds = source.candidate.evidence.tripType?.locators[0];
  const inBounds = (locator: typeof original): boolean => bounds?.kind === 'text' && locator.field === bounds.field
    && bounds.span.start <= locator.span.start && bounds.span.end >= locator.span.end;
  if (multi && (!storageRef.parserVersion.startsWith('openai-whole-post-') || bounds?.kind !== 'text'
    || !quoteEvidence?.original.locators.every(locator => locator.kind === 'text' && inBounds(locator))
    || result.candidates.some((other, index) => {
      if (index === storageRef.candidateIndex) return false;
      const adjacent = other.evidence.tripType?.locators[0];
      return adjacent?.kind !== 'text' || adjacent.field === bounds.field
        && adjacent.span.start < bounds.span.end && bounds.span.start < adjacent.span.end;
    }))) {
    return scoped || profile.profile.hard.totalBudget ? 'unresolved' : undefined;
  }
  const offset = multi && bounds?.kind === 'text' ? bounds.span.start : 0;
  const variant = multi && bounds?.kind === 'text' ? text.slice(offset, bounds.span.end) : text;
  if (multi) {
    const firstVariant = Math.min(...result.candidates.flatMap(candidate => {
      const locator = candidate.evidence.tripType?.locators[0];
      return locator?.kind === 'text' && locator.field === original.field ? [locator.span.start] : [];
    }));
    const header = text.slice(0, firstVariant);
    if (indicativeTerms(header, header.length, capture.postedAt, earliest, profile.profile, children, adults).incompatible) {
      return 'incompatible';
    }
  }
  const conditions = indicativeTerms(variant, original.span.end - offset, capture.postedAt, earliest, profile.profile, children, adults);
  if (conditions.incompatible || (conditions.cutoff && Date.parse(conditions.cutoff) <= Date.parse(asOf))) return 'incompatible';
  const unresolvedTerms = conditions.unresolved || quote.eligibility.kind === 'conditional';
  const postUrl = `https://t.me/c/${peerId.slice(4)}/${messageId}`;
  const cutoff = instant.safeParse(start && earliest + 'T00:00:00Z');
  if (cutoff.success && Date.parse(cutoff.data) <= Date.parse(asOf)) return 'incompatible';
  // A month is not an invented departure day. Only show a recent, explicitly
  // month-scoped publication as indicative, never beyond the advertised month.
  const month = !earliest && terms.departureMonth && source.candidate.evidence.departureMonth?.state === 'derived'
    ? new Date(terms.departureMonth + '-01') : undefined;
  const freshness = month && new Date(Math.min(month.setUTCMonth(month.getUTCMonth() + 1),
    Date.parse(capture.postedAt) + 86400000)).toISOString();
  const expiry = cutoff.success ? cutoff.data : freshness;
  const validUntil = expiry && conditions.cutoff && conditions.cutoff < expiry ? conditions.cutoff : expiry;
  if (validUntil && Date.parse(validUntil) <= Date.parse(asOf)) return 'incompatible';
  const basis = quoteEvidence?.basis?.locators[0];
  const group = quote.basis.kind === 'group' && basis?.kind === 'text' && basis.field === original.field
    && (!multi || inBounds(basis)) && resolvesEvidenceLocator(basis, capture) ? groupTail.exec(variant.slice(basis.span.end - offset)) : null;
  const attachedParty = group ? { adults: Number(group[1]), children: Number(group[2]) } : undefined;
  const exactParty = quote.basis.kind === 'specified-party' ? quote.basis : quote.quotedParty ?? attachedParty;
  if (exactParty && (exactParty.adults !== adults || exactParty.children !== children)) return 'incompatible';
  if ((multi || !scoped) && profile.profile.hard.totalBudget && validUntil && quote.certainty === 'observed'
    && quote.original.kind !== 'unknown' && quoteEvidence?.original.state === 'observed') {
    return { reason: scoped ? 'multi-offer-post' : 'unknown-price-basis', quote, validUntil, postUrl };
  }
  if (multi) return scoped ? 'unresolved' : undefined;
  if (!scoped) {
    return unresolvedTerms || conditions.cutoff || unboundScope.test(text.slice(original.span.end)) ? 'unresolved' : undefined;
  }
  if (quote.certainty !== 'observed' || quote.original.kind === 'unknown'
    || quoteEvidence?.original.state !== 'observed' || quoteEvidence.basis?.state !== 'observed'
    || (result.status === 'partial' && result.issues.some(issue =>
      /contradict|conflict|unresolved-(?:price|flight-direction|basis|period)|invalid-price/u.test(issue)))) return 'unresolved';

  if (unresolvedTerms) return 'unresolved';
  if (!exactParty && !((quote.basis.kind === 'adult' || quote.basis.kind === 'person') && adults >= 1 || quote.basis.kind === 'pair' && adults >= 2
    || quote.basis.kind === 'room' && rooms.length >= 1)) return 'unresolved';

  if (!validUntil) return 'unresolved';
  // A party and period state what the supplier priced. Applicable occupancy and
  // an attributable household lower bound still come from strict pricing evidence.
  const displayed = attachedParty
    ? { ...quote, basis: { kind: 'specified-party' as const, ...attachedParty }, period: group?.[3] ? 'stay' as const : quote.period }
    : quote;
  const childPriceUnresolved = children > 0 && !exactParty;
  const priceLineEnd = text.indexOf('\n', original.span.end);
  const priceTail = text.slice(original.span.end, priceLineEnd < 0 ? undefined : priceLineEnd);
  return { quote: displayed, validUntil, childPriceUnresolved,
    ...(childPriceUnresolved && childPriceByRequest.test(priceTail) ? { sourceChildPriceUnresolved: true as const } : {}),
    postUrl };
}
