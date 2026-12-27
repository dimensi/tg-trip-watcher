import { isDeepStrictEqual } from 'node:util';
import { areaWarning, confirmedMatch, sourceRevisionKey, type Money, type OfferMatch, type OfferVersion, type PriceQuote } from '../domain';
import { absoluteDifference, compareAmounts, totalComponents } from '../intelligence/itineraries/money';
import { placeName } from '../bot/ux/profile';
import type { OwnerOfferDetails, TravelStore } from '../storage';
import { sameListingHistory, type ListingHistoryStore, type ListingReader } from './listingHistory';
import type { ReportSection, ReportView } from './render';

export const families = {
  history: 'История цен', calendar: 'Календарь вылетов', airports: 'Аэропорты вылета',
  comparison: 'Пакет или самостоятельно', budget: 'Семейный бюджет', deals: 'Карточки предложений',
  daily: 'Сводка за день', weekly: 'Сводка за неделю',
} as const;
export type ReportFamily = keyof typeof families;
export type ReportFilter = 'all' | 'package' | 'flight' | 'hotel' | 'favorites';
export const filters: Record<ReportFilter, string> = {
  all: 'Все предложения', package: 'Только пакеты', flight: 'Только перелёты', hotel: 'Только жильё', favorites: 'Избранное',
};
const tripType = { package: 'Пакет', flight: 'Перелёт', hotel: 'Жильё' };
const day = 86_400_000;
const boundedMoney = (amount: Money) => amount.amount.length <= 64;
const pageSize = 60;
const displayed = 8;
const money = (amount: Money) => `${short(amount.amount, 36)} ${amount.currency}`;
const short = (value: string, length = 90) => Array.from(value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')).slice(0, length).join('');
const note = (text: string): ReportSection => ({ kind: 'note', text });
const date = (time: number) => new Date(time).toISOString().slice(0, 10);
const longDate = (value: string) => new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'}).format(new Date(value));
const axisDate = (value: string) => new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(value)).replace(/\.$/u,'');
const displayMoney = ({amount,currency}: Money) => new Intl.NumberFormat('ru-RU',{style:'currency',currency,minimumFractionDigits:0,maximumFractionDigits:2}).format(Number(amount));
const label = ({ terms }: OfferVersion) => short([tripType[terms.tripType], terms.destinationId ?? terms.destinationAirport,
  terms.departureDate ?? terms.checkInDate, terms.propertyId].filter(Boolean).join(' · '));
export interface ReportSelection {
  family: ReportFamily;
  days: 7 | 30 | 90;
  filter: ReportFilter;
  profileId?: string;
}
export const initialReport: ReportSelection = { family: 'daily', days: 30, filter: 'all' };
type Store = Pick<TravelStore, 'getMessage' | 'listProfiles' | 'pageOwnerOfferDetails'> & ListingHistoryStore;
type Entry = { details: OwnerOfferDetails; observed: number };
type Match = OwnerOfferDetails['matches'][number];
type Estimate = Exclude<Match['match']['estimate'], { status: 'unknown' }>;
type Priced = { entry: Entry; match: Match; estimate: Estimate };
type Row = Extract<ReportSection, { kind: 'rows' }>['rows'][number];

export function reportProfiles(store: Pick<Store, 'listProfiles'>, ownerId: string) {
  return store.listProfiles(ownerId).filter(({ data }) => data.kind === 'native' && data.preferences?.enabled !== false)
    .slice(0, 40).map(row => ({ id: row.profileId, name: short(row.data.kind === 'native'
      ? row.data.preferences?.name ?? row.profileId : row.profileId, 48), row }));
}

function basisName(basis: PriceQuote['basis']) {
  return {
    adult: 'за взрослого', person: 'с человека', child: 'за ребёнка', pair: 'за пару', room: 'за номер',
    group: 'за группу', unknown: 'единица неизвестна', 'specified-party': 'за состав',
  }[basis.kind];
}

export function quoteUnit(quote: Pick<PriceQuote, 'basis' | 'period'>) {
  return basisName(quote.basis) + (quote.period === 'night' ? ' / ночь' : '');
}

