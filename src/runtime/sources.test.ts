import assert from 'node:assert/strict';
import { get } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Bot, InputFile } from 'grammy';
import type { InlineKeyboardMarkup, Message, Update, User } from 'grammy/types';
import sharp from 'sharp';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import type { AttributedCandidate, OfferMatch, RawSourceMessage, SearchProfile } from '../domain';
import { createSQLiteBotPorts, offerCardInput } from './botPorts';
import { projectOfferCard } from '../notifier/presentation';
import { tezDiagnosticCode } from '../domain/profile';
import { auditQuotes } from '../ops/quoteAudit';
import { createStage1HostPorts } from './parsing';
import { familyCandidateDigest, readProductionPricing } from './productionPricing';
import { readProductionSources } from './productionSources';
import { parsed, raw } from '../services/travelTestFixtures';
import { TravelStore } from '../storage';
import { createTezSource, mapTezResult, tezQueryScope } from '../sources';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { normalizeTelegramMessage } from '../telegram/sourceMessage';
import { hasStoredBudgetMatch } from './matchingStoredBudget';
import { matchingRate } from './matching';
import type { MatchingDependencies } from './matching';
import { createTravelHostWithSources, type TravelSourcesOptions } from './sources';
import { tezFamilyScope, tezParserVersion, tezQueries } from './sourcesTez';
import { tezIntentFits } from './tezIntent';
import { createTezHotelAreas } from './tezCard';
import { TezCatalog } from './tezCatalog';

const actor = { ownerUserId: 101, chatId: 101 };
const filters = { currency: 8390, priceMin: 0, priceMax: 500_000, hotelClassId: 2569, rAndBId: 2424 } as const;
function directoryResponse(input: Parameters<typeof fetch>[0]) {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/references')) return Response.json({ success: true,
    cities: [{ cityId: 521, name: 'Санкт-Петербург' }, { cityId: 345, name: 'Москва' }, { cityId: 900, name: 'Казань' }],
    countries: [{ countryId: 12695, name: 'Таиланд' }, { countryId: 1104, name: 'Турция' },
      { countryId: 310, name: 'ОАЭ' }, { countryId: 320, name: 'Маврикий' }],
    currencies: [{ currencyId: 8390 }], hotelClasses: [{ classId: 2569 }], rAndBs: [{ rAndBId: 2424 }],
  });
  if (url.pathname.endsWith('/byCountry')) return Response.json({ success: true,
    tours: url.searchParams.get('countryId') === '12695'
      ? [{ name: 'Пхукет', tourId: [14369], fromCityId: [521] }]
      : [{ name: 'Фуджейра', tourId: [311], fromCityId: [521] }, { name: 'Шарджа', tourId: [312], fromCityId: [521] }],
  });
  return undefined;
}
async function testCatalog(profile: SearchProfile) {
  const catalog = new TezCatalog();
  await catalog.refresh(createTezSource({ enabled: true, fetch: async input => directoryResponse(input)! }),
    [profile], Date.now(), assert.fail);
  return catalog;
}
const profile: SearchProfile = {
  id: 'adult', hard: { originIds: ['LED'], destinationIds: ['TH'], nights: { min: 7, max: 15 },
    departureDates: { from: '2027-01-01', to: '2027-01-30' } },
  preferred: {}, travelers: [{ id: 'a', role: 'adult', age: { kind: 'dob', dateOfBirth: '1992-04-02' } }],
  rooms: [{ id: 'r', travelerIds: ['a'] }], notifications: { timeZone: 'UTC', mode: { kind: 'off' } },
};
const childProfile: SearchProfile = {
  ...profile, id: 'family', travelers: [...profile.travelers,
    { id: 'c', role: 'child', age: { kind: 'dob', dateOfBirth: '2020-04-02' } }],
  rooms: [{ id: 'r', travelerIds: ['a', 'c'] }],
};

const payload = {
  success: true, departureCityId: 521, arrivalCountryId: 12695, info: [['Еще результаты', true]],
  data: [['05.01.2027', [], 'Вт', 8, '13.01', ['Region', 'Region', 1, 2], ['', 'Hotel', '', 390092],
    ['BB', 'Breakfast', 2424], [14592], [[1, 0, 0]],
    { currency: 'RUB', currencyId: 8390, total: '123456.50', priceTypes: [true, true, true, false] },
    [], 'Есть', [], { externalFlights: { value: false } }, 1], []],
};

// Separate offline hosts must not spend each other's rolling minute of provider requests.
let elapsed = 0;
const monotonicNow = performance.now.bind(performance);
function fixture(t: TestContext, pricingFor?: MatchingDependencies['pricingFor'],
  parseFixture: ((message: RawSourceMessage) => ReturnType<typeof parsed> | Promise<ReturnType<typeof parsed>>)
    & { version?: string } = parsed,
  matching: Partial<MatchingDependencies> = {}) {
  elapsed += 60_000;
  t.mock.method(performance, 'now', () => monotonicNow() + elapsed);
  const directory = mkdtempSync(join(tmpdir(), 'sources-'));
  const path = join(directory, 'travel.db');
  const socketPath = join(directory, 'ops.sock');
  let now = Date.parse('2026-12-14T21:30:00Z');
  let owner: number | null = actor.ownerUserId;
  let configuredChat: number | null = actor.chatId;
  let parses = 0;
  let sends = 0;
  const notifications: string[] = [];
  const alerts: { text: string; url: string }[] = [];
  const photos: Buffer[] = [];
  let rejectSend: ((text: string, method: string) => number | 'unknown' | boolean) | undefined;
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    await Promise.all(cleanup.map(stop => stop()));
    rmSync(directory, { recursive: true, force: true });
  });
  const botInfo = { id: 123, is_bot: true, first_name: 'Trip', username: 'trip_bot',
    can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
    can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false } as const;
  let bot: Bot;
  let screen: (Message.TextMessage | Message.PhotoMessage) & { text: string };
  const chat = { id: actor.chatId, type: 'private', first_name: 'Owner' } as const;
  const user = { id: actor.ownerUserId, is_bot: false, first_name: 'Owner' } as const;
  let update = 0;
  const sendUpdate = (data: Omit<Update, 'update_id'>) => bot.handleUpdate({ ...data, update_id: ++update });
  const openMenu = () => sendUpdate({ message: { message_id: 900, chat, from: user, date: Math.floor(Date.now() / 1000),
    text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
  async function click(label: string | RegExp, pressed = screen, from: User = user) {
    const button = pressed.reply_markup?.inline_keyboard.flat().find(button =>
      typeof label === 'string' ? button.text === label : label.test(button.text));
    assert.ok(button && 'callback_data' in button, String(label));
    await sendUpdate({ callback_query: { id: String(update), from, message: pressed, chat_instance: 'trip',
      data: button.callback_data } });
    return screen.text;
  }
  function open(sources?: TravelSourcesOptions, shutdownSession: () => Promise<void> = async () => {}, pricing = matching) {
    const tez = sources?.tez;
    if (tez?.enabled && tez.fetch) sources = { ...sources, tez: { ...tez, async fetch(input, init) {
      return directoryResponse(input) ?? tez.fetch!(input, init);
    } } };
    bot = new Bot('123:offline', { botInfo });
    bot.api.config.use(async (_previous, method, request) => {
      if (method === 'answerCallbackQuery') return { ok: true, result: true } as never;
      if (method === 'editMessageReplyMarkup') {
        assert.ok('message_id' in request && 'reply_markup' in request);
        screen = { ...screen, message_id: request.message_id as number, reply_markup: request.reply_markup as InlineKeyboardMarkup };
        return { ok: true, result: screen } as never;
      }
      assert.ok(method === 'sendMessage' || method === 'sendPhoto' || method === 'editMessageText');
      const text = 'text' in request ? request.text : 'caption' in request ? request.caption : undefined;
      assert.equal(typeof text, 'string');
      if (method !== 'editMessageText') {
        const reject = rejectSend?.(text as string, method);
        if (reject === 'unknown') throw new Error('Lost Telegram response');
        if (reject) return { ok: false, error_code: reject === true ? 429 : reject, description: 'Rejected',
          ...(reject === true && { parameters: { retry_after: 120 } }) } as never;
      }
      if (method === 'sendPhoto') {
        assert.ok('photo' in request && request.photo instanceof InputFile);
        const bytes = await request.photo.toRaw();
        assert.ok(bytes instanceof Uint8Array);
        photos.push(Buffer.from(bytes));
      }
      notifications.push(text as string);
      screen = { message_id: ++sends, chat, from: botInfo, date: Math.floor(Date.now() / 1000), text: text as string,
        ...(method === 'sendPhoto' && { caption: text as string, photo: [{ file_id: 'photo', file_unique_id: 'u', width: 720, height: 900 }] }),
        reply_markup: 'reply_markup' in request ? request.reply_markup as InlineKeyboardMarkup : undefined };
      const buttons = screen.reply_markup?.inline_keyboard.flat();
      const hotel = buttons?.find(button => button.text === 'Открыть отель');
      if (hotel && 'url' in hotel && buttons?.some(button => button.text === 'Не интересно')) {
        alerts.push({ text: screen.text, url: hotel.url });
      }
      return { ok: true, result: screen } as never;
    });
    const host = createTravelHostWithSources(bot, {
      databasePath: path, config: {
        authorization: { ownerUserId: () => owner, configuredChatId: () => configuredChat },
        bindPrivateChat() {}, channels: () => [],
      },
      parsing: { parser: { version: parseFixture.version ?? 'fixture-1', async parse(message) {
        parses++;
        return { status: 'result', result: await parseFixture(message) };
      } } },
      matching: { geo: { resolve: () => undefined, contains: () => undefined }, pricingFor, ...pricing },
      itinerary: { airport: () => undefined, verify: () => undefined },
      session: { acquire: async () => null, async activate() {}, async release() {}, shutdown: shutdownSession,
        settled: async () => true },
      source: { initialLookbackIds: 1 }, tickIntervalMs: 5, stopTimeoutMs: 500,
      operations: { socketPath, required: ['queue'] }, clock: () => now, sources,
    });
    cleanup.push(host.stop);
    return host;
  }
  function scalar(sql: string): unknown {
    const db = new Database(path, { readonly: true });
    try { return db.prepare(sql).pluck().get(); } finally { db.close(); }
  }
  async function until(check: () => boolean, label = 'Expected persisted source outcome') {
    const deadline = Date.now() + 3_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, label);
      await delay(5);
    }
  }
  return { open, openMenu, click, path, socketPath, scalar, until, notifications, alerts, photos, clock: () => now, parses: () => parses, sends: () => sends, revoke: () => { owner = null; },
    setChat: (chatId: number | null) => { configuredChat = chatId; },
    screen: () => screen, reject: (predicate?: typeof rejectSend) => { rejectSend = predicate; },
    setTime: (time: string) => { now = Date.parse(time); } };
}

