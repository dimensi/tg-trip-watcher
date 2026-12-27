import { randomUUID } from 'node:crypto';
import { date } from '../../domain/common';
import { SearchProfileSchema, type SearchProfile } from '../../domain/profile';
import { resolveStage1Date, stage1NextDay } from '../../parser/stage1Dates';
import { normalizeStage1Geo, stage1GeoAliases, stage1ForeignDestinations } from '../../parser/stage1Vocabulary';
import type { ProfileSettings, SavedProfile } from './ports';

type Criteria = SearchProfile['hard'];
type Traveler = SearchProfile['travelers'][number];
type Age = Traveler['age'];
type Rooms = SearchProfile['rooms'];

const split = (value: string) => value.split(/\s*[,;]\s*/);
const integer = (value: string) => /^\d{1,3}$/.test(value) ? Number(value) : NaN;

/** A rejection whose message is written for the owner. */
export class FieldError extends Error {}

export const geoAliases: Readonly<Record<string, string>> = {
  'таиланд': 'TH', 'тайланд': 'TH', 'турция': 'TR', 'турцию': 'TR', 'египет': 'EG',
  'оаэ': 'AE', 'эмираты': 'AE', 'вьетнам': 'VN', 'китай': 'CN', 'мальдивы': 'MV',
  'грузия': 'GE', 'армения': 'AM', 'пхукет': 'HKT', 'бангкок': 'BKK', 'анталья': 'AYT',
  'стамбул': 'IST', 'дубай': 'DXB', 'москва': 'MOW', 'москвы': 'MOW', 'москву': 'MOW',
  'фуджейра': 'FUJ', 'фуджейру': 'FUJ', 'фуджера': 'FUJ', 'фуджеру': 'FUJ',
  'питер': 'LED', 'питера': 'LED', 'петербург': 'LED', 'петербурга': 'LED',
  'санкт-петербург': 'LED', 'санкт-петербурга': 'LED', 'спб': 'LED',
  'казань': 'KZN', 'казани': 'KZN', 'екатеринбург': 'SVX', 'екатеринбурга': 'SVX',
  'сочи': 'AER', 'самара': 'KUF', 'самары': 'KUF', 'новосибирск': 'OVB',
  'новосибирска': 'OVB', 'владивосток': 'VVO', 'владивостока': 'VVO',
};

const placeNames: Readonly<Record<string, string>> = {
  TH: 'Таиланд', TR: 'Турция', EG: 'Египет', AE: 'ОАЭ', VN: 'Вьетнам', RU: 'Россия', CN: 'Китай',
  LK: 'Шри-Ланка', TZ: 'Танзания', MV: 'Мальдивы', GE: 'Грузия', AM: 'Армения',
  MOW: 'Москва', LED: 'Санкт-Петербург', KZN: 'Казань', SVX: 'Екатеринбург', KUF: 'Самара',
  OVB: 'Новосибирск', IKT: 'Иркутск', MRV: 'Минеральные Воды', GOJ: 'Нижний Новгород', AER: 'Сочи',
  VVO: 'Владивосток', HKT: 'Пхукет', PYX: 'Паттайя', BKK: 'Бангкок', KBV: 'Краби', USM: 'Самуи',
  AYT: 'Анталья', IST: 'Стамбул', DXB: 'Дубай', AUH: 'Абу-Даби', FUJ: 'Фуджейра', CAI: 'Каир', SSH: 'Шарм-эль-Шейх',
  HRG: 'Хургада', TBS: 'Тбилиси', EVN: 'Ереван', BJS: 'Пекин', SHA: 'Шанхай', SYX: 'Санья',
  ZNZ: 'Занзибар', LON: 'Лондон', PAR: 'Париж',
};

export const placeName = (id: string): string => placeNames[id] ?? id;
export const defaultOrigin = 'LED';

export function places(value: string): string[] {
  return [...new Set(split(value).map((place) => {
    const geo = normalizeStage1Geo(place, 'route');
    if (!geo) throw new FieldError('Не удалось узнать место «' + place.trim().slice(0, 40)
      + '». Напишите страну или город: например, Таиланд, Турция, Пхукет или Москва.');
    return geo.id;
  }))];
}

const originZones: Readonly<Record<string, string>> = {
  MOW: 'Europe/Moscow', LED: 'Europe/Moscow', KZN: 'Europe/Moscow', AER: 'Europe/Moscow',
  MRV: 'Europe/Moscow', GOJ: 'Europe/Moscow', KUF: 'Europe/Samara', SVX: 'Asia/Yekaterinburg',
  OVB: 'Asia/Novosibirsk', IKT: 'Asia/Irkutsk', VVO: 'Asia/Vladivostok',
};

