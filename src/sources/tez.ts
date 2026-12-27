import { z } from 'zod';
import { MoneySchema, OfferCandidateSchema, ParseResultSchema, RawSourceMessageSchema,
  type EvidenceLocator, type ParseResult, type RawSourceMessage } from '../domain';
import { date, instant } from '../domain/common';
import { ageIntervalAt, type AgeInterval } from '../pricing';
import { DAY_MS, parseDottedDate } from './dates';
import { sourceHttp, type SourceHttpOptions, type SourceRequestAdmission } from './http';
import { digest } from './manual';
import { sameTezRegion } from './tezGeo';

const HOST = 'https://search.tez-tour.com';
export const TEZ_REFERENCE_URL = 'https://tourist.tez-tour.com/';
export const TEZ_MAPPING_VERSION = 'tez-tour-v2';
const publicId = z.number().int().positive();
const route = { cityId: publicId, countryId: publicId };
export const currencyIds = { 5561: 'USD', 8390: 'RUB', 18864: 'EUR' } as const;
const currencyLabels = { USD: ['USD', '$'], RUB: ['RUB', 'RUR', '₽', 'руб.', 'р'], EUR: ['EUR', '€'] };
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const currencyId = z.union([z.literal(5561), z.literal(8390), z.literal(18864)]);
export const TezFamilyAccommodationSchema = z.strictObject({
  ...route, accommodationId: publicId.min(3),
  adults: z.number().int().min(1).max(4), children: z.number().int().min(1).max(2),
});
export type TezFamilyAccommodation = z.infer<typeof TezFamilyAccommodationSchema>;

const queryFields = z.strictObject({
  ...route, currency: currencyId,
  accommodationId: publicId,
  familyParty: z.strictObject(TezFamilyAccommodationSchema.pick({ adults: true, children: true }).shape).optional(),
  after: date, before: date,
  nightsMin: z.number().int().min(1).max(540), nightsMax: z.number().int().min(1).max(540),
  priceMin: z.number().int().nonnegative(), priceMax: z.number().int().positive(),
  hotelClassId: publicId, rAndBId: publicId,
  hotelClassBetter: z.boolean().optional(), rAndBBetter: z.boolean().optional(),
  hotelId: publicId.optional(),
  tourId: publicId.optional(),
});
export const TezSearchFiltersSchema = queryFields.pick({
  currency: true, priceMin: true, priceMax: true, hotelClassId: true, rAndBId: true,
  hotelClassBetter: true, rAndBBetter: true,
}).refine(q => q.priceMin <= q.priceMax);
export type TezSearchFilters = z.infer<typeof TezSearchFiltersSchema>;
export const TezQuerySchema = queryFields.refine((q) => {
  const width = (Date.parse(q.before) - Date.parse(q.after)) / DAY_MS + 1;
  return (q.familyParty ? q.accommodationId >= 3 : q.accommodationId === 1 || q.accommodationId === 2)
    && width >= 1 && width <= 20 && q.nightsMin <= q.nightsMax
    && q.nightsMax - q.nightsMin <= 8 && q.priceMin <= q.priceMax;
}, 'Invalid public search bounds');
export type TezQuery = z.infer<typeof TezQuerySchema>;
export const tezQueryScope = (query: TezQuery) => digest(TezQuerySchema.parse(query));
const routeSchema = z.strictObject(route);
export type TezRoute = z.infer<typeof routeSchema>;
type Party = { adults: number; children: number };
// Derived exclusively from the provider snapshot. Not sent as query parameters.
export type TezLocation = TezRoute & {
  origin: string; originId: string; country: string; destinationId: string;
  tourId?: number; region?: string; parentRegion?: string;
};
const availabilityCodes = new Map([['Есть', 'available'], ['Нет', 'unavailable'], ['По запросу', 'on-request']]);

export function createTezRequestBudget(elapsedNow: () => number = () => performance.now()): () => void {
  const attempts: number[] = [];
  return () => {
    const time = elapsedNow();
    if (!Number.isFinite(time)) throw new Error('Invalid budget clock');
    while (attempts.length && time - attempts[0] >= 60_000) attempts.shift();
    if (attempts.length >= 50) throw new Error('TEZ request budget exhausted');
    attempts.push(time);
  };
}
const processBudget = createTezRequestBudget();

const composition = z.array(z.tuple([z.number().int().min(1).max(20),
  z.number().int().min(0).max(17), z.number().int().min(0).max(17)])).min(1).max(20);

