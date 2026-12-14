import type { AttributedCandidate, DealScore, FamilyEstimate, FxProvenance, Money, OfferMatch } from '../../domain';

export interface Party {
  adults: number;
  children: number;
  /** Resolved room occupancy plan, including passenger categories relevant to the fare. */
  roomOccupancies: readonly string[];
}

export interface ItineraryRequest {
  profileId: string;
  party: Party;
  originMetro: string;
  destinationMetro: string;
  departureDate: string;
  returnDate: string;
  checkInDate: string;
  checkOutDate: string;
  checkedBags: number;
  /** When true, the itinerary requires both airport transfer directions. */
  airportTransfers: boolean;
  asOf: string;
  /** Trusted C lookups, scoped to this request and comparison time. */
  verification?: ItineraryVerification;
}

export type BookingAvailability = {
  status: 'available' | 'unavailable';
  observedAt: string;
  expiresAt?: string;
} | { status: 'unknown' };

export type BookingPrice =
  | { kind: 'estimate'; estimate: FamilyEstimate }
  // The caller verifies that this observed amount covers the entire booking
  // for the declared party and dates, including all mandatory charges.
  | { kind: 'all-in'; amount: Money; evidence: string }
  | { kind: 'partial'; amount?: Money; reason: string }
  | { kind: 'unknown'; reason: string };

export interface Booking {
  id: string;
  party?: Party;
  versionId?: string;
  availability: BookingAvailability;
  fare: { kind: 'unrestricted' | 'unknown' } | {
    kind: 'conditional';
    conditionId: string;
    eligibility: 'eligible' | 'ineligible' | 'unknown';
  };
  price: BookingPrice;
}

export interface FlightTerms {
  direction?: 'one-way' | 'round-trip';
  departureDate?: string;
  departureAt?: string;
  outboundArrivalDate?: string;
  outboundArrivalAt?: string;
  returnArrivalDate?: string;
  returnArrivalAt?: string;
  returnDate?: string;
  returnDepartureAt?: string;
  originMetro?: string;
  destinationMetro?: string;
  originAirport?: string;
  destinationAirport?: string;
  returnOriginAirport?: string;
  returnDestinationAirport?: string;
  /** Resolved itinerary ID covers both directions and their timings. */
  itineraryId?: string;
  stops?: number;
}

export interface LodgingTerms {
  checkInDate?: string;
  checkOutDate?: string;
  propertyId?: string;
  roomId?: string;
  mealPlanId?: string;
}

export type ExtraCost =
  | { kind: 'in-base'; bookingId: string; evidence: string }
  | { kind: 'free'; evidence: string }
  // Observed charge for the entire declared coverage and requested party.
  | { kind: 'separate'; bookingId: string; chargeId: string; scopes: readonly string[]; amount: Money; evidence: string }
  | { kind: 'unknown'; reason: string };

export type Service<T> =
  | { kind: 'provided'; coverage: T; cost: ExtraCost }
  | { kind: 'unavailable' | 'unknown' };

export interface ItineraryBase {
  id: string;
  versionId?: string;
  match?: OfferMatch;
  flight: FlightTerms;
  lodging: LodgingTerms;
  /** Normalized comparable booking conditions, e.g. cancellation and refundability. */
  conditionsId?: string;
  baggage: Baggage;
  positioning?: readonly PositioningLeg[];
  transfers: Service<'round-trip' | 'arrival-only' | 'departure-only'>;
  /** Other selected or mandatory services beyond baggage and transfers. */
  extras?: readonly { serviceId: string; cost: ExtraCost }[];
  parserConfidence?: number;
}

export type PackageItinerary = ItineraryBase & { kind: 'package'; booking: Booking };
export type SeparateItinerary = ItineraryBase & { kind: 'separate'; flightBooking: Booking; lodgingBooking: Booking };
export type Itinerary = PackageItinerary | SeparateItinerary;

/** Supplies an attributable rate for a component or returns undefined. */
export interface ItineraryPricing {
  currency: string;
  rateFor: (money: Money, targetCurrency: string) => FxProvenance | undefined;
}