export function originTimeZone(ids?: readonly string[]): string {
  const zones = new Set(ids?.map(id => originZones[id]).filter(Boolean));
  return zones.size === 1 ? [...zones][0] : 'Europe/Moscow';
}

export function searchPlaces() {
  return [...new Set([...Object.keys(placeNames), ...stage1ForeignDestinations, ...Object.values(geoAliases)])]
    .map(id => ({ id, name: placeName(id), aliases: stage1GeoAliases([id]).filter(alias => normalizeStage1Geo(alias, 'route')?.id === id),
      zone: originZones[id] }));
}

export const anyOrigin = (text: string) =>
  /(?:^|[^\p{L}])(?:из\s+любого\s+города|из\s+любых\s+городов|любой\s+город\s+вылета|откуда\s+(?:не\s*важно|угодно)|город\s+вылета\s+не\s*важен)(?!\p{L})/iu.test(text);

const cityAliases = Object.fromEntries(Object.keys(originZones).flatMap(id => [
  ...stage1GeoAliases([id]).map(name => [name, id]),
  ...Object.entries(geoAliases).filter(([, code]) => code === id),
  [id.toLowerCase(), id],
]));
const cityAlias = '(?:' + Object.keys(cityAliases).sort((a, b) => b.length - a.length).join('|') + ')';
const originPhrase = new RegExp('(?<!\\p{L})(?:из|откуда|город(?:а)? вылета|вылет)\\s*:?\\s*(' + cityAlias
  + '(?:(?:\\s*[,/]\\s*|\\s+(?:и|или|либо)\\s+)(?:из\\s+)?' + cityAlias + ')*)(?!\\p{L})', 'gu');
const originCity = new RegExp(cityAlias, 'gu');

export function describedOrigins(text: string): string[] {
  return [...new Set(text.toLowerCase().replaceAll('ё', 'е').split(/[.!?;\n]/u).flatMap(clause =>
    /(?<!\p{L})(?:не|кроме|исключ\p{L}*|без)(?!\p{L})/iu.test(clause) ? []
      : [...clause.matchAll(originPhrase)].flatMap(match => [...match[1].matchAll(originCity)].map(([name]) => cityAliases[name]))))];
}

export function withOrigins(profile: SearchProfile, originIds?: string[], clearAirports = false): SearchProfile {
  const old = profile.hard.originIds ?? [];
  if (!(clearAirports && profile.hard.originAirports) && old.length === (originIds?.length ?? 0)
      && old.every(id => originIds?.includes(id))) return profile;
  return { ...profile, hard: { ...profile.hard, originIds, originAirports: clearAirports ? undefined : profile.hard.originAirports },
    notifications: { ...profile.notifications, timeZone: originTimeZone(originIds) } };
}
function range(value: string): [string | undefined, string | undefined] {
  const parts = value.split('..');
  if (parts.length > 2) throw new Error('Invalid range');
  return [parts[0] || undefined, (parts.length === 1 ? parts[0] : parts[1]) || undefined];
}

const today = (timeZone = 'UTC') =>
  new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
export const monthStarts = ['январ', 'феврал', 'март', 'апрел', 'ма[йяе]', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
const unreadableDates = 'Не удалось понять даты. Напишите день или период: «15 марта 2027», «с 10 по 22 марта 2027» или «апрель 2027».';
const passedDates = 'Эта дата уже прошла. Укажите будущую дату: например, «15 марта 2027».';
const lowerBound = /^(?:с|от|после|не раньше)\s+/u;
const upperBound = /^(?:до|не позже)\s+/u;

/** One departure day or an inclusive window in everyday notation. */
export function dates(value: string, reference = today()): Criteria['departureDates'] {
  const calendarDay = (value: string) => resolveStage1Date(value, reference)?.value;
  const text = value.trim().toLowerCase().replaceAll('ё', 'е')
    .replace(/\s+[—–]\s*|\s*[-]\s+/g, '..').replace(/[—–]/g, '..')
    .replace(/\s+(?:по|до)\s+/g, '..').replace(/\s+/g, ' ').replace(/\s*\.\.\s*/g, '..');
  const whole = /^(\d{4})$/.exec(text) ?? /^([а-я]+)\s(\d{4})$/.exec(text);
  if (whole) {
    const month = whole[2] === undefined ? 1 : monthStarts.findIndex((start) => new RegExp('^' + start).test(whole[1])) + 1;
    const year = Number(whole[2] ?? whole[1]);
    if (!month) throw new FieldError(unreadableDates);
    if (year < Number(reference.slice(0, 4))) throw new FieldError(passedDates);
    return {
      from: new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10),
      to: new Date(Date.UTC(year, whole[2] === undefined ? 12 : month, 0)).toISOString().slice(0, 10),
    };
  }
  const parts = text.split('..');
  if (parts.length > 2) throw new FieldError(unreadableDates);
  const left = parts[0].trim();
  const right = parts[1]?.trim() ?? '';
  const startDay = (raw: string) => {
    const day = calendarDay(raw);
    return day && left.startsWith('после ') ? stage1NextDay(day) : day;
  };
  if (parts.length === 1) {
    if (upperBound.test(left)) {
      const to = calendarDay(left.replace(upperBound, ''));
      if (!to) throw new FieldError(unreadableDates);
      return { to };
    }
    const from = startDay(left.replace(lowerBound, ''));
    if (!from) throw new FieldError(unreadableDates);
    if (from < reference && !lowerBound.test(left)) throw new FieldError(passedDates);
    return lowerBound.test(left) ? { from } : { from, to: from };
  }
  // A bare day can share the other endpoint's month and year in either direction.
  const shareMonth = (value: string, other: string) => /^\d{1,2}$/u.test(value) && /^\d{1,2} [а-я]/u.test(other)
    ? value + other.replace(/^\d{1,2}/u, '') : value;
  const start = left.replace(lowerBound, '');
  const end = right.replace(upperBound, '');
  const fromText = shareMonth(start, end);
  const toText = shareMonth(end, start);
  const from = fromText ? startDay(fromText) : undefined;
  const to = toText ? calendarDay(toText) : undefined;
  if (!from && !to || fromText && !from || toText && !to) throw new FieldError(unreadableDates);
  if (from && to && from > to) throw new FieldError('Начало периода позже конца. Напишите: «с 10 по 22 марта 2027».');
  if (to && to < reference) throw new FieldError(passedDates);

  return { from, to };
}