function readParty(value: unknown): (Party & { bands: AgeInterval[] }) | undefined {
  const groups = composition.safeParse(value);
  if (!groups.success || groups.data.some(([, min, max]) => min > max)
    || groups.data.filter(([, min, max]) => min === 0 && max === 0).length !== 1) return undefined;
  const party = { adults: 0, children: 0, bands: [] as AgeInterval[] };
  for (const [count, min, max] of groups.data) {
    if (min === 0 && max === 0) party.adults += count;
    else {
      party.children += count;
      for (let i = 0; i < count; i++) party.bands.push({ min, max });
    }
  }
  return party;
}

const envelope = z.object({ success: z.literal(true), data: z.array(z.unknown()) });
const resultEnvelope = envelope.extend({
  info: z.array(z.unknown()).optional(),
  departureCityId: publicId.optional(), arrivalCountryId: publicId.optional(),
});
const priceRow = z.object({
  currencyId, currency: z.string().max(12),
  total: z.string().max(32),
  priceTypes: z.tuple([z.boolean(), z.boolean(), z.boolean(), z.boolean()]).optional(),
});
const LIMIT = 100;
export type TezMappingContext = {
  location?: TezLocation;
  cityId: number; countryId: number; currency: keyof typeof currencyIds;
  party: Party; observedAt: string;
  familyScope?: string;
  indicativeScope?: string;
  queryScope?: string;
  hotelAreas?: ReadonlyMap<number, string>;
  childAgesAt?: (checkIn: string) => readonly (AgeInterval | undefined)[];
  bounds?: Pick<TezQuery, 'after' | 'before' | 'nightsMin' | 'nightsMax' | 'tourId'>;
};
export type TezMappedResult = {
  entries: { message: RawSourceMessage; result: ParseResult }[];
  moreResults: boolean | 'unknown';
  issues: string[];
  rows: number;
};

