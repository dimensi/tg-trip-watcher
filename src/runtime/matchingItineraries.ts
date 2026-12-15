import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Money } from '../domain';
import {
  commercialSnapshot, compareItineraries, rankItineraries, type Itinerary, type ItineraryRequest, type ItineraryVerification,
  type PackageItinerary, type SeparateItinerary, type VerifiedItinerary,
} from '../intelligence/itineraries';
import { createProfileRevision, evaluateProfile, type GeoResolver } from '../profiles';
import type { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import { budgetVariantMatchId, matchingId, matchingRate, type MatchingFx } from './matching';
import { verifyItineraryScore, type ItineraryHistoryStore, type MatchingHistoryEvidence } from './matchingHistory';
import { hasStoredBudgetMatch } from './matchingStoredBudget';

type Store = Pick<ReturnType<typeof openSQLiteTravelRuntime>['storage'],
  'getProfile' | 'getOwnerOffer' | 'listOwnerOffers' | 'getCurrentOffer'> & ItineraryHistoryStore;

export interface ItineraryEvidence {
  geo: GeoResolver;
  airport: ItineraryVerification['airport'];
  /** Attest checkout, allocation and full-itinerary fit against this exact request and profile revision. */
  verify(scope: Readonly<ItineraryScope>, option: Readonly<Itinerary>): ScopedItineraryEvidence | undefined;
  rateFor?: MatchingFx;
  historyEvidence?: MatchingHistoryEvidence;
  /** The same SQLite file used to open C. Enables exact read-only lookup of budget-only matches. */
  matchDatabasePath?: string;
  familyReviewCurrent?: (reviewId: string, peerId: string) => boolean;
  clock?: () => number;
}

export interface ItineraryScope {
  ownerId: string;
  profileId: string;
  profileRevision: number;
  asOf: string;
}

export interface ScopedItineraryEvidence extends VerifiedItinerary {
  scope: ItineraryScope;
}

/** Identity of the ordered committed flight and hotel versions, independent of any profile. */
export function separateItineraryVersion(flightVersionId: string, lodgingVersionId: string): string {
  return createHash('sha256').update(JSON.stringify(['separate-itinerary-v1', flightVersionId, lodgingVersionId])).digest('hex');
}

export function createMatchingItineraries(storage: Store, evidence: ItineraryEvidence) {
  function prepare(ownerId: string, request: Omit<ItineraryRequest, 'verification'>, currency: Money['currency'],
    options: readonly Itinerary[]) {
    const stored = storage.getProfile(ownerId, request.profileId);
    if (stored?.data.kind !== 'native') return;
    const { profile } = stored.data;
    if (request.party.adults !== profile.travelers.filter(({ role }) => role === 'adult').length
      || request.party.adults + request.party.children !== profile.travelers.length
      || request.party.roomOccupancies.length !== profile.rooms.length) return;
    const scope = { ownerId, profileId: profile.id, profileRevision: stored.revision, asOf: request.asOf };
    const verifiedOptions = new Map<Itinerary, ScopedItineraryEvidence>();
    const pending = new Map<Itinerary, ScopedItineraryEvidence>();
    const revision = createProfileRevision(profile, stored.revision);
    for (const option of options) {
      const { versionId } = option;
      if (!versionId) continue;
      const bindings = option.kind === 'package'
        ? [[option.booking.versionId, 'package']] as const
        : [[option.flightBooking.versionId, 'flight'], [option.lodgingBooking.versionId, 'hotel']] as const;
      const expectedVersion = option.kind === 'package' ? option.booking.versionId
        : option.flightBooking.versionId && option.lodgingBooking.versionId
          && separateItineraryVersion(option.flightBooking.versionId, option.lodgingBooking.versionId);
      if (versionId !== expectedVersion) continue;
      const verified = evidence.verify(scope, { ...option, match: undefined });
      if (!verified || !isDeepStrictEqual(verified.snapshot, commercialSnapshot(option))
        || !isDeepStrictEqual(verified.scope, scope) || verified.match.profileId !== profile.id
        || verified.match.versionId !== versionId
        || verified.bindings.length !== bindings.length) continue;
      const active = bindings.map(([id], index) => id && id === verified.bindings[index].versionId && storage.getCurrentOffer(id));
      const variants = bindings.map(([, kind], index) => {
        const committed = active[index];
        const { quotes } = verified.bindings[index];
        if (!committed || !quotes.length) return undefined;
        const matching = committed.variants.filter(({ terms, contributions }) => terms.tripType === kind
          && quotes.every(({ source }) => contributions.some((contribution) => isDeepStrictEqual(contribution, source))));
        return matching.length === 1 ? matching[0] : undefined;
      });
      if (variants.some((variant) => !variant)) continue;
      const versionMatchId = matchingId(ownerId, profile.id, stored.revision, versionId);
      if (option.kind === 'separate') {
        if (verified.match.matchId !== versionMatchId) continue;
        // C has no durable logical offer or observation history for this composite.
        verifiedOptions.set(option, { ...verified, value: undefined });
      } else {
        const variant = variants[0];
        if (!variant) continue;
        const { matchId, estimate } = verified.match;
        if (matchId !== versionMatchId && matchId !== budgetVariantMatchId(ownerId, profile.id, stored.revision, variant)) continue;
        const match = evaluateProfile(revision, variant, {
          profileId: profile.id, profileRevision: stored.revision, logicalOfferId: variant.logicalOfferId, versionId, estimate,
        }, { geo: evidence.geo, matchId: () => matchId });
        const value = verified.value;
        const proof = { ...verified, match, value: value && value.asOf === request.asOf
          && verifyItineraryScore(storage, variant, verified.bindings[0], value, evidence.historyEvidence) ? value : undefined };
        const visible = storage.getOwnerOffer(ownerId, variant.logicalOfferId, profile.id);
        if (visible && visible.offer.versionId === versionId) {
          verifiedOptions.set(option, proof);
        } else if (visible) {
          pending.set(option, proof);
        }
        // Recomputed fit can explain a checkout. Only the durable row can authorize access.
        if (!verifiedOptions.has(option) && evidence.matchDatabasePath && profile.hard.totalBudget
          && option.booking.availability.status === 'available'
          && match.reasons.every(({ priority, constraint, outcome }) =>
            priority !== 'hard' || constraint === 'totalBudget' || outcome === 'met')
          && hasStoredBudgetMatch(evidence.matchDatabasePath, scope, variant, evidence.familyReviewCurrent, evidence.clock?.())) {
          verifiedOptions.set(option, proof);
        }
      }
    }
    // Exact sibling versions may differ from the single logical-offer detail result.
    let cursor: string | undefined;
    if (pending.size) do {
      const page = storage.listOwnerOffers(ownerId, { profileId: profile.id, order: 'recent', limit: 250, cursor });
      const versions = new Set(page.offers.map(({ offer }) => offer.versionId));
      for (const [option, verified] of pending) {
        if (option.versionId && versions.has(option.versionId)) {
          verifiedOptions.set(option, verified);
          pending.delete(option);
        }
      }
      cursor = page.nextCursor;
    } while (pending.size && cursor);
    if (storage.getProfile(ownerId, profile.id)?.revision !== stored.revision) return;
    const verification = (lookup: ItineraryVerification['itinerary']): ItineraryVerification => ({
      profile: { id: profile.id, hardTotalBudget: profile.hard.totalBudget, preferredTotalBudget: profile.preferred.totalBudget },
      airport(iata) {
        const airport = evidence.airport(iata);
        const metro = airport && evidence.geo.resolve(airport.metro);
        return airport && metro?.kind === 'metro' && evidence.geo.contains(metro, { kind: 'airport', iata }) === true
          ? airport : undefined;
      },
      itinerary: lookup,
    });
    return {
      requestFor: (lookup: ItineraryVerification['itinerary']) => ({ ...request, verification: verification(lookup) }),
      proof: (option: Itinerary) => verifiedOptions.get(option),
      pricing: { currency, rateFor: (money: Money, target: string) =>
        matchingRate(evidence.rateFor, money.currency, target, request.asOf) },
      attach<T extends Itinerary>(option: T): T {
        return { ...option, match: verifiedOptions.get(option)?.match };
      },
    };
  }
  type Request = Omit<ItineraryRequest, 'verification'>;
  return {
    rank(ownerId: string, request: Request, currency: Money['currency'], candidates: readonly Itinerary[]) {
      const context = prepare(ownerId, request, currency, candidates);
      if (!context) return undefined;
      let selected: Itinerary | undefined;
      // D evaluates each candidate synchronously before advancing its iterator. Bind lookups
      // to that exact option while retaining D's shared grouping and ordering.
      const attached = candidates.map(context.attach);
      Object.assign(attached, {
        *[Symbol.iterator]() {
          try {
            for (const [index, option] of candidates.entries()) {
              selected = option;
              yield attached[index];
            }
          } finally { selected = undefined; }
        },
      });
      return rankItineraries(context.requestFor((id) => selected?.versionId === id ? context.proof(selected) : undefined),
        attached, context.pricing);
    },
    compare(ownerId: string, request: Request, currency: Money['currency'],
      packageOption: PackageItinerary, separateOption: SeparateItinerary) {
      const context = prepare(ownerId, request, currency, [packageOption, separateOption]);
      return context && compareItineraries(context.requestFor((id) => packageOption.versionId === id
        ? context.proof(packageOption) : separateOption.versionId === id ? context.proof(separateOption) : undefined), context.attach(packageOption),
        context.attach(separateOption), context.pricing);
    },
  };
}