export function departureDay(value: string, existing?: string): string {
  const day = resolveStage1Date(value.trim(), today(), existing ? existing.slice(0, 4) + '-01-01' : undefined)?.value;
  if (!day) throw new FieldError('Укажите один день вылета, например «20 февраля».');
  return day;
}

const numberWords: Readonly<Record<string, number>> = {
  одну: 1, один: 1, одна: 1, две: 2, два: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10,
};
const unreadableNights = 'Не удалось понять количество ночей. Напишите число или период: «7», «10–14» или «две недели».';

function nights(value: string): Criteria['nights'] {
  const week = /недел/u.test(value);
  const digits = value.toLowerCase().replace(/[—–]/g, '..').replace(/\s*-\s*/g, '..').replace(/\s+(?:до|и)\s+/g, '..')
    .replace(/недел\p{L}*|ноч\p{L}*|сут[а-я]*|от(?=\s|$)/gu, ' ').replace(/\s+/g, ' ').replace(/\s*\.\.\s*/g, '..').trim()
    .replace(/[а-я]+/gu, (word) => String(numberWords[word] ?? Number.NaN)) || (week ? '1' : '');
  const [min, max] = range(digits);
  const scale = week ? 7 : 1;
  const bound = (token: string | undefined) => token === undefined ? undefined : Number(token) * scale;
  const first = bound(min);
  const last = bound(max);
  if ([first, last].some((n) => n !== undefined && !(n >= 1 && n <= 90))) throw new FieldError(unreadableNights);

  return { min: first, max: last };
}

const currencyNames: Readonly<Record<string, string>> = {
  '₽': 'RUB', 'руб': 'RUB', 'руб.': 'RUB', 'рубля': 'RUB', 'рублей': 'RUB', 'р': 'RUB',
  '$': 'USD', 'доллар': 'USD', 'доллара': 'USD', 'долларов': 'USD', 'usd': 'USD',
  '€': 'EUR', 'евро': 'EUR', 'eur': 'EUR',
};
function money(value: string): Criteria['totalBudget'] {
  const [amount, currency = 'RUB', ...extra] = value.replace(/(?<=\d)\s+(?=\d)/g, '').split(/\s+/);
  if (extra.length) throw new Error('Invalid money');
  return { amount: amount.replace(',', '.'), currency: currencyNames[currency.toLowerCase()] ?? currency.toUpperCase() };
}

function yesNo(value: string): boolean {
  if (value === 'да') return true;
  if (value === 'нет') return false;
  throw new Error('Expected yes or no');
}

const tripTypeNames = { 'пакет': 'package', 'перелёт': 'flight', 'перелет': 'flight', 'отель': 'hotel' } as const;
function tripTypes(value: string): Criteria['tripTypes'] {
  return split(value.toLowerCase().replaceAll('ё', 'е')).map((type) => {
    if (!Object.hasOwn(tripTypeNames, type)) throw new Error('Unknown trip type');
    return tripTypeNames[type as keyof typeof tripTypeNames];
  });
}

export const plural = (count: number, forms: readonly [string, string, string]) =>
  count % 10 === 1 && count % 100 !== 11 ? forms[0] : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100)
    ? forms[1] : forms[2];