test('TEZ alerts recover scoped Phuket quotes and persist tour and hotel ignores across retries and restart', async t => {
  let time = 0;
  const lookups: string[] = [];
  const areaLookup = createTezHotelAreas(async url => {
    const id = new URL(String(url)).searchParams.get('id')!;
    lookups.push(id);
    const location = id === '5' || id === '4' ? 'в районе Ката, в 850 м от пляжа Карон'
      : id === '2' ? 'трансфер в районе Ката, в 1 км от пляжа'
        : 'в 500 м от пляжа Ката, трансфер в район Ката';
    return new Response(`HOTEL_ID = ${id === '4' ? '1' : id},<p><b>Расположение:</b><br> ${location}</p>`,
      { headers: { 'content-type': 'text/html' } });
  }, () => time);
  const signal = new AbortController().signal;
  const cycle = () => {
    let budget = 4;
    return areaLookup([1, 2, 3, 4, 5], signal, async () => budget-- > 0);
  };
  assert.equal((await cycle()).size, 0);
  assert.deepEqual(lookups, ['1', '2', '3', '4']);
  time += 15 * 60_000;
  assert.deepEqual(await cycle(), new Map([[5, 'Ката']]));
  assert.equal(lookups[4], '5', 'negative cache expiry cannot starve the fifth hotel');
  assert.deepEqual(await areaLookup([1, 5], signal, assert.fail), new Map([[5, 'Ката']]));
  const kata: SearchProfile = { ...profile, intent: { summary: 'Ката', places: [
    { country: 'Таиланд', region: 'Пхукет', area: 'Ката' },
    { country: 'Таиланд', region: 'Пхукет', area: 'Карон' },
  ], must: [], prefer: [], keywords: ['Ката'] } };
  const phuket = { 'stay.country': 'Таиланд', 'stay.region': 'Пхукет' };
  assert.equal(tezIntentFits(kata, { ...phuket, 'hotel.name': 'KATA HOTEL' }), false);
  assert.equal(tezIntentFits(kata, { ...phuket, 'stay.area': 'Патонг' }), false);
  assert.equal(tezIntentFits(kata, { ...phuket, 'stay.area': 'Карон' }), true);
  assert.equal(tezIntentFits({ ...kata, intent: { ...kata.intent!, must: ['пляж'] } },
    { ...phuket, 'stay.area': 'Ката', 'hotel.name': 'пляж' }), false);
  assert.equal(tezIntentFits(profile, {}), true);
  const f = fixture(t);
  const family: SearchProfile = { ...childProfile, id: 'phuket-family', hard: {
    originIds: ['LED'], destinationIds: ['HKT'], nights: { min: 12, max: 14 },
    departureDates: { from: '2027-02-20', to: '2027-03-31' }, minHotelStars: 4,
  }, travelers: [...childProfile.travelers, ...['b', 'd', 'e'].map(id => ({ ...profile.travelers[0], id }))],
  rooms: [{ id: '1', travelerIds: ['a', 'b', 'c'] }, { id: '2', travelerIds: ['d', 'e'] }],
  showPotentialOffers: true, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } }, tezFamilyConsent: true };
  const disabled = f.open();
  await disabled.start();
  disabled.owner.changeProfile({ kind: 'upsert', profile: family, expectedRevision: null });
  await disabled.stop();
  const options = readProductionSources({ TRIP_TEZ: '1', TRIP_TEZ_CURRENCY: '8390', TRIP_TEZ_PRICE_MAX: '1500000',
    TRIP_TEZ_HOTEL_CLASS_ID: '2566', TRIP_TEZ_MEAL_ID: '15350', TRIP_TEZ_MAX_SEARCHES: '1' });
  assert.ok(options.tez?.enabled);
  const catalog = await testCatalog(family);
  const plan = tezQueries(family, '2026-12-14', options.tez.filters, catalog);
  assert.equal(plan.status, 'planned');
  const [earlyQuery] = plan.queries;
  const resort = ['Пхукет', 'PHUKET', 14369, 7078312];
  const tezRow = (date: string, total: string, hotel = 642666) => [date, [], 'Вт', 12, '', resort,
    ['', hotel === 642666 ? 'MAIKHAO HOTEL 4 *' : 'SUN & SEA 4 *', '', hotel],
    ['RO', 'Размещение без питания', 2424], [14815], [[2, 0, 0]],
    { currency: 'р', currencyId: 8390, total, priceTypes: [true, true, true, true] },
    [], 'Есть', [], { externalFlights: { value: true } }, 1];
  const seeded = mapTezResult({ ...payload, data: [tezRow('02.03.2027', '170452')] }, {
    ...earlyQuery, location: catalog.location(earlyQuery), bounds: earlyQuery, party: { adults: 2, children: 0 },
    indicativeScope: tezFamilyScope('101', family.id, 1), queryScope: tezQueryScope(earlyQuery),
    observedAt: new Date(f.clock() - 60_000).toISOString(),
  }).entries[0];
  const db = new TravelStore(f.path, { clock: f.clock });
  try {
    const { 'hotel.name': _legacyName, ...legacyFacts } = seeded.message.structuredFacts!;
    assert.equal(_legacyName, 'MAIKHAO HOTEL 4 *');
    db.ingestStructured({ ...seeded.message, structuredFacts: legacyFacts }, { ...seeded.result, parserVersion: tezParserVersion });
  } finally {
    db.close();
  }
  const windows: string[][] = [];
  let first = true;
  let alternate = '176000';
  let areaPages = false;
  const galleryImage = await sharp({ create: { width: 400, height: 240, channels: 3, background: '#f00070' } }).jpeg().toBuffer();
  const sourceOptions: TravelSourcesOptions = { ...options, tez: { ...options.tez, attempts: 1, async fetch(input) {
    const url = new URL(String(input));
    const params = url.searchParams;
    if (url.pathname === '/hotel.html') return new Response(
      `HOTEL_ID = ${params.get('id')}, SITE_HOTEL_ID = 29097,`
      + (areaPages ? `<p><b>Расположение:</b><br> в районе ${params.get('id') === '800002' ? 'Ката' : 'Патонг'}, в 1 км от моря</p>` : ''),
      { headers: { 'content-type': 'text/html' } });
    if (url.pathname === '/data/siteGalleries.html') return Response.json({
      success: true, mainSiteGallery: { folder: 'hotel/29097', name: 'pool.jpg' },
    });
    if (url.href === 'https://s.tez-tour.com/hotel/29097/pool.jpg') {
      return new Response(Uint8Array.from(galleryImage), { headers: { 'content-type': 'image/jpeg' } });
    }
    for (const [key, value] of Object.entries({
      cityId: '521', countryId: '12695', tourId: '14369', accommodationId: '2', currency: '8390',
      nightsMin: '12', nightsMax: '14', hotelClassBetter: 'true', rAndBBetter: 'true',
    })) assert.equal(params.get(key), value, key);
    assert.doesNotMatch(params.toString(), /birthday|birth|dob|2020|1992/iu);
    windows.push([params.get('after')!, params.get('before')!]);
    const early = params.get('after') === '20.02.2027';
    if (first) {
      first = false;
      return new Response(null, { status: 503 });
    }
    const row = early ? tezRow('02.03.2027', '169000') : tezRow('14.03.2027', '171828');
    const foreign = row.map((field, i) => i === 5 ? ['Паттайя', 'PHUKET', 14259] : i === 10
      ? { ...row[10] as object, total: '100000' } : field);
    const wrongParty = row.map((field, i) => i === 9 ? [[1, 0, 0]] : field);
    return Response.json({ ...payload, data: [foreign, wrongParty, ...Array(96).fill(row),
      tezRow(early ? '05.03.2027' : '22.03.2027', '174000'),
      tezRow(early ? '08.03.2027' : '25.03.2027', alternate, areaPages ? 800002 : 800001)] });
  } } };
  const host = f.open(sourceOptions);
  await host.start();
  await host.sources.runNow();
  assert.match(f.screen().text, /^<b>170 452 ₽<\/b> за 2 взрослых · 1 номер\nЗаезд 2 марта 2027 · 12 ночей/u);
  const firstAlert = f.screen();
  const openHotel = { text: 'Открыть отель', url: 'https://www.tez-tour.com/hotel.html?id=642666' };
  assert.deepEqual(firstAlert.reply_markup?.inline_keyboard[0][0], openHotel);
  assert.equal(firstAlert.reply_markup?.inline_keyboard[0][1].text, 'Не интересно');
  assert.ok('photo' in firstAlert);
  const photo = sharp(f.photos[0]);
  assert.equal((await photo.metadata()).width, 720);
  const pixel = await photo.extract({ left: 330, top: 180, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.ok(pixel[0] > 200 && pixel[1] < 30, 'verified hotel image, not just a card without a photo');
  f.setTime('2026-12-14T21:31:00Z');
  const report = await host.sources.runNow();
  const lateAlert = f.screen();
  assert.deepEqual(windows, [['20.02.2027', '11.03.2027'], ['12.03.2027', '31.03.2027']]);
  assert.equal(report.outcomes['row-outside-resort'], 1);
  assert.equal(report.outcomes['row-composition-mismatch'], 1);
  assert.equal(f.scalar('SELECT count(*) FROM parse_results'), 2);
  assert.equal(f.scalar(`SELECT count(*) FROM parse_results
    WHERE json_extract(result,'$.candidates[0].terms.destinationId')='HKT'
      AND json_extract(result,'$.candidates[0].terms.departureDate') IS NULL
      AND json_extract(result,'$.candidates[0].terms.quote.quotedParty.adults')=2`), 2);
  await f.until(() => f.scalar('SELECT count(*) FROM projection_results') === 2);
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 0);
  assert.equal(f.sends(), 2);
  assert.equal(lateAlert.text, '<b>171 828 ₽</b> за 2 взрослых · 1 номер\nЗаезд 14 марта 2027 · 12 ночей\n\n'
    + 'Перелёт подбирается отдельно.\nЦена на два номера неизвестна.');
  await f.click('Не интересно', firstAlert, { id: 202, is_bot: false, first_name: 'Other' });
  assert.equal(f.screen(), lateAlert);
  f.setChat(null);
  await f.click('Не интересно', firstAlert);
  assert.equal(f.screen(), lateAlert);
  f.setChat(actor.chatId);
  const dbLegacy = new Database(f.path);
  try {
    dbLegacy.prepare(`UPDATE tez_alerts SET quote=json_remove(quote,'$.url')
      WHERE json_extract(quote,'$.checkIn')='2027-03-02'`).run();
  } finally { dbLegacy.close(); }
  const legacyAlert = { ...firstAlert, reply_markup: {
    inline_keyboard: [[firstAlert.reply_markup!.inline_keyboard[0][1]]],
  } };
  await f.click('Не интересно', legacyAlert);
  assert.deepEqual(f.screen().reply_markup?.inline_keyboard.flat().find(b => 'url' in b), openHotel);
  await f.click('Этот тур');
  assert.deepEqual(f.screen().reply_markup?.inline_keyboard[0][0], openHotel);
  assert.equal(f.scalar("SELECT count(*) FROM tez_ignores WHERE kind='tour'"), 1);
  const undoTour = f.screen();
  let rejected = 0;
  f.reject(text => {
    if (!text.includes('Заезд 5 марта 2027')) return false;
    rejected++;
    return true;
  });
  await host.sources.runNow();
  assert.equal(rejected, 1, 'same hotel, different tour can win after hiding the cheaper tour');
  assert.equal(f.scalar("SELECT count(*) FROM tez_alerts WHERE state='pending' AND attempts=1"), 1);
  const beforeRestart = f.sends();
  await host.stop();
  const reopened = f.open(sourceOptions);
  await reopened.start();
  await reopened.sources.runNow();
  assert.equal(f.sends(), beforeRestart);
  assert.equal(rejected, 1, 'durable Telegram retry deadline survived restart');
  await f.click('Не интересно', lateAlert);
  await f.click('Весь отель');
  const undoHotel = f.screen();
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/Пхукет|phuket-family/iu);
  const results = await f.click('Результаты TEZ');
  assert.match(results, /Покрытие: частичное.*Запросы за 24 ч: 1\/2/u);
  assert.match(results, /Расчёт на два номера недоступен/u);
  assert.match(results, /2 взрослых, 1 номер[\s\S]*SUN & SEA[\s\S]*176000 RUB/u);
  assert.doesNotMatch(results, /MAIKHAO|642666/u);
  f.setTime('2026-12-14T21:34:00Z');
  await reopened.sources.runNow();
  await reopened.sources.runNow();
  assert.equal(rejected, 1, 'a pending retry cannot send a hidden hotel');
  const alternatives = f.notifications.filter(text => /Заезд (?:8|25) марта 2027/u.test(text));
  assert.equal(alternatives.length, 2, 'initial best remaining tour in each window');
  const beforeRepeat = f.sends();
  alternate = '175000';
  let mediaRejected = 0;
  let ambiguous = 0;
  f.reject((text, method) => {
    if (method !== 'sendPhoto' || !text.includes('175 000 ₽')) return false;
    if (text.includes('Заезд 8 марта 2027')) { mediaRejected++; return 400; }
    ambiguous++;
    return 'unknown';
  });
  await reopened.sources.runNow();
  await reopened.sources.runNow();
  assert.equal(f.sends(), beforeRepeat + 1, 'explicit media rejection falls back to text; ambiguous upload does not');
  assert.equal(mediaRejected, 1);
  assert.equal(ambiguous, 1);
  assert.match(f.screen().text, /TEZ TOUR · [^\n]+\n<a href="https:\/\/www\.tez-tour\.com\/hotel\.html\?id=800001">SUN &amp; SEA 4\*<\/a>\n\nЗаезд 8 марта 2027 · 12 ночей\n[^\n]+ · Без питания\n\n<b>175 000 ₽<\/b> за 2 взрослых · 1 номер\nПерелёт подбирается отдельно\.\nЦена на два номера неизвестна\./u);
  assert.deepEqual(f.screen().reply_markup?.inline_keyboard[0].map(button => button.text), ['Открыть отель', 'Не интересно']);
  f.reject();
  const beforePolicy = f.sends();
  alternate = '174500';
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', expectedRevision: 1,
    profile: { ...family, notifications: { timeZone: 'UTC', mode: { kind: 'off' } } } }));
  await reopened.sources.runNow();
  assert.equal(f.sends(), beforePolicy, 'off prevents improved quotes from sending');
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', expectedRevision: 2, profile: { ...family,
    notifications: { ...family.notifications, quietHours: { start: '21:00', end: '22:00' } },
  } }));
  await reopened.sources.runNow();
  assert.equal(f.sends(), beforePolicy, 'quiet hours defer delivery');
  f.setTime('2026-12-14T22:00:00Z');
  await reopened.sources.runNow();
  await reopened.sources.runNow();
  assert.equal(f.sends(), beforePolicy + 2, 'both windows resume after quiet hours');
  assert.ok(f.notifications.slice(-2).every(text => /<b>174 500 ₽<\/b>[^\n]+\nЗаезд (?:8|25) марта 2027/u.test(text)),
    'owner ignores remain active after profile revisions change');
  await f.click('Отменить', undoHotel);
  assert.equal(f.scalar("SELECT count(*) FROM tez_ignores WHERE kind='hotel'"), 0);
  await f.click('Отменить', undoTour);
  assert.deepEqual(f.screen().reply_markup?.inline_keyboard[0][0], openHotel);
  assert.equal(f.screen().reply_markup?.inline_keyboard[0][1].text, 'Не интересно');
  assert.equal(f.scalar('SELECT count(*) FROM tez_ignores'), 0);
  await reopened.sources.runNow();
  assert.match(f.notifications.at(-1)!, /<b>169 000 ₽<\/b>[^\n]+\nЗаезд 2 марта 2027/u);
  assert.deepEqual(f.screen().reply_markup?.inline_keyboard[0][0], openHotel);
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/Пхукет|phuket-family/iu);
  const restored = await f.click('Результаты TEZ');
  assert.match(restored, /2 взрослых, 1 номер[\s\S]*Заезд 2027-03-02 · 12 ноч. · 169000 RUB[\s\S]*Заезд 2027-03-14 · 12 ноч. · 171828 RUB/u);
  await f.openMenu();
  await f.click('Настройки');
  const diagnostics = await f.click('Диагностика');
  assert.match(diagnostics, /2026-12-14 22:00 UTC.*HTTP-попыток: 1.*строк: 100.*проверено: 3/u);
  assert.match(diagnostics, /169000 RUB/u);
  alternate = '168000';
  let revokedMedia = 0;
  let revokedFallback = 0;
  f.reject((text, method) => {
    if (!text.includes('168 000 ₽')) return false;
    if (method === 'sendPhoto') { revokedMedia++; f.setChat(null); return 400; }
    revokedFallback++;
    return false;
  });
  await reopened.sources.runNow();
  assert.equal(revokedMedia, 1);
  assert.equal(revokedFallback, 0, 'detach during sendPhoto fences text fallback');
  for (const destination of ['TH', 'HKT']) {
    for (const travelers of [family.travelers, family.travelers.slice(0, 3), family.travelers.filter(p => p.role === 'adult').slice(0, 2)]) {
      const plan = tezQueries({ ...family, travelers, tezFamilyConsent: undefined,
        rooms: travelers.length === 5 ? family.rooms : [{ id: 'r', travelerIds: travelers.map(p => p.id) }],
        hard: { ...family.hard, destinationIds: [destination], nights: { min: 7, max: 18 },
          departureDates: { from: '2027-02-20', to: '2027-04-30' } },
      }, '2026-12-14', options.tez.filters, catalog);
      assert.equal(plan.status, 'planned');
      assert.deepEqual(plan.queries.map(({ after, before, nightsMin, nightsMax }) => [after, before, nightsMin, nightsMax]),
        [['2027-02-20', '2027-03-11'], ['2027-03-12', '2027-03-31'], ['2027-04-01', '2027-04-20'], ['2027-04-21', '2027-04-30']]
          .flatMap(dates => [[...dates, 7, 15], [...dates, 16, 18]]));
      assert.ok(plan.queries.every(query => query.accommodationId === 2 && !query.familyParty
        && query.tourId === (destination === 'TH' ? undefined : 14369)));
    }
  }
  f.setChat(actor.chatId);
  f.reject();
  alternate = '180000';
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', expectedRevision: 3,
    profile: { ...family, intent: kata.intent } }));
  const beforeStrict = f.alerts.length;
  await reopened.sources.runNow();
  assert.equal(f.alerts.length, beforeStrict, 'an unverified district cannot produce an indicative alert');
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/Пхукет|phuket-family/iu);
  const strictResults = await f.click('Результаты TEZ');
  assert.match(strictResults, /район проживания.*котировки недоступны/u);
  assert.doesNotMatch(strictResults, /169000 RUB|168000 RUB|SUN & SEA|MAIKHAO/u);
  areaPages = true;
  await reopened.sources.runNow();
  assert.ok(f.alerts.slice(beforeStrict).some(alert => alert.url.endsWith('id=800002')),
    `a property with a verified district is selected ahead of cheaper unverified-area hotels: ${JSON.stringify(reopened.sources.diagnostics())}`);
  assert.ok(f.alerts.slice(beforeStrict).every(alert => !alert.url.endsWith('id=642666')));
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/Пхукет|phuket-family/iu);
  assert.match(await f.click('Результаты TEZ'), /SUN & SEA/u);
});