export function quoteValue(quote: PriceQuote) {
  const { original } = quote;
  if (original.kind === 'unknown') return 'Цена неизвестна';
  const amount = original.kind === 'exact' ? money(original.amount) : original.kind === 'from'
    ? `от ${money(original.minimum)}` : `${short(original.minimum.amount, 24)}–${money(original.maximum)}`;
  return `${amount} · ${quoteUnit(quote)}`;
}

export function budgetReviewOf(match: OfferMatch & {
  budgetReview?: { reason: 'unknown-price-basis' | 'multi-offer-post'; quote: PriceQuote; postUrl: string };
}) {
  return match.budgetReview;
}

function exactPrices(entries: Entry[], profileId?: string): Priced[] {
  if (!profileId) return [];
  return entries.flatMap(entry => {
    const match = entry.details.matches.find(({ match }) => match.profileId === profileId && confirmedMatch(match));
    const estimate = match?.match.estimate;
    return match && estimate && (estimate.status === 'confirmed' || estimate.status === 'calculated')
      && boundedMoney(estimate.total)
      && estimate.inputs.every(input => entry.details.offer.contributions.some(source => isDeepStrictEqual(input, source)))
      ? [{ entry, match, estimate }] : [];
  });
}

function familyPrice({ estimate }: Priced) {
  return `${money(estimate.total)} · ${estimate.status === 'confirmed' ? 'итог' : 'расчёт'}`;
}

function history(store: Store, ownerId: string, entries: Entry[], since: number, now: number, profileId?: string, read?: ListingReader): ReportSection[] {
  const charts: ReportSection[] = [];
  const seen = new Set<string>();
  for (const { details: { offer, matches } } of entries.slice(0, 16)) {
    if (seen.has(offer.logicalOfferId) || !matches.some(({ match }) => confirmedMatch(match))) continue;
    seen.add(offer.logicalOfferId);
    const points = sameListingHistory(store, ownerId, offer, since, now, profileId, read);
    if (points.length < 2) continue;
    const last = points[points.length - 1];
    charts.push({ kind: 'chart', chart: 'line', title: label(offer), unit: last.currency,
      labels: points.map(({ observedAt }) => observedAt.slice(0, 10)),
      series: [{ name: quoteValue(last.quote), values: points.map(({ value }) => value) }] });
    if (charts.length === 3) break;
  }
  return charts.length ? [note('Изменения цены в одном объявлении при прежних условиях.'), ...charts]
    : [note('Нет двух подтверждённых ценовых наблюдений в одном объявлении при прежних условиях.')];
}

const eligible = ({ details }: Entry) => details.matches.some(({ match }) => confirmedMatch(match));

function sourcePrice({ details: { offer } }: Entry) {
  const quote = offer.terms.quote;
  return quote?.certainty === 'observed' && offer.quoteEvidence?.original.state === 'observed' ? quote : undefined;
}

function telegramLink({ details }: Entry) {
  return details.links.find(value => /^https:\/\/t\.me\/c\/[1-9]\d*\/[1-9]\d*$/.test(value));
}

function card(entry: Entry, profileId?: string): Row {
  const { details: { offer, matches }, observed } = entry;
  const match = (profileId ? matches.find(({ match }) => match.profileId === profileId)
    : matches.find(({ match }) => confirmedMatch(match)) ?? matches[0])?.match;
  const potential = !eligible(entry);
  const indicative = potential ? match?.indicative ?? matches.find(({ match }) => match.indicative)?.match.indicative : undefined;
  const review = potential && match ? budgetReviewOf(match) : undefined;
  const quote = review?.quote ?? indicative?.quote ?? sourcePrice(entry);
  const estimate = profileId ? match?.estimate : undefined;
  const familyTotal = estimate && estimate.status !== 'unknown'
    && estimate.inputs.every(input => offer.contributions.some(source => isDeepStrictEqual(input, source)))
    ? estimate.status === 'lower-bound' ? `От ${money(estimate.total)} на состав`
      : `${money(estimate.total)} · ${estimate.status === 'confirmed' ? 'семейный итог' : 'семейный расчёт'}`
    : undefined;
  const link = review?.postUrl ?? indicative?.postUrl ?? telegramLink(entry);
  const warning = match && areaWarning(match);
  const status = potential && match?.status !== 'eligible' ? 'Ориентир · сумма на состав не подтверждена' : undefined;
  const explicitChild = indicative?.sourceChildPriceUnresolved ? 'Источник: цену для ребёнка уточняйте' : undefined;
  return { label: potential ? `Ориентир · ${label(offer)}` : label(offer), value: quote ? quoteValue(quote) : familyTotal ?? 'Исходная цена неизвестна',
    detail: [warning, familyTotal && quote && familyTotal, status, explicitChild, link, `Наблюдение ${date(observed)}`].filter(Boolean).join(' · ') };
}