const years = (count: number) => count === 0 ? 'до года' : count + ' ' + plural(count, ['год', 'года', 'лет']);
const dayMonth = (iso: string) => iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4);
export const dateWindow = ({ from, to }: NonNullable<Criteria['departureDates']>) => from && to
  ? from === to ? dayMonth(from) : 'с ' + dayMonth(from) + ' по ' + dayMonth(to)
  : from ? 'от ' + dayMonth(from) : 'до ' + dayMonth(to!);
const nightWindow = ({ min, max }: NonNullable<Criteria['nights']>) => min === max ? String(min)
  : min && max ? min + '–' + max : min ? 'от ' + min : 'до ' + max;

interface CriterionField<K extends keyof Criteria = keyof Criteria> {
  readonly key: K;
  readonly label: string;
  readonly hint: string;
  get(criteria: Criteria): Criteria[K] | undefined;
  set(criteria: Criteria, value: string): Criteria;
  show(value: NonNullable<Criteria[K]>): string;
}

function criterion<K extends keyof Criteria>(
  key: K, label: string, hint: string, parse: (value: string) => Criteria[K], show: (value: NonNullable<Criteria[K]>) => string,
): CriterionField<K> {
  return {
    key, label, hint, show,
    get: (criteria) => criteria[key],
    set(criteria, value) {
      const next = { ...criteria };
      if (value === '-') delete next[key];
      else next[key] = parse(value);
      return next;
    },
  };
}

const placeList = (ids: readonly string[]) => ids.map(placeName).join(', ');
const listed = (ids: readonly string[]) => ids.join(', ');
const tripLabels = { package: 'тур', flight: 'перелёт', hotel: 'отель' } as const;

export const criteriaFields: readonly CriterionField[] = [
  criterion('destinationIds', 'Куда', 'Таиланд, Турция, Пхукет или Паттайя, можно несколько через запятую', places, placeList),
  criterion('originIds', 'Откуда', 'Москва, Питер или Казань, можно несколько через запятую', places, placeList),
  criterion('destinationAirports', 'Аэропорты прилёта', 'Коды аэропортов: HKT, BKK', split, listed),
  criterion('originAirports', 'Аэропорты вылета', 'Коды аэропортов: SVO, LED', split, listed),
  criterion('departureDates', 'Даты вылета', '15 марта 2027, с 10 по 22 марта 2027, апрель 2027 или от 1 ноября 2027', dates, dateWindow),
  criterion('nights', 'Ночи', '7, 10–14, от 10 или две недели', nights,
    ({ min, max }) => nightWindow({ min, max }) + ' ' + plural(max ?? min ?? 0, ['ночь', 'ночи', 'ночей'])),
  criterion('totalBudget', 'Бюджет на всех', '240000 RUB, 250 000 ₽ или 3000 EUR', money, (value) => value.amount + ' ' + value.currency),
  criterion('tripTypes', 'Тип поездки', 'пакет, перелёт или отель', tripTypes, (types) => types.map((type) => tripLabels[type]).join(', ')),
  criterion('maxFlightStops', 'Макс. пересадок', '0 для прямого рейса', integer,
    (count) => count === 0 ? 'без пересадок' : 'не более ' + count + ' ' + plural(count, ['пересадки', 'пересадок', 'пересадок'])),
  criterion('hotelIds', 'Отели', 'Идентификаторы отелей через запятую', split, listed),
  criterion('minHotelStars', 'Мин. звёзд', 'Например, 4', integer, (count) => 'от ' + count + ' ' + plural(count, ['звезды', 'звёзд', 'звёзд'])),
  criterion('mealPlanIds', 'Питание', 'Например: AI, BB', split, listed),
  criterion('minCheckedBags', 'Мин. мест багажа', 'Например, 1', integer, String),
  criterion('transferIncluded', 'Трансфер включён', 'да или нет', yesNo, (value) => value ? 'да' : 'нет'),
];

export type ProfileField = 'name' | 'delivery' | 'quiet' | 'potential';
export type DraftField = ProfileField | { readonly tier: 'hard' | 'preferred'; readonly index: number };

export const profileFields: Record<ProfileField, { label: string; hint: string }> = {
  potential: { label: 'Потенциальные варианты', hint: 'Присылать варианты без итоговой цены на всех или с нужным курортом, но без подтверждения района? Да или нет.' },
  name: { label: 'Название', hint: 'Название поиска, до 80 символов' },
  delivery: { label: 'Когда присылать', hint: 'Напишите «сразу», «выкл» или время ежедневной сводки, например 09:00.' },
  quiet: { label: 'Когда не беспокоить', hint: 'Например, 23:00..08:00. «-» снимает ограничение.' },
};