function mapRow(input: unknown, context: TezMappingContext,
  echo: { departureCityId?: number; arrivalCountryId?: number }): TezMappedResult['entries'][number] | string {
  if (!Array.isArray(input)) return 'invalid-row';
  const checkIn = parseDottedDate(input[0]);
  const nights = z.number().int().min(1).max(540).safeParse(input[3]);
  const hotel = publicId.safeParse(input[6]?.[3]);
  const hotelTitle = input[6]?.[1];
  const stars = typeof hotelTitle === 'string' ? /(?:^|[^\d/])([1-5])\s*\*$/u.exec(hotelTitle)?.[1] : undefined;
  const room = publicId.safeParse(input[8]?.[0]);
  const meal = publicId.safeParse(input[7]?.[2]);
  const party = readParty(input[9]);
  const price = priceRow.safeParse(input[10]);
  if (!checkIn || !nights.success || !hotel.success || !room.success || !meal.success || !price.success) {
    return 'invalid-row';
  }
  const { bounds } = context;
  if (bounds && (checkIn < bounds.after || checkIn > bounds.before
    || nights.data < bounds.nightsMin || nights.data > bounds.nightsMax)) return 'row-outside-search';
  if (!party) return 'unknown-row-composition';
  if (party.adults !== context.party.adults || party.children !== context.party.children) {
    return 'row-composition-mismatch';
  }

  if (context.childAgesAt) {
    const ages = context.childAgesAt(checkIn);
    const match = (index: number, bands: AgeInterval[]): boolean => {
      if (index === ages.length) return bands.length === 0;
      const age = ages[index];
      return age !== undefined && bands.some((band, i) => age.min >= band.min && age.max <= band.max
        && match(index + 1, bands.filter((_, j) => i !== j)));
    };
    if (ages.length !== party.children || ages.length > 2 || !match(0, party.bands)) return 'row-child-band-mismatch';
  }

  const currency = currencyIds[price.data.currencyId];
  const money = MoneySchema.safeParse({ currency, amount: price.data.total });
  if (!money.success || price.data.currencyId !== context.currency
    || !currencyLabels[currency].includes(price.data.currency)) return 'invalid-row-money';
  const externalFlights = z.boolean().safeParse(input[14]?.externalFlights?.value);
  const inclusions = price.data.priceTypes;
  const region = publicId.safeParse(input[5]?.[2]);
  const location = context.location;
  const stayName = label.safeParse(input[5]?.[0]);
  // Block 5 describes the stay first. The tariff and arrival region can name other places.
  if (bounds?.tourId && (!region.success || region.data !== bounds.tourId || !stayName.success
    || !location?.region || !sameTezRegion(stayName.data, location.region))) {
    return 'row-outside-resort';
  }
  const tourType = publicId.safeParse(input[5]?.[3]);
  const stayCount = publicId.safeParse(input[15]);
  const availability = typeof input[12] === 'string' ? availabilityCodes.get(input[12]) : undefined;
  const originId = echo.departureCityId === undefined ? undefined : location?.originId;
  const destinationId = echo.arrivalCountryId === undefined ? undefined : location?.destinationId;
  if (context.indicativeScope && (!originId || !destinationId || !stayCount.success || stayCount.data !== 1
    || availability !== 'available' || !inclusions?.[0] || !inclusions[1] || !externalFlights.success)) {
    return 'row-indicative-scope-unverified';
  }
  const facts: Record<string, string | number | boolean> = {
    'request.cityId': context.cityId, 'request.countryId': context.countryId,
    'stay.checkIn': checkIn, 'stay.nights': nights.data,
    'hotel.id': hotel.data, 'room.id': room.data, 'meal.id': meal.data,
    'party.adults': party.adults, 'party.children': party.children,
    'price.total': money.data.amount, 'price.currencyId': price.data.currencyId,
    'price.currency': currency, 'price.currencyLabel': price.data.currency,
  };
  if (originId && location) facts['route.cityName'] = location.origin;
  if (destinationId && location) facts['stay.country'] = location.country;
  if (destinationId && region.success && stayName.success && stayCount.data === 1) facts['stay.region'] = stayName.data;
  if (facts['stay.region'] && bounds?.tourId && location?.parentRegion) facts['stay.parentRegion'] = location.parentRegion;
  const area = context.hotelAreas?.get(hotel.data);
  if (area) facts['stay.area'] = area;
  if (context.familyScope) {
    facts['party.childBandsChecked'] = true;
    facts['request.familyScope'] = context.familyScope;
    if (context.queryScope) facts['request.queryScope'] = context.queryScope;
  }
  if (context.indicativeScope && context.queryScope) {
    facts['request.indicativeScope'] = context.indicativeScope;
    facts['request.queryScope'] = context.queryScope;
  }
  if ((context.indicativeScope || context.familyScope) && context.queryScope) {
    if (typeof hotelTitle === 'string' && hotelTitle.trim()) facts['hotel.name'] = hotelTitle.trim().slice(0, 200);
    for (const [field, label] of [
      ['meal.name', input[7]?.[1]], ['room.name', input[8]?.[1]],
    ]) {
      if (typeof label === 'string' && label.trim() && !/[\p{Cc}\p{Cf}]/u.test(label)) {
        facts[field] = label.trim().slice(0, 80);
      }
    }
  }
  if (echo.departureCityId !== undefined) facts['route.cityId'] = echo.departureCityId;
  if (echo.arrivalCountryId !== undefined) facts['route.countryId'] = echo.arrivalCountryId;
  if (region.success) facts['tour.regionId'] = region.data;
  if (tourType.success) facts['tour.typeId'] = tourType.data;
  if (stayCount.success) facts['stay.count'] = stayCount.data;
  if (stars && (context.indicativeScope || context.familyScope)) facts['hotel.stars'] = Number(stars);
  if (availability) facts['hotel.reportedAvailability'] = availability;
  if (inclusions) {
    const [lodging, flight, transfer, insurance] = inclusions;
    Object.assign(facts, { 'price.lodging': lodging, 'price.flight': flight,
      'price.transfer': transfer, 'price.insurance': insurance });
  }
  if (externalFlights.success) facts['price.externalFlights'] = externalFlights.data;
  const contentHash = digest(facts);
  const revision = {
    post: { source: 'tez-tour', peerId: String(context.countryId), messageId: BigInt('0x' + contentHash).toString() },
    contentHash,
  };
  const links = [TEZ_REFERENCE_URL, `https://www.tez-tour.com/hotel.html?id=${hotel.data}`];
  const message = RawSourceMessageSchema.parse({
    revision, postedAt: context.observedAt, observedAt: context.observedAt,
    structuredFacts: facts, entities: [], links,
  });
  const observed = (...fields: string[]) => ({
    state: 'observed' as const,
    locators: fields.map((field): EvidenceLocator => ({ kind: 'structured', revision, field })),
  });
  const derived = (reason: string, ...fields: string[]) => ({
    ...observed(...fields), state: 'derived' as const, reason,
  });
  const unknown = (reason: string, ...fields: string[]) => ({
    ...observed(...fields), state: 'unknown' as const, reason,
  });
  const partyEvidence = observed('party.adults', 'party.children',
    ...(context.familyScope ? ['party.childBandsChecked', 'request.familyScope'] : []));
  const singleStay = stayCount.success && stayCount.data === 1;
  const flightScope = externalFlights.success ? externalFlights.data : undefined;
  const packageTerms = inclusions?.[0] && inclusions[1] && flightScope === false;
  const quoteScope = flightScope === true ? unknown('separate-regular-flight-selection', 'price.externalFlights')
    : flightScope === undefined ? unknown('flight-selection-scope-unverified', 'price.total') : undefined;
  const stayScope = singleStay ? undefined : stayCount.success
    ? unknown('multi-stay-total', 'stay.count') : unknown('stay-count-unverified', 'stay.nights');
  const periodScope = quoteScope ?? stayScope;
  const candidate = OfferCandidateSchema.parse({
    sources: [{ revision, links }],
    terms: {
      checkInDate: checkIn, nights: nights.data,
      originId, destinationId,
      ...(area && { stayArea: area }),
      ...(facts['stay.country'] && { stayCountry: facts['stay.country'] }),
      ...(facts['stay.region'] && { stayRegion: facts['stay.region'] }),
      ...(singleStay && { propertyId: `tez:${hotel.data}`, roomId: `tez:${room.data}`, mealPlanId: `tez:${meal.data}` }),
      ...(facts['hotel.stars'] && { hotelStars: Number(stars) }),
      ...(packageTerms && { tripType: 'package' }),
      ...(inclusions && { transferIncluded: inclusions[2] }),
      quote: {
        original: { kind: 'exact', amount: money.data }, certainty: 'observed',
        basis: { kind: 'group' }, quotedParty: { adults: party.adults, children: party.children }, period: periodScope ? 'unknown' : 'stay',
        flightDirection: 'unknown', eligibility: { kind: 'unknown' }, feeCoverage: 'unknown', supplements: [],
      },
    },
    evidence: {
      checkInDate: observed('stay.checkIn'), nights: observed('stay.nights'),
      ...(originId && { originId: derived('verified-tez-city-id', 'route.cityId') }),
      ...(destinationId && { destinationId: bounds?.tourId ? derived('verified-tez-stay-region', 'route.countryId', 'tour.regionId')
        : derived('verified-tez-country-id', 'route.countryId') }),
      ...(area && { stayArea: observed('stay.area', 'hotel.id') }),
      ...(facts['stay.country'] && { stayCountry: derived('verified-tez-country-id', 'route.countryId') }),
      ...(facts['stay.region'] && { stayRegion: observed('stay.region', 'tour.regionId') }),
      ...(singleStay && {
        propertyId: observed('hotel.id', 'stay.count'),
        roomId: observed('room.id', 'stay.count'), mealPlanId: observed('meal.id', 'stay.count'),
      }),
      ...(stayScope && { propertyId: stayScope }),
      ...(facts['hotel.stars'] && { hotelStars: derived('provider-hotel-class-label', 'hotel.stars') }),
      ...(packageTerms && { tripType: derived('included-lodging-and-flight', 'price.lodging', 'price.flight', 'price.externalFlights') }),
      ...(quoteScope && { tripType: quoteScope }),
      ...(inclusions && { transferIncluded: observed('price.transfer') }),
    },
    quoteEvidence: {
      original: observed('price.total', 'price.currencyId', 'price.currency', 'price.currencyLabel'),
      basis: derived('provider-group-total', 'price.total', 'party.adults', 'party.children'),
      quotedParty: partyEvidence,
      period: periodScope ?? derived('provider-stay-total', 'price.total', 'stay.checkIn', 'stay.nights'),
    },
  });
  const issues = ['availability-unconfirmed'];
  if (quoteScope) issues.push(quoteScope.reason);
  if (availability === 'unavailable') issues.push('hotel-reports-unavailable');
  if (availability === 'on-request') issues.push('hotel-reports-on-request');
  if (stayScope) issues.push(stayScope.reason);
  return { message, result: ParseResultSchema.parse({
    revision, parserVersion: TEZ_MAPPING_VERSION, status: 'partial', candidates: [candidate], issues,
  }) };
}