function observed(offer: OfferVersion, fields: (keyof OfferVersion['evidence'])[]) {
  return fields.every(field => offer.evidence[field]?.state === 'observed');
}

function cohortKey(item: Priced) {
  const { offer } = item.entry.details;
  const { terms } = offer;
  const { departureDate, returnDate, checkInDate, checkOutDate, quote, ...material } = terms;
  const route = ['originAirport', 'destinationAirport', 'departureDate', 'returnDate', 'checkedBags', 'flightStops'] as const;
  const stay = ['nights', 'propertyId', 'roomId', 'occupancyId', 'mealPlanId', 'boardAndExtrasId',
    'transferIncluded', 'checkInDate', 'checkOutDate'] as const;
  if (!departureDate || !returnDate || !quote || quote.flightDirection !== 'round-trip'
    || quote.feeCoverage !== 'complete' || quote.eligibility.kind === 'unknown'
    || offer.quoteEvidence?.eligibility?.state !== 'observed'
    || !observed(offer, [...route]) || route.some(field => terms[field] === undefined)
    || (terms.tripType === 'package' && (!observed(offer, [...stay]) || stay.some(field => terms[field] === undefined)))) return;
  const { original, ...quoteTerms } = quote;
  if (original.kind !== 'exact') return;
  const offsets = [returnDate, checkInDate, checkOutDate].map(value => value && (Date.parse(value) - Date.parse(departureDate)) / day);
  return [material, offsets, quoteTerms, item.estimate.total.currency];
}

function routeLabel({ terms }: OfferVersion) {
  return short([tripType[terms.tripType], [terms.originAirport ?? terms.originId,
    terms.destinationAirport ?? terms.destinationId].filter(Boolean).join(' — '), terms.propertyId].filter(Boolean).join(' · '));
}

function cohortTitle({ terms }: OfferVersion) {
  return [terms.originId ?? terms.originAirport, terms.destinationId ?? terms.destinationAirport]
    .map(value => value && placeName(value)).filter(Boolean).join(' → ');
}