export function fieldHint(field: DraftField): string {
  return typeof field === 'string' ? profileFields[field].hint
    : criteriaFields[field.index].hint + '. «-» снимает условие.';
}

/** The hard-tier editor field of one criterion, for a guided step. */
export function criterionField(key: keyof Criteria): { readonly tier: 'hard'; readonly index: number } {
  return { tier: 'hard', index: criteriaFields.findIndex((field) => field.key === key) };
}

export interface ProfileDraft {
  readonly value: ProfileSettings;
  readonly expectedRevision: string | null;
  /** Traveler counts recognized from a description while their ages are still unknown. */
  readonly pendingParty?: { readonly adults: number; readonly children: number };
  readonly infants?: number;
  readonly clarifications?: readonly string[];
}

export function newProfile(): ProfileDraft {
  return {
    expectedRevision: null,
    value: {
      name: '', enabled: true, instantExceptionalDeals: true,
      profile: {
        id: randomUUID(), hard: { originIds: [defaultOrigin] }, preferred: {}, travelers: [], rooms: [],
        showPotentialOffers: true,
        notifications: { timeZone: 'Europe/Moscow', mode: { kind: 'instant' }, priceDrops: { minimumPercent: 0 } },
      },
    },
  };
}

/** A readable name for a search described in free words. */
export function searchName(destinations: readonly string[] | undefined): string {
  return destinations?.length ? placeList(destinations).slice(0, 80) : 'Поиск поездки';
}

export function editProfile(saved: SavedProfile, copy: boolean): ProfileDraft {
  const { revision, ...value } = structuredClone(saved);
  if (!copy) return { value, expectedRevision: revision };
  return {
    expectedRevision: null,
    value: {
      ...value, name: ('Копия ' + value.name).slice(0, 80),
      profile: { ...value.profile, id: randomUUID(), tezFamilyConsent: undefined, showPotentialOffers: undefined },
    },
  };
}

/** One traveler of the party step. Unspecified ages stay unknown. */
export interface TravelerInput { readonly id?: string; readonly age?: Age }
export interface PartyInputs { readonly adults: readonly TravelerInput[]; readonly children: readonly TravelerInput[] }

/** The current party, or the recognized counts and the defaults while ages are still unknown. */
export function partyInputs(draft: ProfileDraft, defaults: readonly [adults: number, children: number] = [2, 0]): PartyInputs {
  const travelers = draft.value.profile.travelers;
  const current = (role: Traveler['role']) => travelers.filter((person) => person.role === role).map(({ id, age }) => ({ id, age }));
  if (travelers.length) return { adults: current('adult'), children: current('child') };
  const fill = (count: number) => Array.from({ length: count }, (): TravelerInput => ({}));
  return { adults: fill(Math.max(1, draft.pendingParty?.adults ?? defaults[0])), children: fill(draft.pendingParty?.children ?? defaults[1]) };
}

