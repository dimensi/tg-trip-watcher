import { createHash } from 'node:crypto';
import { z } from 'zod';
import { count, date, geoId, id, positiveCount } from './common';
import { MoneySchema } from './price';

const dateRange = z.strictObject({ from: date.optional(), to: date.optional() })
  .refine(({ from, to }) => (!from || !to || from <= to) && Boolean(from || to));
const nights = z.strictObject({ min: positiveCount.optional(), max: positiveCount.optional() })
  .refine(({ min, max }) => (min === undefined || max === undefined || min <= max)
    && (min !== undefined || max !== undefined));

const criteria = z.strictObject({
  originIds: z.array(geoId).min(1).optional(),
  destinationIds: z.array(geoId).min(1).optional(),
  originAirports: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1).optional(),
  destinationAirports: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1).optional(),
  departureDates: dateRange.optional(),
  nights: nights.optional(),
  tripTypes: z.array(z.enum(['package', 'flight', 'hotel'])).min(1)
    .refine((types) => new Set(types).size === types.length).optional(),
  maxFlightStops: count.optional(),
  hotelIds: z.array(id).min(1).optional(),
  minHotelStars: z.number().int().min(1).max(5).optional(),
  mealPlanIds: z.array(id).min(1).optional(),
  minCheckedBags: count.optional(),
  transferIncluded: z.boolean().optional(),
  totalBudget: MoneySchema.optional(),
});

// An adult whose age the owner has not stated carries no substitute age or birth date.
// It has no age interval, so consumers that need one leave the result unresolved.
const travelerAge = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dob'), dateOfBirth: date }),
  z.strictObject({ kind: z.literal('age'), years: count.max(130), asOf: date }),
  z.strictObject({ kind: z.literal('unknown') }),
]);
const traveler = z.strictObject({
  id,
  role: z.enum(['adult', 'child']),
  age: travelerAge,
});

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const timeZone = id.refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return !/^[+-]/.test(value);
  } catch {
    return false;
  }
});

// A route can cover a whole island; the requested place of stay may be one beach.
// Each place is an alternative, not a list of independent keyword matches.
const place = z.string().trim().min(1).max(100);
const wishes = z.array(z.string().trim().min(1).max(180)).max(12);
export const SearchIntentSchema = z.strictObject({
  summary: z.string().trim().min(1).max(500),
  places: z.array(z.strictObject({ country: place, region: place.nullable(), area: place.nullable() })).max(8),
  must: wishes,
  prefer: wishes,
  keywords: z.array(place).min(1).max(80),
});
export type SearchIntent = z.infer<typeof SearchIntentSchema>;

export const SearchProfileSchema = z.strictObject({
  id,
  intent: SearchIntentSchema.optional(),
  hard: criteria,
  preferred: criteria,
  travelers: z.array(traveler).min(1),
  rooms: z.array(z.strictObject({ id, travelerIds: z.array(id).min(1) })),
  showPotentialOffers: z.boolean().optional(),
  tezFamilyConsent: z.boolean().optional(),
  notifications: z.strictObject({
    timeZone,
    mode: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.enum(['off', 'instant']) }),
      z.strictObject({ kind: z.literal('digest'), localTime: time }),
    ]),
    quietHours: z.strictObject({ start: time, end: time })
      .refine(({ start, end }) => start !== end).optional(),
    priceDrops: z.strictObject({ minimumPercent: z.number().min(0).lte(100) }).optional(),
  }),
}).superRefine(({ travelers, rooms, hard }, ctx) => {
  const known = new Set(travelers.map((person) => person.id));
  if (known.size !== travelers.length) {
    ctx.addIssue({ code: 'custom', path: ['travelers'], message: 'Traveler IDs must be unique' });
  }
  const latest = hard.departureDates?.to;
  travelers.forEach(({ age }, index) => {
    if (latest && age.kind === 'dob' && age.dateOfBirth > latest) {
      ctx.addIssue({ code: 'custom', path: ['travelers', index, 'age'], message: 'Birth follows the latest possible departure' });
    }
  });
  const assigned = rooms.flatMap((room) => room.travelerIds);
  const flightOnly = hard.tripTypes?.length === 1 && hard.tripTypes[0] === 'flight';
  const completeAssignment = new Set(assigned).size === assigned.length && assigned.length === known.size
    && assigned.every((person) => known.has(person));
  if (new Set(rooms.map((room) => room.id)).size !== rooms.length
      || (!completeAssignment && !(rooms.length === 0 && flightOnly))) {
    ctx.addIssue({ code: 'custom', path: ['rooms'], message: 'Rooms must assign each traveler exactly once' });
  }
});
export type SearchProfile = z.infer<typeof SearchProfileSchema>;


/** Short owner-facing reference for joining a TEZ diagnostic to a profile without rendering its name. */
export function tezDiagnosticCode(profileId: string): string {
  return createHash('sha256').update('tez-diagnostic-v1:').update(profileId).digest('hex').slice(0, 10);
}
