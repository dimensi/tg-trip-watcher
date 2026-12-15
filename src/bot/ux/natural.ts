import { z } from 'zod';
import { runStructuredLlm } from '../../domain/llm';
import type { SearchProfile } from '../../domain/profile';
import { anyOrigin, geoAliases, newProfile, originTimeZone, searchName, type ProfileDraft } from './profile';
import type { BotUxLlm, SearchIntentReservation } from './ports';

const geoCodes = [...new Set(Object.values(geoAliases))];
const geo = z.string().refine((code) => geoCodes.includes(code));
const nightsSchema = z.strictObject({ min: z.number().int().min(1).max(90), max: z.number().int().min(1).max(90) })
  .refine(({ min, max }) => min <= max);
export const SearchIntentSchema = z.strictObject({
  hard: z.strictObject({
    originIds: z.array(geo).min(1).max(8).optional(),
    destinationIds: z.array(geo).min(1).max(8).optional(),
    nights: nightsSchema.optional(),
    maxFlightStops: z.literal(0).optional(),
  }),
  preferred: z.strictObject({
    originIds: z.array(geo).min(1).max(8).optional(),
    destinationIds: z.array(geo).min(1).max(8).optional(),
    maxFlightStops: z.literal(0).optional(),
  }),
});
type Intent = z.infer<typeof SearchIntentSchema>;
type Tier = keyof Intent;
type GeoField = 'originIds' | 'destinationIds';

const aliases = Object.keys(geoAliases).sort((a, b) => b.length - a.length);
const geoPattern = new RegExp('(?<![\\p{L}\\p{N}])(?:' + aliases.join('|') + ')(?![\\p{L}\\p{N}])', 'gu');
const wordCounts: Readonly<Record<string, number>> = {
  'одного': 1, 'один': 1, 'одну': 1, 'одна': 1, 'двое': 2, 'два': 2, 'двух': 2, 'две': 2,
  'трое': 3, 'три': 3, 'трех': 3, 'четыре': 4, 'четырех': 4,
  'пять': 5, 'пятерых': 5, 'шесть': 6, 'шестерых': 6,
};

const countWords = '(?:' + Object.keys(wordCounts).join('|') + '|\\d{1,2})';
const adultPattern = new RegExp('(?<![\\p{L}\\p{N}])(' + countWords + ')\\s+взросл[\\p{L}]*', 'u');
const childPattern = new RegExp('(?<![\\p{L}\\p{N}])(' + countWords + ')\\s+(?:ребен|дет)[\\p{L}]*', 'u');
const durationPattern = new RegExp('(?<![\\p{L}\\p{N}])на\\s+(' + countWords + ')(?:\\s*[–-]\\s*(\\d{1,2}))?\\s+(недел|ноч)[\\p{L}]*', 'u');
const durationUnit = /(?<!\p{L})(?:недел\p{L}*|ноч(?:ь|и|ей)|день|дня|дней)(?!\p{L})/gu;
const rejection = /(?<!\p{L})(?:не|ни|нет|кроме|против|без|исключ\p{L}*|отказ\p{L}*)(?!\p{L})/u;
const positiveRoutePrefix = /^(?:(?:а|но)(?:\s+|$))?(?:(?:ищи|найди|поиск|тур|поездку)\s*)*(?:(?:только|обязательно|желательно|предпочтительно)\s*)?$/u;
const routeAlternative = /^\s*,?\s*(?:и|или|либо)\s+(?:(?:из|в|на)\s+)?$/u;
const partyTail = new RegExp('^для\\s+' + countWords + '\\s+взросл\\p{L}*'
  + '(?:\\s+и\\s+(?:' + countWords + '\\s+)?(?:ребен|дет)\\p{L}*)?$', 'u');

function partyOrDateTail(tail: string): boolean {
  const value = tail.trim();
  return !value || partyTail.test(value) || /^с\s+\d{1,2}\s+по\s+\d{1,2}\s+\p{L}+$/u.test(value);
}

function routeTail(tail: string): boolean {
  const nextPlace = tail.matchAll(geoPattern).next().value;
  if (partyOrDateTail(tail) || (nextPlace && routeAlternative.test(tail.slice(0, nextPlace.index)))) return true;
  const duration = durationPattern.exec(tail);
  return Boolean(duration && !tail.slice(0, duration.index).trim()
    && partyOrDateTail(tail.slice(duration.index + duration[0].length)));
}

function number(word: string): number {
  return wordCounts[word] ?? Number(word);
}