test('TEZ opt-in persists structured rows, fences other source/version pairs and recovers after a failed cycle and restart', async t => {
  const f = fixture(t);
  let calls = 0;
  let fail = true;
  const tez = { enabled: true as const, filters, attempts: 1, fetch: async (input: string | URL | Request) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://search.tez-tour.com/tariffsearch/getResult');
    assert.equal(url.searchParams.get('accommodationId'), '1');
    assert.equal(url.searchParams.get('before'), '20.01.2027');
    assert.doesNotMatch(url.search, /1992|2020|birthday|birth|dob/i);
    return fail ? new Response('', { status: 503 }) : Response.json(payload);
  } };
  const disabled = f.open({ tez: { enabled: false } });
  await disabled.start();
  disabled.owner.changeProfile({ kind: 'upsert', profile: { ...profile, hard: {
    ...profile.hard, departureDates: { from: '2027-01-01', to: '2027-01-20' },
  } }, expectedRevision: null });
  const entry = mapTezResult(payload, { ...filters, cityId: 521, countryId: 12695,
    observedAt: '2026-12-14T21:30:00.000Z', party: { adults: 1, children: 0 } }).entries[0];
  const version = 'structured:tez-tour-v2';
  assert.throws(() => disabled.ingest.acceptStructured(entry.message, { ...entry.result, parserVersion: version }),
    /Structured admission rejected/);
  assert.equal((await disabled.sources.runNow()).status, 'disabled');
  assert.equal(calls, 0);
  await disabled.stop();

  const enabled = f.open({ tez });
  await enabled.start();
  assert.equal((await enabled.sources.runNow()).outcomes['search-failed'], 1);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
  assert.throws(() => enabled.ingest.acceptStructured(entry.message, { ...entry.result, parserVersion: version + '-other' }),
    /Structured admission rejected/);
  const wrong = { ...entry.message.revision, post: { ...entry.message.revision.post, source: 'other' } };
  assert.throws(() => enabled.ingest.acceptStructured({ ...entry.message, revision: wrong },
    { revision: wrong, status: 'success', candidates: [], parserVersion: version }), /Structured admission rejected/);

  fail = false;
  const report = await enabled.sources.runNow();
  assert.equal(report.coverage, 'bounded');
  for (const code of ['invalid-row', 'more-results',
    'availability-unconfirmed', 'row-admitted-or-already-present', 'candidate-missing-departure-date']) {
    assert.equal(report.outcomes[code], 1, code);
  }
  assert.equal(f.scalar('SELECT parser FROM parse_results'), version);
  assert.equal(f.scalar("SELECT count(*) FROM jobs WHERE kind='parse'"), 0);
  f.setTime('2026-12-15T21:45:00Z');
  await enabled.sources.runNow();
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 1);
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/adult|Таиланд/u);
  assert.match(await f.click('Результаты TEZ'), /Ориентир за 1 взрослого[\s\S]*123456.50 RUB/u);
  await enabled.stop();

  const restarted = f.open({ tez });
  await restarted.start();
  await restarted.sources.runNow();
  await f.until(() => f.scalar('SELECT invalid_candidates FROM projection_results') === 1);
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 0);
  assert.equal(f.scalar('SELECT count(*) FROM parse_results'), 1);
  assert.equal(f.parses(), 0);

  await restarted.stop();
  const second = fixture(t);
  const pair: SearchProfile = { ...profile, id: 'th-pair', hard: { ...profile.hard, nights: { min: 7, max: 17 },
    departureDates: { from: '2027-02-20', to: '2027-04-30' },
  }, travelers: [...profile.travelers, { ...profile.travelers[0], id: 'b' }], rooms: [{ id: 'r', travelerIds: ['a', 'b'] }] };
  const setup = second.open();
  await setup.start();
  setup.owner.changeProfile({ kind: 'upsert', profile: pair, expectedRevision: null });
  async function results() {
    await second.openMenu();
    await second.click('Мои поиски');
    await second.click(/th-pair|Таиланд/u);
    return second.click('Результаты TEZ');
  }
  assert.match(await results(), /Источник выключен/u);
  await setup.stop();
  let fetches = 0;
  let block = true;
  const rotation = second.open({ tez: { enabled: true, filters, attempts: 1, maxSearches: 2, admitRequest() {
    if (block) throw new Error('Local admission denied');
  }, async fetch(input) {
    fetches++;
    const p = new URL(String(input)).searchParams;
    assert.equal(p.has('tourId'), false);
    assert.equal(p.get('accommodationId'), '2');
    assert.doesNotMatch(p.toString(), /birthday|birth|dob/iu);
    if (fetches <= 2) return new Response('', { status: 503 });
    if (fetches <= 4) return Response.json({ ...payload, data: [], info: [['Еще результаты', false]] });
    const row = structuredClone(payload.data[0]);
    row[0] = p.get('after')!;
    row[3] = Number(p.get('nightsMin'));
    row[5] = ['Паттайя', 'PATTAYA', 14259, 2];
    row[9] = [[2, 0, 0]];
    return Response.json({ ...payload, data: [row] });
  } } });
  await rotation.start();
  for (let cycle = 0; cycle < 4; cycle++) {
    const report = await rotation.sources.runNow();
    assert.equal(report.outcomes['references-failed'], 1);
    assert.equal(report.coverage, 'none');
  }
  assert.equal(fetches, 0);
  assert.match(await results(), /справочник TEZ пока недоступен/u);
  block = false;
  await rotation.sources.runNow();
  assert.match(await results(), /Покрытие: ошибка.*2\/8/u);
  await rotation.sources.runNow();
  assert.match(await results(), /Покрытие: частичное.*4\/8[\s\S]*нет данных/u);
  await rotation.sources.runNow();
  await rotation.sources.runNow();
  const complete = await results();
  assert.equal(fetches, 8);
  assert.match(complete, /Запросы за 24 ч: 8\/8[\s\S]*2027-04-21–2027-04-30 · 16–17 ноч/u);
  assert.match(complete, /Hotel · Паттайя/u);
  assert.doesNotMatch(complete, /Пхукет/u);
  for (let cycle = 0; cycle < 2; cycle++) await rotation.sources.runNow();
  assert.match(await results(), /Показано 6 из 8 котировок/u);
  await rotation.stop();

  const rollover = fixture(t);
  const seed = rollover.open();
  await seed.start();
  seed.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: { ...profile,
    hard: { ...profile.hard, originIds: ['LED', 'MOW'], destinationIds: ['TR'] },
  } });
  await seed.stop();
  rollover.setTime('2027-01-01T23:59:00Z');
  const dates: (string | null)[][] = [];
  const turkey = rollover.open({ tez: { enabled: true, filters, attempts: 1, maxSearches: 1, async fetch(input) {
    const p = new URL(String(input)).searchParams;
    dates.push([p.get('cityId'), p.get('after'), p.get('before')]);
    return Response.json({ success: true, data: [] });
  } } });
  await turkey.start();
  await turkey.sources.runNow();
  rollover.setTime('2027-01-02T00:01:00Z');
  assert.equal((await turkey.sources.runNow()).outcomes['search-page-replanned'], 1);
  await turkey.sources.runNow();
  await turkey.sources.runNow();
  assert.deepEqual(dates, [['521', '01.01.2027', '20.01.2027'], ['345', '02.01.2027', '20.01.2027'],
    ['521', '21.01.2027', '30.01.2027'], ['345', '21.01.2027', '30.01.2027']]);
  await turkey.stop();
  await verifyResortCoverage(t, pair);
});