export type Baggage = {
  kind: 'provided';
  outbound: BagLeg;
  returning: BagLeg;
} | { kind: 'unavailable' | 'unknown' };

export interface BagLeg {
  /** Count and price for the entire party on this leg. */
  count: number;
  party: Party;
  cost: ExtraCost;
}

export interface PositioningLeg {
  gap: 'destination' | 'origin';
  fromAirport: string;
  toAirport: string;
  /** C verifies endpoints, timing, whole-party coverage, ownership and charging against the exact sale. */
  cost: ExtraCost;
}

export interface EconomicCoverage {
  /** Canonical economic line ID, across bookings and aliases. */
  economicId: string;
  /**
   * Canonical exclusive units applicable to this charge and trip. Use extra:<service-id>
   * for material entitlements, with party, quantity and coverage encoded in the resolved ID.
   * Use fee:<id> or tax:<id> for monetary-only items that confer no service; unknown or
   * unclassified coverage cannot establish comparability. Bags, transfers and positioning
   * use their dedicated per-leg scopes. Baggage return accepts baggage:returning
   * and baggage:return as aliases of the same scope. A committed per-leg scope does
   * not establish bag count or party applicability, or imply any other leg.
   */
  scopes: readonly string[];
}

export interface BoundQuote {
  /** Exact committed candidate snapshot, including source ref and quote evidence. */
  source: AttributedCandidate;
  /** Recorded provenance for missing terms verified independently by C. */
  normalization?: string;
  /** C verifies this allocation's passenger categories and room assignments. */
  allocation?: { id: string; roomOccupancies: readonly string[] };
  /** Independent evidence for named commercial fields of this exact quote, with the attested value. */
  commercialEvidence?: Readonly<Record<string, { value: unknown; provenance: string }>>;
  /** Covers each priced or included supplement by its quote-local ID. */
  fees: readonly (EconomicCoverage & { supplementId: string })[];
}

export interface BookingBinding {
  /** Exact committed booking version using the listed source quote(s). */
  versionId: string;
  quotes: readonly BoundQuote[];
  /** Source occupancy vocabulary for the verified whole booking. */
  occupancyId?: string;
  boardAndExtrasId?: string;
  /** Exhaustive independent coverage already in the base lines, excluding listed supplements. */
  baseCoverage: { provenance: string; charges: readonly EconomicCoverage[] };
  /** C verifies outbound and return inclusion independently. */
  includedBags?: { outbound: number; returning: number };
  includedTransfers?: 'round-trip' | 'arrival-only' | 'departure-only' | 'none';
}

/**
 * The full sale snapshot independently confirmed by C, including ancillary fee
 * scopes and whole-party positioning against the exact airport gap and schedule.
 */
export type CommercialSnapshot = Omit<PackageItinerary, 'match' | 'parserConfidence'>
  | Omit<SeparateItinerary, 'match' | 'parserConfidence'>;

export interface VerifiedItinerary {
  provenance: string;
  snapshot: CommercialSnapshot;
  /** Bindings are in package order, or flight then lodging order. */
  bindings: readonly BookingBinding[];
  /** Persisted full-itinerary match. The separate version is a distinct C composite. */
  match: OfferMatch;
  /** Evidence that date-only legs were checked against schedules in their local airport zones. */
  chronology?: { outbound?: string; returning?: string };
  /** Complete classification of any custom match constraint derived from price. */
  priceReasonConstraints: readonly string[];
  /** C checks committed historical observations against this exact commercial context. */
  value?: { asOf: string; total: Money; score: DealScore };
}

export interface ItineraryVerification {
  profile: { id: string; hardTotalBudget?: Money; preferredTotalBudget?: Money };
  airport: (iata: string) => { metro: string; timeZone: string; provenance: string } | undefined;
  /** C resolves committed versions and verifies missing fields before attesting the snapshot. */
  itinerary: (versionId: string) => VerifiedItinerary | undefined;
}
