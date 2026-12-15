import { sourceRevisionKey, type EvidenceLocator, type Money } from '../../domain';
import { canonicalDecimal } from './arithmetic';
import type { HistoryClaim, VerifiedObservation } from './evidence';

const optionalMaterialFields = ['hotelStars', 'flightStops', 'checkedBags', 'transferIncluded', 'nights'] as const;

function locatorIdentity(locator: EvidenceLocator): string {
  return JSON.stringify([sourceRevisionKey(locator.revision), locator.kind, locator.field,
    locator.kind === 'text' ? [locator.span.start, locator.span.end] : null]);
}

function uniqueLocators(locators: readonly EvidenceLocator[]): EvidenceLocator[] {
  return [...new Map(locators.map((locator) => [locatorIdentity(locator), locator])).values()];
}

export interface ComparableObservation extends VerifiedObservation {
  cohort: Readonly<Record<string, string>>;
  price: Money;
}

export type Preparation =
  | { comparable: ComparableObservation }
  | { reason: string };

export function prepareObservation(verified: VerifiedObservation): Preparation {
  const { claim, claimMaterial, claimOmission, retainMaterial, retainIntegrity, normalize, normalizeFeeIdentity,
    observation, version } = verified;
  const candidate = observation.source.candidate;
  type TermField = keyof typeof candidate.evidence;
  const attributable = new Set(candidate.sources.map(({ revision }) => sourceRevisionKey(revision)));
  type FieldEvidence = HistoryClaim['evidence'];
  const integrityProofs: HistoryClaim[] = [];
  function acceptOmission(path: string, evidence: FieldEvidence): boolean {
    const proof = claimOmission(path, evidence);
    if (!proof) return false;
    integrityProofs.push(proof);
    return true;
  }
  const scopedLocators = (evidence: FieldEvidence | undefined) => evidence?.locators
    .filter(({ revision }) => attributable.has(sourceRevisionKey(revision))) ?? [];
  function combinedLocators(parsed: FieldEvidence | undefined, published: FieldEvidence | undefined) {
    return uniqueLocators([...(parsed?.locators ?? []), ...scopedLocators(published)]);
  }
  function termValue<Field extends TermField>(field: Field) {
    return candidate.terms[field] ?? (scopedLocators(version.evidence[field]).length ? version.terms[field] : undefined);
  }
  function termOmission(field: TermField): boolean {
    const parsed = candidate.evidence[field];
    const published = version.evidence[field];
    const locators = combinedLocators(parsed, published);
    if (!locators.length) return true;
    const evidence = parsed ?? published;
    return Boolean(evidence && acceptOmission(`terms.${field}`, { ...evidence, locators }));
  }
  function termEvidence(field: TermField) {
    const parsed = candidate.evidence[field];
    const published = version.evidence[field];
    const applicableParsed = candidate.terms[field] !== undefined
      && (parsed?.state === 'observed' || parsed?.state === 'derived');
    const applicablePublished = scopedLocators(version.evidence[field]).length > 0 && version.terms[field] === termValue(field);
    const evidence = applicableParsed ? parsed : applicablePublished ? published : undefined;
    // A verified value must account for every attributable excerpt, including uncertainty in the other snapshot.
    return evidence && { ...evidence, locators: combinedLocators(parsed, published) };
  }
  const { quoteEvidence, terms: { quote } } = candidate;
  if (!quote || quote.original.kind !== 'exact' || !quoteEvidence) {
    return { reason: 'An observed exact original amount is required' };
  }
  const { amount: price } = quote.original;
  const publishedQuote = version.quoteEvidence;
  function commercialEvidence(parsed: FieldEvidence | undefined, published: FieldEvidence | undefined) {
    // Keep the candidate's evidence strength and quoted value. Published excerpts can challenge that claim.
    return parsed && { ...parsed, locators: combinedLocators(parsed, published) };
  }
  const directionEvidence = commercialEvidence(quoteEvidence.flightDirection, publishedQuote?.flightDirection);
  const tripType = termValue('tripType');
  const flight = tripType === 'flight' || tripType === 'package';
  const room = tripType === 'hotel' || tripType === 'package';
  if (!tripType || !claimMaterial('terms.tripType', tripType, termEvidence('tripType'))) {
    return { reason: 'Missing verified trip type' };
  }

  const cohort: Record<string, string> = { tripType };
  const requiredIds = [
    'destinationId', 'boardAndExtrasId',
    ...(flight ? ['originId', 'originAirport', 'destinationAirport', 'itineraryId'] as const : []),
    ...(room ? ['propertyId', 'roomId', 'occupancyId', 'mealPlanId'] as const : []),
  ] as const;
  for (const field of requiredIds) {
    const value = termValue(field);
    const id = value && normalize(`terms.${field}`, value, termEvidence(field));
    if (!id) return { reason: `Missing verified canonical ${field}` };
    if ((field === 'originAirport' || field === 'destinationAirport') && !/^[A-Z]{3}$/.test(id)) {
      return { reason: `Invalid canonical ${field}` };
    }
    cohort[field] = id;
  }

  let baggageEvidence: ReturnType<typeof termEvidence>;
  for (const field of optionalMaterialFields) {
    const value = termValue(field);
    const candidateValue = candidate.terms[field];
    const versionValue = version.terms[field];
    if (value === undefined) {
      if (!termOmission(field)) return { reason: `Unresolved attributable ${field}` };
      continue;
    }
    if (candidateValue !== undefined && versionValue !== undefined && candidateValue !== versionValue
      && scopedLocators(version.evidence[field]).length) return { reason: `Conflicting ${field}` };
    const evidence = termEvidence(field);
    if (!claimMaterial(`terms.${field}`, value, evidence)) return { reason: `Unverified ${field}` };
    if (field === 'checkedBags') baggageEvidence = evidence;
  }

  if (flight) {
    const baggageTerms = { checkedBags: termValue('checkedBags'), boardAndExtrasId: termValue('boardAndExtrasId') };
    const baggage = normalize('terms.baggageAllowance', baggageTerms, baggageEvidence)
      ?? normalize('terms.baggageAllowance', baggageTerms, termEvidence('boardAndExtrasId'));
    if (!baggage) return { reason: 'Missing verified commercial baggage allowance' };
    cohort.baggageAllowance = baggage;
  }

  // Exact ISO calendar dates in the applicable travel location. No season buckets or sliding windows.
  const { flightDirection } = quote;
  if (flight ? flightDirection !== 'one-way' && flightDirection !== 'round-trip'
    : flightDirection !== 'not-applicable') return { reason: 'Flight direction contradicts trip type' };
  if (!claimMaterial('quote.flightDirection', flightDirection, directionEvidence)) {
    return { reason: 'Unverified quote flightDirection' };
  }
  const dates = {
    departureDate: flight,
    returnDate: flightDirection === 'round-trip',
    checkInDate: room,
    checkOutDate: room,
  };
  for (const field of Object.keys(dates) as (keyof typeof dates)[]) {
    const value = termValue(field);
    if (dates[field]) {
      if (!value || !claimMaterial(`terms.${field}`, value, termEvidence(field))) {
        return { reason: `Missing verified ${field}` };
      }
      cohort[field] = value;
    } else if (value !== undefined || !termOmission(field)) return { reason: `Inapplicable or unresolved ${field}` };
  }
  const quotedNights = termValue('nights');
  if (room) {
    const nights = (Date.parse(cohort.checkOutDate) - Date.parse(cohort.checkInDate)) / 86_400_000;
    if (nights <= 0 || (quotedNights !== undefined && quotedNights !== nights)) {
      return { reason: 'Unverified or contradictory nights' };
    }
    cohort.nights = String(nights);
  } else if (quotedNights !== undefined) return { reason: 'Lodging nights on a flight-only quote' };

  if (tripType === 'package' && termValue('transferIncluded') === undefined) {
    return { reason: 'Missing verified package transfer inclusion' };
  }
  for (const field of ['hotelStars', 'flightStops', 'checkedBags', 'transferIncluded'] as const) {
    const value = termValue(field);
    if (value === undefined || (field === 'checkedBags' && flight)) continue;
    cohort[field] = JSON.stringify(value);
  }
  // Unknown applicability cannot be hidden in fields belonging to a different trip type.
  for (const field of room ? (flight ? [] : ['originId', 'originAirport', 'destinationAirport', 'itineraryId'] as const)
    : ['propertyId', 'roomId', 'occupancyId', 'mealPlanId'] as const) {
    if (termValue(field) !== undefined || !termOmission(field)) return { reason: `Inapplicable or unresolved ${field}` };
  }

  const { basis, quotedParty, period, eligibility, feeCoverage } = quote;
  if (basis.kind === 'unknown' || period === 'unknown' || (!room && (period === 'night' || basis.kind === 'room'))
    || eligibility.kind === 'unknown' || feeCoverage !== 'complete') {
    return { reason: 'Incomplete or incompatible quote basis, period, eligibility or fee coverage' };
  }
  for (const field of ['basis', 'period', 'eligibility'] as const) {
    if (!claimMaterial(`quote.${field}`, quote[field], commercialEvidence(quoteEvidence[field], publishedQuote?.[field]))) {
      return { reason: `Unverified quote ${field}` };
    }
  }
  const party = quotedParty ?? (basis.kind === 'specified-party' ? { adults: basis.adults, children: basis.children } : undefined);
  if (!party) return { reason: 'Missing verified quoted party' };
  const quotedPartyLocators = combinedLocators(quoteEvidence.quotedParty, publishedQuote?.quotedParty);
  if (quotedParty || quotedPartyLocators.length) {
    const anchor = quotedParty ? quoteEvidence.quotedParty : quoteEvidence.basis;
    const partyEvidence = anchor && { ...anchor, locators: uniqueLocators([...anchor.locators, ...quotedPartyLocators]) };
    if (!claimMaterial('quote.quotedParty', party, partyEvidence)) return { reason: 'Unverified quoted party' };
  }
  const { adults, children } = party;
  if ((basis.kind === 'adult' && adults === 0) || (basis.kind === 'child' && children === 0)
    || (basis.kind === 'pair' && BigInt(adults) + BigInt(children) !== 2n)) {
    return { reason: 'Quote basis contradicts quoted party' };
  }
  const condition = eligibility.kind === 'conditional'
    ? normalize('quote.eligibility.conditionId', eligibility.conditionId, commercialEvidence(quoteEvidence.eligibility, publishedQuote?.eligibility))
    : null;
  if (condition === undefined) return { reason: 'Missing verified eligibility rule' };

  cohort.basis = basis.kind;
  cohort.party = JSON.stringify([adults, children]);
  cohort.period = period;
  cohort.flightDirection = flightDirection;
  cohort.eligibility = JSON.stringify([eligibility.kind, condition]);
  cohort.currency = price.currency;

  const coverage = commercialEvidence(quoteEvidence.feeCoverage, publishedQuote?.feeCoverage);
  const coverageProof = claim('quote.feeCoverage', feeCoverage, coverage, true);
  if (!coverageProof) return { reason: 'Unverified quote feeCoverage' };
  integrityProofs.push(coverageProof);

  type Fee = typeof quote.supplements[number];
  type FeeEvidence = NonNullable<NonNullable<typeof publishedQuote>['supplements']>[number];
  type PublishedFee = { evidence: FeeEvidence; path: string; identityEvidence: FieldEvidence };
  const byId = (a: { id: string }, b: { id: string }) => a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
  const localFees = new Map<string, Fee>();
  for (const fee of [...quote.supplements].sort(byId)) {
    const status = quoteEvidence.supplements?.find(({ id }) => id === fee.id)?.status;
    const path = `quote.supplements[${JSON.stringify(fee.id)}]`;
    const id = status && normalizeFeeIdentity(`${path}.identity`, { id: fee.id, label: fee.label }, status);
    if (!id || localFees.has(id) || fee.status === 'unknown' || fee.basis.kind === 'unknown' || fee.period === 'unknown'
      || (!room && (fee.period === 'night' || fee.basis.kind === 'room'))) {
      return { reason: 'Missing verified fee identity or applicability' };
    }
    localFees.set(id, fee);
  }

  const publishedFees = new Map<string, PublishedFee[]>();
  const unmatched: PublishedFee[] = [];
  for (const evidence of [...(publishedQuote?.supplements ?? [])].sort(byId)) {
    const locators = uniqueLocators([evidence.status, evidence.amount, evidence.basis, evidence.period].flatMap(scopedLocators));
    if (!locators.length) continue;
    const fee = version.terms.quote?.supplements.find(({ id }) => id === evidence.id);
    const path = `quote.supplements[${JSON.stringify(evidence.id)}]`;
    const identityEvidence = { ...(evidence.status ?? evidence.amount), locators };
    const id = fee && normalizeFeeIdentity(`${path}.identity`, { id: fee.id, label: fee.label }, identityEvidence);
    const published = { evidence, path, identityEvidence };
    if (!id || !localFees.has(id)) {
      unmatched.push(published);
      continue;
    }
    const group = publishedFees.get(id) ?? [];
    group.push(published);
    publishedFees.set(id, group);
  }

  for (const item of unmatched) {
    if (!acceptOmission(`${item.path}.applicability`, item.identityEvidence)) {
      return { reason: 'Unreconciled attributable published fee' };
    }
  }

  type FeeProof = { proofs: HistoryClaim[]; omissions: HistoryClaim[] } | { reason: string };
  function verifyFeeTerms(fee: Fee, published: readonly PublishedFee[]): FeeProof {
    const proofs: HistoryClaim[] = [];
    const omissions: HistoryClaim[] = [];
    const parsed = quoteEvidence?.supplements?.find((entry) => entry.id === fee.id);
    const fieldEvidence = (field: 'amount' | 'status' | 'basis' | 'period') => {
      const anchor = parsed?.[field];
      return anchor && { ...anchor, locators: uniqueLocators([
        ...anchor.locators, ...published.flatMap((item) => scopedLocators(item.evidence[field])),
      ]) };
    };
    const path = `quote.supplements[${JSON.stringify(fee.id)}]`;
    for (const field of ['status', 'basis', 'period'] as const) {
      const proof = claim(`${path}.${field}`, fee[field], fieldEvidence(field), true);
      if (!proof) return { reason: `Unverified fee ${field}` };
      proofs.push(proof);
    }
    if (fee.amount.kind !== 'unknown' || fee.status !== 'included') {
      const proof = fee.amount.kind === 'exact' && fee.amount.amount.currency === price.currency
        && claim(`${path}.amount`, fee.amount, fieldEvidence('amount'), true);
      if (!proof) return { reason: 'Unsupported fee amount, currency or evidence' };
      proofs.push(proof);
    } else {
      const evidence = fieldEvidence('amount');
      if (evidence && evidence.locators.length > (parsed?.amount.locators.length ?? 0)) {
        const proof = claimOmission(`${path}.amount`, evidence);
        if (!proof) return { reason: 'Unresolved included fee amount' };
        omissions.push(proof);
      }
    }
    return { proofs, omissions };
  }

  function reconcileFee(fee: Fee, published: readonly PublishedFee[]): FeeProof {
    // A correction can resolve an earlier citation only when the authority sees both.
    const full = verifyFeeTerms(fee, published);
    if ('proofs' in full || published.length === 0) return full;

    const omissions: HistoryClaim[] = [];
    const applicable = published.filter((item) => {
      const proof = published.length === 1 ? full : verifyFeeTerms(fee, [item]);
      if ('proofs' in proof) return true;
      const omission = claimOmission(`${item.path}.applicability`, item.identityEvidence);
      if (!omission) return true;
      omissions.push(omission);
      return false;
    });
    if (applicable.length === published.length) return full;
    const retained = verifyFeeTerms(fee, applicable);
    return 'proofs' in retained ? { ...retained, omissions: [...retained.omissions, ...omissions] } : retained;
  }

  const fees = new Map<string, string>();
  for (const [id, fee] of localFees) {
    const proof = reconcileFee(fee, publishedFees.get(id) ?? []);
    if ('reason' in proof) return proof;
    retainMaterial(...proof.proofs);
    integrityProofs.push(...proof.omissions);
    const money = fee.amount.kind === 'exact' ? fee.amount.amount : undefined;
    if ((fee.basis.kind === 'adult' && adults === 0) || (fee.basis.kind === 'child' && children === 0)
      || (fee.basis.kind === 'pair' && BigInt(adults) + BigInt(children) < 2n)
      || (fee.basis.kind === 'specified-party' && (fee.basis.adults !== adults || fee.basis.children !== children))) {
      return { reason: 'Fee basis contradicts quoted party' };
    }
    const feeParty = fee.basis.kind === 'specified-party' ? [fee.basis.adults, fee.basis.children] : null;
    fees.set(id, JSON.stringify([fee.status, fee.basis.kind, feeParty, fee.period,
      money ? canonicalDecimal(money.amount) : null]));
  }
  cohort.fees = JSON.stringify([...fees].sort(([a], [b]) => a === b ? 0 : a < b ? -1 : 1));
  retainIntegrity(...integrityProofs);
  return { comparable: { ...verified, cohort, price } };
}
