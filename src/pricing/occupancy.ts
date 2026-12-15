import { z } from 'zod';
import { count, date, geoId, id, positiveCount } from '../domain/common';
import type { SearchProfile } from '../domain';

const checkpoint = z.enum(['departure', 'return', 'check-in', 'check-out']);
export type PricingCheckpoint = z.infer<typeof checkpoint>;

const ageCategory = z.strictObject({
  checkpoint,
  travelerId: id,
  categoryId: id,
  evidenceId: id,
  rule: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('verified') }),
    z.strictObject({ kind: z.literal('years'), min: count, max: count }).refine(({ min, max }) => min <= max),
  ]),
});

const room = z.strictObject({
  profileRoomId: id,
  propertyId: id,
  roomId: id,
  occupancyId: id,
  mealPlanId: id.optional(),
  evidenceId: id,
  capacity: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('verified') }),
    z.strictObject({ kind: z.literal('limits'), maxGuests: positiveCount, maxAdults: count, maxChildren: count }),
  ]),
});

export const PricingAllocationSchema = z.strictObject({
  id,
  quoteIndex: count,
  travelerIds: z.array(id).min(1),
  rooms: z.array(room),
  ageCategories: z.array(ageCategory),
  bookingUnitId: id,
  quoteScopeId: id,
  applicabilityEvidenceId: id,
  baseRepeatabilityEvidenceId: id.optional(),
  supplementScopes: z.array(z.strictObject({ id, billingScopeId: id, evidenceId: id })).optional(),
  supplements: z.array(z.strictObject({
    id,
    selection: z.enum(['apply', 'decline']),
    evidenceId: id,
    billingScopeId: id.optional(),
    repeatabilityEvidenceId: id.optional(),
  })),
});

export type PricingAllocation = z.infer<typeof PricingAllocationSchema>;

export const PricingTripSchema = z.strictObject({
  tripType: z.enum(['flight', 'hotel', 'package']),
  originId: geoId.optional(),
  destinationId: geoId.optional(),
  transferIncluded: z.boolean().optional(),
  boardAndExtrasId: id.optional(),
  flight: z.strictObject({
    originAirport: z.string().regex(/^[A-Z]{3}$/).optional(),
    destinationAirport: z.string().regex(/^[A-Z]{3}$/).optional(),
    direction: z.enum(['one-way', 'round-trip']),
    departureDate: date,
    returnDate: date.optional(),
    itineraryId: id.optional(),
    stops: count.optional(),
    checkedBags: count.optional(),
  }).refine(({ direction, departureDate, returnDate }) => direction === 'one-way'
    ? returnDate === undefined : returnDate !== undefined && returnDate >= departureDate).optional(),
  lodging: z.strictObject({ checkInDate: date, checkOutDate: date, hotelStars: z.number().int().min(1).max(5).optional() })
    .refine(({ checkInDate, checkOutDate }) => checkInDate < checkOutDate).optional(),
}).refine(({ tripType, flight, lodging }) => Boolean(flight) === (tripType !== 'hotel')
  && Boolean(lodging) === (tripType !== 'flight')
  && (!flight || !lodging || (flight.departureDate <= lodging.checkInDate
    && (!flight.returnDate || lodging.checkOutDate <= flight.returnDate))));

export type PricingTrip = z.infer<typeof PricingTripSchema>;

const day = 86_400_000;
const dateAt = (ordinal: number) => new Date(ordinal * day).toISOString().slice(0, 10);
const ordinal = (value: string) => Date.parse(value) / day;
export const lodgingNights = (lodging: NonNullable<PricingTrip['lodging']>) =>
  ordinal(lodging.checkOutDate) - ordinal(lodging.checkInDate);

type TravelerAge = SearchProfile['travelers'][number]['age'];
export interface AgeInterval { min: number; max: number }

function ageOn(birth: string, at: string, feb28: boolean): number {
  const year = Number(at.slice(0, 4));
  let birthday = birth.slice(5);
  if (feb28 && birthday === '02-29' && !date.safeParse(`${at.slice(0, 4)}-02-29`).success) birthday = '02-28';
  return year - Number(birth.slice(0, 4)) - Number(at.slice(5) < birthday);
}