async function verifyResortCoverage(t: TestContext, pair: SearchProfile) {
  const uae: SearchProfile = { ...pair, id: 'emirates', hard: { ...pair.hard, destinationIds: ['FUJ', 'AE'],
    departureDates: { from: '2027-01-11', to: '2027-01-31' }, nights: { min: 8, max: 8 },
    totalBudget: { amount: '110000', currency: 'RUB' } },
    intent: { summary: 'Фуджейра или Шарджа', must: [], prefer: [], keywords: ['ОАЭ'],
      places: ['Фуджейра', 'Шарджа'].map(region => ({ country: 'ОАЭ', region, area: null })) },
    showPotentialOffers: true, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } };
  const catalog = await testCatalog(uae);
  assert.equal(catalog.location({ cityId: 521, countryId: 310, tourId: 312 })?.destinationId, 'Шарджа');
  const regionSearch = (country: string, region: string): SearchProfile => ({ ...uae,
    intent: { ...uae.intent!, places: [{ country, region, area: null }] } });
  const dubai = regionSearch('ОАЭ', 'Дубай');
  const alanya = regionSearch('Турция', 'Аланья');
  const hainan = regionSearch('Китай', 'Хайнань');
  const routes = new TezCatalog();
  const directory = createTezSource({ enabled: true, fetch: async input => directoryResponse(input)! });
  const refs = await directory.references();
  refs.countries.push({ countryId: 330, name: 'Китай' });
  const calls: number[] = [];
  const source = { references: async () => refs, async byCountry({ countryId }: { countryId: number }) {
    calls.push(countryId);
    if (calls.length <= 4) throw new Error('unavailable');
    const names = countryId === 310 ? ['Дубай (DXB)', 'Дубай - город', 'Дубай - Пальма', 'Дубай - Джумейра']
      : countryId === 1104 ? ['Инжекум - Алания'] : ['Китай', 'Хайнань'];
    return names.map((name, i) => ({ name, tourId: i + 1 }));
  } };
  const profiles = [regionSearch('Таиланд', 'Пхукет'), alanya, hainan, regionSearch('Маврикий', 'Порт-Луи'), dubai];
  await routes.refresh(source, profiles, 0, () => {});
  assert.equal(calls.length, 4);
  await routes.refresh(source, profiles, 6 * 3_600_000, () => {});
  assert.equal(calls[4], 310, 'untried route takes precedence even after references refresh');
  const zones = routes.resolve(dubai).routes;
  assert.deepEqual(zones.map(r => r.tourId), [2, 3, 4]);
  const zone = routes.location(zones[1])!;
  assert.equal(tezIntentFits(dubai, { 'stay.country': zone.country, 'stay.region': zone.region,
    'stay.parentRegion': zone.parentRegion }), true);
  assert.deepEqual(routes.resolve(alanya).routes, []);
  assert.deepEqual(routes.resolve(alanya).suggestions, ['Инжекум - Алания']);
  assert.deepEqual(routes.resolve(hainan).routes.map(r => r.tourId), [2]);
  assert.equal(tezIntentFits(hainan, { 'stay.country': 'Китай', 'stay.region': 'Китай' }), false);
  assert.equal(routes.resolve(regionSearch('Хайнань', 'Хайнань')).routes.length, 0);
  const elsewhere = { ...uae, hard: { ...uae.hard, originIds: ['KZN'], destinationIds: undefined },
    intent: { ...uae.intent!, places: [{ country: 'Маврикий', region: null, area: null }] } };
  assert.deepEqual(catalog.resolve(elsewhere).routes, [{ cityId: 900, countryId: 320 }]);
  assert.equal(catalog.resolve({ ...uae, intent: { ...uae.intent!,
    places: [{ country: 'ОАЭ', region: 'Неизвестный', area: null }] } }).routes.length, 0);
  const emirates = fixture(t);
  const setupUae = emirates.open();
  await setupUae.start();
  setupUae.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: uae });
  await setupUae.stop();
  const plans: string[] = [];
  const live = emirates.open({ tez: { enabled: true, filters, attempts: 1, async fetch(input) {
    const url = new URL(String(input));
    if (url.pathname === '/hotel.html') return new Response(null, { status: 404 });
    const p = url.searchParams;
    assert.equal(p.get('countryId'), '310');
    assert.equal(p.get('priceMax'), '110000');
    const tour = Number(p.get('tourId'));
    const name = tour === 311 ? 'Фуджейра' : 'Шарджа';
    plans.push(`${tour}:${p.get('before')}`);
    function offer(region: string, id: number, total: string) {
      const row: unknown[] = structuredClone(payload.data[0]);
      row[0] = p.get('after')!;
      row[5] = [region, 'UAE', id, 911, 'Дубай'];
      row[9] = [[2, 0, 0]];
      row[10] = { ...row[10] as object, total };
      return row;
    }
    return Response.json({ ...payload, arrivalCountryId: 310, data: [
      offer('Дубай', tour, '50000'), offer(name, 888, '60000'), offer(name, tour, '110000.01'),
      ...(tour === 312 ? [offer(name, tour, '109999')] : []),
    ] });
  } } });
  await live.start();
  const cycle = await live.sources.runNow();
  assert.deepEqual(plans, ['311:30.01.2027', '312:30.01.2027', '311:31.01.2027', '312:31.01.2027']);
  assert.equal(cycle.outcomes['row-outside-resort'], 4);
  assert.equal(emirates.alerts.length, 2);
  assert.ok(emirates.alerts.every(alert => alert.text.includes('109 999 ₽')));
  await emirates.openMenu();
  await emirates.click('Мои поиски');
  await emirates.click(/Фуджейра|emirates/u);
  const shown = await emirates.click('Результаты TEZ');
  assert.match(shown, /4\/4[\s\S]*Hotel · Шарджа/u);
  assert.doesNotMatch(shown, /Дубай|Пхукет|Таиланд|110000\.01/u);
  await live.sources.runNow();
  assert.equal(emirates.alerts.length, 2);
  const before = plans.length;
  assert.ok(live.owner.changeProfile({ kind: 'upsert', expectedRevision: 1, profile: { ...uae,
    intent: { ...uae.intent!, must: ['не более 10 минут до моря'] } } }));
  assert.equal((await live.sources.runNow()).outcomes['unsupported-requirement'], 1);
  assert.equal(plans.length, before);
  await emirates.openMenu();
  await emirates.click('Мои поиски');
  await emirates.click(/Фуджейра|emirates/u);
  assert.match(await emirates.click('Результаты TEZ'), /не может проверить.*10 минут до моря/u);
}

test('stopping aborts an active scheduled TEZ request before admission and closes the host', async t => {
  const f = fixture(t);
  const setup = f.open();
  await setup.start();
  setup.owner.changeProfile({ kind: 'upsert', profile, expectedRevision: null });
  await setup.stop();
  let markRequested!: (signal: AbortSignal) => void;
  const requested = new Promise<AbortSignal>(resolve => { markRequested = resolve; });
  const host = f.open({ tez: { enabled: true, filters, attempts: 1, async fetch(_input, init) {
    const signal = init?.signal;
    assert.ok(signal);
    markRequested(signal);
    await delay(60_000, undefined, { signal });
    return Response.json(payload);
  } } });
  await host.start();
  const signal = await requested;
  const pending = host.sources.runNow();
  assert.equal(await host.stop(), 'stopped');
  assert.equal(signal.aborted, true);
  assert.equal((await pending).status, 'stopped');
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
});

