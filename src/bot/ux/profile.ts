import { randomUUID } from 'node:crypto';
import { SearchProfileSchema, tezDiagnosticCode, type SearchProfile } from '../../domain/profile';
import type { ProfileSettings, SavedProfile } from './ports';

type Criteria = SearchProfile['hard'];
type Age = SearchProfile['travelers'][number]['age'];

const split = (value: string) => value.split(/\s*[,;]\s*/);
const integer = (value: string) => /^\d{1,3}$/.test(value) ? Number(value) : NaN;

export const geoAliases: Readonly<Record<string, string>> = {
  'таиланд': 'TH', 'тайланд': 'TH', 'турция': 'TR', 'турцию': 'TR', 'египет': 'EG',
  'оаэ': 'AE', 'эмираты': 'AE', 'вьетнам': 'VN', 'китай': 'CN', 'мальдивы': 'MV',
  'грузия': 'GE', 'армения': 'AM', 'пхукет': 'HKT', 'бангкок': 'BKK', 'анталья': 'AYT',
  'стамбул': 'IST', 'дубай': 'DXB', 'москва': 'MOW', 'москвы': 'MOW', 'москву': 'MOW',
  'питер': 'LED', 'питера': 'LED', 'петербург': 'LED', 'петербурга': 'LED',
  'санкт-петербург': 'LED', 'санкт-петербурга': 'LED', 'спб': 'LED',
  'казань': 'KZN', 'казани': 'KZN', 'екатеринбург': 'SVX', 'екатеринбурга': 'SVX',
  'сочи': 'AER', 'самара': 'KUF', 'самары': 'KUF', 'новосибирск': 'OVB',
  'новосибирска': 'OVB', 'владивосток': 'VVO', 'владивостока': 'VVO',
};
const geoList = (value: string) => [...new Set(split(value).map((place) => {
  const alias = place.toLowerCase().replaceAll('ё', 'е');
  return Object.hasOwn(geoAliases, alias) ? geoAliases[alias] : place;
}))];

function range(value: string): [string | undefined, string | undefined] {
  const parts = value.split('..');
  if (parts.length > 2) throw new Error('Invalid range');
  return [parts[0] || undefined, (parts.length === 1 ? parts[0] : parts[1]) || undefined];
}

function dates(value: string): Criteria['departureDates'] {
  const [from, to] = range(value);
  return { from, to };
}

function nights(value: string): Criteria['nights'] {
  const [min, max] = range(value);
  return { min: min === undefined ? undefined : integer(min), max: max === undefined ? undefined : integer(max) };
}

function money(value: string): Criteria['totalBudget'] {
  const [amount, currency = 'RUB', ...extra] = value.split(/\s+/);
  if (extra.length) throw new Error('Invalid money');
  return { amount: amount.replace(',', '.'), currency: currency.toUpperCase() };
}

function yesNo(value: string): boolean {
  if (value === 'да') return true;
  if (value === 'нет') return false;
  throw new Error('Expected yes or no');
}

const tripTypeNames = { 'пакет': 'package', 'перелёт': 'flight', 'перелет': 'flight', 'отель': 'hotel' } as const;
function tripTypes(value: string): Criteria['tripTypes'] {
  return split(value).map((type) => {
    if (!Object.hasOwn(tripTypeNames, type)) throw new Error('Unknown trip type');
    return tripTypeNames[type as keyof typeof tripTypeNames];
  });
}

function criterion<K extends keyof Criteria>(
  key: K, label: string, hint: string, parse: (value: string) => Criteria[K],
) {
  return {
    key, label, hint,
    get: (criteria: Criteria) => criteria[key],
    set(criteria: Criteria, value: string) {
      const next = { ...criteria };
      if (value === '-') delete next[key];
      else next[key] = parse(value);
      return next;
    },
  };
}

export const criteriaFields = [
  criterion('destinationIds', 'Куда', 'Таиланд, Турция или идентификаторы направлений', geoList),
  criterion('originIds', 'Откуда', 'Питер, Москва или идентификаторы городов', geoList),
  criterion('destinationAirports', 'Аэропорты прилёта', 'HKT, BKK', split),
  criterion('originAirports', 'Аэропорты вылета', 'SVO, LED', split),
  criterion('departureDates', 'Даты вылета', '2027-01-01..2027-02-01, 2027-01-01 или ..2027-02-01', dates),
  criterion('nights', 'Ночи', '7..14, 14 или 7..', nights),
  criterion('totalBudget', 'Бюджет на всех', '250000 RUB', money),
  criterion('tripTypes', 'Тип поездки', 'пакет, перелёт, отель', tripTypes),
  criterion('maxFlightStops', 'Макс. пересадок', '0 для прямого рейса', integer),
  criterion('hotelIds', 'Отели', 'идентификаторы через запятую', split),
  criterion('minHotelStars', 'Мин. звёзд', '4', integer),
  criterion('mealPlanIds', 'Питание', 'идентификаторы через запятую, например AI, BB', split),
  criterion('minCheckedBags', 'Мин. мест багажа', '1', integer),
  criterion('transferIncluded', 'Трансфер включён', 'да или нет', yesNo),
];

