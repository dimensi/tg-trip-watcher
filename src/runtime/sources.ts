import { setTimeout as sleep } from 'node:timers/promises';
import type { Bot, Context } from 'grammy';
import { tezDiagnosticCode } from '../domain/profile';
import { sendTelegramOnce } from '../notifier/transport';
import { deferQuiet, scheduleNotification } from '../services/travelSchedule';
import type { StructuredAuthorization } from '../services/travelPipeline';
import { createTezSource, tezQueryScope, TezQuerySchema, type SourceHttpOptions, type SourceRequestAdmission, type TezFamilyAccommodation } from '../sources';
import { compareTezQuotes, tezQuote } from '../sources/tezQuote';
import type { StoredProfile } from '../storage';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { createTravelHost, type TravelHostOptions } from './host';
import { createCbrPrefetch, type CbrPrefetchOptions } from './sourcesFx';
import { createManualSources, type ApprovedTelegramPostLookup } from './sourcesManual';
import { isTezIndicative, tezFamilyParty, tezFamilyScope, tezParserVersion, tezQueries, type TezSearchFilters } from './sourcesTez';
import { telegramSend } from './bot';
import { tezAlertCallbacks, tezAlertKeyboard, tezAlertText, tezPriceCaveat } from './tezNotifications';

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
  'family-consent-required': 'нет согласия на поиск с датой рождения',
  'family-birth-date-required': 'не указана дата рождения',
  'unsupported-trip': 'в поиске нет пакетных туров',
  'unbounded-profile': 'нужны направление, окно дат и диапазон ночей',
  'expired-profile': 'окно поиска уже прошло',
  'unsupported-route': 'направление не поддерживается',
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
  const intervalMs = sources.intervalMs ?? 15 * 60_000;
  const maxSearches = enabled?.maxSearches ?? 4;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 2_147_483_647
    || !Number.isSafeInteger(maxSearches) || maxSearches < 1 || maxSearches > 10) {
    throw new Error('Invalid source schedule limits');
  }
  const filters = enabled && { ...enabled.filters };
  if (filters && !TezQuerySchema.safeParse({
    ...filters, cityId: 345, countryId: 1104, after: '2026-01-01', before: '2026-01-01',
    accommodationId: 1, nightsMin: 1, nightsMax: 1,
  }).success) throw new Error('Invalid TEZ schedule filters');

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
    sourceSearchResults(profileId): string | undefined {
      const row = enabled && available() && host.owner.listProfiles().find(row => row.profileId === profileId);
      if (!row || !current(row)?.hard.destinationIds?.includes('HKT')) return;
      return ['TEZ TOUR · Пхукет', ...indicativeLines(row)].join('\n');
    },
    sourceDiagnostics(): string {
      return [
        !enabled ? 'TEZ TOUR выключен.' : !lastRequests ? 'TEZ TOUR включён. Запросов ещё не было.'
          : `TEZ TOUR · ${lastRequests.time.slice(0, 16).replace('T', ' ')} UTC · HTTP-попыток: ${lastRequests.attempts}; `
          + `ответов: ${lastRequests.returned}; ошибок: ${lastRequests.failed}; строк: ${lastRequests.rows}; проверено: ${lastRequests.mapped}.`,
        ...Object.entries(last?.outcomes ?? {}).map(([code, count]) =>
          (Object.hasOwn(ineligible, code) ? `Не запланировано: ${ineligible[code as keyof typeof ineligible]}` : code) + ' — ' + count),
        ...familyQuotes().map(({ profile, checkIn, price, observedAt, status }) =>
          `TEZ · профиль ${profile} · заезд ${checkIn} · ориентир ${price.amount} ${price.currency}`
          + ` · ${observedAt.slice(0, 16).replace('T', ' ')} UTC · ${status === 'available' ? 'отель сообщает о наличии' : 'наличие отеля неизвестно'}`),
        ...(enabled && available() ? host.owner.listProfiles().filter(row => current(row)?.hard.destinationIds?.includes('HKT'))
          .slice(0, 4).flatMap(row => ['TEZ · поиск ' + tezDiagnosticCode(row.profileId), ...indicativeLines(row, true)]) : []),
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
  type SearchJob = { query: ReturnType<typeof TezQuerySchema.parse>; profiles: ProfileRef[] };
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

  function indicativeQuotes(row: ProfileRef, queries: SearchJob['query'][]) {
    const state = host.owner.tezContext();
    if (!state) return [];
    const { store, ownerId } = state;
    const scope = tezFamilyScope(ownerId, row.profileId, row.revision);
    const keys = queries.map(tezQueryScope);
    const now = clock();
    const today = new Date(now).toISOString().slice(0, 10);
    const ignored = store.ignores(ownerId);
    const snapshots = keys.map(query => ({ query, quotes: store.readQuotes(scope, query, now) }));
    const older = new Map(host.owner.tezIndicativeQuotes(row,
      snapshots.filter(({ quotes }) => quotes === undefined).map(({ query }) => query))
      .map(({ query, quote }) => [query, [quote]]));
    return snapshots.flatMap(({ query, quotes }) => {
      const best = (quotes ?? older.get(query))?.filter(quote => quote.checkIn >= today
        && !ignored(quote)).sort(compareTezQuotes)[0];
      return best ? [{ scope, query, quote: best }] : [];
    });
  }

  const send = telegramSend(bot.api);
  async function notifyIndicative(date: string, count: (code: string) => void) {
    if (!enabled || !filters || !available()) return;
    let sent = 0;
    for (const row of host.owner.listProfiles()) {
      const profile = current(row);
      if (profile?.showPotentialOffers !== true || profile.notifications.mode.kind === 'off') continue;
      const plan = tezQueries(profile, date, filters, enabled.familyAccommodations);
      if (plan.status !== 'planned') continue;
      for (const { scope, query, quote } of indicativeQuotes(row, plan.queries.filter(isTezIndicative))) {
        if (!available() || sent >= 4) return;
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
        if (!alert || deferQuiet(now, [policy]) !== undefined || !store.submit(ownerId, alert, now)) continue;
        sent++;
        const result = await sendTelegramOnce(ownerId,
          { text: tezAlertText(quote), reply_markup: { inline_keyboard: tezAlertKeyboard(alert.token) } },
          send, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), () => new Date(clock()));
        count(`tez-alert-${result.status}`);
        if (!available()) return;
        if (result.status !== 'receipt' && result.acceptance === 'rejected') {
          // Unknown acceptance is never retried: Telegram has no send idempotency key.
          const retryAt = result.status === 'retry' && result.reason === 'rate-limit'
            ? Math.min(Date.UTC(9999, 11, 31), clock() + Math.max(30_000, result.retryAfterMs ?? 0)) : undefined;
          const storage = host.owner.tezContext();
          storage?.store.reject(ownerId, alert, retryAt);
        }
      }
    }
  }

  function familyQuotes(): ReturnType<typeof host.owner.tezFamilyQuotes> {
    if (!enabled || !filters || !available()) return [];
    const today = new Date(clock()).toISOString().slice(0, 10);
    return host.owner.tezFamilyQuotes(profile => {
      const plan = tezQueries(profile, today, filters, enabled.familyAccommodations);
      return plan.status === 'planned' ? plan.queries.map(tezQueryScope) : [];
    });
  }

  function indicativeLines(row: ProfileRef, summary = false): string[] {
    const profile = current(row);
    if (!enabled || !filters || !profile) return ['Поиск выключен или недоступен.'];
    const plan = tezQueries(profile, new Date(clock()).toISOString().slice(0, 10), filters, enabled.familyAccommodations);
    if (plan.status !== 'planned') return [`Запрос TEZ не запланирован: ${ineligible[plan.status]}.`];
    const queries = plan.queries.filter(isTezIndicative);
    if (!queries.length) return ['Нет анонимной котировки для параметров этого поиска.'];
    const quotes = indicativeQuotes(row, queries).map(({ quote }) => quote);
    const shown = summary ? quotes.sort(compareTezQuotes).slice(0, 1) : quotes.slice(0, 8);
    return [
      'Ориентир за 2 взрослых, 1 номер. Заезд — не дата вылета. Аэропорты, пересадки, багаж, наличие и соответствие бюджету вашей группы не подтверждены.',
      ...(shown.length ? shown.map(({ name, checkIn, nights, price, external, observedAt, url }) =>
        `${name}\nЗаезд ${checkIn} · ${nights} ноч. · ${price.amount} ${price.currency}`
        + ` · ${tezPriceCaveat(external)} · ${observedAt.slice(0, 16).replace('T', ' ')} UTC\n${url}`)
        : ['Свежих проверенных котировок пока нет.']),
    ];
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
      const profile = { profileId, revision };
      const key = JSON.stringify([query, (query.familyParty || isTezIndicative(query)) && profile]);
      const prior = jobs.get(key);
      if (prior) {
        if (!prior.profiles.some(row => row.profileId === profileId && row.revision === revision)) prior.profiles.push(profile);
      } else jobs.set(key, { query, profiles: [profile] });
    };
    if (pendingSearches.some(({ query }) => query.after < date)) {
      const plans = new Map<string, ReturnType<typeof tezQueries>>();
      for (const { query, profiles } of pendingSearches) {
        for (const profile of profiles) {
          if (query.after >= date) {
            add(query, profile);
            continue;
          }
          const value = current(profile);
          if (!value) continue;
          const plan = plans.get(profile.profileId) ?? tezQueries(value, date, filters, enabled.familyAccommodations);
          plans.set(profile.profileId, plan);
          if (plan.status !== 'planned') continue;
          const next = plan.queries.find(candidate => candidate.cityId === query.cityId && candidate.countryId === query.countryId
            && candidate.tourId === query.tourId && candidate.nightsMin === query.nightsMin && candidate.after <= query.before);
          if (next) add(next, profile);
        }
      }
      count('search-page-replanned');
      pendingSearches = [...jobs.values()];
    }
    if (pendingSearches.length === 0) {
      const rows = host.owner.listProfiles()
        .filter(row => row.data.kind === 'native' && row.data.preferences?.enabled !== false)
        .sort((a, b) => a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0);
      const next = rows.findIndex(row => afterProfile === undefined || row.profileId > afterProfile);
      const start = next < 0 ? 0 : next;
      const page = rows.slice(start, start + 40);
      afterProfile = page.at(-1)?.profileId;
      if (rows.length > 40) count('profile-scan-limit');
      for (const row of page) {
        const { data } = row;
        if (data.kind !== 'native') continue;
        const plan = tezQueries(data.profile, date, filters, enabled.familyAccommodations);
        if (plan.status !== 'planned') {
          count(plan.status);
          continue;
        }
        if (plan.clipped) count('profile-window-or-route-partial');
        for (const query of plan.queries) add(query, row);
      }
      pendingSearches = [...jobs.values()];
    }
    if (pendingSearches.length > maxSearches) count('search-cycle-limit');
    const batch = pendingSearches.splice(0, maxSearches);
    const requests = { time: '', attempts: 0, returned: 0, failed: 0, rows: 0, mapped: 0 };
    for (const { query, profiles } of batch) {
      if (!available()) break;
      const eligible = () => query.after >= utcDate() && profiles.some(current);
      const http = sourceOptions(enabled, signal, clock);
      const source = createTezSource({
        ...http, enabled: true, familyAccommodations: enabled.familyAccommodations,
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
      try {
        const profile = query.familyParty && current(profiles[0]);
        if (query.familyParty && (!profile || profile.tezFamilyConsent !== true)) {
          count('search-revoked');
          continue;
        }
        const family = profile ? {
          consent: true as const,
          scope: tezFamilyScope(String(configuredOwner), profiles[0].profileId, profiles[0].revision),
          adults: tezFamilyParty(profile).adults,
          childBirthDates: profile.travelers.flatMap(({ role, age }) =>
            role === 'child' && age.kind === 'dob' ? [age.dateOfBirth] : []),
        } : undefined;
        const indicative = isTezIndicative(query);
        const mapped = await source.search(query, family, indicative
          ? tezFamilyScope(String(configuredOwner), profiles[0].profileId, profiles[0].revision) : undefined);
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
        const value = indicative && current(profiles[0]);
        let entries = mapped.entries;
        if (indicative) {
          const state = host.owner.tezContext();
          if (!value || !state) continue;
          const eligibleRows = mapped.entries.flatMap(entry => {
            const { result, message } = entry;
            if (result.status !== 'partial') return [];
            const { terms } = result.candidates[0];
            const hard = value.hard;
            const matches = (!hard.hotelIds || Boolean(terms.propertyId && hard.hotelIds.includes(terms.propertyId)))
              && (!hard.mealPlanIds || Boolean(terms.mealPlanId && hard.mealPlanIds.includes(terms.mealPlanId)))
              && (hard.minHotelStars === undefined || (terms.hotelStars ?? 0) >= hard.minHotelStars)
              && (hard.transferIncluded === undefined || terms.transferIncluded === hard.transferIncluded);
            const quote = matches && tezQuote(result.candidates[0], message.structuredFacts ?? {}, message.observedAt);
            return quote ? [{ entry, quote }] : [];
          }).sort((a, b) => compareTezQuotes(a.quote, b.quote));
          const { store, ownerId } = state;
          const scope = tezFamilyScope(ownerId, profiles[0].profileId, profiles[0].revision);
          const quotes = new Map<string, typeof eligibleRows[number]['quote']>();
          for (const { quote } of eligibleRows) if (!quotes.has(quote.tour)) quotes.set(quote.tour, quote);
          store.saveQuotes(scope, tezQueryScope(query), clock(), [...quotes.values()]);
          const ignored = store.ignores(ownerId);
          const best = eligibleRows.find(({ quote }) => !ignored(quote));
          entries = best ? [best.entry] : [];
        }
        if (indicative && !entries.length) count('no-eligible-indicative-row');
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
        if (requests.attempts > attemptsBefore) requests.failed++;
        count(eligible() ? 'search-failed' : 'search-revoked');
      }
    }
    if (requests.attempts) lastRequests = requests;
    await notifyIndicative(date, count);
    return { status: available() ? 'ran' : signal.aborted ? 'stopped' : 'unavailable',
      coverage: batch.length ? 'bounded' : 'none', outcomes };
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
