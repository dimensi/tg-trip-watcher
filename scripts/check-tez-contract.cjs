'use strict';

// From the project root: node --import tsx scripts/check-tez-contract.cjs --live
// Cron: 15 6 * * * cd /path/to/tg-trip-watcher && /path/to/node --import tsx scripts/check-tez-contract.cjs --live
// Exit 0: OK or NO_DATA (row checks skipped); 1: contract error; 2: usage or transport error.
const usage = 'node --import tsx scripts/check-tez-contract.cjs --live';
const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== '--live') {
  console.log(`TEZ: запросы отключены. Запуск: ${usage}`);
  if (args.length && !(args.length === 1 && args[0] === '--help')) process.exitCode = 2;
  return;
}

const { createTezSource } = require('../src/sources');
let requests = 0;
const options = {
  enabled: true, attempts: 1,
  admitRequest() {
    if (requests >= 6) throw new Error();
    requests++;
  },
};

class ContractError extends Error {}

function named(items, expected, key) {
  const matches = items.filter(({ name }) => name.toLowerCase() === expected.toLowerCase());
  if (matches.length !== 1 || items.filter(item => item[key] === matches[0][key]).length !== 1) {
    throw new ContractError(`нет однозначного соответствия: ${expected}`);
  }
  return matches[0];
}

function verify({ rows, entries, issues }, location) {
  // Duplicate observations are collapsed; the local row cap is not a parsing failure.
  if (issues.some(issue => issue !== 'local-row-limit') || (rows && !entries.length)) {
    throw new ContractError(issues.includes('row-outside-resort') ? 'чужой регион' : 'ошибка разбора строк');
  }
  if (!rows) return 'NO_DATA: нет предложений, строки не проверены';
  for (const { message, result } of entries) {
    const facts = message.structuredFacts;
    const terms = result.candidates?.[0]?.terms;
    if (facts?.['route.cityId'] !== location.cityId || facts['route.countryId'] !== location.countryId
      || facts['tour.regionId'] !== location.tourId || terms?.originId !== location.originId
      || terms.destinationId !== location.destinationId || terms.stayCountry !== location.country
      || terms.stayRegion !== location.region) {
      throw new ContractError('не подтверждены маршрут или регион проживания');
    }
  }
  return `OK: строк ${rows}, уникальных предложений ${entries.length}, echo и регион совпали`;
}

let stage = 'references';
async function check() {
  const source = createTezSource(options);
  const refs = await source.references();
  const city = named(refs.cities, 'Санкт-Петербург', 'cityId');
  const rub = refs.currencies.find(item => item.currency === 'RUB');
  if (!rub || !refs.hotelClassIds.length || !refs.mealPlanIds.length) {
    throw new ContractError('нет RUB, классов отелей или питания');
  }
  const now = Date.now();
  const date = days => new Date(now + days * 86_400_000).toISOString().slice(0, 10);
  const filters = {
    after: date(30), before: date(49), nightsMin: 7, nightsMax: 14,
    accommodationId: 2, currency: rub.id, priceMin: 0, priceMax: 1_500_000,
    // Prefer the documented 1-star / room-only minima when listed by TEZ.
    hotelClassId: refs.hotelClassIds.includes(2566) ? 2566 : refs.hotelClassIds[0],
    rAndBId: refs.mealPlanIds.includes(15350) ? 15350 : refs.mealPlanIds[0],
    hotelClassBetter: true, rAndBBetter: true,
  };
  console.log(`TEZ references OK · Санкт-Петербург · ${filters.after}…${filters.before}`);
  for (const [countryName, region] of [['Таиланд', 'Пхукет'], ['ОАЭ', 'Шарджа']]) {
    stage = `references ${countryName}`;
    const country = named(refs.countries, countryName, 'countryId');
    const route = { cityId: city.cityId, countryId: country.countryId };
    stage = `byCountry ${countryName}/${region}`;
    const tours = await source.byCountry(route);
    if (!tours.length) {
      console.log(`${stage} NO_DATA: нет курортов для этого города`);
      continue;
    }
    const tour = named(tours, region, 'tourId');
    const location = { ...route, tourId: tour.tourId, origin: city.name, originId: city.name,
      country: country.name, region: tour.name, destinationId: tour.name };
    stage = `getResult ${countryName}/${region}`;
    const result = await createTezSource({ ...options, location }).search({ ...filters, ...route, tourId: tour.tourId });
    console.log(`byCountry OK · ${stage} ${verify(result, location)}`);
  }
}

check().catch(error => {
  // Never print raw responses, URLs, exception messages or stacks from dependencies.
  if (/^Source (?:HTTP \d{3}|transport failed|request timed out)$/.test(error.message)) {
    console.error(`TEZ ${stage} UNAVAILABLE: ${error.message}`);
    process.exitCode = 2;
  } else {
    const reason = error instanceof ContractError ? error.message : 'ответ не прошёл проверку';
    console.error(`TEZ ${stage} FAIL: ${reason}`);
    process.exitCode = 1;
  }
});