function latestBirth(asOf: string, age: number, feb28: boolean): number {
  let low = ordinal('0000-01-01') - 1;
  let high = ordinal(asOf) + 1;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (ageOn(dateAt(mid), asOf, feb28) >= age) low = mid;
    else high = mid;
  }
  return low;
}

/** Returns the full calendar-year interval, including both common leap-day conventions. */
export function ageIntervalAt(age: TravelerAge, at: string): AgeInterval | undefined {
  if (age.kind === 'unknown' || !date.safeParse(at).success || (age.kind === 'dob' ? !date.safeParse(age.dateOfBirth).success
    : !date.safeParse(age.asOf).success || !Number.isSafeInteger(age.years) || age.years < 0 || age.years > 130)) return;
  const ages: number[] = [];
  for (const feb28 of [false, true]) {
    const latest = age.kind === 'dob' ? ordinal(age.dateOfBirth) : latestBirth(age.asOf, age.years, feb28);
    const earliest = age.kind === 'dob' ? latest : latestBirth(age.asOf, age.years + 1, feb28) + 1;
    if (earliest > latest || latest > ordinal(at) || !Number.isFinite(latest)) return;
    ages.push(ageOn(dateAt(latest), at, feb28), ageOn(dateAt(earliest), at, feb28));
  }
  return { min: Math.min(...ages), max: Math.max(...ages) };
}

export function verifyOccupancy(
  profile: SearchProfile, trip: PricingTrip, allocations: readonly PricingAllocation[],
): boolean {
  const travelers = new Map(profile.travelers.map((person) => [person.id, person]));
  const rooms = new Map(profile.rooms.map((room) => [room.id, room.travelerIds]));
  const assigned = allocations.flatMap(({ travelerIds }) => travelerIds);
  if (assigned.length !== travelers.size || new Set(assigned).size !== travelers.size
    || assigned.some((person) => !travelers.has(person))) return false;

  const occupied = allocations.flatMap((allocation) => allocation.rooms.map((room) => room.profileRoomId));
  if (trip.lodging ? occupied.length !== rooms.size || new Set(occupied).size !== rooms.size : occupied.length > 0) {
    return false;
  }

  const checkpoints: [PricingCheckpoint, string | undefined][] = [
    ['departure', trip.flight?.departureDate], ['return', trip.flight?.returnDate],
    ['check-in', trip.lodging?.checkInDate], ['check-out', trip.lodging?.checkOutDate],
  ];
  const applicable = checkpoints.filter((entry): entry is [PricingCheckpoint, string] => entry[1] !== undefined);
  return allocations.every(({ travelerIds, rooms: booked, ageCategories }) => {
    const ids = booked.flatMap(({ profileRoomId }) => rooms.get(profileRoomId) ?? []);
    const party = new Set(travelerIds);
    if (trip.lodging && (ids.length !== party.size || ids.some((person) => !party.has(person)))) return false;
    for (const room of booked) {
      const guests = rooms.get(room.profileRoomId);
      if (!guests) return false;
      if (room.capacity.kind === 'verified') continue;
      const adults = guests.filter((person) => travelers.get(person)?.role === 'adult').length;
      if (guests.length > room.capacity.maxGuests || adults > room.capacity.maxAdults
        || guests.length - adults > room.capacity.maxChildren) return false;
    }

    if (ageCategories.length !== party.size * applicable.length) return false;
    const rules = new Map(ageCategories.map((category) =>
      [JSON.stringify([category.travelerId, category.checkpoint]), category.rule]));
    return travelerIds.every((person) => applicable.every(([kind, at]) => {
      const traveler = travelers.get(person);
      const rule = rules.get(JSON.stringify([person, kind]));
      const age = traveler && ageIntervalAt(traveler.age, at);
      return age && rule && (rule.kind === 'verified' || (age.min >= rule.min && age.max <= rule.max));
    }));
  });
}
