import { isDeepStrictEqual } from 'node:util';
import { FamilyEstimateSchema, type FamilyEstimate, type OfferVersion } from '../domain';
import type { ProfileRevision } from './revisions';

/** The pricing caller attaches the request identity when producing the estimate. */
export interface ScopedFamilyEstimate {
  readonly profileId: string;
  readonly profileRevision: number;
  readonly logicalOfferId: string;
  readonly versionId: string;
  readonly estimate: FamilyEstimate;
}

function unavailable(explanation: string): FamilyEstimate {
  return { status: 'unknown', explanation };
}

export function applicableFamilyEstimate(
  { profile, revision }: ProfileRevision, offer: OfferVersion, scoped: ScopedFamilyEstimate | undefined,
): FamilyEstimate {
  if (!scoped || scoped.profileId !== profile.id || scoped.profileRevision !== revision
    || scoped.logicalOfferId !== offer.logicalOfferId || scoped.versionId !== offer.versionId) {
    return unavailable('No estimate is scoped to this profile revision and offer version.');
  }
  const parsed = FamilyEstimateSchema.safeParse(scoped.estimate);
  if (!parsed.success) return unavailable('The scoped estimate does not satisfy the family estimate contract.');
  const estimate = parsed.data;
  if (estimate.status === 'unknown') return estimate;

  // Compare the entire attributed snapshot, including its ref. Normalize omitted optional
  // fields across JSON persistence while retaining array order and all captured evidence.
  const contributions = offer.contributions.map((input) => JSON.parse(JSON.stringify(input)) as unknown);
  if (!estimate.inputs.every((input) => {
    const snapshot: unknown = JSON.parse(JSON.stringify(input));
    return contributions.some((contribution) => isDeepStrictEqual(contribution, snapshot));
  })) {
    return unavailable('The estimate uses evidence outside the committed offer contributions.');
  }

  const tripTypeState = offer.evidence.tripType?.state;
  if (tripTypeState !== 'observed' && tripTypeState !== 'derived') {
    return unavailable('The offer lacks a known trip type for checking room coverage.');
  }
  const adults = profile.travelers.filter(({ role }) => role === 'adult').length;
  const children = profile.travelers.length - adults;
  const rooms = offer.terms.tripType === 'flight' ? 0 : profile.rooms.length;
  const actual = estimate.allocations.reduce((counts, allocation) => ({
    adults: counts.adults + allocation.adults,
    children: counts.children + allocation.children,
    rooms: counts.rooms + allocation.rooms,
  }), { adults: 0, children: 0, rooms: 0 });
  if (actual.adults !== adults || actual.children !== children || actual.rooms !== rooms) {
    return unavailable('The estimate does not cover the profile party and applicable rooms.');
  }
  return estimate;
}