/** A real calendar day, as YYYY-MM-DD or ДД.ММ.ГГГГ, that does not follow the latest possible departure. */
export function birthDate(profile: SearchProfile, value: string): Extract<Age, { kind: 'dob' }> | undefined {
  const entry = value.trim();
  const day = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(entry);
  const parsed = date.safeParse(dashed(entry) ?? (day ? [day[3], day[2], day[1].padStart(2, '0')].join('-') : entry));
  if (!parsed.success || (profile.hard.departureDates?.to && parsed.data > profile.hard.departureDates.to)) return;
  return { kind: 'dob', dateOfBirth: parsed.data };
}
function dashed(entry: string): string | undefined {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(entry);
  return match ? [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-') : undefined;
}

export const unknownAge: Age = { kind: 'unknown' };
export const ageToday = (profile: SearchProfile) => today(profile.notifications.timeZone);

/** Accepts the party, keeping every identified traveler and the rooms that still hold someone. */
export function withParty(draft: ProfileDraft, adults: readonly TravelerInput[], children: readonly TravelerInput[]): ProfileDraft {
  const previous = draft.value.profile;
  const known = new Map(previous.travelers.map((person) => [person.id, person] as const));
  const reserved = new Set(known.keys());
  let sequence = 0;
  const build = (role: Traveler['role'], { id, age }: TravelerInput): Traveler => {
    const accepted = age ?? unknownAge;
    if (accepted.kind === 'dob' && previous.hard.departureDates?.to && accepted.dateOfBirth > previous.hard.departureDates.to) {
      throw new FieldError('Дата рождения позже даты вылета. Проверьте дату.');
    }
    const person = id === undefined ? undefined : known.get(id);
    if (person) return { ...person, age: accepted };
    let next: string;
    do { next = role[0] + ++sequence; } while (reserved.has(next));
    reserved.add(next);
    return { id: next, role, age: accepted };
  };
  const travelers = [...adults.map((input) => build('adult', input)), ...children.map((input) => build('child', input))];
  const ids = new Set(travelers.map(({ id }) => id));
  const rooms = previous.rooms.map((room) => ({ ...room, travelerIds: room.travelerIds.filter((id) => ids.has(id)) }))
    .filter(({ travelerIds }) => travelerIds.length);
  const profile = { ...previous, travelers, rooms };
  const result = SearchProfileSchema.safeParse(profile);
  if (!travelers.length || travelers.length > 20
      || !result.success && result.error.issues.some(({ path }) => path[0] === 'travelers')) {
    throw new FieldError('Не удалось принять состав: не больше 20 путешественников.');
  }
  return { ...draft, value: { ...draft.value, profile }, pendingParty: undefined };
}

export const flightOnly = (profile: SearchProfile) => profile.hard.tripTypes?.length === 1 && profile.hard.tripTypes[0] === 'flight';
export const needsRooms = (profile: SearchProfile) => {
  const placed = new Set(profile.rooms.flatMap(({ travelerIds }) => travelerIds));
  return profile.travelers.some(({ id }) => !placed.has(id));
};

/** Splits the adults evenly over the requested rooms and puts the children in the first one. */
export function arrangeRooms(travelers: readonly Traveler[], count: number, previous: Rooms = []): Rooms {
  const total = travelers.filter(({ role }) => role === 'adult').length;
  let adult = 0;
  const placed = travelers.map((person) => ({ id: person.id, room: person.role === 'child' ? 1 : Math.floor(adult++ * count / total) + 1 }));
  const used = new Set(previous.map(room => room.id));
  return Array.from({ length: count }, (_, index) => {
    let next = index + 1;
    while (used.has(String(next))) next++;
    const id = previous[index]?.id ?? String(next);
    used.add(id);
    return { id, travelerIds: placed.filter(({ room }) => room === index + 1).map(person => person.id) };
  });
}

/** Moves one traveler to the next room. A traveler alone in a room cannot move. */
export function moveTraveler(rooms: Rooms, travelerId: string): Rooms | undefined {
  const current = rooms.findIndex(({ travelerIds }) => travelerIds.includes(travelerId));
  if (current === -1 || rooms[current].travelerIds.length < 2) return;
  const target = (current + 1) % rooms.length;
  if (target === current) return;
  return rooms.map((room, index) => index === current ? { ...room, travelerIds: room.travelerIds.filter((id) => id !== travelerId) }
    : index === target ? { ...room, travelerIds: [...room.travelerIds, travelerId] } : room);
}

export function setRooms(draft: ProfileDraft, rooms: Rooms): ProfileDraft {
  const profile = { ...draft.value.profile, rooms };
  const result = SearchProfileSchema.safeParse(profile);
  if (!result.success && result.error.issues.some(({ path }) => path[0] === 'rooms')) {
    throw new FieldError('В каждом номере должен быть хотя бы один человек.');
  }
  return { ...draft, value: { ...draft.value, profile } };
}

/** Travelers without a room join the first one. A search for flights only may stay without rooms. */
export function fillRooms(draft: ProfileDraft): ProfileDraft {
  if (!needsRooms(draft.value.profile)) return draft;
  const { travelers, rooms } = draft.value.profile;
  const placed = new Set(rooms.flatMap(({ travelerIds }) => travelerIds));
  const loose = travelers.filter(({ id }) => !placed.has(id)).map(({ id }) => id);
  return setRooms(draft, rooms.length ? [{ ...rooms[0], travelerIds: [...rooms[0].travelerIds, ...loose] }, ...rooms.slice(1)]
    : flightOnly(draft.value.profile) ? [] : [{ id: '1', travelerIds: travelers.map(({ id }) => id) }]);
}

export function autoParty(draft: ProfileDraft, { adults, children }: PartyInputs, proposed?: number): ProfileDraft {
  const accepted = withParty(draft, adults, children);
  const profile = accepted.value.profile;
  const old = draft.value.profile;
  if (flightOnly(profile) && !profile.rooms.length) return accepted;
  if (old.rooms.length && (!proposed || proposed === old.rooms.length)
    && old.travelers.filter(person => person.role === 'adult').length === adults.length) return fillRooms(accepted);
  const count = proposed ?? Math.max(1, Math.ceil(adults.length / 2));
  return setRooms(accepted, arrangeRooms(profile.travelers, count, old.rooms));
}

export function dialogueDraft({ draft, rooms, childDob, infants }: {
  draft: ProfileDraft; rooms: number; childDob?: string; infants?: number;
}): ProfileDraft {
  const inputs = partyInputs(draft);
  const age = childDob && birthDate(draft.value.profile, childDob);
  const party = age ? { ...inputs, children: inputs.children.map((child, index) => index ? child : { ...child, age }) } : inputs;
  return autoParty({ ...draft, infants }, party, rooms);
}

export function setProfileField(draft: ProfileDraft, field: DraftField, value: string): ProfileDraft {
  const settings = draft.value;
  const profile = settings.profile;
  if (typeof field !== 'string') {
    const criterionField = criteriaFields[field.index];
    const criteria = criterionField.set(profile[field.tier], value);
    let next = field.tier === 'hard' && criterionField.key === 'originIds'
      ? withOrigins(profile, criteria.originIds) : { ...profile, [field.tier]: criteria };
    if (field.tier === 'hard' && criterionField.key === 'tripTypes') {
      const types = next.hard.tripTypes;
      if (types?.length === 1) {
        const incompatible: (keyof Criteria)[] = types[0] === 'flight'
          ? ['hotelIds','minHotelStars','mealPlanIds','transferIncluded','nights']
          : types[0] === 'hotel' ? ['originIds','originAirports','maxFlightStops','minCheckedBags','transferIncluded'] : [];
        next = { ...next, hard: { ...next.hard }, preferred: { ...next.preferred } };
        for (const key of incompatible) {
          delete next.hard[key];
          delete next.preferred[key];
        }
      }
    }
    const result = SearchProfileSchema.safeParse(next);
    if (!result.success && result.error.issues.some(({ path }) => path[0] === field.tier)) throw new Error('Invalid criterion');
    return { ...draft, value: { ...settings, profile: next } };
  }
  if (field === 'name') {
    if (value.length > 80 || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error('Invalid name');
    return { ...draft, value: { ...settings, name: value } };
  }
  if (field === 'potential') {
    return { ...draft, value: { ...settings, profile: { ...profile, showPotentialOffers: yesNo(value) } } };
  }
  const notifications = { ...profile.notifications };
  const next = { ...profile, notifications };
  switch (field) {
    case 'delivery':
      notifications.mode = value === 'сразу' ? { kind: 'instant' }
        : value === 'выкл' ? { kind: 'off' } : { kind: 'digest', localTime: value };
      break;
    case 'quiet': {
      if (value === '-') delete notifications.quietHours;
      else {
        const [start, end, ...extra] = value.split('..');
        if (extra.length || !end) throw new Error('Invalid quiet hours');
        notifications.quietHours = { start, end };
      }
      break;
    }
  }
  const result = SearchProfileSchema.safeParse(next);
  if (!result.success && result.error.issues.some(({ path }) => path[0] === 'notifications')) throw new Error('Invalid setting');
  return { ...draft, value: { ...settings, profile: next } };
}

export function validateProfile(draft: ProfileDraft): ProfileSettings | null {
  const { name, profile } = draft.value;
  const parsed = SearchProfileSchema.safeParse(profile);
  if (!name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)
      || draft.pendingParty || needsInfantAge(draft) || !parsed.success) return null;
  return { ...draft.value, profile: parsed.data };
}

export function needsInfantAge(draft: ProfileDraft): boolean {
  return draft.value.profile.travelers.filter(person => person.role === 'child')
    .slice(0, draft.infants ?? 0).some(person => person.age.kind === 'unknown');
}

export const ageText = (age: Age): string => age.kind === 'dob' ? 'р. ' + dayMonth(age.dateOfBirth)
  : age.kind === 'unknown' ? 'не указан' : years(age.years);

export function travelerLabel(person: Traveler, travelers: readonly Traveler[]): string {
  const number = travelers.filter(({ role }) => role === person.role).indexOf(person) + 1;
  return (person.role === 'adult' ? 'Взрослый ' : 'Ребёнок ') + number;
}

export function partyText(travelers: readonly Traveler[]): string {
  const group = (role: Traveler['role'], forms: readonly [string, string, string]) => {
    const people = travelers.filter(({ role: current }) => current === role);
    if (!people.length) return '';
    const known = people.every(({ age }) => age.kind !== 'unknown');
    return people.length + ' ' + plural(people.length, forms)
      + (known ? ' (' + people.map(({ age }) => ageText(age)).join(', ') + ')' : '');
  };
  return [group('adult', ['взрослый', 'взрослых', 'взрослых']), group('child', ['ребёнок', 'ребёнка', 'детей'])]
    .filter(Boolean).join(', ');
}

export function roomsText(travelers: readonly Traveler[], rooms: Rooms): string {
  return rooms.map(({ travelerIds }, index) => {
    const people = travelers.filter(({ id }) => travelerIds.includes(id));
    const adults = people.filter(({ role }) => role === 'adult').length;
    const children = people.length - adults;
    return 'Номер ' + (index + 1) + ' · ' + peopleCount(adults, children);
  }).join('\n');
}

function peopleCount(adults: number, children: number): string {
  return [
    adults ? adults + ' ' + plural(adults, ['взрослый', 'взрослых', 'взрослых']) : '',
    children === 1 ? 'ребёнок' : children ? children + ' ' + plural(children, ['ребёнок', 'ребёнка', 'детей']) : '',
  ].filter(Boolean).join(' и ');
}

/** One line for lists: the direction and the party, in plain words. */
export function searchSummary(profile: SearchProfile): string {
  const { originIds, destinationIds, originAirports, destinationAirports } = profile.hard;
  const requested = profile.intent?.places.map(p => [p.country, p.region, p.area].filter(Boolean).join(' · ')).join(' или ');
  return (placeList(originIds ?? originAirports ?? []) || 'Любой город вылета')
    + ' → ' + (requested || placeList(destinationIds ?? destinationAirports ?? []) || 'Любое направление');
}

function dialoguePlaces(profile: SearchProfile) {
  return profile.intent?.places.map(p => p.area ? [p.region ?? p.country, p.area].join(' · ') : p.region ?? p.country)
    .join(' или ') || placeList(profile.hard.destinationIds ?? profile.hard.destinationAirports ?? []);
}

function dialogueDates({ from, to }: NonNullable<Criteria['departureDates']>) {
  if (!from || !to || from.slice(0, 7) !== to.slice(0, 7)) return dateWindow({ from, to });
  const end = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(to)).replace(/\s*г\.$/u, '');
  return (from === to ? '' : Number(from.slice(8)) + '–') + end;
}

