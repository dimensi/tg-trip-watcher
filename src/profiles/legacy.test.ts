import assert from 'node:assert/strict';
import test from 'node:test';
import { hasActiveFilters, matchesFilters } from '../filters/tourFilters';
import type { ParsedTour, TourFilters } from '../types/tour';
import { convertLegacyFilters, evaluateLegacyProfile } from './index';

test('legacy defaults disable evaluation and retain the original payload losslessly', () => {
  const defaults = { departureCities: [], arrivalCities: [] };
  const disabled = convertLegacyFilters(defaults);
  const tour = { destination: '', departureCities: [], dateStart: '2027-02-01', confidence: 1 };
  assert.equal(evaluateLegacyProfile(disabled, tour), 'disabled');
  assert.deepEqual(disabled.original, defaults);
  const raw = { departureCities: ['  A ', 'a', 'a'], arrivalCities: [' ', ' P  '], maxPrice: 0, dateFrom: undefined };
  const original = structuredClone(raw);
  const converted = convertLegacyFilters(raw);
  raw.departureCities.reverse();
  assert.deepEqual(converted.original, original);
  assert.ok(Object.isFrozen(converted.original.departureCities));
  assert.equal(converted.state, 'active');
});

test('legacy parity for case, whitespace, blanks, missing facts and inclusive boundaries', () => {
  const filters: TourFilters = { departureCities: ['DoMoDeDoVo'], arrivalCities: ['  pHuKeT  '],
    maxPrice: 0, minNights: 7, maxNights: 7, dateFrom: '2027-02-01', dateTo: '2027-02-08' };
  const tour: ParsedTour = { destination: '  Greater PHUKET Area  ', departureCities: ['DOMODEDOVO'],
    price: 0, nights: 7, dateStart: '2027-02-01', dateEnd: '2027-02-08', confidence: 1 };
  const cases: [string, Partial<ParsedTour>, boolean, Partial<TourFilters>?][] = [
    ['inclusive limits', {}, true],
    ['no departure trim', { departureCities: [' DOMODEDOVO '] }, false],
    ['no departure substring', { departureCities: ['Greater Domodedovo'] }, false],
    ['no trimming accepted departure', {}, false, { departureCities: [' Domodedovo '] }],
    ['blank-only arrival', {}, false, { arrivalCities: ['   '] }],
    ['empty lists disable city constraints', { departureCities: [], destination: '' }, true,
      { departureCities: [], arrivalCities: [] }],
    ['missing price', { price: undefined }, false],
    ['missing nights', { nights: undefined }, false],
    ['missing end', { dateEnd: undefined }, true],
    ['start before range', { dateStart: '2027-01-31' }, false],
    ['end after range', { dateEnd: '2027-02-09' }, false],
    ['end before range', { dateEnd: '2027-01-31' }, false],
    ['start after range', { dateStart: '2027-02-09' }, false],
  ];
  for (const [name, patch, expected, filtersPatch] of cases) {
    const actualTour = { ...tour, ...patch };
    const actualFilters = { ...filters, ...filtersPatch };
    assert.equal(hasActiveFilters(actualFilters) && matchesFilters(actualTour, actualFilters), expected, name);
    assert.equal(evaluateLegacyProfile(convertLegacyFilters(actualFilters), actualTour),
      expected ? 'matched' : 'unmatched', name);
  }
});
