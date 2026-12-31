type Geo = { id: string; airport?: string };

const countries: Record<string, string> = {
  'TR': 'турция|турцию|турции|turkey',
  'EG': 'египет|египте|египта|egypt',
  'AE': 'оаэ|эмираты|эмиратов|uae',
  'TH': 'таиланд|таиланда|таиланде|тайланд|тайланда|thailand',
  'VN': 'вьетнам|вьетнама|вьетнаме|vietnam',
  'RU': 'россия|россии|россию|russia',
  'CN': 'китай|китая|китае|china',
  'LK': 'шри-ланка|шри-ланки|шри-ланку|шри-ланке|sri lanka',
  'TZ': 'танзания|танзанию|танзании|tanzania',
  'MV': 'мальдивы|мальдив|maldives',
  'GE': 'грузия|грузии|грузию|georgia',
  'AM': 'армения|армении|армению|armenia',
};

// Useful for coarse routing and retrieval, not alternative names for the country itself.
const countryRegions: Record<string, string> = { CN: 'хайнань|хайнане|хайнаня' };
const cities: Record<string, string> = {
  MOW: 'москва|москвы|москву|москве|moscow|мск',
  LED: 'санкт-петербург|санкт-петербурга|санкт петербург|санкт петербурга|петербург|петербурга|питер|питера|спб|spb|st petersburg|saint petersburg',
  KZN: 'казань|казани|kazan', SVX: 'екатеринбург|екатеринбурга|yekaterinburg',
  KUF: 'самара|самары|самару|samara', OVB: 'новосибирск|новосибирска|novosibirsk',
  IKT: 'иркутск|иркутска|irkutsk', MRV: 'минводы|минвод|минеральные воды|минеральных вод',
  GOJ: 'нижний новгород|нижнего новгорода|nizhny novgorod',
  SHA: 'шанхай|шанхае|шанхая|shanghai', ZNZ: 'занзибар|занзибаре|занзибара|zanzibar',
  VVO: 'владивосток|владивостока|vladivostok', AER: 'сочи|sochi',
  IST: 'стамбул|стамбула|стамбуле|istanbul',
  AYT: 'анталья|анталия|антальи|анталии|анталью|анталию|antalya',
  HKT: 'пхукет|пхукета|пхукете|phuket',
  KBV: 'краби|krabi', USM: 'самуи|ко самуи|koh samui|ko samui', PYX: 'паттайя|паттайю|паттайе|pattaya',
  BKK: 'бангкок|бангкока|бангкоке|bangkok', DXB: 'дубай|дубая|дубае|dubai',
  FUJ: 'фуджейра|фуджейру|фуджейре|фуджейры|фуджера|фуджеру|фуджере|фуджеры|фуджайра|фуджайру|фуджайре|фуджайры|fujairah',
  AUH: 'абу-даби|abu dhabi', CAI: 'каир|каира|cairo',
  SSH: 'шарм-эль-шейх|шарм-эль-шейхе|шарм-эль-шейха|sharm el sheikh',
  HRG: 'хургада|хургады|хургаде|хургаду|hurghada',
  TBS: 'тбилиси|tbilisi', EVN: 'ереван|еревана|yerevan',
  BJS: 'пекин|пекина|пекине|beijing', SYX: 'санья|саньи|sanya',
  LON: 'лондон|лондона|london', PAR: 'париж|парижа|paris',
};

const airports: Record<string, string> = {
  SVO: 'MOW', VKO: 'MOW', DME: 'MOW', ZIA: 'MOW', LED: 'LED', KZN: 'KZN',
  SVX: 'SVX', KUF: 'KUF', OVB: 'OVB', VVO: 'VVO', AER: 'AER',
  IST: 'IST', SAW: 'IST', AYT: 'AYT', HKT: 'HKT', KBV: 'KBV', USM: 'USM', BKK: 'BKK', DMK: 'BKK',
  DXB: 'DXB', DWC: 'DXB', AUH: 'AUH', FUJ: 'FUJ', CAI: 'CAI', SSH: 'SSH', HRG: 'HRG',
  TBS: 'TBS', EVN: 'EVN', PEK: 'BJS', PKX: 'BJS', SYX: 'SYX',
  LHR: 'LON', LGW: 'LON', CDG: 'PAR', ORY: 'PAR',
};