test('manual previews are read-only, explicit imports deduplicate and Telegram lookup is scoped before dispatch', async t => {
  const f = fixture(t);
  let approvals = 0;
  let rpcCalls = 0;
  let permission = true;
  let revokeOnRead = false;
  let revokeAfterResolution = false;
  const peer = new Api.InputPeerChannel({ channelId: returnBigInt(17), accessHash: returnBigInt(42) });
  const client = { floodSleepThreshold: 0, async invoke(request: unknown) {
    rpcCalls++;
    assert.ok(request instanceof Api.channels.GetMessages);
    assert.equal(String(request.channel instanceof Api.InputChannel && request.channel.channelId), '17');
    assert.deepEqual(request.id.map(id => id instanceof Api.InputMessageID && id.id), [5]);
    if (revokeOnRead) permission = false;
    return { messages: [new Api.Message({ id: 5, peerId: new Api.PeerChannel({ channelId: peer.channelId }),
      date: 1, message: 'Тур в Турцию. Цена 50000 ₽' })] };
  } } as unknown as TelegramSourceClient;
  const host = f.open({ approvedTelegram(target) {
    approvals++;
    if (target.kind !== 'peer' || target.value !== '-10017') return undefined;
    let checks = 0;
    return { client, peer, authorized() {
      if (++checks === 3 && revokeAfterResolution) queueMicrotask(() => { permission = false; });
      return permission;
    } };
  } });
  await host.start();
  const { manual } = host.sources;
  const link = { kind: 'link', value: 'https://telegram.me/c/17/5' } as const;
  assert.equal((await manual.preview({ ...actor, chatId: 102 }, link)).status, 'unauthorized');
  assert.equal((await manual.import({ ...actor, ownerUserId: 102 }, link)).status, 'unauthorized');
  assert.equal(approvals, 0);
  assert.equal((await manual.preview(actor, { kind: 'link', value: 'https://example.invalid/post/5' })).status, 'reference-only');
  assert.equal((await manual.import(actor, { ...link, value: 'https://t.me/c/18/5' })).status, 'reference-only');
  assert.equal((await manual.import(actor, { ...link, value: 'https://t.me/c/17/5?comment=9' })).status, 'invalid-input');
  assert.equal(rpcCalls, 0);
  assert.equal((await manual.preview(actor, link)).status, 'ready');
  revokeAfterResolution = true;
  assert.deepEqual(await manual.preview(actor, link), {
    status: 'reference-only', fields: [], gaps: ['Доступный текст объявления'],
  });
  permission = true;
  assert.deepEqual(await manual.import(actor, link), { status: 'reference-only' });
  revokeAfterResolution = false;
  permission = true;
  const paste = { kind: 'text', value: 'Цена 50000 ₽ и отдых в Турции' } as const;
  assert.equal((await manual.preview(actor, paste)).status, 'ready');
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 0);
  revokeOnRead = true;
  assert.equal((await manual.import(actor, link)).status, 'reference-only');
  revokeOnRead = false;
  permission = true;
  const imported = await manual.import(actor, link);
  assert.equal(imported.status, 'admitted');
  assert.deepEqual('revision' in imported && imported.revision?.post,
    { source: 'telegram.mtproto', peerId: '-10017', messageId: '5' });
  await manual.import(actor, paste);
  await manual.import(actor, paste);
  await f.until(() => f.scalar('SELECT count(*) FROM parse_results') === 2);
  assert.equal(f.parses(), 2);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 2);
  f.revoke();
  assert.equal((await manual.import(actor, link)).status, 'unauthorized');
});

const cbrXml = (date: string, rate: string) => new Response(
  '<ValCurs Date="' + date + '"><Valute><CharCode>EUR</CharCode>' +
  '<Nominal>1</Nominal><Value>' + rate + '</Value></Valute></ValCurs>');

const budgetQuery = "SELECT json_extract(match,'$.status') FROM matches WHERE profile='budget'";

function budgetFixture(t: TestContext) {
  return fixture(t, ({ profile, offer }) => {
    if (profile.kind !== 'native') return undefined;
    const { terms, contributions } = offer;
    return {
      inputs: [contributions[0]], currency: 'RUB',
      trip: { tripType: 'hotel', lodging: { checkInDate: terms.checkInDate!, checkOutDate: terms.checkOutDate! },
        destinationId: terms.destinationId, boardAndExtrasId: terms.boardAndExtrasId },
      jointAvailabilityEvidenceId: 'availability',
      allocations: [{ id: 'room', quoteIndex: 0, travelerIds: ['a'], bookingUnitId: 'room',
        quoteScopeId: 'stay', applicabilityEvidenceId: 'checkout', supplements: [],
        rooms: [{ profileRoomId: 'r', propertyId: 'property-1', roomId: 'double', occupancyId: 'two-adults',
          mealPlanId: 'room-only', evidenceId: 'capacity', capacity: { kind: 'verified' } }],
        ageCategories: (['check-in', 'check-out'] as const).map(checkpoint =>
          ({ checkpoint, travelerId: 'a', categoryId: 'adult', evidenceId: 'tariff', rule: { kind: 'verified' } })) }],
    };
  }, message => {
    const result = parsed(message);
    const quote = result.candidates[0].terms.quote!;
    quote.eligibility = { kind: 'unrestricted' };
    if (message.revision.post.peerId === '2' && quote.original.kind === 'exact') quote.original.amount.currency = 'RUB';
    return result;
  });
}

const budgetProfile: SearchProfile = { ...profile, id: 'budget',
  hard: { totalBudget: { currency: 'RUB', amount: '12000' } } };

test('persisted RUB budget recovers across failures, UTC rollover, repeated rates and SQLite restart', async t => {
  const f = budgetFixture(t);
  let response = () => new Response('', { status: 503 });
  const options = { cbr: { attempts: 1, currencies: ['EUR'], fetch: async () => response() } };
  const host = f.open(options);
  await host.start();
  host.owner.changeProfile({ kind: 'upsert', profile: budgetProfile, expectedRevision: null });
  host.owner.changeProfile({ kind: 'upsert', profile: { ...budgetProfile, id: 'unrelated',
    hard: { totalBudget: { currency: 'EUR', amount: '1000' } } }, expectedRevision: null });
  host.ingest.acceptMessage(raw());
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  response = () => cbrXml('14.12.2026', '90');
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar("SELECT state FROM jobs WHERE json_extract(payload,'$.profileId')='budget'") === 'done');
  assert.equal(f.scalar(budgetQuery), 'eligible',
    String(f.scalar("SELECT match FROM matches WHERE profile='budget'")));
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 0);

  f.setTime('2026-12-15T00:00:00Z');
  assert.equal((await host.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar(budgetQuery) === 'needs-evidence');
  response = () => cbrXml('15.12.2026', '110');
  await host.stop();
  const restarted = f.open(options);
  await restarted.start();
  assert.equal(restarted.sources.diagnostics()?.outcomes['cbr-budget-reevaluations-queued'], 1);
  await f.until(() => f.scalar(budgetQuery) === 'ineligible');
  assert.equal((await restarted.sources.runNow()).outcomes['cbr-budget-reevaluations-queued'], 0);
  assert.equal(f.scalar("SELECT json_extract(match,'$.estimate.total.amount') FROM matches WHERE profile='budget'"), '13200');
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 1);
  assert.equal(f.scalar('SELECT count(*) FROM observations'), 1);
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), 0);
  assert.equal(f.scalar("SELECT attempts FROM jobs WHERE kind='evaluate' AND json_extract(payload,'$.profileId')='unrelated'"), 1);
  assert.equal(restarted.owner.listProfiles().find(row => row.profileId === 'budget')?.revision, 1);
  assert.equal(f.parses(), 1);
  await restarted.stop();
  const unchanged = f.open(options);
  await unchanged.start();
  assert.equal(unchanged.sources.diagnostics()?.outcomes['cbr-budget-reevaluations-queued'], 0);
});

function astraFixture(t: TestContext) {
  const parsing = createStage1HostPorts();
  const stage1 = parsing.parsing.parser;
  const parse = Object.assign(async (message: RawSourceMessage) => {
    const outcome = await stage1.parse(message, { signal: new AbortController().signal });
    assert.equal(outcome.status, 'result');
    assert.notEqual(outcome.result.status, 'retryable-failure');
    return outcome.result as ReturnType<typeof parsed>;
  }, { version: stage1.version });
  return { ...fixture(t, undefined, parse, {
    ...parsing.matching, ...readProductionPricing(undefined),
  }), parserVersion: stage1.version };
}

test('Astra scopes supplier terms and fences the original booking cutoff in SQLite', async t => {
  const f = astraFixture(t);
  const host = f.open(readProductionSources({}));
  await host.start();
  const household: SearchProfile = { ...childProfile, travelers: [
    ...childProfile.travelers, { ...childProfile.travelers[0], id: 'b' },
  ], rooms: [{ id: 'family', travelerIds: ['a', 'b', 'c'] }], hard: {
    tripTypes: ['package'], destinationIds: ['HKT'],
    departureDates: { from: '2027-01-29', to: '2027-01-29' },
    totalBudget: { amount: '90000', currency: 'RUB' },
  }, showPotentialOffers: true, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } };
  assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: household, expectedRevision: null }));
  assert.ok(host.owner.changeProfile({ kind: 'upsert', expectedRevision: null, profile: {
    ...household, id: 'off-no-cap', showPotentialOffers: false,
    hard: { ...household.hard, totalBudget: undefined },
  } }));
  const capture = (id: number, amount: string, basis: string, clause: string, departure = '29.01.2027') =>
    normalizeTelegramMessage(new Api.Message({
      id, peerId: new Api.PeerChannel({ channelId: returnBigInt(1002) }), date: Date.parse('2026-12-14T21:00:00Z') / 1000,
      message: `🔥 Пхукет, снова есть хороший вариант на конец января!\nТур: Пхукет из Москвы; вылет ${departure}; ${amount} ₽ ${basis}.\n${clause}\nБронь https://island.example/phuket`,
    }), '2026-12-14T21:29:00Z');
  const pair = 'за двоих взрослых';
  const group = 'за группу из 2 взрослых и 1 ребёнка за весь период';
  const cases = [
    [228, '98 328', pair, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [229, '98 329', pair, 'Тариф для молодожёнов.', 'needs-evidence', false],
    [230, '98 330', pair, 'Отель принимает гостей от 16 лет.', 'ineligible', false],
    [231, '98 331', pair, 'Все места уже распроданы.', 'ineligible', false],
    [220, '98 320', pair, 'Цена для ребёнка по запросу.', 'needs-evidence', true],
    [232, '98 332', pair, 'Экскурсию на Симиланы продают только на месте.', 'needs-evidence', true],
    [233, '98 333', pair, 'В стоимость включены только завтраки.', 'needs-evidence', true],
    [234, '98 334', pair, 'В отеле бассейн и горки. С детьми не соскучитесь.', 'needs-evidence', true],
    [235, '98 335', group, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [236, '98 336', pair, 'Акция закончилась вчера.', 'ineligible', false],
    [237, '98 337', pair, 'Бронь до 20 декабря.', 'needs-evidence', true],
    [238, '98 338', 'за номер за ночь', 'В номере размещают не более двух гостей.', 'ineligible', false],
    [239, '98 339', 'за 2 взрослых и 1 ребёнка', '', 'needs-evidence', false],
    [240, '88 340', group, 'Цена при оплате картой клуба «Пальма».', 'needs-evidence', false],
    [241, '98 341', pair, 'Бронь до следующей пятницы.', 'needs-evidence', false],
    [242, '98 342', pair, 'Бронь до 13 декабря.', 'ineligible', false],
    [244, '98 344', pair, 'Отель 18+.', 'ineligible', false],
    [245, '98 345', pair, 'Стоп-сейл.', 'ineligible', false],
  ] as const;
  const byPost = (id: number) => `FROM matches m JOIN appearances a ON a.version=m.version AND a.active=1
    WHERE json_extract(a.offer,'$.contributions[0].ref.revision.post.messageId')='${id}'`;
  const idle = () => f.scalar("SELECT count(*) FROM jobs WHERE kind IN ('parse','publish','evaluate') AND state IN ('pending','leased')") === 0;
  let receipts = 0;
  for (const [index, [id, amount, basis, clause, status, shouldNotify]] of cases.entries()) {
    f.setTime(`2026-12-14T21:${30 + index}:00Z`);
    host.ingest.acceptMessage(capture(id, amount, basis, clause));
    await f.until(() => idle() && f.scalar('SELECT count(*) ' + byPost(id)
      + " AND m.profile IN ('family','off-no-cap')") === 2, `Post ${id} committed: ${clause}`);
    for (const value of [household.id, 'off-no-cap']) {
      assert.equal(f.scalar("SELECT json_extract(m.match,'$.status') " + byPost(id) + ` AND m.profile='${value}'`), status, clause);
      assert.equal(Boolean(f.scalar("SELECT json_type(m.match,'$.indicative') " + byPost(id) + ` AND m.profile='${value}'`)),
        shouldNotify, clause);
    }
    if (shouldNotify) {
      receipts++;
      await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === receipts);
      const sent = f.notifications.at(-1)!;
      assert.match(sent, /Ориентировочный вариант/);
      assert.ok(sent.includes(`https://t.me/c/1002/${id}`));
      assert.doesNotMatch(sent, /off-no-cap/);
    }
  }
  assert.equal(f.scalar('SELECT count(*) FROM delivery'), receipts);
  assert.equal(f.sends(), receipts);
  assert.equal(f.scalar("SELECT json_extract(m.match,'$.indicative.validUntil') " + byPost(237) + " AND m.profile='family'"),
    '2026-12-20T00:00:00Z');

  const digest: SearchProfile = { ...household, id: 'deadline-digest', hard: { ...household.hard,
    departureDates: { from: '2027-01-30', to: '2027-01-30' } },
  notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '21:50' } } };
  assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: digest, expectedRevision: null }));
  const expiring = capture(243, '98 343', pair, 'Бронь до 20 декабря.', '30.01.2027');
  host.ingest.acceptMessage(expiring);
  await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
  await host.stop();
  let now = Date.parse('2026-12-19T23:59:59Z');
  const store = new TravelStore(f.path, { clock: () => now });
  try {
    const lease = store.claimDelivery('101');
    assert.ok(lease);
    const { versionId, matches: refs } = lease;
    const details = store.hydrateDeliveryOffer('101', '101', lease, versionId, refs);
    assert.ok(details);
    const cards = [{ lease, versionId, refs, matches: details.matches.map(value => value.match) }];
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), true);
    now = Date.parse('2026-12-20T00:00:00Z');
    assert.equal(store.hydrateDeliveryOffer('101', '101', lease, versionId, refs), null);
    assert.equal(store.confirmDeliverySubmission('101', '101', cards), false);
    assert.deepEqual(store.pageOwnerOfferDetails('101', { profileId: digest.id }).offers, []);
  } finally {
    store.close();
  }
  f.setTime('2026-12-23T21:52:00Z');
  const restarted = f.open(readProductionSources({}));
  await restarted.start();
  restarted.ingest.acceptMessage({ ...expiring, observedAt: '2026-12-23T21:51:00Z' });
  await f.until(() => idle() && f.scalar("SELECT count(*) FROM raw_observations WHERE json_extract(message,'$.revision.post.messageId')='243'") === 2);
  assert.equal(f.sends(), receipts);
  assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), receipts);
  await restarted.stop();
});