const familyScopeId = z.string().regex(/^[a-f0-9]{64}$/);

function matchesRoute(location: TezLocation, route: TezRoute, tourId?: number) {
  return location.cityId === route.cityId && location.countryId === route.countryId && location.tourId === tourId;
}

export function mapTezResult(payload: unknown, context: TezMappingContext): TezMappedResult {
  const location = context.location;
  if (location && !matchesRoute(location, context, context.bounds?.tourId)) throw new Error('TEZ catalog route mismatch');
  if (!publicId.safeParse(context.cityId).success || !publicId.safeParse(context.countryId).success
    || Boolean(context.childAgesAt) !== familyScopeId.safeParse(context.familyScope).success
    || (context.familyScope !== undefined && !context.childAgesAt)
    || !currencyId.safeParse(context.currency).success || !instant.safeParse(context.observedAt).success
    || !z.strictObject({ adults: publicId, children: z.number().int().nonnegative() }).safeParse(context.party).success) {
    throw new Error('Invalid TEZ mapping context');
  }
  const parsed = resultEnvelope.safeParse(payload);
  if (!parsed.success) throw new Error('Invalid TEZ search response');
  const { data, info, departureCityId, arrivalCountryId } = parsed.data;
  if ((departureCityId !== undefined && departureCityId !== context.cityId)
    || (arrivalCountryId !== undefined && arrivalCountryId !== context.countryId)) {
    throw new Error('TEZ response route mismatch');
  }
  const flags = info?.filter((pair) => Array.isArray(pair) && pair[0] === 'Еще результаты')
    .map((pair) => (pair as unknown[])[1]) ?? [];
  const isTrue = (flag: unknown) => flag === true || flag === 'true';
  const moreResults = data.length > LIMIT || flags.some(isTrue) ? true
    : flags.length && flags.every((flag) => flag === false || flag === 'false') ? false : 'unknown';
  const unique = new Map<string, TezMappedResult['entries'][number]>();
  const issues = new Set<string>();
  if (data.length > LIMIT) issues.add('local-row-limit');
  for (const row of data.slice(0, LIMIT)) {
    const mapped = mapRow(row, context, { departureCityId, arrivalCountryId });
    if (typeof mapped === 'string') issues.add(mapped);
    else unique.set(mapped.message.revision.contentHash, mapped);
  }
  return { entries: [...unique.values()], moreResults, issues: [...issues], rows: data.length };
}