function calendar(entries: Entry[], priced: Priced[], today: string, profileId?: string) {
  let highlight: ReportView['highlight'];
  const cohorts: { key: NonNullable<ReturnType<typeof cohortKey>>; days: Map<string, Priced>; entries: Set<Entry> }[] = [];
  for (const item of priced) {
    const departure = item.entry.details.offer.terms.departureDate;
    const key = cohortKey(item);
    if (!key || !departure || departure < today) continue;
    let cohort = cohorts.find(candidate => isDeepStrictEqual(candidate.key, key));
    if (!cohort) {
      cohort = { key, days: new Map(), entries: new Set() };
      cohorts.push(cohort);
    }
    const prior = cohort.days.get(departure);
    if (!prior || compareAmounts(item.estimate.total, prior.estimate.total) < 0n) cohort.days.set(departure, item);
    cohort.entries.add(item.entry);
  }
  const shown = cohorts.sort((a, b) => b.days.size - a.days.size).slice(0, 2);
  const grouped = new Set(shown.flatMap(cohort => [...cohort.entries]));
  const sections: ReportSection[] = shown.flatMap(({ days }) => {
    const minima = new Map<string, Priced>();
    for (const [departure, item] of days) {
      const ts = Date.parse(departure);
      const monday = date(ts - ((new Date(ts).getUTCDay() + 6) % 7) * day);
      const prior = minima.get(monday);
      if (!prior || compareAmounts(item.estimate.total,prior.estimate.total) < 0n) minima.set(monday,item);
    }
    const weeks = [...minima].sort(([a],[b]) => a.localeCompare(b));
    const first = weeks[0][1];
    const best = weeks.reduce((min, week) => compareAmounts(week[1].estimate.total,min[1].estimate.total) < 0n ? week : min);
    const amount = first.estimate.total;
    const bestPrice = best[1].estimate.total;
    if (!highlight) highlight = {week:longDate(best[0]),amount:displayMoney(bestPrice),unit:'На весь состав',
      firstWeek:longDate(weeks[0][0]),
      difference:weeks.length > 1 && compareAmounts(bestPrice,amount) < 0n ? displayMoney(absoluteDifference(bestPrice,amount)) : undefined};
    const chartWeeks = weeks.length > 12 && !weeks.slice(0,12).includes(best) ? [...weeks.slice(0,11),best] : weeks.slice(0,12);
    return [{
      kind:'chart', chart:'bar', title:'Минимумы по неделям · ' + cohortTitle(first.entry.details.offer),
      unit:amount.currency === 'RUB' ? '₽' : amount.currency, labels:chartWeeks.map(([monday])=>axisDate(monday)),
      series:[{name:'Полная цена на состав',values:chartWeeks.map(([,item])=>Number(item.estimate.total.amount))}],
    },{
      kind:'calendar',title:'Минимумы на весь состав',
      days:chartWeeks.map(([label,item]) => ({label:longDate(label),value:displayMoney(item.estimate.total),
        detail:'Вылет ' + longDate(item.entry.details.offer.terms.departureDate!)})),
    }];
  });
  const individual = entries.filter(entry => !grouped.has(entry) && (entry.details.offer.terms.departureDate ?? '') >= today)
    .sort((a, b) => a.details.offer.terms.departureDate!.localeCompare(b.details.offer.terms.departureDate!));
  for (const [title,group] of [
    ['Отдельные вылеты · условия различаются',individual.filter(eligible)],
    ['Требуют уточнения · цены-ориентиры',individual.filter(entry=>!eligible(entry))],
  ] as const) if (group.length) sections.push({ kind: 'calendar', title,
    days: group.slice(0, displayed).map(entry => {
      const row = card(entry, profileId);
      return { label: longDate(entry.details.offer.terms.departureDate!), value: row.value, detail: [row.detail, cohortTitle(entry.details.offer)].filter(Boolean).join(' · ') };
    }),
  });
  return {sections,highlight};
}

function airports(entries: Entry[], profileId?: string): ReportSection[] {
  const airports = new Map<string, Entry[]>();
  for (const entry of entries) {
    const airport = entry.details.offer.terms.originAirport;
    if (!airport) continue;
    const group = airports.get(airport) ?? [];
    group.push(entry);
    airports.set(airport, group);
  }
  return airports.size ? [{ kind: 'rows', title: 'Наблюдаемые варианты по аэропортам',
    rows: [...airports].slice(0, displayed).map(([code, group]) => {
      const entry = group.find(eligible) ?? group[0];
      const row = card(entry, profileId);
      return { label: `${code} · ${group.length} вар.`, value: row.value, detail: [row.detail, routeLabel(entry.details.offer)].filter(Boolean).join(' · ') };
    }),
  }, note('Цены относятся к указанным вариантам. Маршруты, даты и условия могут различаться.')] : [];
}

function exactConditions(offer: OfferVersion) {
  const quote = offer.terms.quote;
  return quote?.eligibility.kind === 'unrestricted' && offer.quoteEvidence?.eligibility?.state === 'observed';
}