test('Astra production pricing evaluates committed family quotes, budget fences and potential cards', async t => {
  const cases = ['exact', 'calculated', 'over', 'unknown-child', 'missing-fees', 'missing-occupancy', 'unknown-departure', 'minimum-over', 'wrong-anchor', 'sibling-proof', 'contradictory-fees', 'conflicting-reviews',
    'fee-exception', 'tariff-exception', 'inventory-negation', 'party-exception', 'supplier-expired', 'direction-exception',
    'struck-price', 'struck-inventory', 'struck-eligibility', 'struck-fees', 'past-trip', 'cutoff-exact', 'cutoff-floor'] as const;
  const stage1 = createStage1HostPorts().stage1;
  const parse = Object.assign(async (message: RawSourceMessage) => {
    const outcome = await stage1.parse(message, { signal: new AbortController().signal });
    assert.equal(outcome.status, 'result');
    assert.notEqual(outcome.result.status, 'retryable-failure');
    return outcome.result as ReturnType<typeof parsed>;
  }, { version: stage1.version });
  const entries = await Promise.all(cases.map(async (kind, i) => {
    const big = kind === 'calculated';
    const minimum = kind === 'unknown-child' || kind === 'minimum-over' || kind === 'cutoff-floor';
    const amount = kind === 'over' ? '270 000' : kind === 'minimum-over' ? '130 000'
      : minimum ? '90 000' : big ? '3 000' : '220 000';
    const party = { adults: big ? 4 : 2, children: 1 };
    const priced = amount + (big ? ' €' : ' ₽') + (minimum ? ' за взрослого' : ' за группу') + ' за весь период';
    const composition = kind === 'party-exception'
      ? 'Группа из 2 взрослых и 1 ребёнка приведена для примера. Цена относится к составу 4 взрослых и 1 ребёнок.'
      : big ? 'Группа из 4 взрослых и 1 ребёнка.' : 'Группа из 2 взрослых и 1 ребёнка.';
    const familyRoom = 'Семейный номер для 2 взрослых и 1 ребёнка.';
    const doubleRoom = 'Второй номер для 2 взрослых без детей.';
    const inventory = kind === 'inventory-negation' ? 'Номер пока не доступен по этому тарифу.' : big ? 'Оба номера доступны вместе по этому тарифу.' : 'Номер доступен по этому тарифу.';
    const applicability = kind === 'tariff-exception'
      ? 'Тариф общедоступен, однако применяется исключительно при оплате картой поставщика.'
      : 'Тариф общедоступен и применим к указанному размещению.';
    const adults = 'Допустимый возраст взрослых 18–99 лет на протяжении поездки.';
    const children = 'Допустимый возраст детей 2–11 лет на протяжении поездки.';
    const fees = kind === 'fee-exception' ? 'Цена включает все сборы, кроме курортного сбора, взимаемого при заселении.'
      : kind === 'missing-fees' ? 'Сборы уточняйте.' : 'Цена включает все сборы. Дополнительных платежей в рамках предложения нет.';
    const directionClaim = kind === 'direction-exception' ? 'Тариф не включает перелёт туда-обратно.'
      : 'Тариф включает перелёт туда-обратно.';
    const hasDirection = kind === 'direction-exception' || kind === 'exact';
    const extra = hasDirection ? [directionClaim]
      : kind === 'supplier-expired' ? ['Предложение действует до 14.12.2026 21:15 UTC.']
        : kind === 'contradictory-fees' ? ['Топливный сбор оплачивается отдельно.'] : [];
    const near = kind === 'cutoff-exact' || kind === 'cutoff-floor';
    const first = kind === 'past-trip' ? '2026-12-10' : near ? '2026-12-15' : '2027-02-01';
    const last = kind === 'past-trip' ? '2026-12-13' : near ? '2026-12-22' : '2027-02-08';
    const flight = kind === 'unknown-departure' ? '' : `вылет ${first}; обратно ${last}; `
      + (kind === 'direction-exception' ? '' : 'туда-обратно; ');
    const text = [`Тур: Египет; ${flight}заезд ${first}; выезд ${last}; ${priced}`,
      composition, familyRoom, ...(big ? [doubleRoom] : []), inventory, applicability, adults, children,
      ...(kind === 'sibling-proof' ? [''] : []), fees, ...extra].join('\n');
    const marked = new Map([
      ['struck-price', amount], ['struck-inventory', inventory], ['struck-eligibility', applicability], ['struck-fees', fees],
    ]).get(kind);
    const observedAt = '2026-12-14T21:00:00Z';
    const message = normalizeTelegramMessage(new Api.Message({
      id: 1, peerId: new Api.PeerChannel({ channelId: returnBigInt(i + 1) }),
      message: text, date: Date.parse(kind === 'past-trip' ? '2026-12-09T12:00:00Z' : observedAt) / 1000,
      media: kind === 'struck-fees' || kind === 'struck-eligibility' ? new Api.MessageMediaPhoto({}) : undefined,
      // A single interior code unit is enough to invalidate a statement.
      entities: marked ? [new Api.MessageEntityStrike({ offset: text.indexOf(marked) + 1, length: 1 })] : [],
    }), observedAt);
    const { revision } = message;
    const field = message.caption === undefined ? 'text' : 'caption';
    const result = await parse(message);
    assert.equal(result.candidates.length, 1, kind);
    const [candidate] = result.candidates;
    const source: AttributedCandidate = { ref: { revision, parserVersion: result.parserVersion, candidateIndex: 0 }, candidate };
    assert.equal(candidate.terms.quote?.eligibility.kind, 'unknown');
    assert.equal(candidate.terms.quote.feeCoverage, 'unknown');
    assert.equal(candidate.terms.quote.quotedParty, undefined);
    assert.equal(candidate.terms.quote.basis.kind, minimum ? 'adult' : 'group');
    function locator(value: string) {
      const start = text.indexOf(value);
      assert.ok(start >= 0);
      return { kind: 'text' as const, field, span: { start, end: start + value.length } };
    }
    const anchor = candidate.quoteEvidence?.original.locators[0];
    assert.equal(anchor?.kind, 'text');
    const { kind: locatorKind, field: anchorField, span } = anchor;
    const attestation = {
      publicPost: `https://t.me/fixture_supplier_${i + 1}/1`, candidateDigest: familyCandidateDigest(source), reviewedAt: message.observedAt,
      quote: {
        original: kind === 'wrong-anchor' ? locator(applicability) : { kind: locatorKind, field: anchorField, span },
        validUntil: '2026-12-16T00:00:00Z',
        applicability: locator(applicability),
        ...(hasDirection && { direction: { value: 'round-trip', evidence: locator(directionClaim) } }),
        party: minimum ? undefined : { value: party, evidence: locator(composition) },
        allChargesIncluded: kind === 'missing-fees' ? undefined : locator(fees),
      },
      household: { ...party, evidence: locator(composition) }, inventory: locator(inventory),
      adultAge: { min: 18, max: 99, evidence: locator(adults) }, childAge: { min: 2, max: 11, evidence: locator(children) },
      rooms: [
        ...(big ? [{ propertyId: 'fixture-hotel', roomId: 'double', occupancyId: 'two-adults', adults: 2, children: 0,
          evidence: locator(doubleRoom) }] : []),
        { propertyId: 'fixture-hotel', roomId: 'family', occupancyId: 'two-plus-one', adults: 2, children: 1,
          evidence: locator(familyRoom) },
      ],
      quoteScopeId: 'fixture-' + kind,
    };
    return { kind, message, attestation };
  }));

  function household(id: string, adults: number, showPotentialOffers = false): SearchProfile {
    const adultsInHousehold = Array.from({ length: adults }, (_, i) => ({
      id: 'a' + i, role: 'adult' as const, age: { kind: 'age' as const, years: 35, asOf: '2027-02-01' },
    }));
    const travelers = [...adultsInHousehold, { id: 'c', role: 'child' as const,
      age: { kind: 'age' as const, years: 7, asOf: '2027-02-01' } }];
    return { ...profile, id, travelers, showPotentialOffers, notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
      hard: { departureDates: { from: '2027-02-01', to: '2027-02-20' },
        totalBudget: { amount: adults === 4 ? '350000' : '240000', currency: 'RUB' } },
      rooms: adults === 4 ? [{ id: '1', travelerIds: ['a0', 'a1'] }, { id: '2', travelerIds: ['a2', 'a3', 'c'] }]
        : [{ id: '1', travelerIds: ['a0', 'a1', 'c'] }],
    };
  }

  const manifest = entries.filter(({ kind }) => kind !== 'missing-occupancy').flatMap(({ kind, attestation }) =>
    kind === 'conflicting-reviews' ? [attestation, { ...attestation, quoteScopeId: 'second-review' }] : [attestation]);
  const appliedPeers = new Map<string, string>();
  const pricing = readProductionPricing(JSON.stringify(manifest), username => appliedPeers.get(username));
  const f = fixture(t, undefined, parse, pricing);
  let fxDay = '14.12.2026';
  const cbr = { currencies: ['EUR'], fetch: async () => cbrXml(fxDay, '100') };
  const host = f.open({ cbr });
  await host.start();
  const small = household('small', 2, true);
  for (const value of [small, household('large', 4, true), household('strict', 2),
    { ...household('other-hard', 2, true), hard: { ...small.hard, originAirports: ['LED'] } }]) {
    assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: value, expectedRevision: null }));
  }
  for (const { kind, message } of entries) {
    if (kind !== 'cutoff-exact' && kind !== 'cutoff-floor') host.ingest.acceptMessage(message);
  }
  await f.until(() => f.scalar("SELECT count(*) FROM matches WHERE profile IN ('small','large','strict','other-hard')") === (cases.length - 3) * 4);
  assert.equal(f.scalar("SELECT count(*) FROM inbox WHERE message LIKE '%MessageEntityStrike%'"), 4);
  const db = new Database(f.path, { readonly: true });
  t.after(() => db.close());
  const match = (kind: typeof cases[number], profileId = 'small') => {
    const peer = entries.find(entry => entry.kind === kind)!.message.revision.post.peerId;
    const row = db.prepare("SELECT m.match FROM matches m JOIN versions v ON m.version=v.id AND m.generation=v.generation "
      + "JOIN appearances a ON a.version=v.id AND a.active=1 WHERE m.profile=? "
      + "AND json_extract(a.offer,'$.contributions[0].ref.revision.post.peerId')=?").pluck().get(profileId, peer);
    return typeof row === 'string' ? JSON.parse(row) as OfferMatch : undefined;
  };
  for (const [kind, status, estimate] of [
    ['exact', 'eligible', 'confirmed'], ['over', 'ineligible', 'confirmed'], ['minimum-over', 'ineligible', 'lower-bound'],
    ['unknown-child', 'needs-evidence', 'lower-bound'], ['missing-fees', 'needs-evidence', 'lower-bound'],
    ['missing-occupancy', 'needs-evidence', 'unknown'], ['wrong-anchor', 'needs-evidence', 'unknown'],
    ['sibling-proof', 'needs-evidence', 'unknown'], ['contradictory-fees', 'needs-evidence', 'unknown'],
    ['conflicting-reviews', 'needs-evidence', 'unknown'], ['fee-exception', 'needs-evidence', 'unknown'],
    ['tariff-exception', 'needs-evidence', 'unknown'], ['inventory-negation', 'needs-evidence', 'unknown'],
    ['party-exception', 'needs-evidence', 'unknown'], ['supplier-expired', 'needs-evidence', 'unknown'],
    ['direction-exception', 'needs-evidence', 'unknown'],
    ['struck-price', 'needs-evidence', 'unknown'], ['struck-inventory', 'needs-evidence', 'unknown'],
    ['struck-eligibility', 'needs-evidence', 'unknown'], ['struck-fees', 'needs-evidence', 'unknown'],
    ['past-trip', 'ineligible', 'unknown'],
  ] as const) {
    assert.equal(match(kind)?.status, status, kind);
    assert.equal(match(kind)?.estimate.status, estimate, kind);
  }
  const calculated = match('calculated', 'large');
  assert.equal(calculated?.status, 'eligible');
  assert.equal(calculated.estimate.status, 'calculated');
  assert.deepEqual(calculated.estimate.total, { amount: '300000', currency: 'RUB' });
  assert.equal(calculated.estimate.inputs[0].candidate.terms.quote?.eligibility.kind, 'unknown');
  assert.deepEqual(calculated.estimate.allocations[0].roomParties, [{ adults: 2, children: 0 }, { adults: 2, children: 1 }]);
  assert.equal(match('unknown-departure'), undefined);
  assert.equal(host.owner.listOffers({ profileId: 'small' }).offers.length, 1);
  let viewTime = f.clock;
  const verify = new TravelStore(f.path, { clock: () => viewTime(), familyReviewCurrent: pricing.familyReviewCurrent,
    rubBudgetRate: (currency, asOf) => matchingRate(host.sources.rateFor, currency, 'RUB', asOf) });
  const display = () => verify.pageOwnerOfferDetails('101', { profileId: 'small' }).offers;
  try {
    const potential = display().filter(card => card.matches[0].match.status === 'needs-evidence');
    assert.equal(potential.length, 2);
    assert.equal(match('exact', 'large')?.status, 'ineligible');
    assert.equal(match('exact', 'large')?.reasons.some(reason => reason.constraint === 'familySuitability' && reason.outcome === 'unmet'), true);
    assert.ok(verify.pageOwnerOfferDetails('101', { profileId: 'large' }).offers.every(
      card => card.matches[0].match.status === 'eligible'));
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'strict' }).offers.length, 1);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'other-hard' }).offers.length, 0);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'small', history: true }).offers.length, 1);
    const rendered = projectOfferCard(offerCardInput(potential[0])).body;
    assert.match(rendered, /потенциальный вариант, бюджет не подтверждён/);
    assert.doesNotMatch(rendered, /Бронирование/);
    const ports = createSQLiteBotPorts(verify, { ownerUserId: () => 101, configuredChatId: () => 101 }, {
      previewManualImport: async () => ({ fields: [], gaps: [] }),
      diagnostics: async () => '',
    });
    const best = verify.pageOwnerOfferDetails('101', { profileId: 'small', order: 'best' }).offers;
    assert.equal(best[0].matches[0].match.status, 'eligible');
    const reviewedVersion = best[0].selection.versionId;
    const manifestPath = join(f.path, '..', 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const audit = auditQuotes(f.path, reviewedVersion, manifestPath, '2026-12-14T21:30:00Z');
    assert.equal(audit[0].validationScope, 'committed-structure-only');
    assert.deepEqual(audit[0].quoteLocator, entries[0].attestation.quote.original);
    assert.equal(audit[0].reviews[0].evidence, 'resolved');
    for (const [kind, verdict] of [
      ['fee-exception', 'unresolved'], ['tariff-exception', 'unresolved'], ['inventory-negation', 'unresolved'],
      ['party-exception', 'unresolved'], ['supplier-expired', 'expired'], ['direction-exception', 'unresolved'],
      ['conflicting-reviews', 'conflict'], ['past-trip', 'expired'],
      ['struck-price', 'unresolved'], ['struck-inventory', 'unresolved'],
      ['struck-eligibility', 'unresolved'], ['struck-fees', 'unresolved'],
    ] as const) {
      const versionId = match(kind)!.versionId;
      const inspected = auditQuotes(f.path, versionId, manifestPath, '2026-12-14T21:30:00Z')[0];
      assert.ok(inspected.reviews.every(row => row.evidence === verdict), kind);
    }
    const capped = auditQuotes(f.path, match('supplier-expired')!.versionId, manifestPath, '2026-12-14T21:10:00Z')[0];
    assert.deepEqual(capped.reviews[0], { evidence: 'resolved', validUntil: '2026-12-14T21:15:00Z' });
    assert.ok(auditQuotes(f.path, 'recent').length <= 12);
    assert.equal(auditQuotes(f.path, reviewedVersion, manifestPath, '2026-12-16T00:00:00Z')[0].reviews[0].evidence, 'expired');
    assert.doesNotMatch(JSON.stringify(audit), /Тариф|fixture_supplier|-100|dateOfBirth/);
    viewTime = () => Date.parse('2026-12-16T00:00:00Z');
    assert.equal(display().length, 0);
    assert.equal(verify.pageOwnerOfferDetails('101', { profileId: 'small', history: true }).offers.length, 1);
    viewTime = f.clock;
    const comparable = [best[0], potential[0]].map(card => offerCardInput(card).actionId!);
    const comparison = await ports.offers.compare(actor, comparable);
    assert.match(comparison, /Ориентировочное сравнение[\s\S]*220000 RUB[\s\S]*бюджет не подтверждён/);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 1
      && f.scalar("SELECT count(*) FROM delivery WHERE state='pending'") === 1);
    const pending = f.scalar("SELECT version FROM delivery WHERE state='pending'");
    const pendingCard = verify.pageOwnerOfferDetails('101').offers.find(card => card.selection.versionId === pending)!;
    const pendingInput = offerCardInput(pendingCard);
    const pendingAlias = 'fixture_supplier_' + pendingCard.offer.contributions[0].ref.revision.post.peerId.slice(4);
    assert.ok(await ports.offers.get(actor, pendingInput.actionId!));
    appliedPeers.set(pendingAlias, '-100999');
    assert.equal(await ports.offers.get(actor, pendingInput.actionId!), null);
    assert.match(await ports.offers.compare(actor, [pendingInput.actionId!]), /недоступно/);
    const change = await ports.mutate(actor, { kind: 'offer-disposition', id: pendingInput.actionId!, disposition: 'favorite' }, 'late-alias');
    assert.notEqual(change.status, 'applied');
    assert.ok(verify.pageOwnerOfferDetails('101', { history: true }).offers.some(card => card.selection.versionId === pending));
    f.setTime('2026-12-14T21:31:00Z');
    await delay(100);
    assert.equal(f.sends(), 1);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0"), 1);
    appliedPeers.delete(pendingAlias);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'") === 2);
    assert.equal(f.scalar('SELECT count(*) FROM delivery'), 2);

    assert.ok(host.owner.changeProfile({ kind: 'upsert', profile: { ...small, showPotentialOffers: false }, expectedRevision: 1 }));
    assert.equal(display().length, 0);
    await f.until(() => display().length === 1);
    await host.stop();
    const restarted = f.open({ cbr });
    await restarted.start();
    assert.equal(display().length, 1);
    assert.equal(f.scalar('SELECT count(*) FROM delivery'), 2);

    const cutoffProfile: SearchProfile = {
      ...household('cutoff', 2, true),
      hard: { ...small.hard, departureDates: { from: '2026-12-15', to: '2026-12-15' } },
      notifications: { timeZone: 'UTC', mode: { kind: 'digest', localTime: '00:00' } },
    };
    assert.ok(restarted.owner.changeProfile({ kind: 'upsert', profile: cutoffProfile, expectedRevision: null }));
    for (const { kind, message } of entries) {
      if (kind === 'cutoff-exact' || kind === 'cutoff-floor') restarted.ingest.acceptMessage(message);
    }
    await f.until(() => match('cutoff-exact', 'cutoff')?.status === 'eligible' && match('cutoff-floor', 'cutoff')?.status === 'needs-evidence');
    const cutoffCards = verify.pageOwnerOfferDetails('101', { profileId: 'cutoff' }).offers;
    const cutoffExact = cutoffCards.find(card => card.matches[0].match.status === 'eligible')!;
    const cutoffFloor = cutoffCards.find(card => card.matches[0].match.status === 'needs-evidence')!;
    const exactReview = cutoffExact.matches[0].match.estimate;
    assert.equal(exactReview.status, 'confirmed');
    assert.equal(exactReview.quoteReview?.validUntil, '2026-12-15T00:00:00Z');
    const atCutoff = Date.parse('2026-12-15T00:00:00Z');
    const scope = { ownerId: '101', profileId: 'cutoff', profileRevision: 1, asOf: '2026-12-14T21:31:00Z' };
    assert.equal(hasStoredBudgetMatch(f.path, scope, cutoffFloor.offer, pricing.familyReviewCurrent, atCutoff - 1), true);
    await f.until(() => f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0") === 1);
    assert.equal(auditQuotes(f.path, cutoffExact.selection.versionId, manifestPath, '2026-12-14T23:59:59Z')[0].reviews[0].evidence, 'resolved');

    f.setTime('2026-12-15T00:00:00Z');
    assert.equal(hasStoredBudgetMatch(f.path, scope, cutoffFloor.offer, pricing.familyReviewCurrent, atCutoff), false);
    assert.deepEqual(restarted.owner.listOffers({ profileId: 'cutoff' }).offers, []);
    assert.deepEqual(verify.pageOwnerOfferDetails('101', { profileId: 'cutoff' }).offers, []);
    assert.equal(verify.getOwnerOfferDetails('101', cutoffExact.selection, true, 'cutoff')?.matches[0].match.status, 'eligible');
    assert.equal(auditQuotes(f.path, cutoffExact.selection.versionId, manifestPath, '2026-12-15T00:00:00Z')[0].reviews[0].evidence, 'expired');
    await delay(100);
    assert.equal(f.sends(), 2);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='pending' AND attempts=0"), 1);
    await restarted.stop();

    f.setTime('2026-12-15T00:00:01Z');
    const fxDisabled = f.open();
    await fxDisabled.start();
    assert.equal(match('calculated', 'large')?.status, 'eligible');
    assert.equal(fxDisabled.owner.listOffers({ profileId: 'large' }).offers.length, 0);
    const historical = verify.pageOwnerOfferDetails('101', { profileId: 'large', history: true }).offers[0];
    assert.match(await ports.offers.compare(actor, [offerCardInput(historical, true).actionId!]),
      /История[\s\S]*номера 2\+0 \/ 2\+1[\s\S]*100 RUB \(2026-12-14\)/);
    await fxDisabled.stop();

    fxDay = '13.12.2026';
    const next = f.open({ cbr }, undefined, readProductionPricing(JSON.stringify(manifest.filter(row => row.household.adults === 4))));
    await next.start();
    await f.until(() => match('exact')?.estimate.status === 'unknown'
      && match('calculated', 'large')?.estimate.status === 'unknown');
    assert.equal(display().length, 0);
    assert.equal(f.scalar("SELECT count(*) FROM delivery WHERE state='receipt'"), 2);
    await next.stop();
  } finally {
    verify.close();
  }
});

