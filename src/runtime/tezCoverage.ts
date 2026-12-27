import type { TezQuery, TezMappedResult } from '../sources';
import type { TezCatalog } from './tezCatalog';

export type QueryOutcome = {
  time: number;
  status: 'ошибка' | 'нет данных' | 'частично' | 'ответ получен' | 'строки не прошли проверку';
};

export function tezResponseStatus(mapped: TezMappedResult, needsArea: boolean, visible: boolean): QueryOutcome['status'] {
  if (mapped.rows && !mapped.entries.length) return 'строки не прошли проверку';
  if (needsArea || mapped.moreResults === true
    || (mapped.rows && (mapped.moreResults === 'unknown' || mapped.issues.length))) return 'частично';
  return visible ? 'ответ получен' : 'нет данных';
}

export function tezCoverage(windows: TezQuery[], outcome: (query: TezQuery) => QueryOutcome | undefined,
  catalog: TezCatalog, clipped: boolean, summary: boolean) {
  const results = windows.flatMap(query => {
    const result = outcome(query);
    return result ? [{ query, ...result }] : [];
  });
  const errors = results.filter(result => result.status === 'ошибка' || result.status === 'строки не прошли проверку').length;
  const partial = clipped || results.length < windows.length || errors > 0 || results.some(result => result.status === 'частично');
  const status = !results.length ? 'нет данных о недавних запросах'
    : errors === results.length ? 'ошибка' : partial ? 'частичное'
      : results.every(result => result.status === 'нет данных') ? 'нет данных' : 'окна запрошены';
  const details = results.slice(0, summary ? 0 : 12).map(({ query, status }) => {
    const location = catalog.location(query);
    const party = query.familyParty ? `${query.familyParty.adults}+${query.familyParty.children}` : `${query.accommodationId} взр.`;
    return `${location?.origin ?? query.cityId} → ${location?.region ?? location?.country ?? query.countryId} · ${party} · `
      + `${query.after}–${query.before} · ${query.nightsMin}–${query.nightsMax} ноч. · ${status}`;
  });
  if (!summary && results.length > details.length) details.push(`Других запросов: ${results.length - details.length}.`);
  const heading = `Покрытие: ${status}. Запросы за 24 ч: ${results.length}/${windows.length}; ошибок: ${errors}.`;
  return { status, heading, details };
}
