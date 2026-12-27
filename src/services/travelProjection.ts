import { createHash } from 'node:crypto';
import { orderSourceRevisions, sourceRevisionKey, type RawSourceMessage } from '../domain/ingestion';
import { AttributedCandidateSchema, OfferVersionSchema, candidateOfferKey, resolvesEvidenceLocator,
  strongCrossSourceKey, type AttributedCandidate, type EvidenceLocator, type OfferCandidate } from '../domain/parsing';
import type { PriceQuote } from '../domain/price';
import type { CanonicalIdentityVerifier, ProjectedOffer, Projection, ReadyParse, TransportPermalinkVerifier, Work } from './travelPorts';

interface ProjectionAuthority {
  verifyCanonicalIdentity?: CanonicalIdentityVerifier;
  verifyTransportPermalink?: TransportPermalinkVerifier;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, field]) => field !== undefined);
    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return '{' + entries.map(([key, field]) => JSON.stringify(key) + ':' + canonical(field)).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function key(namespace: string, value: unknown): string {
  return namespace + ':' + createHash('sha256').update(canonical(value)).digest('hex');
}

function amountKey(amount: PriceQuote['original']): unknown {
  const money = ({ amount, currency }: { amount: string; currency: string }) =>
    [currency, amount.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')];
  switch (amount.kind) {
    case 'exact': return [amount.kind, money(amount.amount)];
    case 'from': return [amount.kind, money(amount.minimum)];
    case 'range': return [amount.kind, money(amount.minimum), money(amount.maximum)];
    case 'unknown': return [amount.kind];
  }
}

export function materialOfferKey({ quote, ...terms }: OfferCandidate['terms']): string {
  if (!quote) return key('material-v1', terms);
  const { original, supplements } = quote;
  const fees = supplements.map(({ id, amount, basis, period, status }) => ({ id, amount: amountKey(amount), basis, period, status }));
  fees.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const { basis, quotedParty, eligibility, period, flightDirection, feeCoverage } = quote;
  return key('material-v1', { ...terms, quote: { basis, quotedParty, eligibility, period, flightDirection,
    feeCoverage, original: amountKey(original), fees } });
}

function comparableKey({ terms, evidence, quoteEvidence }: OfferCandidate): string | undefined {
  const resolved = (field: keyof OfferCandidate['evidence']) =>
    evidence[field]?.state === 'observed' && typeof terms[field] === 'string'
      ? { kind: 'resolved', id: terms[field] } : undefined;
  const observed = (field: keyof OfferCandidate['evidence']) =>
    evidence[field]?.state === 'observed' ? terms[field] : undefined;
  const quote = terms.quote;
  if (!quote || evidence.tripType?.state !== 'observed' || quoteEvidence?.eligibility?.state !== 'observed') return;
  const room = terms.tripType === 'flight' ? undefined : {
    propertyId: resolved('propertyId'), roomId: resolved('roomId'), occupancyId: resolved('occupancyId'),
    mealPlanId: resolved('mealPlanId'), checkInDate: observed('checkInDate'), checkOutDate: observed('checkOutDate'),
  };
  const flight = terms.tripType === 'hotel' ? undefined : {
    originAirport: resolved('originAirport'), destinationAirport: resolved('destinationAirport'),
    itineraryId: resolved('itineraryId'), departureDate: observed('departureDate'),
    returnDate: observed('returnDate'),
    direction: quoteEvidence.flightDirection?.state === 'observed' ? quote.flightDirection : undefined,
  };
  if (flight && terms.returnDate && !flight.returnDate) return;
  const eligibility = quote.eligibility.kind === 'conditional'
    ? { kind: 'conditional', conditionId: { kind: 'resolved', id: quote.eligibility.conditionId } }
    : quote.eligibility;
  return strongCrossSourceKey({ tripType: terms.tripType, destinationId: resolved('destinationId'),
    room, flight, boardAndExtrasId: resolved('boardAndExtrasId'), eligibility });
}

function payloadKey(raw: RawSourceMessage, verifyPermalink?: TransportPermalinkVerifier): string {
  const links = [...new Set(raw.links.filter((url) => verifyPermalink?.(raw, url) !== true))].sort();
  const entities = raw.entities.map(canonical).sort();
  return key('payload-v2', [raw.text, raw.caption, raw.structuredFacts, entities, links]);
}

type RawCaptures = ReadonlyMap<string, readonly RawSourceMessage[]>;

function evidenceFingerprint(candidate: OfferCandidate, payloads: ReadonlyMap<string, readonly string[]>) {
  const field = (evidence: { state: string; reason?: string; locators: EvidenceLocator[] } | undefined) => evidence && [
    evidence.state, evidence.reason ?? null, evidence.locators.map((locator) => canonical([
      payloads.get(sourceRevisionKey(locator.revision)), locator.kind, locator.field,
      locator.kind === 'text' ? locator.span : null,
    ])).sort(),
  ];
  const { supplements, ...quote } = candidate.quoteEvidence ?? {};
  return {
    terms: Object.fromEntries(Object.entries(candidate.evidence).map(([name, value]) => [name, field(value)])),
    quote: Object.fromEntries(Object.entries(quote).map(([name, value]) => [name, field(value)])),
    fees: supplements?.map(({ id, amount, basis, period, status }) =>
      canonical([id, field(amount), field(basis), field(period), field(status)])).sort(),
  };
}

function verifiedCaptures(candidate: OfferCandidate, raw: RawCaptures): RawCaptures | undefined {
  const verified = new Map<string, readonly RawSourceMessage[]>();
  for (const source of candidate.sources) {
    const revision = sourceRevisionKey(source.revision);
    const captures = raw.get(revision)?.filter((message) => !source.verifiedAlbumId || source.verifiedAlbumId === message.albumId);
    if (!captures?.length) return;
    const links = new Set(captures.flatMap((message) => [...message.links, ...message.entities.map(({ url }) => url)]));
    if (source.links.some((link) => !links.has(link))) return;
    verified.set(revision, captures);
  }
  const { supplements, ...quote } = candidate.quoteEvidence ?? {};
  const fields = [...Object.values(candidate.evidence), ...Object.values(quote),
    ...(supplements ?? []).flatMap(({ amount, basis, period, status }) => [amount, basis, period, status])];
  if (fields.some((field) => field?.locators.some((locator) =>
    !verified.get(sourceRevisionKey(locator.revision))?.some((message) => resolvesEvidenceLocator(locator, message))))) return;
  return verified;
}

export function verifyParseEvidence(result: ReadyParse, read: (revisionKey: string) => readonly RawSourceMessage[]): ReadyParse | undefined {
  const revisions = new Set(result.candidates.flatMap(({ sources }) => sources.map(({ revision }) => sourceRevisionKey(revision))));
  const raw = new Map([...revisions].map((revision) => [revision, read(revision)]));
  const candidates = result.candidates.filter((candidate) => verifiedCaptures(candidate, raw));
  if (candidates.length === result.candidates.length) return result;
  if (!candidates.length) return;
  const issues = result.status === 'partial' ? result.issues : [];
  return { ...result, status: 'partial', candidates, issues: [...issues, 'invalid-source-evidence'] };
}

function normalize(attributed: AttributedCandidate, captures: RawCaptures, authority: ProjectionAuthority): ProjectedOffer | undefined {
  const { candidate, ref } = attributed;
  const { terms } = candidate;
  // Month-only ads can support an indicative quote, not a precise itinerary.
  const monthQuote = terms.tripType === 'package' && terms.departureMonth
    && candidate.evidence.departureMonth?.state === 'derived' && candidate.evidence.departureMonth.locators.length
    && terms.quote?.certainty === 'observed' && candidate.quoteEvidence?.basis?.state === 'observed'
    && terms.quote.basis.kind !== 'unknown' && ref.revision.post.source === 'telegram.mtproto';
  if (!terms.tripType || candidate.evidence.tripType?.state === 'uncertain'
    || (terms.tripType === 'hotel' ? !terms.checkInDate : !terms.departureDate && !monthQuote)
    || candidate.evidence[terms.tripType === 'hotel' ? 'checkInDate' : 'departureDate']?.state === 'uncertain') return;
  const raw = verifiedCaptures(candidate, captures);
  if (!raw) return;
  // Scoped TEZ observations are not reusable offers, even if later supplied with a date.
  if (ref.revision.post.source === 'tez-tour' && [...raw.values()].flat()
    .some(message => message.structuredFacts?.['request.familyScope'] !== undefined
      || message.structuredFacts?.['request.indicativeScope'] !== undefined)) return;
  const sourceKey = candidateOfferKey(attributed);
  const proposedStrongKey = candidate.identity && authority.verifyCanonicalIdentity ? comparableKey(candidate) : undefined;
  const strongKey = proposedStrongKey && authority.verifyCanonicalIdentity?.({
    attribution: attributed, captures: [...raw.values()].flat(), proposedStrongKey,
  }) === true ? proposedStrongKey : undefined;
  const logicalOfferId = strongKey ? key('comparable-v1', strongKey) : sourceKey;
  const materialKey = materialOfferKey(terms);
  const versionId = key('offer-version-v1', [logicalOfferId, materialKey]);
  const offer = OfferVersionSchema.safeParse({ logicalOfferId, versionId, terms,
    evidence: candidate.evidence, quoteEvidence: candidate.quoteEvidence, contributions: [attributed] });
  if (!offer.success) return;
  const primary = raw.get(sourceRevisionKey(ref.revision))!;
  const hasPayload = primary.some((message) =>
    message.text?.trim() || message.caption?.trim() || Object.keys(message.structuredFacts ?? {}).length);
  const hasQuoteBasis = terms.quote?.certainty === 'observed' && terms.quote.basis.kind !== 'unknown'
    && candidate.quoteEvidence?.basis?.state === 'observed';
  let syndicationKey: string | undefined;
  if (hasPayload && hasQuoteBasis) {
    const payloads = new Map([...raw].map(([revision, messages]) => [revision,
      [...new Set(messages.map((message) => payloadKey(message, authority.verifyTransportPermalink)))].sort()]));
    syndicationKey = key('syndicated-v2', [payloads.get(sourceRevisionKey(ref.revision)),
      [...payloads.values()].map(canonical).sort(), materialKey, terms.quote?.certainty, evidenceFingerprint(candidate, payloads)]);
  }
  const original = candidate.quoteEvidence?.original;
  const pricedRaw = original?.state === 'observed' ? original.locators.flatMap((locator) =>
    raw.get(sourceRevisionKey(locator.revision))!.filter((message) => resolvesEvidenceLocator(locator, message)))
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))[0] : undefined;
  const observation = terms.quote?.certainty === 'observed' && pricedRaw
    ? { id: key('observation-v1', [sourceRevisionKey(ref.revision), sourceKey, materialKey]),
      versionId, observedAt: pricedRaw.observedAt, source: attributed } : undefined;
  return { offer: offer.data, materialKey, sourceKey, strongKey, syndicationKey, observation };
}

