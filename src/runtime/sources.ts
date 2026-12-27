import { setTimeout as sleep } from 'node:timers/promises';
import type { Bot, Context } from 'grammy';
import { tezDiagnosticCode } from '../domain/profile';
import { deferQuiet, scheduleNotification } from '../services/travelSchedule';
import type { StructuredAuthorization } from '../services/travelPipeline';
import { createTezSource, tezQueryScope, TezSearchFiltersSchema, type TezSearchFilters, type TezQuery,
  type SourceHttpOptions, type SourceRequestAdmission, type TezFamilyAccommodation } from '../sources';
import { compareTezQuotes } from '../sources/tezQuote';
import type { StoredProfile } from '../storage';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { createTravelHost, type TravelHostOptions } from './host';
import { createCbrPrefetch, type CbrPrefetchOptions } from './sourcesFx';
import { createManualSources, type ApprovedTelegramPostLookup } from './sourcesManual';
import { isTezIndicative, tezFallback, tezFamilyParty, tezFamilyScope, tezParserVersion, tezQueries } from './sourcesTez';
import { selectTezRows, withinBudget } from './tezSelection';
import { telegramSend } from './bot';
import { createTezHotelAreas, createTezHotelPhotos, renderTezCard } from './tezCard';
import { sendTezAlert, tezAlertCallbacks, tezAlertCopy, tezPriceCaveat, tezTwoRoomsUnavailable } from './tezNotifications';
import { tezIntentFits } from './tezIntent';
import { TezCatalog } from './tezCatalog';
import { TezRotation } from './tezRotation';
import { tezCoverage, tezResponseStatus, type QueryOutcome } from './tezCoverage';
import { tezResults } from '../bot/ux/sourceSummary';

type TezSchedule = SourceHttpOptions & {
  enabled: true;
  filters: TezSearchFilters;
  maxSearches?: number;
  familyAccommodations?: readonly TezFamilyAccommodation[];
  admitRequest?: SourceRequestAdmission;
};
export interface TravelSourcesOptions {
  tez?: TezSchedule | { enabled: false };
  cbr?: CbrPrefetchOptions;
  approvedTelegram?: ApprovedTelegramPostLookup;
  intervalMs?: number;
}

interface SourceReport {
  status: 'ran' | 'disabled' | 'unavailable' | 'stopped' | 'failed';
  coverage: 'bounded' | 'none';
  outcomes: Record<string, number>;
}

const ineligible = {
  'unsupported-party': 'нет поддерживаемого размещения',
  'multi-room-unsupported': tezTwoRoomsUnavailable,
  'family-consent-required': 'нет согласия на поиск с датой рождения',
  'family-birth-date-required': 'не указана дата рождения',
  'unsupported-trip': 'в поиске нет пакетных туров',
  'unsupported-requirement': 'TEZ не может проверить обязательные условия',
  'unbounded-profile': 'нужны город вылета, направление, окно дат и диапазон ночей',
  'expired-profile': 'окно поиска уже прошло',
  'unsupported-route': 'не найден город вылета или страна в справочнике TEZ',
  'unsupported-region': 'не удалось однозначно определить курорт для этого города вылета',
  'catalog-unavailable': 'справочник TEZ пока недоступен',
  'budget-currency': 'валюта бюджета отличается от валюты поиска TEZ',
  'budget-range': 'бюджет ниже минимальной цены запроса TEZ',
  'unsupported-bounds': 'диапазон не поддерживается',
  'family-accommodation-unsupported': 'нет подтверждённого семейного размещения',
} as const;