const cueSchema = z.strictObject({
  code: geo, field: z.enum(['originIds', 'destinationIds']), tier: z.enum(['hard', 'preferred', 'unspecified']),
});
type GeoCue = z.infer<typeof cueSchema>;
const intentTask = 'Return hard and preferred search criteria from these normalized travel cues. Use hard for unspecified constraints.';
const intentInputSchema = z.strictObject({
  task: z.literal(intentTask),
  cues: z.array(cueSchema).max(8),
  nights: nightsSchema.optional(),
  direct: z.enum(['hard', 'preferred']).optional(),
}).refine(({ cues, nights, direct }) => Boolean(cues.length || nights || direct));

export function isCanonicalSearchIntentInput(input: string): boolean {
  if (input.length > 1024) return false;
  try {
    const parsed = intentInputSchema.safeParse(JSON.parse(input));
    return parsed.success && JSON.stringify(parsed.data) === input;
  } catch {
    return false;
  }
}

function routeCues(clause: string): { cues: GeoCue[]; uncertain: boolean } {
  const cues: GeoCue[] = [];
  let offset = 0;
  for (const match of clause.matchAll(geoPattern)) {
    const prefix = clause.slice(offset, match.index);
    offset = match.index + match[0].length;
    const alternative = cues.at(-1);
    const origin = /(?:^|\s)(?:из|откуда)\s*$/u.test(prefix);
    const destination = /(?:^|\s)(?:в|на|куда)\s*$/u.test(prefix);
    const field: GeoField = origin ? 'originIds' : destination ? 'destinationIds'
      : alternative?.field ?? 'destinationIds';
    const routePrefix = prefix.replace(/(?:\s|^)(?:вылет[\p{L}]*\s+)?(?:из|откуда|в|на|куда)\s*$/u, '').trim();
    if (rejection.test(prefix) || !routeTail(clause.slice(offset))
        || (alternative ? !routeAlternative.test(prefix) || alternative.field !== field
          : !positiveRoutePrefix.test(routePrefix))) {
      return { cues: [], uncertain: true };
    }
    cues.push({ code: geoAliases[match[0]], field, tier: alternative?.tier ?? localQualifier(routePrefix) });
  }
  return { cues, uncertain: false };
}

function localQualifier(prefix: string): GeoCue['tier'] {
  if (/(?:^|\s)(?:только|обязательно)$/u.test(prefix.trim())) return 'hard';
  if (/(?:^|\s)(?:желательно|предпочтительно)$/u.test(prefix.trim())) return 'preferred';
  return 'unspecified';
}

function directCue(clause: string): Tier | undefined {
  const match = /^(?:(?:ищи|найди)\s+)?(?:(только|обязательно|желательно|предпочтительно)\s+)?(?:прям\p{L}*\s+рейс\p{L}*|без\s+пересад\p{L}*)$/u.exec(clause);
  if (!match) return undefined;
  return localQualifier(match[1] ?? '') === 'hard' ? 'hard' : 'preferred';
}

function durationCue(clause: string): Intent['hard']['nights'] {
  const match = durationPattern.exec(clause);
  if (!match || [...clause.matchAll(durationUnit)].length !== 1) return;
  const prefix = clause.slice(0, match.index).trim();
  const suffix = clause.slice(match.index + match[0].length);
  const route = routeCues(prefix);
  const hardPrefix = /^(?:только|обязательно)?$/u.test(prefix)
    || (route.cues.length > 0 && !route.uncertain && route.cues.every(({ tier }) => tier !== 'preferred'));
  if (!hardPrefix || !partyOrDateTail(suffix)) return;
  const multiplier = match[3] === 'недел' ? 7 : 1;
  const min = number(match[1]) * multiplier;
  const max = match[2] ? number(match[2]) * multiplier : min;
  return min > 0 && max >= min && max <= 90 ? { min, max } : undefined;
}

function travelSentences(text: string): string[] {
  const sentences: string[] = [];
  const closing: Record<string, string> = { '(': ')', '[': ']', '{': '}', '«': '»', '"': '"' };
  const stack: string[] = [];
  let start = 0;
  for (const [index, char] of text.split('').entries()) {
    if (stack.at(-1) === char) stack.pop();
    else if (Object.hasOwn(closing, char)) stack.push(closing[char]);
    if (stack.length || !'.!?'.includes(char) || /\S/u.test(text[index + 1] ?? '')) continue;
    sentences.push(text.slice(start, char === '?' ? index + 1 : index));
    start = index + 1;
  }
  sentences.push(text.slice(start));
  return sentences;
}