export function dialogueIntro({ value: { profile }, pendingParty }: ProfileDraft) {
  const place = dialoguePlaces(profile);
  if (!place) return '';
  const dates = profile.hard.departureDates;
  return 'Ищем: ' + [place, dates && dialogueDates(dates), pendingParty && peopleCount(pendingParty.adults, pendingParty.children)]
    .filter(Boolean).join(', ') + '.';
}

export function dialogueReview({ value: { name, profile } }: ProfileDraft): string {
  const { hard, intent, travelers, rooms } = profile;
  const extra = (tier: 'hard' | 'preferred') => criteriaFields.flatMap(field => {
    if (tier === 'hard' && ['originIds','destinationIds','departureDates','nights','totalBudget'].includes(field.key)) return [];
    const value = field.get(profile[tier]);
    return value === undefined ? [] : [field.label + ': ' + field.show(value)];
  });
  const must = [...(intent?.must ?? []), ...extra('hard')];
  const prefer = [...(intent?.prefer ?? []), ...extra('preferred')];
  const money = hard.totalBudget;
  return [
    dialoguePlaces(profile) || name,
    'Вылет: ' + (placeList(hard.originIds ?? []) || 'любой город'),
    hard.departureDates && dialogueDates(hard.departureDates),
    hard.nights && nightWindow(hard.nights) + ' ' + plural(hard.nights.max ?? hard.nights.min!, ['ночь','ночи','ночей']),
    partyText(travelers) + (rooms.length === 1 ? ' · 1 номер' : ''),
    rooms.length > 1 && roomsText(travelers, rooms),
    money && 'До ' + money.amount.split('.').map((part, i) => i ? part : new Intl.NumberFormat('ru-RU').format(BigInt(part))).join(',')
      + ' ' + (money.currency === 'RUB' ? '₽' : money.currency) + ' на всех',
    must.length && 'Обязательно: ' + must.join('; '),
    prefer.length && 'Желательно: ' + prefer.join('; '),
  ].filter(Boolean).join('\n');
}