function comparison(entries: Entry[], priced: Priced[], now: number, profileId?: string): ReportSection[] {
  const packages = priced.filter(({ entry }) => entry.details.offer.terms.tripType === 'package');
  const flights = priced.filter(({ entry }) => entry.details.offer.terms.tripType === 'flight');
  const hotels = priced.filter(({ entry }) => entry.details.offer.terms.tripType === 'hotel');
  const rows: Row[] = [];
  const route: (keyof OfferVersion['evidence'])[] = ['originAirport', 'destinationAirport', 'departureDate', 'returnDate', 'checkedBags', 'flightStops'];
  const stay: (keyof OfferVersion['evidence'])[] = ['propertyId', 'roomId', 'occupancyId', 'mealPlanId', 'checkInDate', 'checkOutDate'];
  for (const pkg of packages) {
    const { offer } = pkg.entry.details;
    const t = offer.terms;
    if (!exactConditions(offer) || !observed(offer, [...route, ...stay]) || !t.originAirport || !t.destinationAirport || !t.departureDate || !t.returnDate || !t.propertyId || !t.roomId || !t.occupancyId || t.flightStops === undefined ||
      !t.checkInDate || !t.checkOutDate || !t.mealPlanId || t.quote?.flightDirection !== 'round-trip' || t.checkedBags === undefined) continue;
    const flight = flights.find(({ entry, estimate }) => {
      const f = entry.details.offer.terms;
      return exactConditions(entry.details.offer) && observed(entry.details.offer, route) && f.originAirport === t.originAirport && f.destinationAirport === t.destinationAirport
        && f.departureDate === t.departureDate && f.returnDate === t.returnDate && f.quote?.flightDirection === 'round-trip'
        && f.checkedBags === t.checkedBags && f.flightStops === t.flightStops && estimate.total.currency === pkg.estimate.total.currency;
    });
    const hotel = hotels.find(({ entry, estimate }) => {
      const h = entry.details.offer.terms;
      return exactConditions(entry.details.offer) && observed(entry.details.offer, stay) && h.propertyId === t.propertyId
        && h.roomId === t.roomId && h.occupancyId === t.occupancyId && h.mealPlanId === t.mealPlanId
        && h.checkInDate === t.checkInDate && h.checkOutDate === t.checkOutDate && estimate.total.currency === pkg.estimate.total.currency;
    });
    if (!flight || !hotel) continue;
    const parts = [{ id: 'flight', amount: flight.estimate.total }, { id: 'hotel', amount: hotel.estimate.total }];
    const subtotal = totalComponents(parts, new Date(now).toISOString()).total;
    for (const [name, item] of [['Пакет', pkg], ['Перелёт', flight], ['Жильё', hotel]] as const) {
      const quote = sourcePrice(item.entry);
      rows.push({ label: name, value: familyPrice(item),
        detail: [quote && quoteValue(quote), telegramLink(item.entry)].filter(Boolean).join(' · ') });
    }
    if (subtotal) rows.push({ label: 'Перелёт + жильё', value: money(subtotal) });
    return [{ kind: 'rows', title: `Совпали условия · ${routeLabel(offer)}`, rows },
      note('Сумма двух частей включает перелёт и жильё. Наличие, трансфер и другие расходы требуют проверки.')];
  }
  const sections: ReportSection[] = [];
  for (const kind of ['package', 'flight', 'hotel'] as const) {
    const options = entries.filter(entry => entry.details.offer.terms.tripType === kind && sourcePrice(entry)).slice(0, 2);
    if (options.length) sections.push({ kind: 'rows', title: `${tripType[kind]} · отдельные наблюдения`,
      rows: options.map(entry => card(entry, profileId)) });
  }
  sections.push(note('Для сопоставления нужны цены на один состав, подтверждённые даты, маршрут туда и обратно, багаж, номер и питание. Совместное наличие нужно уточнить.'));
  return sections;
}