function parseTravel(text: string) {
  const cues: GeoCue[] = [];
  const durations: NonNullable<Intent['hard']['nights']>[] = [];
  const directTiers = new Set<Tier>();
  let uncertain = false;
  let uncertainNights = false;
  let uncertainDirect = false;
  let unclassified = false;
  // Every fragment must be accounted for before any criterion from its sentence is accepted.
  for (const sentence of travelSentences(text)) {
    const fragments = sentence.replace(/\(\s*пожалуйста\s*\)/gu, ' ')
      .split(/[,;](?!\s*(?:или|либо)\s)/u)
      .map((fragment) => fragment.trim())
      .filter((fragment) => fragment && fragment !== 'пожалуйста');
    const sentenceCues: GeoCue[] = [];
    const sentenceDurations: NonNullable<Intent['hard']['nights']>[] = [];
    const sentenceDirect: Tier[] = [];
    let unsupported = false;
    let hasRoute = false;
    let hasDuration = false;
    let hasDirect = false;
    let afterRejection = false;
    // A complete route-only exclusion does not qualify nights or stops elsewhere.
    if (fragments.length === 2 && /^варианты не предлагай$/u.test(fragments[1])) {
      const route = routeCues(fragments[0]);
      if (!route.uncertain && route.cues.length && route.cues.every(({ field }) => field === 'originIds')
          && /^из\s+\p{L}+(?:-\p{L}+)*$/u.test(fragments[0])) {
        uncertain = true;
        continue;
      }
    }
    for (const [index, fragment] of fragments.entries()) {
      const route = routeCues(fragment);
      const duration = durationCue(fragment);
      const direct = directCue(fragment);
      const durationMention = [...fragment.matchAll(durationUnit)].length > 0;
      hasRoute ||= route.cues.length > 0 || route.uncertain;
      hasDuration ||= durationMention;
      hasDirect ||= /прям\p{L}*\s+рейс|без\s+пересад/u.test(fragment);
      // A rejected place followed by an explicit search restart or contrast has a clear scope.
      const rejectionMatch = /^(?:ищи\s+поездку\s+не\s+в\s+(\p{L}+)|(\p{L}+)\s+не\s+(?:рассматриваю|предлагай))$/u.exec(fragment);
      const rejectedPlace = rejectionMatch?.[1] ?? rejectionMatch?.[2];
      const next = fragments[index + 1] ?? '';
      if (rejectedPlace && Object.hasOwn(geoAliases, rejectedPlace) && /^(?:ищи\s+|а\s+в\s+)/u.test(next)) {
        uncertain = true;
        afterRejection = true;
        continue;
      }
      const bareContinuation = index > 0 && Object.hasOwn(geoAliases, fragment);
      const unresolvedContrast = /^(?:а|но)\s+/u.test(fragment) && !afterRejection;
      afterRejection = false;
      if (route.uncertain || bareContinuation || unresolvedContrast || (!route.cues.length && !duration && !direct)
          || (durationMention && !duration)) {
        unsupported = true;
      }
      sentenceCues.push(...route.cues);
      if (duration) sentenceDurations.push(duration);
      if (direct) sentenceDirect.push(direct);
    }
    if (unsupported || sentenceDurations.length > 1) {
      unclassified ||= unsupported;
      uncertain ||= hasRoute;
      uncertainNights ||= hasDuration;
      uncertainDirect ||= hasDirect;
      continue;
    }
    cues.push(...sentenceCues);
    durations.push(...sentenceDurations);
    for (const tier of sentenceDirect) directTiers.add(tier);
  }
  uncertain ||= cues.length > 8;
  // Unconsumed text can qualify either criterion, even without naming it.
  uncertainNights ||= durations.length > 1 || (unclassified && durations.length > 0);
  uncertainDirect ||= directTiers.size > 1 || (unclassified && directTiers.size > 0);
  return {
    cues: cues.slice(0, 8), uncertain,
    nights: uncertainNights ? undefined : durations[0], uncertainNights,
    direct: uncertainDirect ? undefined : directTiers.values().next().value, uncertainDirect,
  };
}

function localIntent(cues: readonly GeoCue[], nights: Intent['hard']['nights'], direct: Tier | undefined): Intent {
  const result: Intent = { hard: {}, preferred: {} };
  for (const cue of cues) {
    const scope = result[cue.tier === 'unspecified' ? 'hard' : cue.tier];
    scope[cue.field] = [...new Set([...(scope[cue.field] ?? []), cue.code])];
  }
  if (nights) result.hard.nights = nights;
  if (direct) result[direct].maxFlightStops = 0;
  return result;
}

function preservesLocalIntent(intent: Intent, local: Intent): boolean {
  if (intent.hard.nights?.min !== local.hard.nights?.min || intent.hard.nights?.max !== local.hard.nights?.max
      || intent.hard.maxFlightStops !== local.hard.maxFlightStops
      || intent.preferred.maxFlightStops !== local.preferred.maxFlightStops) return false;
  return (['hard', 'preferred'] as const).every((tier) =>
    (['originIds', 'destinationIds'] as const).every((field) => {
      const expected = local[tier][field] ?? [];
      const actual = new Set(intent[tier][field] ?? []);
      return actual.size === expected.length && actual.size === (intent[tier][field]?.length ?? 0)
        && expected.every((code) => actual.has(code));
    }));
}

