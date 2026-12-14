const months = [
  'январ[ьяе]', 'феврал[ьяе]', 'март[ае]?', 'апрел[ьяе]', 'ма[йяе]', 'июн[ьяе]',
  'июл[ьяе]', 'август[ае]?', 'сентябр[ьяе]', 'октябр[ьяе]', 'ноябр[ьяе]', 'декабр[ьяе]',
];
const month = months.join('|');
export const stage1DateToken = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}(?:\.(?:\d{4}|\d{2}))?|\d{1,2}[ \t]+(?:${month})(?:[ \t]+\d{4})?|сегодня|послезавтра|завтра|через[ \t]+\d{1,3}[ \t]+д(?:ень|ня|ней))(?![\p{L}\d]|\.\d)`;

type ResolvedDate = { value: string; derived: boolean };
const dayMs = 86_400_000;

function calendarDate(year: number, month: number, day: number): string | undefined {
  const iso = [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso ? iso : undefined;
}

export function resolveStage1Date(raw: string, publicationDay: string, lowerBound = publicationDay): ResolvedDate | undefined {
  const token = raw.toLowerCase();
  const relative = /^(?:сегодня|завтра|послезавтра|через[ \t]+(\d+)[ \t]+д(?:ень|ня|ней))$/u.exec(token);
  if (relative) {
    const days = relative[1] !== undefined ? Number(relative[1]) : token === 'сегодня' ? 0 : token === 'завтра' ? 1 : 2;
    return { value: new Date(Date.parse(publicationDay) + days * dayMs).toISOString().slice(0, 10), derived: true };
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
  const numeric = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}|\d{2}))?$/.exec(token);
  const named = /^(\d{1,2})[ \t]+([а-я]+)(?:[ \t]+(\d{4}))?$/u.exec(token);
  const day = Number(iso?.[3] ?? numeric?.[1] ?? named?.[1]);
  const monthNumber = named ? months.findIndex((pattern) => new RegExp('^' + pattern + '$').test(named[2])) + 1
    : Number(iso?.[2] ?? numeric?.[2]);
  const year = iso?.[1] ?? numeric?.[3] ?? named?.[3];
  if (year) {
    const value = calendarDate(Number(year) + (year.length === 2 ? 2000 : 0), monthNumber, day);
    return value ? { value, derived: year.length === 2 } : undefined;
  }
  const startYear = Number(lowerBound.slice(0, 4));
  for (const year of [startYear, startYear + 1]) {
    const value = calendarDate(year, monthNumber, day);
    if (value && value >= lowerBound) return { value, derived: true };
  }
  return undefined;
}

export function stage1NextDay(date: string): string {
  return new Date(Date.parse(date) + dayMs).toISOString().slice(0, 10);
}