function budget(entries: Entry[], priced: Priced[], profile: ReturnType<typeof reportProfiles>[number] | undefined): ReportSection[] {
  if (profile?.row.data.kind !== 'native') return [note('Выберите профиль путешественников с составом и бюджетом.')];
  const { hard, preferred } = profile.row.data.profile;
  const budgets = [hard.totalBudget && { label: 'Максимум профиля', value: money(hard.totalBudget) },
    preferred.totalBudget && { label: 'Предпочтительный бюджет', value: money(preferred.totalBudget) }]
    .filter((row): row is Row => Boolean(row));
  const best = priced[0];
  const sections: ReportSection[] = budgets.length ? [{ kind: 'rows', title: 'Бюджеты профиля', rows: budgets }]
    : [note('В профиле не задан общий бюджет.')];
  if (best) {
    const { estimate } = best;
    const rows = estimate.components.slice(0, displayed).map(part => {
      const quote = estimate.inputs[part.quoteIndex]?.candidate.terms.quote;
      const supplement = quote?.supplements.find(fee => fee.id === part.supplementId);
      const component = supplement?.amount ?? (part.supplementId ? undefined : quote?.original);
      const value = component?.kind === 'exact' ? `${money(component.amount)} × ${part.quantity}` : 'В расчёте общей суммы';
      const basis = supplement ?? (!part.supplementId ? quote : undefined);
      return { label: short(basis ? quoteUnit(basis) : 'Доплата'),
        value, detail: part.fx && short(`Курс ${part.fx.source} · ${part.fx.effectiveDate} · ${part.fx.rate} за ${part.fx.nominal} ${part.fx.baseCurrency}`, 150) };
    });
    sections.push({ kind: 'rows', title: label(best.entry.details.offer), rows: [
      { label: 'Общая сумма предложения', value: familyPrice(best) }, ...rows,
    ] });
    const ceiling = hard.totalBudget;
    if (ceiling?.currency === estimate.total.currency && boundedMoney(ceiling))
      sections.push(note(compareAmounts(estimate.total, ceiling) <= 0n
      ? 'Сумма предложения укладывается в максимум профиля.' : 'Сумма предложения превышает максимум профиля.'));
  }
  if (!best) {
    const quoted = entries.find(entry => sourcePrice(entry));
    if (quoted) sections.push({ kind: 'rows', title: 'Исходная цена', rows: [card(quoted, profile.id)] });
  }
  sections.push(note(best ? 'Показаны компоненты сохранённой оценки. Другие расходы требуют уточнения.'
    : 'Нет полной подтверждённой или рассчитанной суммы на этот состав путешественников.'));
  return sections;
}