async function refineIntent(
  llm: BotUxLlm, cues: readonly GeoCue[], local: Intent, direct: Tier | undefined,
): Promise<Intent> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      controller.abort();
    }, 3000);
  });
  try {
    // The request contains a finite travel vocabulary only. Never interpolate the raw text or party.
    const request: SearchIntentReservation = {
      purpose: { caller: 'F', useCase: 'interpret-search-profile' },
      input: JSON.stringify({
        task: intentTask,
        cues, nights: local.hard.nights, direct,
      }),
      maxInputTokens: 512,
      maxOutputTokens: 384,
      schema: SearchIntentSchema,
      signal: controller.signal,
    };
    if (!isCanonicalSearchIntentInput(request.input)) return local;
    const reserved = await Promise.race([llm.reserve(request), timeout]);
    if (!reserved || request.signal.aborted) return local;
    const result = await Promise.race([runStructuredLlm(llm.provider, {
      purpose: request.purpose,
      input: request.input,
      budget: {
        reservationId: reserved, maxInputTokens: request.maxInputTokens, maxOutputTokens: request.maxOutputTokens,
      },
      signal: request.signal,
    }, request.schema), timeout]);
    if (result?.status === 'success' && preservesLocalIntent(result.value, local)) return result.value;
    return local;
  } catch {
    return local;
  } finally {
    clearTimeout(timer);
  }
}

function countParty(text: string): ProfileDraft['pendingParty'] {
  const adult = adultPattern.exec(text)?.[1];
  const child = childPattern.exec(text)?.[1];
  const bareChild = /(?:^|\s)ребен(?:ок|ка|ком|ку|ке)(?![\p{L}])/u.test(text);
  const unspecifiedGroup = /(?:^|\s)(?:дет[\p{L}]*|взросл[\p{L}]*)(?![\p{L}])/u.test(text);
  const adults = adult ? number(adult) : 0;
  const children = child ? number(child) : Number(bareChild);
  if ((!adult && /взросл/u.test(text)) || (!child && !bareChild && unspecifiedGroup && /(?:^|\s)дет/u.test(text))) {
    return undefined;
  }
  return adults + children > 0 && adults + children <= 20 ? { adults, children } : undefined;
}

export async function interpretSearch(text: string, llm?: BotUxLlm): Promise<{
  draft: ProfileDraft;
  warnings: readonly string[];
}> {
  const normalized = text.toLowerCase().replaceAll('ё', 'е');
  const { cues, uncertain, nights, uncertainNights, direct, uncertainDirect } = parseTravel(normalized);
  const local = localIntent(cues, nights, direct);
  const intent = llm && (cues.length || nights || direct) ? await refineIntent(llm, cues, local, direct) : local;
  const draft = newProfile();
  const originIds = anyOrigin(text) ? undefined : intent.hard.originIds
    ?? (intent.preferred.originIds ? undefined : draft.value.profile.hard.originIds);
  const profile: SearchProfile = { ...draft.value.profile, hard: { ...intent.hard, originIds }, preferred: intent.preferred,
    notifications: { ...draft.value.profile.notifications, timeZone: originTimeZone(originIds) } };
  const pendingParty = countParty(normalized);
  const warnings = ['Из описания распознаны направление, ночи, прямой рейс и состав. Остальные условия можно добавить перед сохранением.'];
  if (uncertain || !cues.length || /\b[A-Z]{3}\b/u.test(text)) {
    warnings.push('Проверьте направления и вылет. Исключения и неоднозначные маршруты нужно уточнить в редакторе.');
  }
  if (uncertainDirect) warnings.push('Уточните требование к прямому рейсу в поле «Макс. пересадок».');
  if (/\d{1,4}[./-]\d{1,2}|январ|феврал|март|апрел|ма[йяе]|ию[нл]|август|сентябр|октябр|ноябр|декабр|дат|вылететь/u.test(normalized)) {
    warnings.push('Даты из запроса требуют уточнения. Укажите диапазон в поле «Даты вылета».');
  }
  if (uncertainNights) {
    warnings.push('Уточните продолжительность в поле «Ночи».');
  }
  if (!pendingParty && /взросл|дет|ребен/u.test(normalized)) warnings.push('Уточните состав путешественников.');
  return { draft: { ...draft, value: { ...draft.value, name: searchName(intent.hard.destinationIds), profile }, pendingParty }, warnings };
}
