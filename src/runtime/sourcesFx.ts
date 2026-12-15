import type { FxProvenance } from '../domain';
import { validRateAt } from '../intelligence/itineraries/money';
import { createCbrFx, type SourceHttpOptions } from '../sources';
import type { MatchingFx } from './matching';

export type CbrPrefetchOptions = SourceHttpOptions & { currencies?: readonly string[]; maxAgeDays?: number };

export function createCbrPrefetch(options: CbrPrefetchOptions, signal: AbortSignal) {
  let source = createCbrFx(options);
  const maxAgeDays = options.maxAgeDays ?? 0;
  const currencies = [...new Set(options.currencies ?? ['USD', 'EUR'])];
  if (!Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0 || maxAgeDays > 7 || currencies.length > 12
    || currencies.some(code => !/^[A-Z]{3}$/.test(code) || code === 'RUB')) {
    throw new Error('Invalid CBR prefetch policy');
  }
  let cached: { date: string; rates: Map<string, FxProvenance> } | undefined;
  const rateFor: MatchingFx = ({ baseCurrency, quoteCurrency, asOf }) => {
    if (signal.aborted || quoteCurrency !== 'RUB' || !cached || !Number.isFinite(Date.parse(asOf))
      || new Date(asOf).toISOString().slice(0, 10) !== cached.date) return undefined;
    const rate = cached.rates.get(baseCurrency);
    return rate && validRateAt(rate, asOf) ? { ...rate } : undefined;
  };
  return {
    rateFor,
    snapshot(asOf: string): Readonly<Record<string, FxProvenance | null>> {
      return Object.fromEntries(currencies.map(baseCurrency => [baseCurrency,
        rateFor({ baseCurrency, quoteCurrency: 'RUB', asOf }) ?? null]));
    },
    async refresh(date: string) {
      const rates = new Map<string, FxProvenance>();
      const outcomes = await Promise.all(currencies.map(async currency => {
        try {
          const lookup = await source.getRate(currency, date, maxAgeDays);
          if (lookup.status === 'ok') rates.set(currency, lookup.provenance);
          return { currency, status: lookup.status };
        } catch {
          return { currency, status: 'failed' as const };
        }
      }));
      if (!signal.aborted) {
        cached = { date, rates };
        // CBR uses Moscow dates. During the overlap its cache can retain an older XML
        // for the UTC date we still need. Keep only fully resolved same-date documents.
        if (rates.size !== currencies.length || [...rates.values()].some(rate => rate.effectiveDate !== date)) {
          source = createCbrFx(options);
        }
      }
      return outcomes;
    },
  };
}
