import { isDeepStrictEqual } from 'node:util';
import { resolvesEvidenceLocator, sourceRevisionKey, type EvidenceLocator } from '../domain';
import { regexParseTour } from '../parser/regexParser';
import type { MatchingDependencies } from './matching';

/** Legacy operands come from the exact admitted revision and committed candidate. */
export const readLegacyTour: NonNullable<MatchingDependencies['readLegacyTour']> = ({ offer, history, profile }, storage) => {
  if (profile.kind !== 'legacy' || offer.contributions.length !== 1) return;
  const source = offer.contributions[0];
  const { ref, candidate } = source;
  if (candidate.sources.length !== 1) return;
  const revisionKey = sourceRevisionKey(ref.revision);
  const committed = storage.resolveVariantCandidate(offer, 0);
  if (!committed || !isDeepStrictEqual(committed.source, source)) return;

  const { filters } = profile;
  let capture = storage.getMessage(revisionKey);
  if (filters.maxPrice !== undefined) {
    const observation = history?.reference;
    if (!observation || observation.versionId !== offer.versionId || !isDeepStrictEqual(observation.source, source)) return;
    const facts = history.committed(observation);
    if (!facts?.active || facts.version.versionId !== offer.versionId || facts.revisions.length !== 1 ||
      !isDeepStrictEqual(facts.observation, observation)) return;
    capture = facts.revisions[0];
    if (Date.parse(capture.observedAt) !== Date.parse(observation.observedAt)) return;
  }
  if (!capture || sourceRevisionKey(capture.revision) !== revisionKey || capture.albumId) return;
  const message = capture;

  function observedText(locators: readonly EvidenceLocator[] | undefined): string | undefined {
    const locator = locators?.[0];
    if (locators?.length !== 1 || locator?.kind !== 'text' || !resolvesEvidenceLocator(locator, message)) return;
    return message[locator.field]?.slice(locator.span.start, locator.span.end);
  }

  const { evidence, terms, quoteEvidence } = candidate;
  const origin = observedText(evidence.originId?.locators);
  const destination = observedText(evidence.destinationId?.locators)?.trim().replace(/^#/, '');
  const validPlace = /^[\p{L}\p{M}]+(?:[ -][\p{L}\p{M}]+)*$/u;
  if (!origin || !validPlace.test(origin.trim().replace(/^#/, '')) || !destination || !validPlace.test(destination)) return;
  const { departureCities } = regexParseTour('Вылет из: ' + origin);
  const dateStart = observedText(evidence.departureDate?.locators) && terms.departureDate;
  const dateEnd = observedText(evidence.returnDate?.locators) && terms.returnDate || undefined;
  const nights = observedText(evidence.nights?.locators) ? terms.nights : undefined;
  const original = terms.quote?.original;
  const price = original?.kind === 'exact' && original.amount.currency === 'RUB' &&
    observedText(quoteEvidence?.original.locators) ? Number(original.amount.amount) : undefined;
  if (!dateStart || departureCities?.length !== 1 ||
    ((filters.dateFrom || filters.dateTo) && terms.returnDate && !dateEnd) ||
    ((filters.minNights !== undefined || filters.maxNights !== undefined) && nights === undefined) ||
    (filters.maxPrice !== undefined && (price === undefined || !Number.isFinite(price)))) return;
  return { destination, departureCities, dateStart, dateEnd, nights, price, confidence: 0.85 };
};