export interface ProfileDraft {
  readonly value: ProfileSettings;
  readonly expectedRevision: string | null;
  readonly pendingParty?: { readonly adults: number; readonly children: number };
}

export function newProfile(): ProfileDraft {
  return {
    expectedRevision: null,
    value: {
      name: '', enabled: true, instantExceptionalDeals: false,
      profile: {
        id: randomUUID(), hard: {}, preferred: {}, travelers: [], rooms: [],
        notifications: { timeZone: 'Europe/Moscow', mode: { kind: 'off' } },
      },
    },
  };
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

function parseAge(value: string): Age {
  const [years, asOf, ...extra] = value.split('@');
  if (extra.length || (asOf !== undefined && !asOf)) throw new Error('Invalid age');
  return asOf === undefined
    ? { kind: 'dob', dateOfBirth: years }
    : { kind: 'age', years: integer(years), asOf };
}

type TravelerEntry = { age: Age; id?: string };

export class AmbiguousTravelerError extends Error {}

function updateTravelers(profile: SearchProfile, adults: TravelerEntry[], children: TravelerEntry[]): SearchProfile['travelers'] {
  const reserved = new Set(profile.travelers.map(({ id }) => id));
  const group = (role: 'adult' | 'child', entries: TravelerEntry[]) => {
    const existing = profile.travelers.filter((person) => person.role === role);
    const explicit = entries.flatMap(({ id }) => id === undefined ? [] : [id]);
    if (new Set(explicit).size !== explicit.length || explicit.some((id) => !existing.some((person) => person.id === id))) {
      throw new Error('Invalid traveler identity');
    }
    const available = new Set(existing.filter(({ id }) => !explicit.includes(id)));
    const sameAge = (old: Age, age: Age) => old.kind === 'dob'
      ? age.kind === 'dob' && old.dateOfBirth === age.dateOfBirth
      : age.kind === 'age' && old.years === age.years && old.asOf === age.asOf;
    let sequence = 0;
    return entries.map(({ age, id: selected }, index) => {
      const matches = [...available].filter(({ age: old }) => sameAge(old, age));
      const positional = !explicit.length && existing.length === entries.length;
      if (selected === undefined && !positional && matches.length > entries.slice(index)
        .filter(({ id, age: entry }) => id === undefined && sameAge(entry, age)).length && matches.length > 1) {
        const candidates = matches.map(({ id }) => {
          const room = profile.rooms.find(({ travelerIds }) => travelerIds.includes(id));
          return room ? id + ' (номер ' + room.id + ')' : id;
        });
        throw new AmbiguousTravelerError('У нескольких путешественников одинаковый возраст или дата рождения. Укажите, кто остаётся: '
          + candidates.join(', ') + '. Введите ID=возраст или ID=дату рождения для выбранного путешественника.');
      }
      // Keep positions for edits. On roster changes, carry over identifiable travelers.
      const person = selected !== undefined ? existing.find(({ id }) => id === selected)
        : positional ? existing[index] : matches[0];
      if (person) {
        available.delete(person);
        return { ...person, age };
      }
      let id: string;
      do { id = role[0] + ++sequence; } while (reserved.has(id));
      reserved.add(id);
      return { id, role, age };
    });
  };
  return [...group('adult', adults), ...group('child', children)];
}

function flightOnly(profile: SearchProfile): boolean {
  return profile.hard.tripTypes?.length === 1 && profile.hard.tripTypes[0] === 'flight';
}

function party(value: string, draft: ProfileDraft): ProfileDraft {
  const groups = value.split('|').map((group) => group.trim());
  if (groups.length > 2) throw new Error('Invalid party');
  const ages = (group?: string): TravelerEntry[] => !group || group === '-' ? [] : split(group).map((entry) => {
    const separator = entry.lastIndexOf('=');
    return separator === -1 ? { age: parseAge(entry) }
      : { id: entry.slice(0, separator).trim(), age: parseAge(entry.slice(separator + 1).trim()) };
  });
  const adults = ages(groups[0]);
  const children = ages(groups[1]);
  const previous = draft.value.profile;
  const travelers = updateTravelers(previous, adults, children);
  if (!travelers.length || travelers.length > 20
      || (draft.pendingParty && (adults.length !== draft.pendingParty.adults
        || children.length !== draft.pendingParty.children))) throw new Error('Invalid party size');
  const ids = new Set(travelers.map(({ id }) => id));
  const rooms = previous.rooms.map((room) => ({
    ...room, travelerIds: room.travelerIds.filter((id) => ids.has(id)),
  })).filter(({ travelerIds }) => travelerIds.length);
  if (!previous.travelers.length && !flightOnly(previous)) rooms.push({ id: '1', travelerIds: [...ids] });
  const profile = { ...previous, travelers, rooms };
  const result = SearchProfileSchema.safeParse(profile);
  if (!result.success && result.error.issues.some(({ path }) => path[0] === 'travelers')) throw new Error('Invalid age');
  return { value: { ...draft.value, profile }, expectedRevision: draft.expectedRevision };
}

type ProfileField = 'name' | 'party' | 'rooms' | 'zone' | 'delivery' | 'quiet' | 'drops' | 'exceptional' | 'potential' | 'tezFamily';
export type DraftField = ProfileField | { readonly tier: 'hard' | 'preferred'; readonly index: number };

export const profileFields: Record<ProfileField, { label: string; hint: string }> = {
  potential: { label: 'Варианты с неясной ценой', hint: 'Показывать подходящие по другим условиям варианты с неподтверждённым бюджетом и присылать их по настройкам уведомлений. Да или нет (да/нет).' },
  tezFamily: { label: 'Согласие на запросы TEZ', hint: 'Разрешить отправлять в TEZ TOUR даты рождения детей для расчёта семейного тура. Введите да или нет.' },
  name: { label: 'Название', hint: 'Название профиля, до 80 символов' },
  party: { label: 'Путешественники', hint: 'Взрослые | дети. Сохраните порядок внутри каждой группы при изменении возраста. Для каждого укажите дату рождения или возраст на дату поездки (лет@ГГГГ-ММ-ДД), через запятую. Например: 34@2027-02-01, 1992-03-07 | 7@2027-02-01. Если детей нет, укажите - после |.' },
  rooms: { label: 'Номера', hint: 'Номера по порядку путешественников, например 1,1,2. Порядок и номера указаны в черновике. «-» оставляет без номеров для поиска только перелёта.' },
  zone: { label: 'Часовой пояс', hint: 'Например Europe/Moscow' },
  delivery: { label: 'Уведомления', hint: '«сразу», «выкл» или время дайджеста ЧЧ:ММ' },
  quiet: { label: 'Тихие часы', hint: '23:00..08:00 или - для отключения' },
  drops: { label: 'Снижение цены', hint: 'Минимальный процент снижения, например 10, или - для отключения' },
  exceptional: { label: 'Исключительные сделки сразу', hint: 'да или нет' },
};

export function fieldHint(field: DraftField): string {
  return typeof field === 'string' ? profileFields[field].hint
    : criteriaFields[field.index].hint + '. «-» снимает условие.';
}

function assignedRooms(profile: SearchProfile, value: string): SearchProfile['rooms'] {
  if (value === '-') return [];
  const numbers = split(value);
  const existing = new Set(profile.rooms.map(({ id }) => id));
  if (numbers.length !== profile.travelers.length
      || numbers.some((number) => !existing.has(number) && !/^[1-9]\d?$/.test(number))) {
    throw new Error('Invalid room assignment');
  }
  const rooms = new Map<string, string[]>();
  numbers.forEach((number, index) => {
    const group = rooms.get(number) ?? [];
    group.push(profile.travelers[index].id);
    rooms.set(number, group);
  });
  return [...rooms].map(([id, travelerIds]) => ({ id, travelerIds }));
}

export function setProfileField(draft: ProfileDraft, field: DraftField, value: string): ProfileDraft {
  const settings = draft.value;
  const profile = settings.profile;
  if (typeof field !== 'string') {
    const criterionField = criteriaFields[field.index];
    const next = { ...profile, [field.tier]: criterionField.set(profile[field.tier], value) };
    const result = SearchProfileSchema.safeParse(next);
    if (!result.success && result.error.issues.some(({ path }) => path[0] === field.tier)) throw new Error('Invalid criterion');
    return { ...draft, value: { ...settings, profile: next } };
  }
  if (field === 'name') {
    if (value.length > 80 || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error('Invalid name');
    return { ...draft, value: { ...settings, name: value } };
  }
  if (field === 'party') return party(value, draft);
  if (field === 'exceptional') return { ...draft, value: { ...settings, instantExceptionalDeals: yesNo(value) } };

  if (field === 'potential' || field === 'tezFamily') {
    const key = field === 'potential' ? 'showPotentialOffers' : 'tezFamilyConsent';
    return { ...draft, value: { ...settings, profile: { ...profile, [key]: yesNo(value) } } };
  }
  const notifications = { ...profile.notifications };
  const next = { ...profile, notifications };
  switch (field) {
    case 'rooms': next.rooms = assignedRooms(profile, value); break;
    case 'zone': notifications.timeZone = value; break;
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
    case 'drops':
      if (value === '-') delete notifications.priceDrops;
      else {
        if (!/^\d{1,3}(?:[.,]\d{1,2})?$/.test(value)) throw new Error('Invalid percentage');
        notifications.priceDrops = { minimumPercent: Number(value.replace(',', '.')) };
      }
      break;
  }
  const result = SearchProfileSchema.safeParse(next);
  const section = field === 'rooms' ? 'rooms' : 'notifications';
  if (!result.success && result.error.issues.some(({ path }) => path[0] === section)) throw new Error('Invalid setting');
  return { ...draft, value: { ...settings, profile: next } };
}

export function validateProfile(draft: ProfileDraft): ProfileSettings | null {
  const { name, profile } = draft.value;
  const parsed = SearchProfileSchema.safeParse(profile);
  if (!name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)
      || draft.pendingParty || !parsed.success) return null;
  return { ...draft.value, profile: parsed.data };
}

function criteriaText(criteria: Criteria): string {
  return criteriaFields.flatMap((field) => {
    const value = field.get(criteria);
    if (value === undefined) return [];
    let text: string;
    if (Array.isArray(value)) text = value.join(', ');
    else if (typeof value === 'boolean') text = value ? 'да' : 'нет';
    else if (typeof value !== 'object') text = String(value);
    else if ('amount' in value) text = value.amount + ' ' + value.currency;
    else if ('from' in value || 'to' in value) text = (value.from ?? '') + '…' + (value.to ?? '');
    else {
      const limits = value as NonNullable<Criteria['nights']>;
      text = (limits.min ?? '') + '…' + (limits.max ?? '');
    }
    return [field.label + ' — ' + text];
  }).join('\n') || 'не заданы';
}

export function describeProfile(draft: ProfileDraft): string {
  const { name, enabled, profile, instantExceptionalDeals } = draft.value;
  const { mode, timeZone, quietHours, priceDrops } = profile.notifications;
  const people = profile.travelers.map(({ id, role, age }) => {
    const description = age.kind === 'dob' ? age.dateOfBirth : age.years + ' лет на ' + age.asOf;
    return id + ' (' + (role === 'adult' ? 'взрослый' : 'ребёнок') + ') — ' + description;
  });
  const pending = draft.pendingParty;
  const assigned = new Set(profile.rooms.flatMap(({ travelerIds }) => travelerIds));
  const unassigned = flightOnly(profile) && !profile.rooms.length ? []
    : profile.travelers.filter(({ id }) => !assigned.has(id)).map(({ id }) => id);
  return [
    (name || 'Без названия') + (enabled ? ' · включён' : ' · выключен'),
    'Обязательно\n' + criteriaText(profile.hard),
    'Желательно\n' + criteriaText(profile.preferred),
    pending ? 'Укажите возраст на дату поездки или дату рождения: взрослых — ' + pending.adults
      + ', детей — ' + pending.children + '.' : 'Путешественники\n' + (people.join('\n') || 'не заданы'),
    'Номера — ' + (profile.rooms.map(({ id, travelerIds }) => id + ': ' + travelerIds.join(', ')).join(' / ') || 'нет'),
    ...(unassigned.length ? ['Назначьте номера для: ' + unassigned.join(', ') + '.'] : []),
    'Уведомления — ' + ({ off: 'выкл', instant: 'сразу', digest: 'дайджест' }[mode.kind])
      + (mode.kind === 'digest' ? ' в ' + mode.localTime : '') + ' (' + timeZone + ')',
    'Тихие часы — ' + (quietHours ? quietHours.start + '–' + quietHours.end : 'выкл'),
    'Исключительные сделки сразу — ' + (instantExceptionalDeals ? 'да' : 'нет'),
    'Варианты с неясной ценой — ' + (profile.showPotentialOffers ? 'да' : 'нет'),
    'Согласие на отправку дат рождения детей в TEZ TOUR — ' + (profile.tezFamilyConsent ? 'да' : 'нет'),
    ...(profile.tezFamilyConsent ? ['Код профиля в диагностике TEZ — ' + tezDiagnosticCode(profile.id)] : []),
    'Снижение цены — ' + (priceDrops ? priceDrops.minimumPercent + '%' : 'выкл'),
  ].join('\n\n');
}
