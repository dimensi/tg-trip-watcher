import { date } from '../domain/common';

export const DAY_MS = 86_400_000;

export function parseDottedDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{2}\.\d{2}\.\d{4}$/.test(value)) return undefined;
  const iso = value.split('.').reverse().join('-');
  return date.safeParse(iso).success ? iso : undefined;
}