function sourceOptions(options: SourceHttpOptions, signal: AbortSignal, clock: () => number): SourceHttpOptions {
  const request = options.fetch ?? globalThis.fetch;
  return {
    timeoutMs: options.timeoutMs, attempts: options.attempts,
    now: () => new Date(clock()),
    fetch: (url, init) => {
      signal.throwIfAborted();
      return request(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    },
    sleep: ms => sleep(ms, undefined, { signal }),
  };
}

/** Compose one host and use only its existing SQLite-backed ports. */
export function createTravelHostWithSources<C extends Context, Client extends TelegramSourceClient>(
  bot: Bot<C>,
  options: Omit<TravelHostOptions<Client>, 'manual' | 'parsing' | 'matching'> & {
    parsing: Omit<TravelHostOptions<Client>['parsing'], 'authorizeStructured'>;
    matching: Omit<TravelHostOptions<Client>['matching'], 'rateFor'>;
    sources?: TravelSourcesOptions;
  },
) {
  const { sources = {}, clock = Date.now } = options;
  const enabled = sources.tez?.enabled === true ? sources.tez : undefined;
  const catalog = new TezCatalog();
  const intervalMs = sources.intervalMs ?? 15 * 60_000;
  const maxSearches = enabled?.maxSearches ?? 4;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 2_147_483_647
    || !Number.isSafeInteger(maxSearches) || maxSearches < 1 || maxSearches > 10) {
    throw new Error('Invalid source schedule limits');
  }
  const filters = enabled && { ...enabled.filters };
  if (filters && !TezSearchFiltersSchema.safeParse(filters).success) throw new Error('Invalid TEZ schedule filters');

  const shutdown = new AbortController();
  const signal = shutdown.signal;
  const configuredOwner = options.config.authorization.ownerUserId();
  const activeOwner = () => !signal.aborted && configuredOwner !== null &&
    Number.isSafeInteger(configuredOwner) && configuredOwner > 0 &&
    configuredOwner === options.config.authorization.ownerUserId() &&
    configuredOwner === options.config.authorization.configuredChatId();

  const fx = sources.cbr && createCbrPrefetch({
    ...sources.cbr, ...sourceOptions(sources.cbr, signal, clock),
  }, signal);

  const authorizeStructured: StructuredAuthorization = ({ post, parserVersion }) =>
    Boolean(enabled && activeOwner() && post.source === 'tez-tour' && parserVersion === tezParserVersion);

  let last: SourceReport | undefined;
  let lastRequests: { time: string; attempts: number; returned: number; failed: number; rows: number; mapped: number } | undefined;
  const manual: ReturnType<typeof createManualSources> = createManualSources({
    owner: actor => activeOwner() && actor.ownerUserId === configuredOwner &&
      actor.chatId === configuredOwner && host.health().state === 'running',
    accept: message => host.ingest.acceptMessage(message),
    approvedTelegram: target => sources.approvedTelegram ? sources.approvedTelegram(target) : host.lookupTelegram(target),
    clock, signal,
  });
  const host: ReturnType<typeof createTravelHost<C, Client>> = createTravelHost(bot, {
    ...options, clock,
    sourceCallbacks: tezAlertCallbacks(() => available() ? host.owner.tezContext() : undefined),
    sourceSearchResults(profileId) {
      if (!available()) return tezResults(['Поиск недоступен.'], 'Поиск недоступен.');
      const row = host.owner.listProfiles().find(row => row.profileId === profileId);
      return row && indicativeResults(row);
    },
    sourceDiagnostics(): string {
      return [
        !enabled ? 'TEZ TOUR выключен.' : !lastRequests ? 'TEZ TOUR включён. Запросов ещё не было.'
          : `TEZ TOUR · ${lastRequests.time.slice(0, 16).replace('T', ' ')} UTC · HTTP-попыток: ${lastRequests.attempts}; `
          + `ответов: ${lastRequests.returned}; ошибок: ${lastRequests.failed}; строк: ${lastRequests.rows}; проверено: ${lastRequests.mapped}.`,
        ...Object.entries(last?.outcomes ?? {}).map(([code, count]) =>
          (Object.hasOwn(ineligible, code) ? `Ограничение: ${ineligible[code as keyof typeof ineligible]}` : code) + ' — ' + count),
        ...familyQuotes().map(({ profile, checkIn, price, observedAt, status }) =>
          `TEZ · профиль ${profile} · заезд ${checkIn} · ориентир ${price.amount} ${price.currency}`
          + ` · ${observedAt.slice(0, 16).replace('T', ' ')} UTC · ${status === 'available' ? 'отель сообщает о наличии' : 'наличие отеля неизвестно'}`),
        ...(enabled && available() ? host.owner.listProfiles().filter(row => current(row))
          .slice(0, 4).flatMap(row => ['TEZ · поиск ' + tezDiagnosticCode(row.profileId), indicativeResults(row, true).details]) : []),
      ].join('\n');
    },
    manual: {
      previewManualImport: (actor, value) => manual.preview(actor, { kind: 'text', value }),
      previewAdmission: manual.preview,
      async importAdmission(actor, input, revisionKey) {
        const result = await manual.import(actor, input, revisionKey);
        return result.status === 'admitted' ? { status: 'applied' }
          : { status: result.status === 'changed' ? 'conflict' : 'rejected' };
      },
    },
    matching: { ...options.matching, rateFor: fx?.rateFor },
    parsing: { ...options.parsing, authorizeStructured },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<SourceReport> | undefined;
  let startup: Promise<void> | undefined;
  let initialFx: ReturnType<NonNullable<typeof fx>['refresh']> | undefined;
  let stopPromise: ReturnType<typeof host.stop> | undefined;
  type ProfileRef = Pick<StoredProfile, 'profileId' | 'revision'>;
  type SearchJob = { query: TezQuery; row: ProfileRef };
  const coverage = new Map<string, Map<string, QueryOutcome>>();
  const profileKey = ({ profileId, revision }: ProfileRef) => JSON.stringify([profileId, revision]);
  const freshOutcome = (row: ProfileRef, query: SearchJob['query']) => {
    const result = coverage.get(profileKey(row))?.get(tezQueryScope(query));
    return result && result.time > clock() - 86_400_000 ? result : undefined;
  };
  let afterProfile: string | undefined;
  let pendingSearches: SearchJob[] = [];

  function available(): boolean {
    return activeOwner() && host.health().state === 'running';
  }

  function current(row: ProfileRef) {
    if (!available()) return;
    const stored = host.owner.listProfiles().find(candidate =>
      candidate.profileId === row.profileId && candidate.revision === row.revision);
    if (stored?.data.kind === 'native' && stored.data.preferences?.enabled !== false) return stored.data.profile;
    return undefined;
  }

  function scopedQuotes(row: ProfileRef, queries: TezQuery[]) {
    if (!queries.length) return [];
    const profile = current(row);
    if (!profile) return [];
    const state = host.owner.tezContext();
    if (!state) return [];
    const { store, ownerId } = state;
    const scope = tezFamilyScope(ownerId, row.profileId, row.revision);
    const keys = queries.map(tezQueryScope);
    const now = clock();
    const today = new Date(now).toISOString().slice(0, 10);
    const ignored = store.ignores(ownerId);
    const snapshots = keys.map((query, index) => ({ query, bounds: queries[index], quotes: store.readQuotes(scope, query, now) }));
    const older = new Map(host.owner.tezIndicativeQuotes(row,
      snapshots.filter(({ quotes, bounds }) => quotes === undefined && isTezIndicative(bounds)).map(({ query }) => query))
      .map(({ query, quote }) => [query, [quote]]));
    return snapshots.flatMap(({ query, bounds, quotes }) => {
      const location = catalog.location(bounds);
      const best = (quotes ?? older.get(query))?.filter(quote => quote.checkIn >= today && withinBudget(profile, quote.price)
        && !ignored(quote) && tezIntentFits(profile, { 'stay.country': quote.stayCountry,
          'stay.region': quote.stayRegion, 'stay.parentRegion': location?.parentRegion, 'stay.area': quote.stayArea })).sort(compareTezQuotes)[0];
      return best ? [{ scope, query, quote: { ...best, origin: location?.origin ?? best.origin,
        resort: best.resort ?? location?.region, stayCountry: best.stayCountry ?? location?.country } }] : [];
    });
  }

  const send = telegramSend(bot.api);
  const hotelPhoto = createTezHotelPhotos(enabled?.fetch);
  const hotelAreas = createTezHotelAreas(enabled?.fetch, clock);
  const areaTurns = new TezRotation();
  async function notifyIndicative(date: string, count: (code: string) => void) {
    if (!enabled || !filters || !available()) return;
    let prepared = 0;
    for (const row of host.owner.listProfiles()) {
      const profile = current(row);
      if (profile?.showPotentialOffers !== true || profile.notifications.mode.kind === 'off') continue;
      const plan = tezQueries(profile, date, filters, catalog, enabled.familyAccommodations);
      if (plan.status !== 'planned') continue;
      for (const { scope, query, quote } of scopedQuotes(row, visibleWindows(row, plan.queries).indicative)) {
        if (!available() || prepared >= 4) return;
        // An earlier send may have yielded to a settings edit or a hide callback.
        const latest = current(row);
        const state = host.owner.tezContext();
        if (!latest || !state || state.store.ignores(state.ownerId)(quote)
          || quote.checkIn < new Date(clock()).toISOString().slice(0, 10)) continue;
        const { store, ownerId } = state;
        const now = clock();
        const policy = latest.notifications;
        const schedule = scheduleNotification(policy, { status: 'incomparable' }, now);
        if (!schedule) continue;
        const alert = store.prepare(ownerId, scope, query, quote, schedule.availableAt, now, policy.priceDrops?.minimumPercent);
        if (!alert || deferQuiet(now, [policy]) !== undefined) continue;
        prepared++;
        const photo = await hotelPhoto(quote.hotel, signal);
        if (!current(row)) continue;
        const png = await renderTezCard(quote, photo).catch(() => {
          count('tez-card-render-failed');
          return undefined;
        });
        const dispatchTime = clock();
        if (!current(row) || store.ignores(ownerId)(quote) || quote.checkIn < new Date(dispatchTime).toISOString().slice(0, 10)
          || deferQuiet(dispatchTime, [policy]) !== undefined || !store.submit(ownerId, alert, dispatchTime)) continue;
        const result = await sendTezAlert(bot.api, send, ownerId, quote.hotel, tezAlertCopy(quote, latest.rooms.length, tezFamilyParty(latest)),
          alert.token, png, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), () => new Date(clock()), () => {
            if (!current(row)) return false;
            const binding = host.owner.tezContext();
            return binding?.ownerId === ownerId && !binding.store.ignores(ownerId)(quote)
              && quote.checkIn >= new Date(clock()).toISOString().slice(0, 10) && deferQuiet(clock(), [policy]) === undefined;
          });
        count(`tez-alert-${result.status}`);
        if (!available()) return;
        if (result.status !== 'receipt' && result.acceptance === 'rejected') {
          // Unknown acceptance is never retried: Telegram has no send idempotency key.
          const retryAt = result.status === 'retry' && result.reason === 'rate-limit'
            ? Math.min(Date.UTC(9999, 11, 31), clock() + Math.max(30_000, result.retryAfterMs ?? 0)) : undefined;
          const storage = host.owner.tezContext();
          storage?.store.reject(ownerId, alert, retryAt);
          if (retryAt !== undefined) return;
        }
      }
    }
  }

  function familyQuotes() {
    if (!enabled || !filters || !available()) return [];
    const today = new Date(clock()).toISOString().slice(0, 10);
    return host.owner.listProfiles().flatMap(row => {
      const profile = current(row);
      if (!profile?.tezFamilyConsent) return [];
      const plan = tezQueries(profile, today, filters, catalog, enabled.familyAccommodations);
      if (plan.status !== 'planned') return [];
      const best = visibleWindows(row, plan.queries).family[0];
      return best ? [{ profile: tezDiagnosticCode(row.profileId), checkIn: best.checkIn,
        price: best.price, observedAt: best.observedAt, status: 'available' }] : [];
    }).slice(0, 8);
  }

  function visibleWindows(row: ProfileRef, queries: TezQuery[]) {
    const exact = scopedQuotes(row, queries.filter(query => query.familyParty));
    const replaced = new Set(exact.map(item => item.query));
    const fallback = queries.filter(query => query.familyParty && !replaced.has(tezQueryScope(query))).map(tezFallback);
    return {
      family: exact.map(item => item.quote).sort(compareTezQuotes),
      indicative: [...queries.filter(isTezIndicative), ...fallback],
      missingFamily: fallback.length > 0,
      windows: [...queries, ...fallback.filter(query => freshOutcome(row, query))],
    };
  }

  function indicativeResults(row: ProfileRef, summary = false) {
    const unavailable = (reason: string, rooms: string[] = []) => tezResults([...rooms, reason], reason, rooms[0]);
    if (!enabled || !filters) return unavailable('Источник выключен.');
    const profile = current(row);
    if (!profile) return unavailable('Поиск выключен или недоступен.');
    const rooms = profile.rooms.length > 1 ? [tezTwoRoomsUnavailable] : [];
    const plan = tezQueries(profile, new Date(clock()).toISOString().slice(0, 10), filters, catalog, enabled.familyAccommodations);
    if (plan.status === 'unsupported-requirement') {
      const reason = ineligible[plan.status];
      const conditions = summary ? '' : `: ${profile.intent?.must.join('; ')}`;
      return tezResults([...rooms, `${reason}${conditions}. Запрос не отправлен.`], reason, rooms[0]);
    }
    const suggestion = plan.suggestions?.length ? ` Уточните направление: в каталоге TEZ есть «${plan.suggestions.join('», «')}».` : '';
    if (plan.status !== 'planned') return unavailable(`Запрос TEZ не запланирован: ${ineligible[plan.status]}.${suggestion}`, rooms);
    const { family, indicative: queries, missingFamily, windows } = visibleWindows(row, plan.queries);
    const quotes = scopedQuotes(row, queries).map(({ quote }) => quote).sort(compareTezQuotes);
    const { status, heading, details } = tezCoverage(windows, query => freshOutcome(row, query), catalog, plan.clipped, summary);
    const missingPlacement = plan.placement.length > 0 || missingFamily;
    const placement = missingPlacement ? 'Нет точного размещения для всех параметров поиска.' : undefined;
    return tezResults([
      ...rooms,
      ...(plan.clipped ? ['Не все города или курорты удалось сопоставить со справочником TEZ.' + suggestion] : []),
      ...(profile.intent?.places.some(place => place.area)
        ? ['TEZ: район проживания проверяется по описанию отеля; без подтверждения района котировки недоступны.'] : []),
      heading,
      ...(placement ? [
        placement,
        ...plan.placement.filter(reason => reason !== 'multi-room-unsupported').map(reason => `Причина: ${ineligible[reason]}.`),
      ] : []),
      ...family.slice(0, summary ? 1 : 6).map(({ name, checkIn, nights, price, url }) =>
        `На состав семьи · 1 номер · ${price.amount} ${price.currency}\n${name} · заезд ${checkIn} · ${nights} ноч. `
        + `Параметры рейса не подтверждены.\n${url}`),
      ...details,
      ...(!queries.length ? [] : [
        `Ориентир за ${queries[0].accommodationId === 1 ? '1 взрослого' : '2 взрослых'}, 1 номер. Заезд — не дата вылета. `
          + 'Аэропорты, пересадки, багаж, наличие и соответствие бюджету вашей группы не подтверждены.',
        ...(!summary && quotes.length > 6 ? [`Показано 6 из ${quotes.length} котировок.`] : []),
        ...(quotes.length ? quotes.slice(0, summary ? 1 : 6).map(({ name, resort, stayCountry, checkIn, nights, price, external, observedAt, url }) =>
          `${name} · ${resort ?? stayCountry ?? 'Курорт не подтверждён'}\nЗаезд ${checkIn} · ${nights} ноч. · ${price.amount} ${price.currency}`
          + ` · ${tezPriceCaveat(external)} · ${observedAt.slice(0, 16).replace('T', ' ')} UTC\n${url}`)
          : ['Свежих проверенных котировок пока нет.']),
      ]),
    ], status, rooms[0] ?? placement, family[0] ?? quotes[0]);
  }

  async function cycle(): Promise<SourceReport> {
    const outcomes: Record<string, number> = {};
    const count = (code: string) => { outcomes[code] = (outcomes[code] ?? 0) + 1; };
    const utcDate = () => new Date(clock()).toISOString().slice(0, 10);
    if (fx) {
      const rates = await fx.refresh(utcDate());
      for (const { status } of rates) count('cbr-' + status);
      if (available()) outcomes['cbr-budget-reevaluations-queued'] =
        host.owner.refreshRubBudgets(fx.snapshot(new Date(clock()).toISOString()));
    }
    if (signal.aborted) return { status: 'stopped', coverage: 'none', outcomes };
    if (!enabled || !filters) return { status: fx ? 'ran' : 'disabled', coverage: 'none', outcomes };
    if (!available()) return { status: 'unavailable', coverage: 'none', outcomes };

    const date = utcDate();
    const jobs = new Map<string, SearchJob>();
    const add = (query: SearchJob['query'], { profileId, revision }: ProfileRef) => {
      const row = { profileId, revision };
      jobs.set(JSON.stringify([query, row]), { query, row });
    };
    const rows = host.owner.listProfiles()
      .filter(row => row.data.kind === 'native' && row.data.preferences?.enabled !== false);
    const active = new Set(rows.map(profileKey));
    for (const key of coverage.keys()) if (!active.has(key)) coverage.delete(key);
    const replans = new Map<string, ReturnType<typeof tezQueries>>();
    for (const { query, row } of pendingSearches) {
      const key = profileKey(row);
      if (!active.has(key)) continue;
      if (query.after >= date) { add(query, row); continue; }
      const profile = current(row);
      if (!profile) continue;
      const plan = replans.get(key) ?? tezQueries(profile, date, filters, catalog, enabled.familyAccommodations);
      replans.set(key, plan);
      if (plan.status !== 'planned') continue;
      const next = plan.queries.map(candidate => candidate.familyParty && isTezIndicative(query) ? tezFallback(candidate) : candidate)
        .find(candidate => candidate.cityId === query.cityId && candidate.countryId === query.countryId
          && candidate.tourId === query.tourId && candidate.accommodationId === query.accommodationId
          && candidate.nightsMin === query.nightsMin && candidate.before === query.before);
      if (next) { add(next, row); count('search-page-replanned'); }
    }
    pendingSearches = [...jobs.values()];
    if (pendingSearches.length === 0) {
      rows.sort((a, b) => a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0);
      const next = rows.findIndex(row => afterProfile === undefined || row.profileId > afterProfile);
      const start = next < 0 ? 0 : next;
      const page = rows.slice(start, start + 40);
      afterProfile = page.at(-1)?.profileId;
      if (rows.length > 40) count('profile-scan-limit');
      const directory = createTezSource({
        ...sourceOptions(enabled, signal, clock), enabled: true,
        async admitRequest(deadline) {
          if (!available()) throw new Error('TEZ catalog revoked');
          await enabled.admitRequest?.(AbortSignal.any([deadline, signal]));
          if (!available()) throw new Error('TEZ catalog revoked');
        },
      });
      await catalog.refresh(directory, page.flatMap(row => current(row) ?? []).filter(p => !p.intent?.must.length), clock(), count);
      if (!available()) return { status: signal.aborted ? 'stopped' : 'unavailable', coverage: 'none', outcomes };
      for (const row of page) {
        const profile = current(row);
        if (!profile) continue;
        const plan = tezQueries(profile, date, filters, catalog, enabled.familyAccommodations);
        if (plan.status !== 'planned') {
          count(plan.status);
          continue;
        }
        if (plan.clipped) count('profile-window-or-route-partial');
        for (const reason of plan.placement) count(reason);
        for (const query of plan.queries) add(query, row);
      }
      pendingSearches = [...jobs.values()];
    }
    if (pendingSearches.length > maxSearches) count('search-cycle-limit');
    const areaKey = ({ query, row }: SearchJob) => profileKey(row) + tezQueryScope(query);
    const batch = areaTurns.ordered(pendingSearches.splice(0, maxSearches), areaKey);
    let areaRequests = 0;
    const requests = { time: '', attempts: 0, returned: 0, failed: 0, rows: 0, mapped: 0 };
    for (const { query, row } of batch) {
      if (!available()) break;
      const eligible = () => query.after >= utcDate() && !!current(row);
      const location = catalog.location(query);
      if (!location) { count('catalog-unavailable'); continue; }
      const http = sourceOptions(enabled, signal, clock);
      const source = createTezSource({
        ...http, enabled: true, location, familyAccommodations: enabled.familyAccommodations,
        fetch(input, init) {
          if (!eligible()) throw new Error('TEZ query revoked');
          requests.time = new Date(clock()).toISOString();
          requests.attempts++;
          return http.fetch!(input, init);
        },
        async admitRequest(deadline) {
          if (!eligible()) throw new Error('TEZ query revoked');
          await enabled.admitRequest?.(AbortSignal.any([deadline, signal]));
          if (!eligible()) throw new Error('TEZ query revoked');
        },
      });
      const attemptsBefore = requests.attempts;
      const record = (status: QueryOutcome['status']) => {
        const time = clock();
        if (!current(row)) return;
        const key = profileKey(row);
        const results = coverage.get(key) ?? new Map<string, QueryOutcome>();
        coverage.set(key, results);
        for (const [id, result] of results) if (result.time <= time - 86_400_000) results.delete(id);
        results.set(tezQueryScope(query), { time, status });
      };
      let fallbackNeeded = false;
      try {
        const profile = query.familyParty && current(row);
        if (query.familyParty && (!profile || profile.tezFamilyConsent !== true)) {
          count('search-revoked');
          continue;
        }
        const scope = tezFamilyScope(String(configuredOwner), row.profileId, row.revision);
        const family = profile ? {
          consent: true as const,
          scope,
          adults: tezFamilyParty(profile).adults,
          childBirthDates: profile.travelers.flatMap(({ role, age }) =>
            role === 'child' && age.kind === 'dob' ? [age.dateOfBirth] : []),
        } : undefined;
        const indicative = isTezIndicative(query);
        const needsArea = () => {
          const intent = current(row)?.intent;
          return intent && !intent.must.length && intent.places.some(place => place.area);
        };
        const admitArea = async () => {
          if (areaRequests >= 4 || !eligible() || !needsArea()) return false;
          areaTurns.attempted(areaKey({ query, row }));
          areaRequests++;
          try {
            await enabled.admitRequest?.(AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
          } catch {
            return false;
          }
          return eligible() && Boolean(needsArea());
        };
        const mapped = await source.search(query, family, indicative ? scope : undefined,
          needsArea() ? hotels => hotelAreas(hotels, signal, admitArea) : undefined);
        requests.returned++;
        requests.rows += mapped.rows;
        requests.mapped += mapped.entries.length;
        if (!eligible()) {
          count('search-revoked');
          continue;
        }
        count('search-returned');
        if (!mapped.entries.length) count('no-mapped-rows');
        if (mapped.moreResults !== false) count(mapped.moreResults === true ? 'more-results' : 'result-limit-unknown');
        for (const issue of mapped.issues) count(issue);
        const value = current(row);
        const state = host.owner.tezContext();
        if (!value || !state) continue;
        const eligibleRows = selectTezRows(mapped.entries, value, !indicative);
        const { store, ownerId } = state;
        store.saveQuotes(scope, tezQueryScope(query), clock(), eligibleRows.map(({ quote }) => quote));
        const ignored = store.ignores(ownerId);
        const best = eligibleRows.find(({ quote }) => !ignored(quote));
        fallbackNeeded = !indicative && !best;
        const entries = indicative ? best ? [best.entry] : [] : mapped.entries;
        if (indicative && !entries.length) count('no-eligible-indicative-row');
        record(tezResponseStatus(mapped, Boolean(needsArea()), Boolean(best)));
        for (const { message, result } of entries) {
          try {
            host.ingest.acceptStructured(message, { ...result, parserVersion: tezParserVersion });
            count('row-admitted-or-already-present');
            if (result.status === 'partial') for (const issue of result.issues) count(issue);
            if (result.status !== 'retryable-failure') {
              for (const { terms } of result.candidates) {
                if (!terms.tripType) count('candidate-missing-trip-type');
                else if (terms.tripType !== 'hotel' && !terms.departureDate) count('candidate-missing-departure-date');
              }
            }
          } catch {
            count('row-admission-failed');
          }
        }
      } catch {
        const dispatched = requests.attempts > attemptsBefore;
        if (dispatched) requests.failed++;
        if (!eligible()) count('search-revoked');
        else if (!dispatched) count('search-not-dispatched');
        else { record('ошибка'); count('search-failed'); }
        fallbackNeeded = Boolean(query.familyParty && eligible() && !scopedQuotes(row, [query]).length);
      }
      if (fallbackNeeded && eligible()) {
        // No DOB or family scope travels with the anonymous request. Charge a normal search slot.
        const fallback = { query: tezFallback(query), row };
        if (batch.length < maxSearches) batch.push(fallback);
        else pendingSearches.unshift(fallback);
      }
    }
    if (requests.attempts) lastRequests = requests;
    await notifyIndicative(date, count);
    return { status: available() ? 'ran' : signal.aborted ? 'stopped' : 'unavailable',
      coverage: requests.attempts ? 'bounded' : 'none', outcomes };
  }

  function runNow(): Promise<SourceReport> {
    if (signal.aborted || host.health().state !== 'running') {
      return Promise.resolve({ status: signal.aborted ? 'stopped' : 'unavailable', coverage: 'none', outcomes: {} });
    }
    if (!inFlight) {
      inFlight = cycle().catch((): SourceReport => ({ status: 'failed', coverage: 'none', outcomes: {} }))
        .then(report => {
          last = report;
          return structuredClone(report);
        }).finally(() => { inFlight = undefined; });
    }
    return inFlight;
  }

  function schedule() {
    if (signal.aborted || host.health().state !== 'running' || !(enabled || fx)) return;
    const dayMs = 86_400_000;
    const untilMidnight = fx ? dayMs - clock() % dayMs : intervalMs;
    timer = setTimeout(async () => {
      await runNow();
      schedule();
    }, Math.min(intervalMs, untilMidnight));
    timer.unref();
  }

  function stop() {
    if (stopPromise) return stopPromise;
    shutdown.abort();
    clearTimeout(timer);
    pendingSearches = [];
    coverage.clear();
    const close = host.stop();
    stopPromise = Promise.all([close, inFlight, initialFx]).then(([result]) => result);
    return stopPromise;
  }

  return {
    ...host,
    owner: { ...host.owner, tezFamilyQuotes: familyQuotes },
    start() {
      if (signal.aborted) return Promise.reject(new Error('Travel sources are stopping'));
      startup ??= (async () => {
        // Publish the initial FX snapshot before recovery workers can evaluate saved work.
        if (fx) {
          initialFx = fx.refresh(new Date(clock()).toISOString().slice(0, 10));
          const outcomes: Record<string, number> = {};
          for (const { status } of await initialFx) {
            const code = 'cbr-' + status;
            outcomes[code] = (outcomes[code] ?? 0) + 1;
          }
          if (!signal.aborted) last = { status: 'ran', coverage: 'none', outcomes };
        }
        if (signal.aborted) {
          // An owner-requested stop can finish before the C host ever starts.
          await stop();
          return;
        }
        await host.start();
        if (fx && available()) {
          const queued = host.owner.refreshRubBudgets(fx.snapshot(new Date(clock()).toISOString()));
          if (last) last.outcomes['cbr-budget-reevaluations-queued'] = queued;
        }
        if (!signal.aborted && enabled) void runNow();
        schedule();
      })().catch(async error => {
        await stop();
        throw error;
      });
      return startup;
    },
    poll() {
      const polling = host.poll();
      void polling.catch(() => { void stop(); });
      return polling;
    },
    stop,
    sources: {
      manual,
      runNow,
      diagnostics: () => last && structuredClone(last),
      rateFor: fx?.rateFor,
    },
  };
}