const routingNames = Object.fromEntries(Object.entries(countries)
  .map(([id, names]) => [id, countryRegions[id] ? `${names}|${countryRegions[id]}` : names]));
const aliases = new Map<string, string>();
for (const [id, spellings] of Object.entries({ ...routingNames, ...cities })) {
  for (const alias of spellings.split('|')) aliases.set(alias, id);
}

export function normalizeStage1Geo(raw: string, context: 'place' | 'route' | 'catalog' = 'place'): Geo | undefined {
  const place = raw.trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ');
  const name = aliases.get(place);
  if (context === 'catalog' && name && countryRegions[name]?.split('|').includes(place)) return undefined;
  if (name) return { id: name };
  const code = raw.trim();
  if (context === 'route' && /^(?:пулково|pulkovo)$/u.test(place)) return { id: 'LED', airport: 'LED' };
  if (context === 'route' && /^[A-Z]{3}$/.test(code) && Object.hasOwn(airports, code)) {
    return { id: airports[code], airport: code };
  }
  if (/^[A-Z]{2,3}$/.test(code) && (Object.hasOwn(countries, code) || Object.hasOwn(cities, code))) {
    return { id: code };
  }
  return undefined;
}

// Telegram mixes cities, regions and campaign tags in the same departure field.
// Keep offsets in the original string so only the city itself becomes evidence.
export function taggedDepartureCities(text: string) {
  const fields = /(?:^|[;\n|•]|ноч(?:ей|и|ь)(?= )) *вылет из *: *(#[\p{L}\p{M}\d_-]+(?:[ ,/]+#[\p{L}\p{M}\d_-]+)*)/dgiu;
  const result = [];
  for (const field of text.replace(/[\t\p{Zs}]/gu, ' ').matchAll(fields)) {
    for (const tag of field[1].matchAll(/#([\p{L}\p{M}\d_-]+)/gu)) {
      const name = tag[1].replaceAll('_', ' ');
      const city = normalizeStage1Geo(name, 'route');
      if (!city || !Object.hasOwn(cities, city.id)) continue;
      const start = field.indices![1][0] + tag.index + 1;
      result.push({ id: city.id, name, start, end: start + tag[1].length });
    }
  }
  return result;
}

// Only mappings for resolved cities in this parser's finite vocabulary.
const cityCountries: Readonly<Record<string, string>> = {
  MOW: 'RU', LED: 'RU', KZN: 'RU', SVX: 'RU', KUF: 'RU', OVB: 'RU', VVO: 'RU', AER: 'RU',
  IST: 'TR', AYT: 'TR', HKT: 'TH', KBV: 'TH', USM: 'TH', PYX: 'TH', BKK: 'TH', DXB: 'AE', AUH: 'AE', FUJ: 'AE',
  CAI: 'EG', SSH: 'EG', HRG: 'EG', TBS: 'GE', EVN: 'AM', BJS: 'CN', SYX: 'CN',
  LON: 'GB', PAR: 'FR', IKT: 'RU', MRV: 'RU', GOJ: 'RU', SHA: 'CN', ZNZ: 'TZ',
};

export function stage1CityWithinCountry(city: string, country: string): boolean {
  return cityCountries[city] === country;
}

export function stage1GeoAliases(ids: readonly string[], includeCountryCities = true): string[] {
  const selected = (id: string) => ids.includes(id) || (includeCountryCities && ids.includes(cityCountries[id]));
  return [...Object.entries({ ...routingNames, ...cities }).flatMap(([id, names]) => selected(id) ? names.split('|') : []),
    ...Object.entries(airports).flatMap(([airport, city]) => selected(city) ? [airport] : [])];
}
export const stage1ForeignDestinations = Object.keys({ ...countries, ...cities })
  .filter(id => id !== 'RU' && cityCountries[id] !== 'RU');