const referencesSchema = z.object({
  success: z.literal(true),
  cities: z.array(z.object({ cityId: publicId, name: label })).min(1),
  countries: z.array(z.object({ countryId: publicId, name: label, permitted: z.boolean().optional() })).min(1),
  currencies: z.array(z.object({ currencyId: publicId, code: z.string().max(12).optional() })),
  hotelClasses: z.array(z.object({ classId: publicId })),
  rAndBs: z.array(z.object({ rAndBId: publicId })),
});
const byCountrySchema = z.object({
  success: z.literal(true),
  tours: z.array(z.object({ name: label, tourId: z.array(publicId), fromCityId: z.array(publicId) })),
});

export function createTezSource(options: SourceHttpOptions & {
  enabled: true;
  admitRequest?: SourceRequestAdmission;
  familyAccommodations?: readonly TezFamilyAccommodation[];
  location?: TezLocation;
}) {
  if (options.enabled !== true) throw new Error('TEZ source requires opt-in');
  const { get, now } = sourceHttp(options);
  const accommodations = z.array(TezFamilyAccommodationSchema).parse(options.familyAccommodations ?? []);
  const admit = async (signal: AbortSignal) => {
    try {
      await options.admitRequest?.(signal);
    } catch {
      throw new Error('TEZ shared request admission denied');
    }
  };
  const request = (endpoint: 'getResult' | 'references' | 'byCountry' | 'getFlightDeparture',
    params: Record<string, string | number | boolean | undefined>) => {
    const url = new URL('/tariffsearch/' + endpoint, HOST);
    for (const [key, value] of Object.entries({ ...params, locale: 'ru', xml: false, formatResult: false })) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return get<unknown>(url, (response) => response.json(), admit, processBudget);
  };
  return {
    async search(input: TezQuery, family?: { consent: true; scope: string; adults: number; childBirthDates: readonly string[] },
      indicativeScope?: string, lookupAreas?: (hotels: number[]) => Promise<Map<number, string>>): Promise<TezMappedResult> {
      const parsed = TezQuerySchema.safeParse(input);
      if (!parsed.success) throw new Error('Invalid public TEZ query');
      if (indicativeScope && (family || parsed.data.familyParty || !familyScopeId.safeParse(indicativeScope).success)) {
        throw new Error('Invalid TEZ indicative composition');
      }
      const { familyParty, ...query } = parsed.data;
      const location = options.location;
      if ((query.tourId && !location?.region) || (location && !matchesRoute(location, query, query.tourId))) {
        throw new Error('Invalid TEZ route');
      }
      const dotted = (value: string) => value.split('-').reverse().join('.');
      const birthdays = family && [...family.childBirthDates];
      const childAgesAt = birthdays && ((at: string) => birthdays.map(dateOfBirth => ageIntervalAt({ kind: 'dob', dateOfBirth }, at)));
      const children = birthdays?.length ?? 0;
      if (family ? family.consent !== true || !familyScopeId.safeParse(family.scope).success || familyParty?.adults !== family.adults || familyParty.children !== children
        || !accommodations.some(scope =>
        scope.cityId === query.cityId && scope.countryId === query.countryId && scope.accommodationId === query.accommodationId
        && scope.adults === family.adults && scope.children === children)
        || !birthdays?.every(dob => date.safeParse(dob).success && dob <= now().toISOString().slice(0, 10))
        || childAgesAt?.(query.before).some(age => !age || age.max > 17)
        : familyParty !== undefined) {
        throw new Error('Unsupported or unauthorized TEZ composition');
      }
      const payload = await request('getResult', {
        ...query, after: dotted(query.after), before: dotted(query.before), tourType: 1,
        ...Object.fromEntries((birthdays ?? []).map((birth, i) => ['birthday' + (i + 1), dotted(birth)])),
      });
      const context: TezMappingContext = { ...query, location, bounds: query, observedAt: now().toISOString(), childAgesAt, familyScope: family?.scope,
        indicativeScope, queryScope: (family || indicativeScope) ? tezQueryScope(parsed.data) : undefined,
        party: { adults: family?.adults ?? query.accommodationId, children } };
      const mapped = mapTezResult(payload, context);
      if (!lookupAreas) return mapped;
      const hotels = new Set(mapped.entries.map(({ message }) => message.structuredFacts?.['hotel.id'])
        .filter((id): id is number => typeof id === 'number'));
      const hotelAreas = await lookupAreas([...hotels]);
      return hotelAreas.size ? mapTezResult(payload, { ...context, hotelAreas }) : mapped;
    },
    async references() {
      const parsed = referencesSchema.safeParse(await request('references', {}));
      if (!parsed.success) throw new Error('Invalid TEZ references response');
      const data = parsed.data;
      const currencies = data.currencies.flatMap(({ currencyId: key, code }) => {
        const checked = currencyId.safeParse(key);
        if (!checked.success) return [];
        const currency = currencyIds[checked.data];
        return code === undefined || currencyLabels[currency].includes(code) ? [{ id: key, currency }] : [];
      });
      return {
        cities: data.cities,
        countries: data.countries.filter(country => country.permitted !== false),
        cityIds: data.cities.map(({ cityId }) => cityId),
        countryIds: data.countries.map(({ countryId }) => countryId),
        currencies,
        hotelClassIds: data.hotelClasses.map(({ classId }) => classId),
        mealPlanIds: data.rAndBs.map(({ rAndBId }) => rAndBId),
      };
    },
    async byCountry(input: TezRoute) {
      const route = routeSchema.parse(input);
      const result = byCountrySchema.safeParse(await request('byCountry', route));
      if (!result.success) throw new Error('Invalid TEZ resort catalog');
      return result.data.tours.filter(tour => tour.fromCityId.includes(route.cityId))
        .flatMap(({ name, tourId }) => tourId.map(id => ({ name, tourId: id })));
    },
    async getFlightDeparture(input: TezRoute): Promise<string[]> {
      const validRoute = routeSchema.safeParse(input);
      if (!validRoute.success) throw new Error('Invalid TEZ calendar query');
      const payload = envelope.safeParse(await request('getFlightDeparture', validRoute.data));
      if (!payload.success) throw new Error('Invalid TEZ departure calendar');
      const days = new Set<string>();
      const yearRow = z.tuple([z.number().int().min(1900).max(9999)])
        .rest(z.array(z.number().int().min(1).max(31)).max(31));
      for (const row of payload.data.data) {
        const checked = yearRow.safeParse(row);
        if (!checked.success || checked.data.length > 13) throw new Error('Invalid TEZ calendar year');
        const [year, ...months] = checked.data;
        months.forEach((month, index) => month.forEach((day) => {
          const value = [year, String(index + 1).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
          if (!date.safeParse(value).success) throw new Error('Invalid TEZ calendar date');
          days.add(value);
        }));
      }
      return [...days].sort();
    },
  };
}
