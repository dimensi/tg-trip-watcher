import type { RawSourceMessage } from "../domain/ingestion";
import type { OfferCandidate } from "../domain/parsing";
import type { ReadyParse } from "./travelPorts";

export const now = Date.parse('2026-10-01T12:00:00Z');
export const iso = (value: number) => new Date(value).toISOString();
export function raw(peerId = '1', editedAt?: string): RawSourceMessage {
  return { revision: { post: { source: 'telegram', peerId, messageId: '1' }, contentHash: (editedAt ? 'b' : 'a').repeat(64),
    ...(editedAt ? { editedAt } : {}) },
    postedAt: iso(now), observedAt: editedAt ?? iso(now), text: 'Room only. Fixed double rate.',
    entities: [], links: ['https://t.me/source' + peerId + '/1'] };
}

export function parsed(message: RawSourceMessage, price = '120.00'): ReadyParse {
  const { revision } = message;
  const observed = { state: 'observed' as const, locators: [
    { kind: 'text' as const, revision, field: 'text' as const, span: { start: 0, end: 9 } },
  ] };
  const candidate: OfferCandidate = { identity: { post: revision.post, anchor: 'hotel-1' },
    sources: [{ revision, links: [...message.links] }],
    terms: { tripType: 'hotel', destinationId: 'city-1', propertyId: 'property-1', roomId: 'double',
      occupancyId: 'two-adults', mealPlanId: 'room-only', checkInDate: '2026-11-01', checkOutDate: '2026-11-05',
      boardAndExtrasId: 'room-only-no-extras', quote: {
        original: { kind: 'exact', amount: { amount: price, currency: 'EUR' } },
        certainty: 'observed', basis: { kind: 'room' }, period: 'stay', flightDirection: 'not-applicable',
        eligibility: { kind: 'conditional', conditionId: 'member-discount' }, feeCoverage: 'complete', supplements: [],
      } },
    evidence: { tripType: observed, destinationId: observed, propertyId: observed, roomId: observed,
      occupancyId: observed, mealPlanId: observed, checkInDate: observed, checkOutDate: observed, boardAndExtrasId: observed },
    quoteEvidence: { original: observed, basis: observed, eligibility: observed, period: observed,
      flightDirection: observed, feeCoverage: observed },
  };
  return { revision, parserVersion: 'fixture-1', status: 'success', candidates: [candidate] };
}