export function projectReport(store: Store, ownerId: string, selection: ReportSelection, now: number, read?: ListingReader): ReportView {
  const { family, filter, profileId } = selection;
  const period = family === 'daily' ? 1 : family === 'weekly' ? 7 : selection.days;
  const since = now - day * period;
  const profile = reportProfiles(store, ownerId).find(({ id }) => id === profileId);
  const party = profile?.row.data.kind === 'native' && profile.row.data.profile.travelers;
  const adults = party && party.filter(({ role }) => role === 'adult').length;
  const subtitle = [`Наблюдения за ${period} сут.`, filters[filter],
    profile ? `${profile.name} · ${adults} взр., ${party ? party.length - Number(adults) : 0} дет.`
      : profileId ? 'Профиль недоступен' : 'Все профили'].join(' · ');
  const builtAt = new Date(now).toISOString().slice(0, 16).replace('T', ' ');
  const view = (sections: ReportSection[], newest?: number): ReportView => ({ title: families[family], subtitle,
    freshness: `Срез ${builtAt} UTC · ${newest === undefined ? 'нет наблюдений в выборке'
      : `последняя ревизия источника ${new Date(newest).toISOString().slice(0, 16).replace('T', ' ')} UTC`}`, sections });
  if (profileId && !profile) return view([note('Профиль изменился, отключён или удалён. Выберите доступный профиль.')]);

  const today = date(now);
  const page = store.pageOwnerOfferDetails(ownerId, {
    limit: pageSize, profileId, order: family === 'deals' ? 'best' : 'recent', favoritesOnly: filter === 'favorites',
    tripType: filter !== 'all' && filter !== 'favorites' ? filter : undefined,
    observations: {since,until:now,fromDeparture:today},
  });
  const entries = page.offers.flatMap(details => {
    const { terms, contributions } = details.offer;
    if (filter !== 'all' && filter !== 'favorites' && terms.tripType !== filter) return [];
    const start = terms.tripType === 'hotel' ? terms.checkInDate : terms.departureDate;
    if (start && start < today) return [];
    const observed = Math.max(...contributions.slice(0, 12).map(({ ref }) =>
      Date.parse(store.getMessage(sourceRevisionKey(ref.revision))?.observedAt ?? '') || -Infinity));
    return observed >= since && observed <= now ? [{ details, observed }] : [];
  });
  const priced = exactPrices(entries, profileId);
  let sections: ReportSection[];
  let highlight: ReportView['highlight'];
  switch (family) {
    case 'history': sections = history(store, ownerId, entries, since, now, profileId, read); break;
    case 'calendar': ({ sections, highlight } = calendar(entries, priced, today, profileId)); break;
    case 'airports': sections = airports(entries, profileId); break;
    case 'budget': sections = budget(entries, priced, profile); break;
    case 'comparison': sections = comparison(entries, priced, now, profileId); break;
    case 'deals': {
      const groups = [
        ['Доступные профилю наблюдения',entries.filter(eligible)],
        ['Требуют уточнения · цены-ориентиры',entries.filter(entry=>!eligible(entry))],
      ] as const;
      sections = groups.flatMap(([title,group]) => group.length ? [{ kind: 'rows', title,
        rows: group.slice(0, displayed).map(entry => card(entry, profileId)) }] : []);
      break;
    }
    case 'daily':
    case 'weekly': sections = [{ kind: 'rows', title: 'Совпадения и ориентиры', rows: [
      ...(['package', 'flight', 'hotel'] as const).map(kind => ({ label: tripType[kind],
        value: String(entries.filter(entry => eligible(entry) && entry.details.offer.terms.tripType === kind).length) })),
      { label: 'Ориентиры', value: String(entries.filter(entry => !eligible(entry)).length) },
      ...entries.slice(0, 4).map(entry => card(entry, profileId)),
    ] }]; break;
  }
  if (!sections.length) sections.push(note(profileId ? 'Нет подходящих наблюдений с полной оценкой на состав и нужными параметрами.'
    : 'Выберите профиль путешественников для сравнения семейных цен.'));
  if (!entries.length) sections.push(note('В выбранном периоде нет действующих предложений для этого профиля и фильтра.'));
  if (page.nextCursor) sections.push(note(`Срез ограничен первыми ${pageSize} предложениями. Итоги относятся к этой выборке.`));
  sections.push(note('Цены наблюдались у источников. Наличие и условия покупки нужно уточнить.'));
  return { ...view(sections, entries.length ? Math.max(...entries.map(({ observed }) => observed)) : undefined), highlight };
}

export function reportText(view: ReportView, limit = 3950, compact = false): string {
  const parts = compact ? [view.title, 'Наличие и условия покупки нужно уточнить.'] : [view.title, view.subtitle, view.freshness];
  const notes: string[] = [];
  if (view.highlight) parts.push(`Самая выгодная неделя · ${view.highlight.week}\n${view.highlight.amount} · ${view.highlight.unit}`
    + (view.highlight.difference ? `\nНа ${view.highlight.difference} дешевле недели с ${view.highlight.firstWeek}` : ''));
  for (const section of view.sections) {
    if (section.kind === 'note') (compact ? notes : parts).push(section.text);
    else if (section.kind === 'chart') parts.push(section.title, ...section.series.map(series =>
      `${series.name}\n${section.labels.map((label, i) => {
        const value = series.values[i];
        return `${label} · ${value == null ? '—' : `${value.toLocaleString('ru-RU',{maximumFractionDigits:8})} ${section.unit}`}`;
      }).join('\n')}`));
    else parts.push(section.title, ...(section.kind === 'rows' ? section.rows : section.days).map(row =>
      [compact ? short(row.label, 32) : row.label, row.value, compact && row.detail ? short(row.detail, 80) : row.detail].filter(Boolean).join(' · ')));
  }
  return [...parts, ...notes].join('\n\n').slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}