export function describeProfile(draft: ProfileDraft): string {
  const { name, profile } = draft.value;
  const pending = draft.pendingParty;
  const fact = (key: keyof Criteria, fallback: string) => {
    const field = criteriaFields[criterionField(key).index];
    const value = field.get(profile.hard);
    return field.label + ': ' + (value === undefined ? fallback : field.show(value));
  };
  return [
    name || 'Новый поиск', searchSummary(profile),
    profile.intent?.summary,
    profile.showPotentialOffers && profile.intent?.places.some(p => p.region && p.area)
      && 'Telegram: если курорт совпадает, а район неизвестен, пришлю с предупреждением.',
    ...(profile.intent?.must.length ? ['Обязательно: ' + profile.intent.must.join('; ')] : []),
    ...(profile.intent?.prefer.length ? ['Желательно: ' + profile.intent.prefer.join('; ')] : []),
    fact('departureDates', 'любые') + ' · ' + fact('nights', 'любые'),
    fact('totalBudget', 'любой'),
    'Кто едет: ' + (pending ? peopleCount(pending.adults, pending.children) : partyText(profile.travelers) || 'не указано'),
    roomsText(profile.travelers, profile.rooms),
    ...(draft.clarifications ?? []),
  ].filter(Boolean).join('\n');
}
