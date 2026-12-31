import { stage1DateToken } from '../parser/stage1Dates';

const words = new Intl.Segmenter('ru', { granularity: 'word' });
function tokens(text: string): string[] {
  return [...words.segment(text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/[_‐‑–—-]+/gu, ' '))]
    .flatMap(({ segment, isWordLike }) => isWordLike || /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(segment) ? [segment] : []);
}
export function cleanKeywords(values: readonly string[]) {
  return [...new Set(values.flatMap(value => {
    const phrase = tokens(value.slice(0, 100)).slice(0, 6).join(' ');
    return phrase && (phrase.length > 1 || /\p{Extended_Pictographic}/u.test(phrase)) ? [phrase] : [];
  }))].slice(0, 80);
}

// Only literal terms are accepted from the model or user, never executable patterns.
export function matchesKeywords(text: string, keywords: readonly string[]): boolean {
  const normalized = ' ' + tokens(text).join(' ') + ' ';
  return keywords.some(word => normalized.includes(' ' + word + ' '));
}

const birthDetails = new RegExp(`(?:дат[аы]\\s+рождения|родил(?:ся|ась)|д\\.?\\s*р\\.?|date\\s+of\\s+birth|dob|born(?:\\s+on)?)\\s*:?\\s*(?:${stage1DateToken}|\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}|\\d{1,2}\\s+[a-z]+\\s+\\d{4}|[a-z]+\\s+\\d{1,2},?\\s+\\d{4}|\\d{4})(?!\\d)`, 'giu');
export const redactBirth = (text: string) => text.replace(birthDetails, '[birth details removed]');