export function projectParse(
  { result, revisions, raw }: Pick<Extract<Work, { kind: 'project' }>, 'result' | 'revisions' | 'raw'>,
  authority: ProjectionAuthority = {},
): Projection {
  const order = orderSourceRevisions(revisions);
  if (order.status === 'requires-reconciliation') return { status: 'reconcile', reason: order.reason };
  const head = order.revisions.at(-1);
  const revisionKey = sourceRevisionKey(result.revision);
  if (!head || !order.revisions.some((revision) => sourceRevisionKey(revision) === revisionKey)) {
    return { status: 'superseded', offers: [] };
  }
  const candidates = new Map<string, RawSourceMessage[]>();
  for (const message of raw) {
    const revision = sourceRevisionKey(message.revision);
    const observations = candidates.get(revision) ?? [];
    observations.push(message);
    candidates.set(revision, observations);
  }
  const offers: ProjectedOffer[] = [];
  result.candidates.forEach((candidate, candidateIndex) => {
    const attributed = AttributedCandidateSchema.safeParse({
      ref: { revision: result.revision, parserVersion: result.parserVersion, candidateIndex }, candidate,
    });
    if (!attributed.success) return;
    const normalized = normalize(attributed.data, candidates, authority);
    if (normalized) offers.push(normalized);
  });
  if (sourceRevisionKey(head) !== revisionKey) return { status: 'superseded', offers };
  const invalidCandidates = result.candidates.length - offers.length;
  return { status: 'current', completeness: result.status === 'partial' || invalidCandidates ? 'partial' : 'success',
    invalidCandidates, offers };
}
