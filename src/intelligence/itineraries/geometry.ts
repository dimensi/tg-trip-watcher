import { date, instant } from '../../domain/common';
import type { FlightTerms, Itinerary, ItineraryRequest, VerifiedItinerary } from './types';

function localDate(instant: string, timeZone: string): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(instant));
    const fields = new Map(parts.map(({ type, value }) => [type, value]));
    return [fields.get('year'), fields.get('month'), fields.get('day')].join('-');
  } catch {
    return undefined;
  }
}

export function positioningEndpoints(flight: FlightTerms) {
  return [
    ['destination', flight.destinationAirport, flight.returnOriginAirport],
    ['origin', flight.returnDestinationAirport, flight.originAirport],
  ] as const;
}

export function checkGeometry(
  candidate: Itinerary, request: ItineraryRequest, chronology: VerifiedItinerary['chronology'],
  fail: (field: string, reason: string) => void, unknown: (field: string, reason: string) => void,
) {
  const { flight, lodging } = candidate;
  const airports = [
    [flight.originAirport, flight.originMetro], [flight.destinationAirport, flight.destinationMetro],
    [flight.returnOriginAirport, flight.destinationMetro], [flight.returnDestinationAirport, flight.originMetro],
  ] as const;
  for (const [iata, metro] of airports) {
    const mapping = iata && request.verification?.airport(iata);
    if (!mapping || !mapping.provenance.trim() || !localDate(request.asOf, mapping.timeZone)) {
      unknown('geometry', 'Missing verified airport, metro or airport time zone');
    } else if (mapping.metro !== metro) fail('geometry', `${iata} is outside the asserted metro`);
  }
  const origin = flight.originAirport && request.verification?.airport(flight.originAirport);
  const todayAtOrigin = origin && localDate(request.asOf, origin.timeZone);
  if (flight.departureAt !== undefined) {
    if (!origin || !instant.safeParse(flight.departureAt).success
      || localDate(flight.departureAt, origin.timeZone) !== flight.departureDate) {
      unknown('travel-time', 'Departure timestamp does not verify the local departure date');
    } else if (Date.parse(flight.departureAt) <= Date.parse(request.asOf)) {
      fail('travel-time', 'Scheduled outbound departure has already passed');
    }
  } else if (todayAtOrigin && flight.departureDate && flight.departureDate < todayAtOrigin) {
    fail('travel-time', 'Outbound departure is already past in the departure airport calendar');
  } else if (todayAtOrigin && flight.departureDate === todayAtOrigin) {
    unknown('travel-time', 'Same-day departure requires time-of-day evidence');
  }

  const checkLeg = (
    leg: 'outbound' | 'returning', departure: string | undefined, arrival: string | undefined,
    departureAt: string | undefined, arrivalAt: string | undefined, originIata: string | undefined,
    destinationIata: string | undefined,
  ) => {
    if (!departure || !arrival || !date.safeParse(departure).success || !date.safeParse(arrival).success) {
      unknown('geometry', `${leg}: departure or arrival calendar date is unknown`);
      return;
    }
    const localTimeMatches = (at: string, iata: string | undefined, day: string) => {
      const airport = iata && request.verification?.airport(iata);
      return airport && instant.safeParse(at).success && localDate(at, airport.timeZone) === day;
    };
    if ((departureAt !== undefined && !localTimeMatches(departureAt, originIata, departure))
      || (arrivalAt !== undefined && !localTimeMatches(arrivalAt, destinationIata, arrival))) {
      fail('geometry', `${leg}: schedule instant contradicts the airport-local date`);
    } else if ((departureAt && arrivalAt && Date.parse(arrivalAt) <= Date.parse(departureAt))
      || Date.parse(departure) - Date.parse(arrival) > 2 * 86_400_000) {
      fail('geometry', `${leg}: arrival precedes departure or has no positive elapsed time`);
    } else if ((!departureAt || !arrivalAt) && (arrival < departure || !chronology?.[leg]?.trim())) {
      unknown('geometry', `${leg}: elapsed chronology lacks verified schedule evidence`);
    }
  };
  checkLeg('outbound', flight.departureDate, flight.outboundArrivalDate, flight.departureAt, flight.outboundArrivalAt,
    flight.originAirport, flight.destinationAirport);
  checkLeg('returning', flight.returnDate, flight.returnArrivalDate, flight.returnDepartureAt, flight.returnArrivalAt,
    flight.returnOriginAirport, flight.returnDestinationAirport);
  if (flight.outboundArrivalDate && flight.returnDate && lodging.checkInDate && lodging.checkOutDate
    && (lodging.checkInDate < flight.outboundArrivalDate || lodging.checkOutDate > flight.returnDate
      || flight.outboundArrivalDate > flight.returnDate)) {
    fail('geometry', 'Lodging falls outside the actual outbound arrival and return departure window');
  }

  const legs = candidate.positioning ?? [];
  for (const [gap, from, to] of positioningEndpoints(flight)) {
    const matching = legs.filter((leg) => leg.gap === gap);
    if (from && to && from !== to) {
      if (matching.length !== 1 || matching[0].fromAirport !== from || matching[0].toAirport !== to) {
        fail('geometry', `No verified positioning leg closes the ${gap} airport gap`);
      }
    } else if (matching.length) fail('geometry', `Positioning leg conflicts with the ${gap} airport geometry`);
  }
}