test('Astra TEZ consent, DOB and single-room fences keep persisted composition evidence private', async t => {
  const f = fixture(t);
  const otherAdult = { ...childProfile.travelers[0], id: 'b' };
  const family = { ...childProfile, tezFamilyConsent: true, travelers: [...childProfile.travelers, otherAdult],
    intent: { summary: 'Таиланд', must: [], prefer: [], keywords: ['Таиланд'],
      places: [{ country: 'Таиланд', region: null, area: null }] },
    hard: { ...childProfile.hard, departureDates: { from: '2027-01-01', to: '2027-01-20' } },
    showPotentialOffers: true, notifications: { timeZone: 'UTC', mode: { kind: 'instant' as const } },
    rooms: [{ id: 'r', travelerIds: ['a', 'b', 'c'] }] };
  const secondFamily = { ...family, id: 'ka-second-family', travelers: family.travelers.map(person =>
    person.role === 'child' ? { ...person, age: { kind: 'dob' as const, dateOfBirth: '2017-04-02' } } : person) };
  const scope = { cityId: 521, countryId: 12695, accommodationId: 876543, adults: 2, children: 1 };
  const options = readProductionSources({
    TRIP_TEZ: '1', TRIP_TEZ_PRICE_MAX: '500000', TRIP_TEZ_HOTEL_CLASS_ID: '2569',
    TRIP_TEZ_MEAL_ID: '2424', TRIP_TEZ_MAX_SEARCHES: '10', TRIP_TEZ_FAMILY_ACCOMMODATIONS: JSON.stringify([
      scope, { ...scope, adults: 4, accommodationId: 876544 },
    ]),
  });
  assert.ok(options.tez?.enabled);
  const seeds = [
    family,
    secondFamily,
    { ...family, id: 'no-consent', tezFamilyConsent: undefined, travelers: childProfile.travelers, rooms: childProfile.rooms },
    { ...family, id: 'multiple-rooms', showPotentialOffers: false, travelers: [...family.travelers, { ...otherAdult, id: 'd' }, { ...otherAdult, id: 'e' }],
      rooms: [{ id: '1', travelerIds: ['d', 'e'] }, { id: '2', travelerIds: ['a', 'b', 'c'] }] },
    { ...family, id: 'no-date', showPotentialOffers: false, travelers: family.travelers.map(person => person.role === 'child'
      ? { ...person, age: { kind: 'age' as const, years: 6, asOf: '2027-01-05' } } : person) },
  ];
  const seeded = new TravelStore(f.path);
  try {
    for (const profile of seeds) assert.ok(seeded.saveProfile('101', null, { kind: 'native', profile }));
  } finally {
    seeded.close();
  }
  const requests: number[] = [];
  let unavailableFamily = false;
  let anonymous = false;
  let dblRequests = 0;
  let anonymousIndex = 0;
  const host = f.open({ ...options, tez: { ...options.tez, attempts: 1, async fetch(input, init) {
    assert.equal(new Headers(init?.headers).get('Cache-Control'), 'no-cache, no-store');
    const url = new URL(String(input));
    if (url.pathname === '/hotel.html') return new Response(null, { status: 404 });
    assert.equal(url.origin, 'https://search.tez-tour.com');
    const birth = url.searchParams.get('birthday1');
    if (url.searchParams.get('accommodationId') === '2') {
      dblRequests++;
      assert.equal(birth, null);
      if (anonymous) {
        const row = structuredClone(payload.data[0]);
        row[6] = ['', `Anonymous ${++anonymousIndex}`, '', 600000 + anonymousIndex];
        row[9] = [[2, 0, 0]];
        return Response.json({ ...payload, data: [row] });
      }
      return Response.json({ ...payload, data: [] });
    }
    assert.ok(birth === '02.04.2020' || birth === '02.04.2017');
    assert.equal(url.searchParams.has('birthday2'), false);
    assert.equal(url.searchParams.has('familyParty'), false);
    requests.push(Number(url.searchParams.get('accommodationId')));
    const matching = structuredClone(payload.data[0]);
    matching[9] = [[2, 0, 0], [1, 2, 11]];
    if (unavailableFamily && birth === '02.04.2020') matching[12] = 'Нет';
    const wrongBand = structuredClone(matching);
    wrongBand[9] = [[2, 0, 0], [1, 13, 17]];
    const wrongCounts = structuredClone(matching);
    wrongCounts[9] = [[2, 0, 0]];
    return Response.json({ ...payload, data: [matching, wrongBand, wrongCounts] });
  } } });
  await host.start();
  const report = await host.sources.runNow();
  assert.deepEqual(requests, [scope.accommodationId, scope.accommodationId]);
  assert.equal(dblRequests, 3, 'only profiles without verified family accommodation need anonymous DBL');
  for (const outcome of ['family-consent-required', 'multi-room-unsupported', 'family-birth-date-required']) {
    assert.equal(report.outcomes[outcome], 1, outcome);
  }
  for (const outcome of ['row-child-band-mismatch', 'row-composition-mismatch', 'candidate-missing-departure-date']) {
    assert.equal(report.outcomes[outcome], 2, outcome);
  }
  await f.until(() => f.scalar('SELECT count(*) FROM projection_results') === 2);
  assert.equal(host.health().pipeline?.queue.partial, 0);
  assert.equal(host.health().pipeline?.queue.projectionPartial, 0);
  assert.equal(f.scalar('SELECT count(*) FROM inbox'), 2);
  assert.equal(f.scalar('SELECT count(*) FROM versions'), 0);
  assert.equal(f.scalar("SELECT count(DISTINCT json_extract(message,'$.structuredFacts.\"request.familyScope\"')) FROM inbox"), 2);
  const capture = String(f.scalar('SELECT json_group_array(message) FROM inbox'));
  assert.match(capture, /party.childBandsChecked/);
  assert.doesNotMatch(capture + String(f.scalar('SELECT json_group_array(result) FROM parse_results')),
    /2020-04-02|2017-04-02|1992-04-02|birthday|booking|second-family/i);
  assert.equal(await new Promise((resolve, reject) => {
    get({ socketPath: f.socketPath, path: '/ready', agent: false }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    }).once('error', reject);
  }), 200);
  const quotes = host.owner.tezFamilyQuotes();
  assert.deepEqual(quotes.map(quote => quote.profile).sort(), [tezDiagnosticCode(family.id), tezDiagnosticCode(secondFamily.id)].sort());
  for (const quote of quotes) {
    assert.equal(quote.checkIn, '2027-01-05');
    assert.deepEqual(quote.price, { amount: '123456.50', currency: 'RUB' });
  }
  await f.openMenu();
  await f.click('Мои поиски');
  await f.click(/Таиланд|family/u);
  const details = await f.click('Результаты TEZ');
  assert.match(details, /На состав семьи · 1 номер · 123456.50 RUB/u);
  assert.doesNotMatch(details, /Ориентир за 2 взрослых/u);
  unavailableFamily = true;
  anonymous = true;
  for (const id of ['multiple-rooms', 'no-date']) {
    const row = host.owner.listProfiles().find(row => row.profileId === id)!;
    assert.ok(host.owner.changeProfile({ kind: 'remove', profileId: id, expectedRevision: row.revision }));
  }
  const hidden = new Database(f.path);
  try {
    hidden.prepare(`INSERT INTO tez_alerts VALUES ('101','hidden-exact','scope','query','tour','RUB','1','{}','submitted',0,1)`).run();
    hidden.prepare(`INSERT INTO tez_ignores VALUES ('101','hotel','tez:390092','hidden-exact')`).run();
  } finally { hidden.close(); }
  f.setTime('2026-12-14T21:31:00Z');
  await host.sources.runNow();
  assert.deepEqual(host.owner.tezFamilyQuotes(), [], 'neither unavailable nor hidden family quotes are visible');
  assert.equal(dblRequests, 6, 'both unavailable and hidden family quotes need fallback');
  assert.ok(f.alerts.some(({ url }) => url.endsWith('id=600003')), 'hidden exact hotel cannot suppress visible fallback');
  assert.ok(f.alerts.some(({ url, text }) => url.endsWith('id=600001') && text.includes('Не цена для всей группы.')),
    'one adult and one child are not a DBL party');
  await host.stop();
  let changedAccommodationRequests = 0;
  const reopened = f.open({ ...options, tez: { ...options.tez, attempts: 1,
    familyAccommodations: [{ ...scope, accommodationId: 876545 }],
    async fetch(input) {
      const accommodation = new URL(String(input)).searchParams.get('accommodationId');
      if (accommodation === '2') return Response.json({ ...payload, data: [] });
      assert.equal(accommodation, '876545');
      changedAccommodationRequests++;
      return new Response('', { status: 503 });
    },
  } });
  await reopened.start();
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
  await reopened.sources.runNow();
  assert.equal(changedAccommodationRequests, 2);
  f.setTime('2027-01-31T21:31:00Z');
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
  f.setTime('2026-12-14T21:32:00Z');
  const childChanged = { ...family, travelers: family.travelers.map(person =>
    person.role === 'child' ? { ...person, age: { kind: 'dob' as const, dateOfBirth: '2020-05-02' } } : person) };
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', profile: childChanged, expectedRevision: 1 }));
  const changed = reopened.owner.listProfiles().find(row => row.profileId === family.id);
  assert.ok(changed?.data.kind === 'native');
  assert.equal(changed.data.profile.tezFamilyConsent, false);
  assert.ok(reopened.owner.changeProfile({ kind: 'upsert', profile: { ...secondFamily, tezFamilyConsent: false }, expectedRevision: 1 }));
  for (const id of [family.id, secondFamily.id]) {
    const saved = reopened.owner.listProfiles().find(row => row.profileId === id);
    assert.ok(saved?.data.kind === 'native');
    const plan = tezQueries(saved.data.profile, '2026-12-14', options.tez.filters, await testCatalog(saved.data.profile), [scope]);
    assert.equal(plan.status, 'planned');
    assert.deepEqual(plan.placement, ['family-consent-required']);
    assert.ok(plan.queries.every(query => query.accommodationId === 2 && !query.familyParty));
  }
  assert.equal(requests.length, 4);
  assert.deepEqual(reopened.owner.tezFamilyQuotes(), []);
});
