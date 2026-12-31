import { OfferCandidateSchema, PriceQuoteSchema, type EvidenceLocator, type OfferCandidate, type PriceQuote,
  type RawSourceMessage, isUtf16Span } from '../domain';
import { inlineLinks, isEligibleInlineUrl, scanInlineLinks, type InlineLink } from '../domain/inlineLinks';
import { resolveStage1Date, stage1DateToken, stage1NextDay } from './stage1Dates';
import { normalizeStage1Geo, stage1CityWithinCountry, taggedDepartureCities } from './stage1Vocabulary';

export { inlineLinks } from '../domain/inlineLinks';

export type TextField = 'text' | 'caption';
export type Scope = { field: TextField; start: number; end: number };
type Evidence = NonNullable<OfferCandidate['evidence']['tripType']>;
type Fact = { raw: string; span: Scope };
type Term = Exclude<keyof OfferCandidate['terms'], 'quote'>;

export const typePattern = 'пакет(?:ный тур)?|туры?|авиабилеты?|перел[её]ты?|рейсы?|отел[ьи]|гостиница|проживание';
const routePattern = /(?<![\p{L}\d])([A-Z]{3}|[\p{L}]{1,24}(?:-[\p{L}]{1,24}){0,2})[ \t]{0,16}(?:→|✈️?|->|(?<=[A-Z]{3})[-–—](?=[A-Z]{3})|[ ]–[ ]|[ ]—[ ])[ \t]{0,16}([A-Z]{3}|[\p{L}]{1,24}(?:-[\p{L}]{1,24}){0,2})(?![\p{L}\d])/dgu;
const directives = /ignore (?:all |previous |the )?(?:instructions|prompt)|system prompt|(?:игнорируй|забудь).{0,40}(?:инструкц|правил)|(?:верни|выведи|сгенерируй|подставь).{0,24}(?:json|оффер|тур)|<\s*\/?\s*(?:system|assistant|user)\b/iu;
const inactiveWord = String.raw`(?:отмен[её]н[аоы]?|ист[её]к(?:ло|ла|ли)?|снят[аоы]? с продажи|закрыт[аоы]?|неактуальн[аоы]?)`;
const listingNoun = String.raw`(?:рейс|тур|бронь|предложение|поездка|вариант)`;
const inactiveStatus = new RegExp(String.raw`(?:^|[\n;|•]|[.!?] +|[–—] +)[^\p{L}\p{N}\n;|•]{0,16}(?:статус *: *)?(?:(${listingNoun}) +(?:был[ао]? +)?)?(?:отмена(?= *[.!)]*(?:[;\n|•]|$))|${inactiveWord})(?=[\s:!.);]|$)`, 'giu');
const inactiveSuffix = new RegExp(String.raw`\([ ]*(?:${listingNoun} +)?${inactiveWord}(?: [^)\n;]{0,48})?\)`, 'iu');
export const inactiveHeading = /^(?:отмен[её]нн\p{L}*|неактуальн\p{L}*|закрыт\p{L}*) +/iu;

export function isInactiveOffer(text: string): boolean {
  const statuses = [...text.matchAll(inactiveStatus)];
  return statuses.some((match) => !/^рейс$/iu.test(match[1] ?? ''))
    || statuses.length > 0 && (/(?:^|[;\n|•])[^\p{L}\d\n;|•]{0,16}(?:рейс|перел[её]т|авиабилет(?:ы)?) *:/iu.test(text)
      || knownRoutes(text).length > 0)
    || inactiveSuffix.test(text)
    || /(?:^|[\n;|•])[^\p{L}\d\n;|•]{0,16}(?:отмен[её]нн\p{L}*|неактуальн\p{L}*|закрыт\p{L}*) +(?:рейс|тур|предложение|вариант|бронь)(?!\p{L})/iu.test(text);
}
export function isInactiveStatusLine(text: string): boolean {
  return [...text.matchAll(inactiveStatus)].some((match) => match.index === 0);
}

const exampleHeading = /^(?:примеры?|образ[её]ц|инструкция|архив|статистика)(?:[ \t]+[^:;\n]{1,60})?[ \t]*:[ \t]*$/iu;
const liveHeading = /^(?:(?:новые|актуальные|действующие|живые)[ \t]+(?:предложения|варианты|туры|рейсы)|в продаже)[ \t]*:[ \t]*/iu;
const nonOffer = /(?:не[ \t]+(?:предложение|прода[её]м)|цен(?:а|ы)[ \t]+для примера|(?:пример(?:ы|ов)?|образ[её]ц|инструкция)(?:[ \t]+[^:;\n]{1,60})?[ \t]*[:;,]|цены[ \t]+из архива|ищ(?:у|ем)(?:[ \t]+[\p{L}-]+){0,3}[ \t]+(?:тур|авиабилет|отел|перел[её]т|рейс|пут[её]вк|гостиниц)|статистика[ \t]*[:;,])/iu;
const followingPayload = /(?<!\p{L})(?:следующ\p{L}* +строк\p{L}*|ниже|далее|next +line|below)(?!\p{L})/iu;
const templateContext = /(?<!\p{L})(?:шаблон|образ[её]ц|пример)(?!\p{L})/iu;
const internalContext = /(?<!\p{L})(?:для +внутренн\p{L}* +(?:обсуждения|проверки|использования)|только +для +обсуждения)(?!\p{L})/iu;
const archivedBlock = /^(?:(?:эти|данные) +(?:карточки|объявления|варианты|предложения|туры) +(?:снят[аоы]? +с +продажи|больше +неактуальны)|архив(?:н\p{L}*)?(?=[: .!]|$)|(?:цена|цены|запись|карточка|объявление) +из +архива)(?!\p{L})/iu;
const archiveClosure = /^архив +(?:закрыт|заверш[её]н)(?=[.!] +|[.!]? *(?:\||$))[.!]?/iu;
const archiveReference = /^(?:(?:эт[аои]|данн[а-яё]+) +)?(?:подборка|объявлени[ея]|карточк[аи]) +из +архива(?=[: .!]|$)/iu;
const exampleBlock = /^(?:пример|образ[её]ц|шаблон)(?: +(?:сообщения|объявления|карточки|поста|расч[её]та))?(?= *:|[.!]|$)/iu;
const unpublishedBlock = /^не +публикуем +(?:эту +)?(?:подборку|объявление|карточку|предложения)(?=[: .!]|$)/iu;
export const portfolioRole = /^(?:для +всех +(?:вариантов|предложений)|по[ \t]+всем[ \t]+(?:предложениям|вариантам)|(?:смотреть[ \t]+)?все[ \t]+(?:предложения|варианты|туры)|другие[ \t]+предложения|(?:общая[ \t]+)?подборка +(?:всех +)?(?:вариантов|предложений)|общая[ \t]+подборка|(?:к +)?спис(?:ок|ку) +всех +(?:вариантов|предложений)|каталог)(?!\p{L})/iu;
export const sharedHeader = /^[ \t]*(?:для всех вариантов|для всех предложений)[ \t]*:[ \t]*/iu;
const clauseBreak = /[;\r\n|•]|[.!?](?= +\p{L})/u;
const contextWidth = 192;

// Normalize only one-code-unit horizontal whitespace. Spans always index the source.
export const normalizeHorizontal = (text: string) => text.replace(/[\t\p{Zs}]/gu, ' ');

function surroundingClause(text: string, start: number, end: number) {
  return {
    before: text.slice(Math.max(0, start - contextWidth), start).split(clauseBreak).at(-1) ?? '',
    after: text.slice(end, end + contextWidth).split(clauseBreak)[0],
  };
}

const routeClause = /^(?:[^\p{L}\d\n;|•]{0,24})(?:\d{1,3}[.)] +)?(?:вариант +\d+[:.)]? *)?(?:(?:рейсы?|перел[её]ты?|маршрут|авиабилеты?) *: *)?$/iu;

function routeSyntax(text: string) {
  if (!/[→✈–—-]/u.test(text)) return [];
  return [...text.matchAll(routePattern)].filter((match) => {
    const start = match.index!;
    const { before } = surroundingClause(text, start, start);
    const commaLabel = before.split(',').at(-1)?.trimStart() ?? '';
    return (routeClause.test(before) || routeLabel.test(normalizeHeading(commaLabel)) && routeClause.test(commaLabel))
      && !cancellationRouteHeading(adjacentClause(text, start, 'before'));
  });
}

export function knownRoutes(text: string) {
  return routeSyntax(text).filter((match) =>
    [match[1], match[2]].every((place) => normalizeStage1Geo(place, 'route')?.id.length === 3));
}

const namedStatusHead = new RegExp(String.raw`^[^\p{L}\d\r\n;|]{0,16}(?:статус *: *)?(?:(?:рейс|перел[её]т) +(?:((?:был +)?${inactiveWord}) *[:–—-]? *)?|((?:отмена +(?:рейса|перел[её]та)|отмен[её]н +(?:рейс|перел[её]т))) *: *)`, 'iu');
const statedWithdrawal = new RegExp(String.raw`^ *(?:[,–—-] *)?(?:(?:рейсы?|перел[её]ты?|авиабилеты?) +)?(?:был[аои]? +)?${inactiveWord}(?!\p{L})`, 'iu');
const cancellationPolicy = /^(?:отмена(?: +(?:рейса|перел[её]та|брони(?:рования)?))?|(?:условия|политика|штраф|сбор) +отмены) *(?::|$)/iu;
const policyFollowingRoute = /^ *(?:[:(,–—-] *)*(?:бесплатн|платн|без +штраф|с +удержан|со? +штраф|штраф|сбор|до +\d|после +\d|условия|возврат|(?:стоимость|плата|штраф) +отмены|при +отмене|невозврат|по +тарифу|для +(?:билетов|тарифов|пассажиров|бронирований)(?!\p{L})|\d)/iu;
type RouteEndpoint = NonNullable<ReturnType<typeof normalizeStage1Geo>>;
export type RouteCancellation = {
  route?: [RouteEndpoint, RouteEndpoint];
  dates: { departureDate: string[]; returnDate: string[] };
  withdrawn: boolean;
  uncertain: boolean;
};

export function cancellationRouteHeading(text: string): boolean {
  return /^(?:отмена +(?:рейса|перел[её]та)) *: *$/iu.test(stripStage1Bullet(text).trimEnd());
}

export function routePolicyDetail(text: string): boolean {
  const clause = stripStage1Bullet(text);
  return policyStatusDetail.test(clause) || policyFollowingRoute.test(clause) || policyTerminalStatus(clause) !== undefined
    || [...clause.matchAll(pricePattern)].length > 0;
}

const policyStatusDetail = /^(?:[\d\u0000]|цена(?=[: ])|стоимость(?=[: ])|бронь(?=[: ])|бронирование(?=[: ])|ссылка(?=[: ]))/iu;
const policyStatusNote = /\((?:статус|возврат(?!\p{L})[^()\r\n]{0,80})\)/iu;
const policyClauseToken = new RegExp(policyStatusNote.source + '|([;\\r\\n|•▪●]|[.!?](?= +)|,(?!\\d))', 'giu');
const policyStatusSuffix = new RegExp('^(?: +(?:рейсы?|перел[её]ты?|авиабилеты?))?(?: *'
  + policyStatusNote.source + ')?[ .!?)…]*$', 'iu');

function policyClauses(text: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  for (const token of text.matchAll(policyClauseToken)) {
    if (!token[1]) continue;
    clauses.push(text.slice(start, token.index));
    start = token.index + token[0].length;
  }
  clauses.push(text.slice(start));
  return clauses;
}

function policyTerminalStatus(text: string): 'withdrawn' | 'active' | undefined {
  const clause = normalizeHeading(text).replace(/^статус *: */iu, '');
  const positive = clause.replace(/^(?:(?:рейсы?|перел[её]ты?|авиабилеты?) +)?(?:был[аои]? +)?не +/iu, '');
  const match = statedWithdrawal.exec(positive);
  if (match && policyStatusSuffix.test(positive.slice(match[0].length))) {
    return positive === clause ? 'withdrawn' : 'active';
  }
  return undefined;
}

export function namedCancellation(text: string, following = ''): RouteCancellation | undefined {
  const head = namedStatusHead.exec(text);
  if (!head) return undefined;
  // The opaque marker preserves the role of an exact link without charging its
  // source length against the policy scan. Only this semantic view is compacted.
  const continuation = (text.slice(head[0].length) + '\n' + following).replace(/\u0000+/gu, '\u0000');
  const [tail, ...clauses] = policyClauses(continuation);
  const [route] = tail.matchAll(routePattern);
  if (!route || route.index !== 0) return undefined;
  const after = tail.slice(route[0].length);
  const routeStatus = policyTerminalStatus(after);
  const explicitAfter = routeStatus === 'withdrawn';
  if (!head[1] && !head[2] && !explicitAfter) return undefined;
  const policyNoun = Boolean(head[2] && /^отмена/iu.test(head[2]));
  const selector = { departureDate: new Set<string>(), returnDate: new Set<string>() };
  const collectTargetDates = (part: string) => {
    const clause = normalizeHeading(part);
    const dateClause = (pattern: RegExp) => {
      const match = clause.matchAll(pattern).next().value;
      return match?.index === 0 && /^(?: +г\.)?(?: +(?:в +)?(?:[01]?\d|2[0-3]):[0-5]\d)?[ .!?)…]*$/iu
        .test(clause.slice(match[0].length)) ? match : undefined;
    };
    const range = dateClause(dateRangePatterns.flight);
    if (range) {
      selector.departureDate.add(range[1]);
      selector.returnDate.add(range[2]);
      return true;
    }
    for (const key of ['departureDate', 'returnDate'] as const) {
      const match = dateClause(datePatterns[key]);
      if (match) {
        selector[key].add(match[1]);
        return true;
      }
    }
    return false;
  };
  const inlineDate = collectTargetDates(after);
  const parts = clauses.map(stripStage1Bullet).filter(Boolean);
  const incompleteSelector = (part: string, next: string | undefined) => {
    const clause = normalizeHeading(part);
    if (!cancellationDateLabel.test(clause)) return false;
    const refund = /^возврат *: */iu.exec(clause);
    if (!refund) return true;
    const amount = clause.slice(refund[0].length).trim() || next || '';
    return amount.matchAll(pricePattern).next().value?.index !== 0;
  };
  let incompleteDate = !inlineDate && incompleteSelector(after, parts[0]);
  let previousDate = inlineDate;
  let unresolvedQualifier = false;
  let hasPolicy = !inlineDate && cancellationTerms(after);
  let terminalWithdrawal = explicitAfter;
  let activeStatus = routeStatus === 'active';
  for (const [index, part] of parts.entries()) {
    if (collectTargetDates(part)) {
      previousDate = true;
      continue;
    }
    if (previousDate && /^(?:время *: *)?(?:[01]?\d|2[0-3]):[0-5]\d[ .]*$/iu.test(part)) {
      previousDate = false;
      continue;
    }
    previousDate = false;
    const otherStatus = namedStatusHead.exec(part);
    if (decisiveHeading(part)
      || (otherStatus && [...part.slice(otherStatus[0].length).matchAll(routePattern)][0]?.index === 0)) break;
    incompleteDate ||= incompleteSelector(part, parts[index + 1]);
    const status = policyTerminalStatus(part);
    terminalWithdrawal ||= !unresolvedQualifier && status === 'withdrawn';
    activeStatus ||= status === 'active';
    if (!routePolicyDetail(part)) {
      unresolvedQualifier = true;
      // Unclassified prose prevents inference from a bare policy heading, but
      // later selector clauses still constrain an explicit withdrawal.
      continue;
    }
    hasPolicy ||= cancellationTerms(part);
  }
  const origin = normalizeStage1Geo(route[1], 'route');
  const destination = normalizeStage1Geo(route[2], 'route');
  const explicit = !policyNoun || terminalWithdrawal;
  const dates = { departureDate: [...selector.departureDate], returnDate: [...selector.returnDate] };
  const hasDate = dates.departureDate.length > 0 || dates.returnDate.length > 0;
  const shortPolicy = continuation.length <= contextWidth;
  const implicit = shortPolicy && !hasPolicy && !unresolvedQualifier && !activeStatus
    && (inlineDate || /^[ .!?)…]*$/u.test(after));
  return { route: origin && destination ? [origin, destination] : undefined, dates,
    uncertain: incompleteDate && (explicit || !hasPolicy && !activeStatus),
    withdrawn: !incompleteDate && (explicit && (hasDate || shortPolicy) || implicit) };
}

function cancellationTerms(part: string): boolean {
  return policyFollowingRoute.test(part) || policyAmountQualifier.test(part) || [...part.matchAll(pricePattern)].length > 0;
}

export function candidateMatchesCancellation(candidate: OfferCandidate, status: RouteCancellation, publication: string): boolean {
  const { route, dates } = status;
  const { tripType, originId, originAirport, destinationId, destinationAirport, departureDate, returnDate } = candidate.terms;
  if (!route || tripType === 'hotel') return false;
  const matches = (endpoint: RouteEndpoint, place?: string, airport?: string) => endpoint.airport
    ? airport === endpoint.airport : (airport ? normalizeStage1Geo(airport, 'route')?.id : place) === endpoint.id;
  return matches(route[0], originId, originAirport) && matches(route[1], destinationId, destinationAirport)
    && dates.departureDate.every((date) => departureDate && resolveStage1Date(date, publication)?.value === departureDate)
    && dates.returnDate.every((date) => returnDate && resolveStage1Date(date, publication, departureDate)?.value === returnDate);
}

export const packageHeading = /^(?: *[•▪●] *)?(?:[^\p{L}\d\n;|•]{0,24})(?:вариант +\d+[:.)]? +)?(?:пакет(?:ный тур)?|туры?) *:/iu;
const componentHeading = /^(?:[^\p{L}\d\n;|•]{0,24})(?:перел[её]т|маршрут|проживание|размещение|отель в туре) *:/iu;
const componentPrice = /(?<!\p{L})(?:(?:цена|стоимость) +(?:(?:авиа)?билета|перел[её]та|проживания|номера)|тариф +(?:на +)?перел[её]т)(?!\p{L})/iu;

const flightSubject = 'авиабилеты?|билеты?|рейсы?|перел[её]ты?';
const flightHeading = new RegExp('^(?:' + flightSubject + '|маршрут) *:', 'iu');
export const routeLabel = /^маршрут *:/iu;

export function normalizeHeading(text: string): string {
  return stripStage1Bullet(text).replace(inactiveHeading, '')
    .replace(/^[^\p{L}\p{N}\r\n;|\u0000]{0,24}/u, '');
}

export function flightComponentHeading(text: string): boolean {
  const heading = normalizeHeading(text).replace(/^вариант +\d+[:.)]? */iu, '');
  return flightHeading.test(heading) && !startsDateLabel.test(heading);
}

const commercialType = new RegExp('^(?:' + typePattern + ') *:', 'iu');
export function commercialHeading(text: string): boolean {
  const heading = normalizeHeading(text);
  return /^вариант +\d+(?!\d|\p{L})/iu.test(heading)
    || !startsDateLabel.test(heading) && commercialType.test(heading);
}

export function decisiveHeading(text: string): boolean {
  const content = stripStage1Bullet(text).replace(inactiveHeading, '');
  return !/^[^\p{L}\p{N}]*\u0000/u.test(content)
    && (commercialHeading(content) || flightComponentHeading(content)
      || knownRoutes(content)[0]?.index === 0 || startsDirectTitle.test(content) || packageForCity.test(content));
}

const packageAssociation = /(?<!\p{L})(?:(?:был[аои]?|будет|является|уже|тоже) +)?(?:(не) +(?:[–—-] +)?(?:(?:был[аои]?|будет|является) +)?(?:ранее +)?)?(?:включ[её]н[аоы]? +в +(?:(?:стоимость|цену) +(?:тура|пакета)|туры?|пакеты?)|вход(?:ит|ят) +в +(?:(?:стоимость|цену) +(?:тура|пакета)|туры?|пакеты?)|в +составе +(?:тура|пакета)|част[ьи] +(?:тура|пакета))(?!\p{L})/giu;
const fullFlightSubject = new RegExp('^(?:' + flightSubject + ')[ :–—-]*$', 'iu');
type Inclusion = 'included' | 'excluded' | 'ambiguous' | undefined;

function combineInclusion(roles: Inclusion[]): Inclusion {
  const positive = roles.includes('included') || roles.includes('ambiguous');
  const negative = roles.includes('excluded') || roles.includes('ambiguous');
  return positive && negative ? 'ambiguous' : positive ? 'included' : negative ? 'excluded' : undefined;
}

function association(text: string, flightOnly = false, subjectOnly = false): Inclusion {
  const mentions = [...text.matchAll(packageAssociation)].filter((match) => {
    if (!flightOnly) return true;
    const lead = normalizeHeading(text.slice(0, match.index)).trimEnd();
    if (!lead || fullFlightSubject.test(lead)) return true;
    if (subjectOnly) return false;
    if (hasStage1Price(lead)) {
      const lastPrice = [...lead.matchAll(pricePattern)].at(-1)!;
      const label = lead.slice(0, lastPrice.index!).trimEnd();
      return (!label || ticketPriceLabel.test(label) || knownRoutes(label).some((route) =>
        /^[ ,:–—-]*$/u.test(label.slice(route.index! + route[0].length))))
        && /^[ ,–—-]*$/u.test(lead.slice(lastPrice.index! + lastPrice[0].length));
    }
    return knownRoutes(lead).some((route) => /^[ ,–—-]*$/u.test(lead.slice(route.index! + route[0].length)));
  });
  return combineInclusion(mentions.map((match) => match[1] ? 'excluded' : 'included'));
}

export const packagePriceLabel = /^(?:цена|стоимость) +(?:тура|пакета)(?!\p{L})/iu;

export function inclusionContinuation(text: string): boolean {
  return association(stripStage1Bullet(text), true, true) !== undefined;
}

export function unlabelledFlightAmount(text: string): boolean {
  const entry = stripStage1Bullet(text);
  const amount = entry.matchAll(pricePattern).next().value;
  return amount?.index === 0 && quoteAmount(amount[0]) !== undefined;
}

export function associatedFlightAmount(text: string): boolean {
  return unlabelledFlightAmount(text) && association(stripStage1Bullet(text), true) !== undefined;
}

export function excludedFlightDetail(text: string): boolean {
  return association(stripStage1Bullet(text), true) === 'excluded';
}

export function packagePriceContinuation(text: string): boolean {
  return packagePriceLabel.test(stripStage1Bullet(text)) || inclusionContinuation(text)
    || componentPrice.test(text) && association(text, true) === 'included';
}

export const ticketPriceLabel = /^(?:цена|стоимость|тариф) +(?:авиа)?(?:билета|перел[её]та)(?!\p{L})/iu;

export function independentTicketQuote(text: string): boolean {
  return ticketPriceLabel.test(stripStage1Bullet(text)) && hasStage1Price(text) && association(text, true) !== 'included';
}

const flightDateDetail = /^(?:вылет|дата вылета|отправление|обратно|возврат|обратный рейс|дата перел[её]та) *(?::| +\d)/iu;
export function flightDetailContinuation(text: string): boolean {
  const entry = stripStage1Bullet(text);
  return startsDateLabel.test(entry) || flightDateDetail.test(entry)
    || /^(?:места +ограничены|осталось +\d+ +мест)(?!\p{L})/iu.test(entry);
}

export function flightDateContinuation(text: string): boolean {
  return flightDetailContinuation(text) && !/^проживание *:/iu.test(stripStage1Bullet(text));
}

export function itineraryRoute(text: string): boolean {
  const heading = normalizeHeading(text);
  return routeLabel.test(heading) && knownRoutes(heading).length > 0 && !hasStage1Price(heading);
}

const flightLinkRole = /^(?:ссылка +на +(?:рейс|перел[её]т|авиабилет|билет)|(?:бронь|бронирование) +(?:рейса|перел[её]та|авиабилета|билета))(?!\p{L})/iu;
const packageLinkRole = /^(?:ссылка +на +(?:тур|пакет)|(?:бронь|бронирование) +(?:тура|пакета))(?!\p{L})/iu;
const flightBookingDetail = /^(?:(?:бронь|бронирование|ссылка) *: *)?\u0000+/iu;
const ordinaryPriceLabel = /^(?:цена|стоимость|тариф) *:/iu;

export function flightOwnedDetail(text: string, previous: string, excluded = false): boolean {
  const entry = stripStage1Bullet(text);
  if (!entry || commercialHeading(entry) || packagePriceLabel.test(entry)
      || packageLinkRole.test(entry) || basePriceContinuation(entry) && !ticketPriceLabel.test(entry)
        && !(excluded && ordinaryPriceLabel.test(entry))) return false;
  return itineraryRoute(entry) || ticketPriceLabel.test(entry) || flightDetailContinuation(entry)
    || association(entry) !== undefined || flightBookingDetail.test(entry)
    || flightLinkRole.test(entry) || excluded && ordinaryPriceLabel.test(entry)
    || /^(?:прямой рейс|без пересадок)$/iu.test(entry)
    || unlabelledFlightAmount(entry) || ticketPriceLabel.test(stripStage1Bullet(previous)) && hasStage1Price(entry);
}
const roleSeparator = /[;\r\n|•]|[.!?](?= +\p{L})|,(?= *\p{L})/gu;

function roleClauses(text: string) {
  const clauses: { start: number; end: number; text: string }[] = [];
  let start = 0;
  for (const boundary of text.matchAll(roleSeparator)) {
    clauses.push({ start, end: boundary.index!, text: stripStage1Bullet(text.slice(start, boundary.index)) });
    start = boundary.index! + boundary[0].length;
  }
  clauses.push({ start, end: text.length, text: stripStage1Bullet(text.slice(start)) });
  return clauses.filter((clause) => clause.text);
}

type FlightOwner = { start: number; end: number; inclusion: Inclusion };

function flightOwners(text: string, independentFare = false): FlightOwner[] {
  const owners: FlightOwner[] = [];
  let owner: FlightOwner | undefined;
  let previous = '';
  const clauses = roleClauses(text);
  for (const [index, clause] of clauses.entries()) {
    const entry = clause.text;
    if ((!owner || !itineraryRoute(entry)) && (flightComponentHeading(entry) || knownRoutes(entry)[0]?.index === 0)) {
      owner = { start: clause.start, end: clause.end, inclusion: association(entry, true) };
      owners.push(owner);
    } else if (owner) {
      const inclusion = association(entry, true);
      const next = clauses[index + 1]?.text ?? '';
      const followingExclusion = ordinaryPriceLabel.test(entry)
        && (excludedFlightDetail(next) || unlabelledFlightAmount(next) && excludedFlightDetail(clauses[index + 2]?.text ?? ''));
      if (!flightOwnedDetail(entry, previous, independentFare || owner.inclusion === 'excluded' || followingExclusion)) {
        owner = undefined;
      } else {
        owner.end = clause.end;
        owner.inclusion = combineInclusion([owner.inclusion, inclusion]);
      }
    }
    previous = entry;
  }
  return owners;
}

export function flightInclusion(text: string): Inclusion {
  const content = stripStage1Bullet(text);
  const owner = flightOwners(content)[0];
  return owner?.start === 0 ? owner.inclusion : undefined;
}

export function packageComponent(prefix: string, independentSeparator = false, followingTicket = false): boolean {
  const content = stripStage1Bullet(prefix);
  const [head, continuation = ''] = content.split(clauseBreak, 2);
  const owner = flightOwners(content, independentSeparator)[0];
  const ownedFlight = owner?.start === 0 ? owner : undefined;
  const inclusion = ownedFlight?.inclusion;
  if (inclusion === 'included' || inclusion === 'ambiguous') return true;
  if (inclusion === 'excluded') return false;
  const separatelyPriced = followingTicket || componentPrice.test(head)
    || continuation.trimStart().search(componentPrice) === 0;
  const alone = hasStage1Price(head) || independentSeparator && hasStage1Price(continuation)
    && !packagePriceLabel.test(continuation.trimStart());
  const [route] = knownRoutes(head);
  const independentRoute = independentSeparator && route && (route.index === 0 || flightComponentHeading(head));
  if (independentRoute) {
    return !ownedFlight || ![...content.matchAll(pricePattern)].some(match => ticketFare(content, match, ownedFlight, true));
  }
  if (componentHeading.test(head)) return !separatelyPriced && !(independentSeparator && alone);
  const property = /^(?:[^\p{L}\d\n;|•]{0,24})отел[ьи] *: *([^,;|•\n]+)/iu.exec(head)?.[1];
  if (property && !normalizeStage1Geo(property.trim()) && !separatelyPriced
      && !roleClauses(head).some(({ text }) => !packagePriceLabel.test(text) && hasStage1Price(text))) {
    // A property descriptor inside the current package is not a separate hotel offer.
    // A recognized city heading is an independent destination.
    if (!normalizeStage1Geo(property.trim().split(/ *[–—(] */u)[0])) return true;
  }
  return route?.index === 0 && !alone && !separatelyPriced;
}

function noncommercialBlockLead(body: string): boolean {
  const prefix = body.slice(0, contextWidth);
  const pointsAhead = followingPayload.test(prefix);
  return directives.test(prefix) && pointsAhead
    || archivedBlock.test(prefix) || archiveReference.test(prefix) || exampleBlock.test(prefix) || unpublishedBlock.test(prefix)
    || templateContext.test(prefix) && (pointsAhead && nonOffer.test(prefix) || internalContext.test(prefix))
    || internalContext.test(prefix) && nonOffer.test(prefix);
}

function sampleDeclaration(body: string): 'awaiting-payload' | 'has-payload' | undefined {
  if (!exampleHeading.test(body) && !noncommercialBlockLead(body)) return undefined;
  const prefix = body.slice(0, contextWidth);
  const hasPayload = [...prefix.matchAll(/[:.!?;] +/gu)].some(({ index, 0: delimiter }) =>
    decisiveHeading(prefix.slice(index + delimiter.length)));
  return hasPayload ? 'has-payload' : 'awaiting-payload';
}

const linkLabelKinds = new Set(['url', 'text-url', 'MessageEntityUrl', 'MessageEntityTextUrl']);

function policyShadow(text: string, entities: readonly RawSourceMessage['entities'][number][]): string {
  if (!text.includes('|')) return text;
  // Entity-owned labels are opaque to policy, but still available to fact and link extraction.
  const labelSpans = entities.flatMap(({ kind, span, url }) =>
    linkLabelKinds.has(kind) && url && isEligibleInlineUrl(url) && isUtf16Span(text, span) ? [span] : []);
  const protectedSpans = [...scanInlineLinks(text, entities).masks, ...labelSpans].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of protectedSpans) {
    if (end <= cursor) continue;
    parts.push(text.slice(cursor, Math.max(cursor, start)), text.slice(Math.max(cursor, start), end).replace(/[^\r\n]/g, '\u0000'));
    cursor = end;
  }
  return parts.join('') + text.slice(cursor);
}

const policyHead = (text: string) => text.trimStart().replace(/^[^\p{L}\p{N} \n]{1,12} */u, '').trimEnd();

function policyPrefix(leg: string, blocked: boolean, shared: boolean) {
  const head = policyHead(leg);
  const offset = leg.indexOf(head);
  const markers: { start: number; end: number }[] = [];
  let at = 0;
  let resumed = false;
  while (at < head.length) {
    const remaining = head.slice(at);
    const live = liveHeading.exec(remaining);
    const closure = live ? undefined : archiveClosure.exec(remaining);
    if (closure && blocked && !resumed) {
      return { body: head, policyEnd: 0, markers, resumed, heldClosure: true,
        closurePayload: Boolean(remaining.slice(closure[0].length).replace(/[\s|]/gu, '')) };
    }
    const marker = live ?? closure;
    if (!marker) break;
    resumed ||= Boolean(live);
    const start = offset + at;
    at += marker[0].length;
    markers.push({ start, end: offset + at });
    while (head[at] === ' ' || head[at] === '\t') at++;
    if (closure && head[at] === '|') {
      at++;
      while (head[at] === ' ' || head[at] === '\t') at++;
    }
    const tail = head.slice(at);
    const normalized = policyHead(tail);
    const skipped = normalized ? tail.indexOf(normalized) : tail.length;
    if (resumed && /^—[ \t]+$/u.test(tail.slice(0, skipped))
      && (liveHeading.test(normalized) || archiveClosure.test(normalized) || !shared && leadingPrice.test(normalized))) {
      // A standalone dash in this prefix would otherwise start a sibling bullet.
      markers.push({ start: offset + at, end: offset + at + 1 });
    }
    // A real pipe still delimits the next policy leg after a live marker.
    const pipe = tail.slice(0, skipped).indexOf('|');
    at += pipe < 0 ? skipped : pipe;
  }
  return { body: head.slice(at), policyEnd: at ? offset + at : 0, markers,
    resumed, heldClosure: false, closurePayload: false };
}

function maskMarkers(source: string, markers: ReturnType<typeof policyPrefix>['markers']): string {
  for (const { start, end } of markers) {
    source = source.slice(0, start) + ' '.repeat(end - start) + source.slice(end);
  }
  return source;
}

export function maskSource(raw: string, entities: readonly RawSourceMessage['entities'][number][] = []):
  { text: string; excluded: string; links: InlineLink[] } {
  const normalized = normalizeHorizontal(raw);
  const lines = normalized.split(/(?<=\n)/u);
  const policyLines = policyShadow(normalized, entities).split(/(?<=\n)/u);
  const blocked = new Uint8Array(lines.length);
  let example = false;
  let exampleBody = false;
  let inactive = false;
  let shared = false;
  for (const [index, original] of lines.entries()) {
    const previous = lines[index - 1];
    if (previous !== undefined) {
      if (blocked[index - 1] || !previous.trim()) shared = false;
      else if (sharedHeader.test(previous)) shared = true;
      else if (portfolioRole.test(previous.trimStart())) shared = false;
    }
    let line = original;
    let policy = policyLines[index];
    const prefix = policyPrefix(policy, example || inactive, shared);
    if (prefix.heldClosure) {
      blocked[index] = 1;
      // A notice alone cannot consume a declared example's payload.
      if (prefix.closurePayload) exampleBody ||= example;
      continue;
    }
    if (!prefix.body || prefix.resumed) {
      if (prefix.resumed || exampleBody) {
        example = false;
        exampleBody = false;
      }
      inactive = false;
    }
    if (prefix.policyEnd) {
      const blank = ' '.repeat(prefix.policyEnd);
      // Skipped decorations and opaque label text belong to the original source.
      line = maskMarkers(line, prefix.markers);
      policy = blank + policy.slice(prefix.policyEnd);
    }
    const pipes = [...policy.matchAll(/\|/gu)].map(({ index: at }) => at);
    const parts: string[] = [];
    const visiblePolicy: string[] = [];
    let cursor = 0;
    let declared = false;
    const firstContent = policy.search(/\S/u);
    const firstBoundary = pipes.find(pipe => pipe !== firstContent);
    const headDeclaration = sampleDeclaration(policyHead(policy.slice(0, firstBoundary)));
    if (headDeclaration) {
      example = true;
      exampleBody = headDeclaration === 'has-payload'
        || firstBoundary !== undefined && Boolean(policyHead(policy.slice(firstBoundary + 1)));
      blocked[index] = 1;
      continue;
    }
    for (const [i, pipe] of pipes.entries()) {
      // A pipe directly after a live marker is the start of the first listing.
      if (pipe === firstContent) continue;
      const end = pipes[i + 1] ?? line.length;
      const segmentStart = pipe + 1;
      const segment = policyPrefix(policy.slice(segmentStart, end), declared, shared);
      if (segment.resumed) declared = false;
      const declaration = segment.heldClosure ? undefined : sampleDeclaration(segment.body);
      const maskSegment = segment.heldClosure || Boolean(declaration || declared && segment.body);
      if (segment.heldClosure) {
        declared = !segment.closurePayload;
      } else if (maskSegment) {
        declared = declaration === 'awaiting-payload';
      }
      const maskEnd = maskSegment ? end : segmentStart + segment.policyEnd;
      if (maskEnd === segmentStart) continue;
      const source = line.slice(segmentStart, maskEnd);
      const blank = source.replace(/[^\r\n]/g, ' ');
      parts.push(line.slice(cursor, segmentStart), maskSegment ? blank : maskMarkers(source, segment.markers));
      visiblePolicy.push(policy.slice(cursor, segmentStart), blank);
      cursor = maskEnd;
    }
    if (cursor) {
      line = parts.join('') + line.slice(cursor);
      policy = visiblePolicy.join('') + policy.slice(cursor);
    }
    lines[index] = line;
    const body = policyHead(policy);
    if (example && body && !/^(?:для всех|примеры?)[ \t]/iu.test(body)) {
      exampleBody = true;
    }
    if (nonOffer.test(body)) inactive = true;
    if (example || inactive || directives.test(body)) blocked[index] = 1;
    else if (declared) {
      example = true;
      exampleBody = false;
    }
  }
  const excluded = lines.map((line, index) => blocked[index] ? line.replace(/[^\r\n]/g, ' ') : line).join('');
  let cursor = 0;
  const parts: string[] = [];
  const { links, masks } = scanInlineLinks(excluded, entities);
  for (const span of masks) {
    // An opaque delimiter prevents a regex from joining facts on opposite sides of a URL.
    parts.push(excluded.slice(cursor, span.start), '\u0000'.repeat(span.end - span.start));
    cursor = span.end;
  }
  parts.push(excluded.slice(cursor));
  return { text: parts.join(''), excluded, links };
}

export const startsDateLabel = /^(?:перел[её]т|проживание)[ \t]*:[ \t]*(?:\d|сегодня|послезавтра|завтра|через[ \t]+\d)(?!\p{L})/iu;
const typeLabel = new RegExp(String.raw`(?:^|[\n•▪●])[^\p{L}\d\n;|•]{0,24}(?:вариант[ \t]+\d+[:.)]?[ \t]*|\d{1,3}[.)][ \t]+)?(${typePattern})(?=[ \t]*:|[ \t]+без[ \t]+перел)`, 'dgiu');
const placeToken = String.raw`([\p{L}]+(?:-[\p{L}]+)*(?:[ \t]+[\p{L}]+(?:-[\p{L}]+)*){0,2})`;
const originLabel = new RegExp(String.raw`(?:^|[\s;,])(?:из[ \t]+|(?:откуда|город вылета)[ \t]*:[ \t]*)${placeToken}`, 'dgiu');
const destinationLabel = new RegExp(String.raw`(?:^|[\s;,])(?:куда|направление|город|страна)[ \t]*:[ \t]*${placeToken}`, 'dgiu');
const typeDestination = new RegExp(String.raw`(?:^|[;\n•|])[^\p{L}\d\n;|•]{0,24}(?:вариант[ \t]+\d+[:.)]?[ \t]*|\d{1,3}[.)][ \t]+)?(?:${typePattern})[ \t]*:[ \t]*${placeToken}`, 'dgiu');
const namedDestination = /(?<!\p{L})из[ \t]+[\p{L}-]+(?:[ \t]+[\p{L}-]+){0,2}?[ \t]+в[ \t]+([\p{L}-]+(?:[ \t]+[\p{L}-]+){0,2})/dgiu;

const directTitle = /^(?:[^\p{L}\d\n;|•]{0,24})([\p{L}][\p{L} -]{0,63}),[ \t]*\d{1,3}[ \t]+ноч(?:ей|и|ь)(?!\p{L})/dgiu;
export const startsDirectTitle = new RegExp(directTitle.source, 'iu');
export const packageForCity = /^[\p{L}][\p{L} -]{0,40} +для +([\p{L}-]+) +на +прямых +рейсах[ \t]*:/iu;
const audienceOrigin = new RegExp(packageForCity.source, 'dgiu');
const stayDestination = /\b\d{1,3}[ \t]+ноч(?:ей|и|ь)[ \t]+(?:на|в)[ \t]+([\p{L}-]+)[ \t]+за[ \t]+\d/dgiu;
const pricedInclusions = /(?<!\p{L})перел[её]т\p{L}*[^\n]*проживани\p{L}*[^\n]*в цене(?!\p{L})/dgiu;
const directOrigin = /(?:^|[;\n|•])[ \t]*вылет из[ \t]*:[ \t]*([\p{L}]+(?:-[\p{L}]+)*)(?!\p{L})/dgiu;
const directDates = new RegExp(String.raw`(?:^|[;\n|•]|#[\p{L}\d_-]+(?=[ \t]))[ \t]*даты[ \t]*:[ \t]*(${stage1DateToken})[ \t]*[–—-][ \t]*(${stage1DateToken})`, 'dgiu');

const numberToken = String.raw`(?:\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,5}|\d{1,18})(?:[.,]\d{1,2}(?!\d))?`;
const currencyToken = String.raw`(?:₽|[PР]|руб(?:лей|ля|ль|\.)?|RUB|EUR|USD|€|доллар(?:ов|а)?[ \t]+США|евро|THB|AED|CNY|TRY|GBP)`;
const horizontal = String.raw`[ \t]`;
const upperBound = String.raw`(?:до|максимум|не +(?:более|больше|выше|дороже)|в +пределах|up +to|at +most)`;
const pricePattern = new RegExp(String.raw`(?<![\p{L}\d.,+\-−])(?:(от|${upperBound})${horizontal}+|([≤<])${horizontal}*)?(${numberToken})(?:${horizontal}*(${currencyToken})?${horizontal}*([–—-]|до[ \t]+)${horizontal}*(${numberToken}))?${horizontal}*(${currencyToken})(?![\p{L}\d])`, 'dgiu');
const leadingPrice = new RegExp('^' + pricePattern.source, 'iu');
const feeContext = /(?<!\p{L})(?:доплат\p{L}*|сбор\p{L}*|налог\p{L}*|страховк\p{L}*|багаж\p{L}*|трансфер\p{L}*|комисси\p{L}*|депозит\p{L}*|штраф\p{L}*|удержан\p{L}*|удержива\p{L}*)(?!\p{L})/iu;
const upperPrefix = new RegExp(String.raw`(?:^|[^\p{L}])(?:${upperBound}|[≤<])[ :,(\u2013\u2014-]*$`, 'iu');
const upperSuffix = /^ *(?:[(,–—-] *)?(?:максимум|(?:или )?не +(?:дороже|выше|более|больше)|или (?:меньше|дешевле))(?=[^\p{L}]|$)/iu;

function upperAttached(text: string, start: number, end: number) {
  const { before } = surroundingClause(text, start, end);
  if (upperPrefix.test(before) || (!before.trim() && upperPrefix.test(adjacentClause(text, start, 'before')))) return true;
  const tail = text.slice(end, end + contextWidth);
  // Consume only recognized quote units. A new priced clause or listing stops ownership.
  const qualifier = new RegExp(String.raw`^ *(?:[,;] *)?(?:\r?\n *)?(?:${basisPattern.source}|${periodPattern.source})`, 'iu');
  let remaining = tail;
  for (let i = 0; i < 2; i++) remaining = remaining.replace(qualifier, '');
  const first = remaining.split(clauseBreak)[0];
  const adjacent = adjacentClause(remaining, 0, 'after');
  return [first, adjacent].some((part) => upperSuffix.test(part) && ![...part.matchAll(pricePattern)].length);
}

const adjacentFee = /^(?:(?:это|указанн\p{L}* сумм\p{L}*|сумма|речь) +(?:за +|об? +)?|только +|в качестве +|за +).*?(?<!\p{L})(?:доплат|сбор|налог|страховк|багаж|трансфер|комисси|депозит)/iu;

function adjacentClause(text: string, at: number, side: 'after' | 'before') {
  const parts = side === 'after'
    ? text.slice(at, at + contextWidth).split(clauseBreak)
    : text.slice(Math.max(0, at - contextWidth), at).split(clauseBreak).reverse();
  // A line break plus a bullet can create two delimiters at the same
  // semantic boundary. Ignore empty and marker-only fragments.
  return parts.slice(1).map((part) => stripStage1Bullet(part).trim())
    .find((part) => /[\p{L}\p{N}\u0000]/u.test(part)) ?? '';
}

const policyAmountQualifier = /^ *(?:[,(–—-] *)?(?:при +отмене|за +отмену|при +аннуляции|за +аннуляцию)(?!\p{L})/iu;
const basePriceRole = /^(?:цена|стоимость|тариф)(?: +(?:тура|пакета|номера|проживания|билета|перел[её]та))? *:/iu;

function feeAttached(text: string, start: number, end: number) {
  const { before, after } = surroundingClause(text, start, end);
  const adjacentBefore = adjacentClause(text, start, 'before');
  const adjacentAfter = adjacentClause(text, end, 'after');
  const nearestLabel = stripStage1Bullet(before.split(',').at(-1) ?? '');
  const explicitBase = basePriceRole.test(nearestLabel) && !feeContext.test(nearestLabel)
    || !nearestLabel && basePriceRole.test(adjacentBefore) && !feeContext.test(adjacentBefore);
  const separator = after.search(/[,(/–—-]/u);
  const laterClause = separator < 0 ? '' : after.slice(separator);
  const pricedFeeAfter = feeContext.test(laterClause) && [...laterClause.matchAll(pricePattern)].length > 0;
  const routePolicyBefore = /^отмена +(?:рейса|перел[её]та) *:/iu;
  return !explicitBase && (cancellationPolicy.test(nearestLabel) || feeContext.test(before)
    || routePolicyBefore.test(stripStage1Bullet(before))
    || !nearestLabel && routePolicyBefore.test(stripStage1Bullet(adjacentBefore)))
    || policyAmountQualifier.test(after)
    || feeContext.test(after) && !pricedFeeAfter && !(explicitBase && association(after) === 'included')
    || (!stripStage1Bullet(before).trim() && /:$/u.test(adjacentBefore)
      && (feeContext.test(adjacentBefore) || cancellationPolicy.test(stripStage1Bullet(adjacentBefore))))
    || adjacentFee.test(adjacentAfter) && !Array.from(adjacentAfter.matchAll(pricePattern)).length;
}

export const stage1Bullet = /^[ \t]*(?:\d{1,3}[.)][ \t]+|[•▪●][ \t]*|[-–—][ \t]+)/u;

export function stripStage1Bullet(text: string): string {
  return text.trimStart().replace(stage1Bullet, '');
}

export function independentFeeLine(text: string): boolean {
  const clause = stripStage1Bullet(text).split(clauseBreak)[0];
  const label = clause.split(':', 1)[0].trim();
  return !/\d/u.test(label) && (cancellationPolicy.test(clause) || (clause.includes(':') && feeContext.test(label)));
}

export function basePriceContinuation(text: string): boolean {
  return basePriceRole.test(stripStage1Bullet(text));
}

export function hasStage1Price(text: string): boolean {
  return [...text.matchAll(pricePattern)].some((match) => quoteAmount(match[0]) !== undefined);
}

function priceLabel(text: string, from: number, before: string): string {
  return stripStage1Bullet(before.split(/[,–—](?= *(?:цена|стоимость|тариф)(?: +|:))/iu).at(-1) ?? '')
    || adjacentClause(text, from, 'before');
}

function ticketFare(text: string, match: RegExpMatchArray, owner: FlightOwner, independent = false): boolean {
  const from = match.index!;
  const to = from + match[0].length;
  if (from < owner.start || to > owner.end || feeAttached(text, from, to)) return false;
  const { before, after } = surroundingClause(text, from, to);
  const label = priceLabel(text, from, before);
  if (packagePriceLabel.test(label) || rangeContinuation.test(after) || /\d +$/u.test(before)) return false;
  const baseAmount = Boolean(quoteAmount(match[0])) && !upperAttached(text, from, to);
  if (ticketPriceLabel.test(label)) return !independent || baseAmount;
  return (independent || owner.inclusion === 'excluded') && baseAmount
    && (ordinaryPriceLabel.test(label) || !stripStage1Bullet(before)
    || knownRoutes(before).some((route) => /^[ :–—-]*$/u.test(before.slice(route.index! + route[0].length))));
}

function sharedPackagePriceBoundary(body: string, hasFlightBooking: (owner: FlightOwner) => boolean): number | undefined {
  if (packageHeading.test(body) || !/(?:цена|стоимость) +(?:тура|пакета)/iu.test(body)) return undefined;
  const packageClause = roleClauses(body).find(({ text }) => packagePriceLabel.test(text));
  if (!packageClause?.start) return undefined;
  const flight = body.slice(0, packageClause.start);
  const [route, other] = knownRoutes(flight);
  if (!route || other) return undefined;
  const owner = flightOwners(flight).find(({ start, end }) => start <= route.index! && route.index! < end);
  if (!owner || owner.inclusion === 'included' || owner.inclusion === 'ambiguous') return undefined;
  const typed = flightComponentHeading(flight) && !routeLabel.test(normalizeHeading(flight));
  if (!typed && ![...flight.matchAll(pricePattern)].some((price) => ticketFare(flight, price, owner))
      && !(owner.inclusion === 'excluded' && hasFlightBooking(owner))) return undefined;
  const packageText = body.slice(packageClause.start);
  if ([...packageText.matchAll(pricePattern)].some((price) => {
    const from = price.index!;
    const to = from + price[0].length;
    return quoteAmount(price[0]) && packagePriceLabel.test(priceLabel(packageText, from, surroundingClause(packageText, from, to).before))
      && !feeAttached(packageText, from, to) && !upperAttached(packageText, from, to);
  })) return packageClause.start;
  return undefined;
}

const starsPattern = /(?<!\d)([1-5])[ \t]*(?:зв[её]зд(?:ы|а)?|\*)(?![\d*])/dgiu;
const boardPattern = /(?:^|[\s;])питание[ \t]*:[ \t]*(RO|BB|HB|FB|AI|UAI|вс[её] включено|завтраки|без питания)(?!\p{L})/dgiu;
const boardAnnotation = /^ *\((вс[её] включено|завтраки|без питания)\)$/iu;
const stayTime = /^(?: *(?:в |с |до )?(?:[01]?\d|2[0-3]):[0-5]\d)?$/iu;
const stayDurationLabel = /^(?:длительность|продолжительность)(?: +(?:тура|проживания))? *: */iu;

function boardPlanId(raw: string): string {
  if (/включено/iu.test(raw)) return 'AI';
  if (/завтраки/iu.test(raw)) return 'BB';
  if (/без питания/iu.test(raw)) return 'RO';
  return raw.toUpperCase();
}

const transferPattern = /(?<!\p{L})(трансфер включ[её]н|без трансфера|трансфер не включ[её]н)(?!\p{L})/dgiu;
const bagPattern = /(?<!\p{L})(?:багаж[ \t]*:[ \t]*(\d{1,2})[ \t]+мест(?:о|а)?|(?:без[ \t]+багажа))(?!\p{L})/dgiu;
const stopsPattern = /(?<!\p{L})(?:без пересадок|прямой рейс|\d{1,2}[ \t]+пересад(?:ка|ки|ок))(?!\p{L})/dgiu;
const currencyIds: Record<string, string> = {
  '₽': 'RUB', 'p': 'RUB', 'р': 'RUB', '€': 'EUR', 'евро': 'EUR',
};
const basisPattern = /(?:(?<!\p{L})(?:за|на|для)|\/)[ \t]*(взрослого|реб[её]нка|двоих(?: +взрослых)?|двух[ \t]+взрослых|номер|группу)(?!\p{L})|(?<!\p{L})(?:с|за|на)[ \t]+человека(?!\p{L})/dgiu;
const periodPattern = /(?<!\p{L})(?:за|\/)[ \t]*(ночь|весь срок|весь период|проживание)(?!\p{L})/dgiu;
const directionPattern = /(?<!\p{L})(туда[ \t]*[-–—]?[ \t]*обратно|в обе стороны|в одну сторону|round[- ]trip|one[- ]way)(?!\p{L})/dgiu;
const nightPattern = /(?<![\d\-–—.,])(\d{1,3})(?:[ \t]*[-–—][ \t]*\d{1,3})?[ \t]*(?:ночей|ночи|ночь|nights?)(?!\p{L})/dgiu;

const dateRangePatterns = {
  flight: new RegExp(String.raw`(?<![\p{L}])(?:даты рейсов|даты перел[её]та|перел[её]т)[ \t]*:[ \t]*(${stage1DateToken})[ \t]*[–—-][ \t]*(${stage1DateToken})`, 'dgiu'),
  hotel: new RegExp(String.raw`(?<![\p{L}])(?:даты проживания|проживание|заезд)[ \t]*:[ \t]*(${stage1DateToken})[ \t]*[–—-][ \t]*(${stage1DateToken})`, 'dgiu'),
};
const dateLabels = {
  departureDate: 'дата вылета|вылет|отправление|departure',
  returnDate: 'обратно|возврат|обратный рейс|return',
  checkInDate: 'заезд|заселение|check-in',
  checkOutDate: 'выезд|выселение|check-out',
} as const;
const cancellationDateLabel = /^(?:дата +вылета|вылет|отправление|departure|обратно|обратный +рейс|return|даты +(?:рейсов|перел[её]та))(?!\p{L})|^(?:возврат|перел[её]т) *: *(?:$|\d{1,2} *$|\d{1,4}[./-]|\d{1,2} +(?:янв|фев|мар|апр|ма[йя]|ию[нл]|авг|сен|окт|ноя|дек))/iu;
type DateTerm = keyof typeof dateLabels;
const datePatterns = Object.fromEntries(Object.entries(dateLabels).map(([key, label]) => [key,
  new RegExp(String.raw`(?<![\p{L}-])(?:${label})[ \t]*:?[ \t]*(${stage1DateToken})`, 'dgiu'),
])) as Record<DateTerm, RegExp>;

function matches(original: string, sanitized: string, scope: Scope, regex: RegExp, group = 0): Fact[] {
  const masked = sanitized.slice(scope.start, scope.end);
  return [...masked.matchAll(regex)].flatMap((match) => {
    const indices = match.indices?.[group];
    if (!indices) return [];
    const [start, end] = indices.map((i) => i + scope.start);
    return [{ raw: normalizeHorizontal(original.slice(start, end)), span: { ...scope, start, end } }];
  });
}

function locator(message: RawSourceMessage, { field, start, end }: Scope): EvidenceLocator {
  return { kind: 'text', revision: message.revision, field, span: { start, end } };
}

type LinkRole = 'flight' | 'package' | 'booking' | 'portfolio';
type LinkTarget = InlineLink & { role?: LinkRole; labelStart?: number; labelEnd?: number };

function scopeLinkTargets(message: RawSourceMessage, scope: Scope, owner: Scope, allowed: string,
  links: ReturnType<typeof inlineLinks>): LinkTarget[] {
  const entities = message.entities.filter((entity) => entity.field === scope.field && entity.url);
  const within = (start: number, end: number) => start >= scope.start && end <= scope.end;
  const targetSpans = [...links, ...entities.map(({ span }) => span)]
    .filter(({ start, end }) => start >= owner.start && end <= owner.end);
  const leadingRole = (text: string) => text.replace(/^[ :–—()\[\],-]+/u, '');
  const targetRole = (start: number, end: number): Pick<LinkTarget, 'role' | 'labelStart' | 'labelEnd'> => {
    const previous = targetSpans.reduce((boundary, span) => span.end <= start ? Math.max(boundary, span.end) : boundary, owner.start);
    const next = targetSpans.reduce((boundary, span) => span.start >= end ? Math.min(boundary, span.start) : boundary, owner.end);
    const { before, after } = surroundingClause(allowed, start, end);
    const bookingRole = /^(?:бронировани\p{L}*|бронь|забронировать|ссылка +на +(?:бронь|тур|рейс|отель))(?!\p{L})/iu;
    const role = (part: string): LinkRole | undefined => {
      const label = leadingRole(part);
      if (portfolioRole.test(label)) return 'portfolio';
      if (flightLinkRole.test(label)) return 'flight';
      if (packageLinkRole.test(label)) return 'package';
      return bookingRole.test(label) ? 'booking' : undefined;
    };
    const isBooking = (value: LinkRole | undefined) => value !== undefined && value !== 'portfolio';
    const roleBoundary = /,| +[–—-] +/u;
    const prefix = before.slice(Math.max(0, before.length - (start - previous)));
    const suffix = after.slice(0, Math.min(after.length, next - end));
    const fragments = suffix.split(roleBoundary);
    const trailing = [...fragments];
    const last = trailing.at(-1) ?? '';
    if (next < owner.end && next - end <= after.length && role(last) && (fragments.length > 1 || /: *$/u.test(last))) trailing.pop();
    const ownSuffix = trailing.map(role).find(Boolean);
    const previousFragments = prefix.split(roleBoundary);
    const lastPrefix = previousFragments.at(-1) ?? '';
    const previousTarget = targetSpans.find((span) => span.end === previous);
    const previousPrefix = previousTarget
      ? surroundingClause(allowed.slice(owner.start, owner.end), previousTarget.start - owner.start,
        previousTarget.end - owner.start).before.split(roleBoundary).at(-1) ?? ''
      : '';
    const attachedToPrevious = previous > owner.start && start - previous <= before.length && previousFragments.length <= 2
      && /^ *[–—-]/u.test(prefix) && !/: *$/u.test(lastPrefix)
      && !isBooking(role(previousPrefix))
      && (!previousTarget || !isBooking(role(allowed.slice(previousTarget.start, previousTarget.end))));
    const ownPrefix = attachedToPrevious ? undefined : role(lastPrefix);
    const ownLabel = role(allowed.slice(start, end));
    // A direct booking label owns this target even when a nearby catalog
    // phrase is insufficiently separated from it.
    if (ownLabel === 'flight' || ownLabel === 'package') return { role: ownLabel, labelStart: start };
    const prefixStart = Math.max(previous, start - contextWidth);
    const previousClause = roleClauses(allowed.slice(prefixStart, start)).at(-1);
    if (previousClause && !attachedToPrevious) {
      const label = leadingRole(previousClause.text);
      const explicit = flightLinkRole.exec(label) ?? packageLinkRole.exec(label);
      if (explicit && /^ *:?[\s;,|•▪●]*$/u.test(label.slice(explicit[0].length))) {
        return { role: flightLinkRole.test(label) ? 'flight' : 'package', labelStart: prefixStart + previousClause.start };
      }
    }
    if (ownSuffix === 'flight' || ownSuffix === 'package') {
      const label = leadingRole(suffix);
      const explicit = (ownSuffix === 'flight' ? flightLinkRole : packageLinkRole).exec(label);
      if (explicit) return { role: ownSuffix, labelStart: start, labelEnd: end + suffix.length - label.length + explicit[0].length };
    }
    if (isBooking(ownPrefix)) return { role: ownPrefix };
    if (isBooking(ownLabel)) return { role: ownLabel };
    return { role: ownLabel ?? ownSuffix ?? ownPrefix };
  };
  const candidates = [
    ...links.filter(({ start, end }) => within(start, end)
      && !entities.some(({ span }) => span.start < end && span.end > start)),
    ...entities.flatMap(({ span, url }) => within(span.start, span.end)
      && allowed.slice(span.start, span.end).trim() ? [{ ...span, url: url! }] : []),
  ];
  return candidates.map((target) => ({ ...target, ...targetRole(target.start, target.end) }))
    .filter(({ url, role }) => role !== 'portfolio' && isEligibleInlineUrl(url));
}

export function splitSharedPackageScope(message: RawSourceMessage, scope: Scope, shared: Scope | undefined, masked: string,
  allowed: string, links: InlineLink[]): Scope[] {
  if (!shared || !packageHeading.test(masked.slice(shared.start, shared.end))) return [scope];
  let targets: LinkTarget[] | undefined;
  const targetsForScope = () => targets ??= scopeLinkTargets(message, scope, scope, allowed, links);
  const boundary = sharedPackagePriceBoundary(masked.slice(scope.start, scope.end), (flight) =>
    targetsForScope().some((target) =>
      target.role === 'flight' && target.start >= scope.start + flight.start && target.end <= scope.start + flight.end));
  if (boundary === undefined) return [scope];
  const priceStart = scope.start + boundary;
  let split = priceStart;
  const packageBookings = targetsForScope().filter((target) => target.role === 'package' && target.labelStart !== undefined
    && target.end <= priceStart).sort((a, b) => b.end - a.end);
  for (const target of packageBookings) {
    const targetEnd = target.labelEnd ?? target.end;
    if (targetEnd > split || !roleClauses(masked.slice(targetEnd, split)).every(({ text }) => packageOnlyDetail(text))) break;
    split = target.labelStart!;
  }
  // A positively scoped lodging detail can also lead an explicit package link.
  if (split < priceStart) {
    for (const clause of roleClauses(masked.slice(scope.start, split)).reverse()) {
      if (!packageOnlyDetail(clause.text)) break;
      split = scope.start + clause.start;
    }
  }
  return [{ ...scope, end: split }, { ...scope, start: split }];
}

function packageOnlyDetail(text: string): boolean {
  const clause = text.replace(/^[\s;,|•▪●.!?]+|[\s;,|•▪●.!?]+$/gu, '');
  if (!clause) return true;
  if (clause.includes('\u0000') || hasStage1Price(clause)) return false;
  const whole = (pattern: RegExp, detail = clause, suffix = /^$/u) => {
    const match = detail.matchAll(pattern).next().value;
    return match?.index === 0 && suffix.test(detail.slice(match[0].length));
  };
  const board = clause.matchAll(boardPattern).next().value;
  if (board?.index === 0) {
    const suffix = clause.slice(board[0].length);
    const annotation = boardAnnotation.exec(suffix);
    return !suffix || annotation !== null && boardPlanId(board[1]) === boardPlanId(annotation[1]);
  }
  return whole(starsPattern) || whole(nightPattern, clause.replace(stayDurationLabel, '')) || whole(transferPattern)
    || whole(datePatterns.checkInDate, clause, stayTime) || whole(datePatterns.checkOutDate, clause, stayTime)
    || whole(dateRangePatterns.hotel, clause, stayTime)
    || /^(?:размещение|отель в туре) *: *\p{L}/iu.test(clause)
    || /^отел[ьи] *:/iu.test(clause) && packageComponent(clause);
}

const rangeContinuation = /^ *(?:[-–—]|до(?= )) *\d/iu;
const quoteQualifier = /^ *(?:[,(/+–—-] *){0,4}(?:(?:за|на|для) +|\/ *|(?:и +|\+ *)\d*\s*(?:реб|дет|взросл))/iu;
const partyTail = /^\s*(?:[,(/] *){0,4}(?:[+&,]|(?:плюс|и|с|без|или)(?!\p{L})) *(?:(?:\d{1,2} *|(?:один|два|двое|одного|втор\p{L}*|треть\p{L}*|четв[её]рт\p{L}*|ещ[её]) +)){0,2}(?:реб[её]н|дет|взросл|гост|подрост|человек)/iu;
const unparsedParty = /^\s*(?:[(] *)?(?:(?:двое|двух|один|одного|\d{1,2}) +)?(?:дет(?:ей|и)|реб[её]н|гост|взросл|человек|подрост)/iu;
const deferredChildPrice = /^(?:[:–—-] *)?(?:цена|стоимость|тариф) +(?:уточняется(?: +(?:отдельно|у +(?:агента|оператора)))?|уточняйте|по +запросу|отдельно|будет +(?:известн[ао]?|объявлен[ао]?) +позже) *[).!]* *$/iu;
const alternativeBasisGap = /^[ ,()/\r\n]*(?:(?:за|\/)[ \t]*(?:ночь|весь срок|весь период|проживание)[ ,()/\r\n]+)?(?:\([\p{L} -]{1,36}\) +)?(?:или|либо)[ \t\r\n]+$/iu;

export function partyContinuation(text: string): boolean {
  const content = stripStage1Bullet(text);
  return partyTail.test(content) || unparsedParty.test(content);
}

function completeBasis(text: string, end: number): boolean {
  const { after } = surroundingClause(text, end, end);
  const next = adjacentClause(text, end, 'after');
  return !partyContinuation(after) && !partyContinuation(next);
}

/** Check the source on both sides of a proposal, including qualifiers after trailing spaces. */
export function cutsStage1Fact(masked: string, start: number, end: number): boolean {
  const beginsToken = /^[\p{L}\p{N}\p{M}]/u;
  const endsToken = /[\p{L}\p{N}\p{M}]$/u;
  const insideToken = (at: number) => beginsToken.test(masked.slice(at, at + 2))
    && endsToken.test(masked.slice(Math.max(0, at - 2), at));
  if (insideToken(start) || insideToken(end)) return true;
  const { before: left, after: right } = surroundingClause(masked, start, end);
  const selectedTail = masked.slice(Math.max(start, end - contextWidth), end).replace(/[ ;\r\n|•]+$/u, '');
  const tailEnd = Math.max(start, end - contextWidth) + selectedTail.length;
  const lastClause = selectedTail.split(clauseBreak).at(-1) ?? '';
  // Use the same money grammar as the local extractor, including repeated currency.
  const near = masked.slice(Math.max(0, start - contextWidth), start + contextWidth);
  const origin = Math.max(0, start - contextWidth);
  if ([...near.matchAll(pricePattern)].some((match) =>
    origin + match.index! < start && origin + match.index! + match[0].length > start)) return true;
  if (/(?:\d +|(?:^|[^\p{L}])от +)$/iu.test(left) && /^ *\d/u.test(masked.slice(start, start + contextWidth))) return true;
  const received = masked.slice(0, tailEnd);
  const quote = [...selectedTail.matchAll(pricePattern)].at(-1);
  if (quote) {
    const quoteStart = tailEnd - selectedTail.length + quote.index!;
    const quoteEnd = quoteStart + quote[0].length;
    if (feeAttached(masked, quoteStart, quoteEnd) && !feeAttached(received, quoteStart, quoteEnd)
      || upperAttached(masked, quoteStart, quoteEnd) && !upperAttached(received, quoteStart, quoteEnd)) return true;
  }
  const pickedBasis = [...selectedTail.matchAll(basisPattern)].at(-1);
  if (pickedBasis) {
    const basisEnd = tailEnd - selectedTail.length + pickedBasis.index! + pickedBasis[0].length;
    if (!completeBasis(masked, basisEnd) && completeBasis(received, basisEnd)) return true;
    const remainder = masked.slice(basisEnd, basisEnd + contextWidth);
    if ([...remainder.matchAll(basisPattern)].some(match =>
      alternativeBasisGap.test(remainder.slice(0, match.index))
      && basisEnd + match.index + match[0].length > tailEnd)) return true;
  }
  if (!/\d/u.test(lastClause)) return false;
  return rangeContinuation.test(right) || quoteQualifier.test(right) || partyTail.test(right)
    || quoteQualifier.test(adjacentClause(masked, tailEnd, 'after'))
    || /^ *(?:[.,]\d|\d|[₽€]|RUB\b|EUR\b|USD\b)/iu.test(right);

}

const basis = (value: string): PriceQuote['basis'] => ({
  kind: /двоих|двух/iu.test(value) ? 'pair' : /номер/iu.test(value) ? 'room'
    : /группу/iu.test(value) ? 'group' : /реб/iu.test(value) ? 'child' : /человека/iu.test(value) ? 'person' : 'adult',
});

function quoteAmount(raw: string): PriceQuote['original'] | undefined {
  const [match] = raw.matchAll(pricePattern);
  if (!match || match[0] !== raw) return undefined;
  const normalizeCurrency = (value: string) => {
    const token = value.toLowerCase();
    return currencyIds[token] ?? (/^руб/u.test(token) ? 'RUB' : /^доллар/u.test(token) ? 'USD' : token.toUpperCase());
  };
  const [, qualifier, comparison, first, leftCurrency, separator, second, rightCurrency] = match;
  if (comparison || qualifier && qualifier.toLowerCase() !== 'от') return undefined;
  const from = Boolean(qualifier);
  const currency = normalizeCurrency(rightCurrency);
  if (leftCurrency && normalizeCurrency(leftCurrency) !== currency) return undefined;
  const money = (value: string) => ({
    currency, amount: value.replace(/\s/gu, '').replace(',', '.').replace(/^0+(?=\d)/, ''),
  });
  if (second) return from && !/^до/iu.test(separator) ? undefined : { kind: 'range', minimum: money(first), maximum: money(second) };
  return from ? { kind: 'from', minimum: money(first) } : { kind: 'exact', amount: money(first) };
}

/** Validate a model-selected amount against its full source context, without parsing the offer. */
export function readScopedPrice(text: string, span: { start: number; end: number }) {
  const { start, end } = span;
  const exact = [...text.matchAll(pricePattern)].find(match => match.index === start && start + match[0].length === end);
  const amount = exact && quoteAmount(exact[0]);
  if (!amount || !PriceQuoteSchema.shape.original.safeParse(amount).success
    || upperAttached(text, start, end) || feeAttached(text, start, end)) return;
  const tail = text.slice(end).split(/[;\r\n]/u, 1)[0];
  const unit = [...tail.matchAll(basisPattern)].find(match => /^\s*$/u.test(tail.slice(0, match.index)));
  const unitSpan = unit && completeBasis(text, end + unit.index + unit[0].length)
    ? { start: end + unit.index, end: end + unit.index + unit[0].length } : undefined;
  const afterUnit = unitSpan?.end ?? end;
  const periodTail = text.slice(afterUnit).split(/[;\r\n]/u, 1)[0];
  const period = [...periodTail.matchAll(periodPattern)].find(match => /^\s*$/u.test(periodTail.slice(0, match.index)));
  return { amount, unit: unit && unitSpan ? basis(unit[0]) : undefined, unitSpan,
    period: period ? /ночь$/iu.test(period[0]) ? 'night' as const : 'stay' as const : undefined,
    periodSpan: period && { start: afterUnit + period.index, end: afterUnit + period.index + period[0].length } };
}

export function parseStage1Scope(message: RawSourceMessage, scope: Scope, sanitized: string, shared?: Scope,
  allowed = sanitized, links = inlineLinks(allowed), owner = scope): {
  candidate?: OfferCandidate; issues: string[];
} {
  const { field, start, end } = scope;
  const source = message[field] ?? '';
  const issues: string[] = [];
  if (!isUtf16Span(source, { start, end })) return { issues: ['invalid-scope'] };
  const body = sanitized.slice(start, end);
  const quoteContext = sanitized.slice(owner.start, owner.end);
  const relative = (offset: number) => offset - owner.start;
  const ownedHead = quoteContext.slice(relative(start), relative(start) + contextWidth);
  const firstHeading = ownedHead.split(/(?<=[.!?]) +/u).find((part) => commercialHeading(part) || flightComponentHeading(part));
  const headingOffset = firstHeading ? ownedHead.indexOf(firstHeading) : 0;
  const inclusion = flightInclusion(ownedHead.slice(headingOffset));
  if (isInactiveOffer(body)) return { issues };

  const terms: OfferCandidate['terms'] = {};
  const evidence: OfferCandidate['evidence'] = {};
  const report = (code: string) => issues.push(code + '@' + field + ':' + start);
  const confirmed = (fact: Fact, reason?: string): Evidence => reason
    ? { state: 'derived', locators: [locator(message, fact.span)], reason }
    : { state: 'observed', locators: [locator(message, fact.span)] };
  const unknown = (reason: string, facts: Fact[] = []): Evidence =>
    ({ state: 'unknown', locators: facts.map(({ span }) => locator(message, span)), reason });
  const uncertain = (reason: string, facts: Fact[]): Evidence =>
    ({ state: 'uncertain', locators: facts.map(({ span }) => locator(message, span)), reason });
  const set = <K extends Term>(key: K, value: OfferCandidate['terms'][K], fact: Fact, reason?: string) => {
    terms[key] = value;
    evidence[key] = confirmed(fact, reason);
  };
  const local = (regex: RegExp, group = 0) => matches(source, sanitized, scope, regex, group);
  const scoped = (regex: RegExp, group = 0) => {
    const facts = local(regex, group);
    return facts.length || !shared ? facts : matches(source, sanitized, shared, regex, group);
  };
  const choose = <T>(key: string, facts: Fact[], normalize: (raw: string) => T | undefined,
    identity: (value: T) => unknown = (value) => value) => {
    if (!facts.length) return undefined;
    const values = facts.map((fact) => normalize(fact.raw));
    const first = values[0];
    if (new Set(values.map((value) => JSON.stringify(value === undefined ? undefined : identity(value)))).size > 1) {
      report('contradictory-' + key);
      return undefined;
    }
    return first === undefined ? undefined : { value: first, fact: facts[0] };
  };

  const routes = knownRoutes(body);
  const routeFact = (match: typeof routes[number], group: number): Fact => {
    const [from, to] = match.indices![group];
    return { raw: match[group], span: { field, start: from + start, end: to + start } };
  };
  const place = (raw: string) => normalizeStage1Geo(raw) ??
    normalizeStage1Geo(raw.split(/[ \t]+(?:на|из|с|от|вылет|заезд|туда|обратно|в|цена)(?:[ \t]|$)/iu)[0]);
  const explicitlyPackage = packageHeading.test(body);
  const sharedPackage = Boolean(shared && packageHeading.test(sanitized.slice(shared.start, shared.end)));
  const flightComponents = explicitlyPackage || sharedPackage ? flightOwners(quoteContext) : [];
  const flightOwning = (span: Scope) => flightComponents.find(({ start, end }) =>
    start <= relative(span.start) && relative(span.end) <= end);
  const usableType = ({ span }: Fact) => {
    const prefix = sanitized.slice(span.start, Math.min(end, span.start + 120));
    if (startsDateLabel.test(prefix)) return false;
    if (!explicitlyPackage && !sharedPackage) return true;
    const flight = flightOwning(span);
    if (flight && (explicitlyPackage || flight.inclusion === 'included' || flight.inclusion === 'ambiguous')) return false;
    return flight?.inclusion === 'excluded' || !packageComponent(prefix);
  };
  const localTypes = local(typeLabel, 1).filter(usableType);
  const observedPrices = local(pricePattern);
  const bookingTargets = scopeLinkTargets(message, scope, owner, allowed, links);
  const routeOwner = routes[0] && flightOwning(routeFact(routes[0], 0).span);
  const packageAmount = ({ span }: Fact) => {
    const from = relative(span.start);
    const to = relative(span.end);
    return packagePriceLabel.test(priceLabel(quoteContext, from, surroundingClause(quoteContext, from, to).before));
  };
  const localPackagePrice = observedPrices.some((fact) => packageAmount(fact) && quoteAmount(fact.raw));
  if ((inclusion === 'included' || inclusion === 'ambiguous')
    && !(inclusion === 'included' && sharedPackage && localPackagePrice && start === owner.start && end === owner.end)) {
    return { issues: ['unresolved-included-flight-scope@' + field + ':' + start] };
  }
  const canInferFlight = sharedPackage && !explicitlyPackage && !localTypes.length && routeOwner
    && routeOwner.inclusion !== 'included' && routeOwner.inclusion !== 'ambiguous' && !localPackagePrice;
  const flightPrices = canInferFlight
    ? [...quoteContext.matchAll(pricePattern)].filter((price) => price.index! >= relative(start)
      && price.index! + price[0].length <= relative(end) && ticketFare(quoteContext, price, routeOwner))
    : [];
  const flightPriceOffsets = new Set(flightPrices.map((price) => price.index));
  const separateRouteTicket = flightPriceOffsets.size > 0 || canInferFlight && routeOwner.inclusion === 'excluded'
    && bookingTargets.some((target) => target.role === 'flight'
      && relative(target.start) >= routeOwner.start && relative(target.end) <= routeOwner.end);
  const typeFacts = localTypes.length || !shared || separateRouteTicket ? localTypes
    : matches(source, sanitized, shared, typeLabel, 1).filter(usableType);
  if (typeFacts.length > 1 || routes.length > 1) {
    report('ambiguous-offer-scope');
    return { issues };
  }
  const type = choose('trip-type', typeFacts, (raw) => /^тур|^пакет/iu.test(raw) ? 'package' as const
    : /^авиа|^перел|^рейс/iu.test(raw) ? 'flight' as const : 'hotel' as const);
  const inPackage = type?.value === 'package';
  const excludedPackageRoute = inPackage && !explicitlyPackage && routeOwner?.inclusion === 'excluded';
  const explicitPackageBase = inPackage && roleClauses(quoteContext).some(({ text }) => packagePriceLabel.test(text));
  const priceFacts = observedPrices.filter((fact) => {
    const from = relative(fact.span.start);
    const to = relative(fact.span.end);
    const { before, after } = surroundingClause(quoteContext, from, to);
    const amountPrefix = stripStage1Bullet(before);
    const label = amountPrefix || adjacentClause(quoteContext, from, 'before');
    if (separateRouteTicket && !flightPriceOffsets.has(from)) return false;
    if (type?.value === 'flight' && packageAmount(fact)) return false;
    const component = inPackage ? flightOwning(fact.span) : undefined;
    // This interval already belongs to the package. A price owned by one of
    // its flight details cannot prove the advertised base package amount.
    const componentAmount = inPackage && (componentPrice.test(label)
      || (component && (explicitPackageBase || component.inclusion === 'included' || component.inclusion === 'ambiguous')));
    return !/\d +$/u.test(before) && !feeAttached(quoteContext, from, to)
      && !rangeContinuation.test(after) && !componentAmount;
  });
  if (excludedPackageRoute && !priceFacts.length) return { issues };
  const directions = local(directionPattern);
  const publication = message.postedAt.slice(0, 10);
  const title = local(directTitle, 1)[0];
  const tagged = title ? taggedDepartureCities(body) : [];
  const titledOrigin = tagged.length === 1 ? { raw: tagged[0].name,
    span: { field, start: start + tagged[0].start, end: start + tagged[0].end } } : local(directOrigin, 1)[0];
  const titledStart = local(directDates, 1)[0];
  const titledEnd = local(directDates, 2)[0];
  const directStart = titledStart && resolveStage1Date(titledStart.raw, publication);
  const directEnd = titledEnd && directStart && resolveStage1Date(titledEnd.raw, publication, directStart.value);
  const directPrice = priceFacts.find(({ raw }) => {
    const amount = quoteAmount(raw);
    return amount && PriceQuoteSchema.shape.original.safeParse(amount).success;
  });
  const direct = title && place(title.raw) && titledOrigin && place(titledOrigin.raw) &&
    directStart && directEnd && directStart.value <= directEnd.value
    && directPrice ? title : undefined;

  const ranges = { departureDate: [dateRangePatterns.flight, 1], returnDate: [dateRangePatterns.flight, 2],
    checkInDate: [dateRangePatterns.hotel, 1], checkOutDate: [dateRangePatterns.hotel, 2] } as const;
  const collectDates = (target: Scope, key: DateTerm) => {
    const [range, group] = ranges[key];
    return [...matches(source, sanitized, target, datePatterns[key], 1),
      ...matches(source, sanitized, target, range, group)];
  };
  const localDates = (key: DateTerm) => {
    const facts = collectDates(scope, key).filter(({ span }) => !excludedPackageRoute || flightOwning(span) !== routeOwner);
    if (key === 'departureDate' && direct && titledStart) facts.push(titledStart);
    return facts;
  };
  const sharedDates = (key: DateTerm) => shared ? collectDates(shared, key) : [];
  const route = !excludedPackageRoute && routes[0] && routeFact(routes[0], 0);
  const endpoints = route ? [routeFact(routes[0], 1), routeFact(routes[0], 2)] : [];
  const destinationPatterns = [destinationLabel, namedDestination, typeDestination];
  function places(target: Scope, patterns: readonly RegExp[]) {
    const facts = patterns.flatMap((pattern) => matches(source, sanitized, target, pattern, 1));
    if (patterns === destinationPatterns && facts.length > 1) {
      return facts.filter((fact) => place(fact.raw) || !/^из(?:[ \t]|$)/iu.test(fact.raw));
    }
    return facts;
  }
  const origin = places(scope, [originLabel]);
  const audience = local(audienceOrigin, 1)[0];
  const stayPlace = local(stayDestination, 1)[0];
  const inclusionProof = local(pricedInclusions)[0];
  const prose = audience && place(audience.raw) && stayPlace && place(stayPlace.raw)
    && inclusionProof && directPrice;
  // In a route heading the first place after the type label is the origin.
  const routeOwnsDestination = !inPackage && (Boolean(route) || type?.value === 'flight' && routeSyntax(body).length > 0);
  const destination = places(scope, routeOwnsDestination ? [destinationLabel, namedDestination] : destinationPatterns)
    .filter(({ span }) => {
      if (!inPackage) return true;
      if (flightOwning(span)) return false;
      const { before } = surroundingClause(sanitized, span.start, span.start);
      const clauseStart = Math.max(start, span.start - before.length);
      return !packageComponent(sanitized.slice(clauseStart, Math.min(end, clauseStart + 120)));
    });
  if (direct) {
    origin.push(titledOrigin);
    destination.push(direct);
  }
  if (prose) {
    origin.push(audience);
    destination.push(stayPlace);
  }
  const hasLocalFacts = priceFacts.length || routes.length || destination.length
    || Object.values(datePatterns).some((pattern) => local(pattern).length);
  if (!hasLocalFacts || (!type && !direct && !prose && (!route || !endpoints.some((fact) => normalizeStage1Geo(fact.raw, 'route'))
    || !(separateRouteTicket || priceFacts.length || directions.length || localDates('departureDate').length || localDates('returnDate').length)))) return { issues };

  if (type) set('tripType', type.value, type.fact);
  else if (prose) set('tripType', 'package', inclusionProof, 'flight-and-lodging-in-price');
  else if (direct && directPrice) {
    terms.tripType = 'package';
    evidence.tripType = { state: 'derived', reason: 'direct-package-layout',
      locators: [direct, titledOrigin, titledStart, titledEnd, directPrice].map(({ span }) => locator(message, span)) };
  } else if (route) set('tripType', 'flight', route, 'route-syntax');

  for (const [key, airportKey, facts, patterns, endpoint] of [
    ['originId', 'originAirport', origin, [originLabel], endpoints[0]],
    ['destinationId', 'destinationAirport', destination, destinationPatterns, endpoints[1]],
  ] as const) {
    const observed = facts.length || !shared || endpoint && !(inPackage && key === 'destinationId')
      ? facts : places(shared, patterns);
    const routePlace = endpoint && normalizeStage1Geo(endpoint.raw, 'route');
    const resolved = observed.map((fact) => ({ fact, geo: place(fact.raw) }));
    if (routePlace) {
      const compatiblePackageRegion = inPackage && key === 'destinationId'
        && resolved.some(({ geo }) => geo && stage1CityWithinCountry(routePlace.id, geo.id));
      if (!compatiblePackageRegion) resolved.unshift({ fact: endpoint, geo: routePlace });
    }
    const ids = new Set(resolved.map(({ geo }) => geo?.id));
    if (ids.size > 1) {
      report('contradictory-' + key);
      evidence[key] = uncertain('conflicting-place', resolved.map(({ fact }) => fact));
    } else if (resolved[0]?.geo) {
      set(key, resolved[0].geo.id, resolved[0].fact, 'canonical-place');
      if (routePlace?.airport) set(airportKey, routePlace.airport, endpoint);
    } else {
      evidence[key] = unknown('unsupported-or-absent-place', observed);
    }
  }

  const allowFlightDates = terms.tripType !== 'hotel';
  const allowStayDates = terms.tripType !== 'flight';
  for (const [first, last, strict, applicable] of [
    ['departureDate', 'returnDate', false, allowFlightDates],
    ['checkInDate', 'checkOutDate', true, allowStayDates],
  ] as const) {
    if (!applicable) continue;
    const ownStart = localDates(first);
    const inheritedStart = sharedDates(first);
    const startFacts = ownStart.length ? ownStart : inheritedStart;
    const firstDate = choose(first, startFacts, (value) => resolveStage1Date(value, publication), (date) => date.value);
    if (firstDate) set(first, firstDate.value.value, firstDate.fact, firstDate.value.derived ? 'publication-calendar' : undefined);
    else {
      evidence[first] = unknown('unsupported-or-absent-date', startFacts);
      if (startFacts.length) report('unresolved-' + first);
    }
    const ownEnd = localDates(last);
    const endFacts = ownEnd.length ? ownEnd : sharedDates(last);
    const effectiveBound = firstDate ? strict ? stage1NextDay(firstDate.value.value) : firstDate.value.value : publication;
    // Inherited end evidence has one calendar interpretation across siblings.
    const sharedAnchor = !ownEnd.length && endFacts.length && inheritedStart.length
      ? choose('shared-' + first, inheritedStart, (value) => resolveStage1Date(value, publication), (date) => date.value)
      : undefined;
    const anchoredBound = ownEnd.length ? effectiveBound : sharedAnchor
      ? strict ? stage1NextDay(sharedAnchor.value.value) : sharedAnchor.value.value : publication;
    const endDate = choose(last, endFacts, (value) => resolveStage1Date(value, publication, anchoredBound), (date) => date.value);
    if (!endDate || !ownEnd.length && inheritedStart.length && !sharedAnchor) {
      evidence[last] = unknown('unsupported-or-absent-date', endFacts);
      if (endFacts.length) report('unresolved-' + last);
    } else if (sharedAnchor && endDate.value.value < anchoredBound || (firstDate && endDate.value.value < effectiveBound)) {
      report('contradictory-' + last);
      evidence[last] = uncertain('reversed-date-pair', [...(firstDate ? [firstDate.fact] : []),
        ...(sharedAnchor && sharedAnchor.fact !== firstDate?.fact ? [sharedAnchor.fact] : []), endDate.fact]);
    } else {
      set(last, endDate.value.value, endDate.fact, endDate.value.derived ? 'publication-calendar' : undefined);
    }
  }
  if (allowStayDates) {
    const nightFacts = scoped(nightPattern);
    const nights = choose('nights', nightFacts, (value) =>
      /^\d{1,3}[ \t]*\p{L}/u.test(value) && Number.parseInt(value) > 0 ? Number.parseInt(value) : undefined);
    const { checkInDate, checkOutDate } = terms;
    if (nights && checkInDate && checkOutDate && (Date.parse(checkOutDate) - Date.parse(checkInDate)) / 86_400_000 !== nights.value) {
      report('contradictory-nights');
      evidence.nights = { state: 'uncertain', reason: 'stay-length-differs-from-dates',
        locators: [locator(message, nights.fact.span), ...evidence.checkInDate!.locators, ...evidence.checkOutDate!.locators] };
    } else if (nights) {
      set('nights', nights.value, nights.fact);
    } else {
      evidence.nights = unknown('unsupported-or-absent-duration', nightFacts);
    }
  }

  if (allowStayDates) {
    const stars = choose('hotel-stars', local(starsPattern, 1), Number);
    if (stars) set('hotelStars', stars.value, stars.fact);
    const board = choose('meal-plan', local(boardPattern, 1), boardPlanId);
    if (board) set('mealPlanId', board.value, board.fact, 'canonical-board');
  }
  const transferFacts = local(transferPattern).filter(({ span }) => {
    const { before, after } = surroundingClause(sanitized, span.start, span.end);
    return !/(?<!\p{L})не +$/iu.test(before) && !/(?:доплат|платн|за отдельн|не входит|за +\d)/iu.test(after);
  });
  const transfer = choose('transfer', transferFacts, (raw) => /^трансфер включ/iu.test(raw));
  if (transfer) set('transferIncluded', transfer.value, transfer.fact);
  if (allowFlightDates) {
    const bags = choose('checked-bags', local(bagPattern), (raw) => Number(/\d+/u.exec(raw)?.[0] ?? '0'));
    if (bags) set('checkedBags', bags.value, bags.fact);
    const stops = choose('stops', local(stopsPattern).filter(({ span }) =>
      !/(?<!\p{L})(?:не|кроме) +$/iu.test(surroundingClause(sanitized, span.start, span.end).before)), (raw) => Number.parseInt(raw) || 0);
    if (stops) set('flightStops', stops.value, stops.fact);
  }

  const quoteEvidence: NonNullable<OfferCandidate['quoteEvidence']> = { original: unknown('unsupported-or-absent-price', priceFacts) };
  const admissiblePrices = priceFacts.filter(({ span }) => !upperAttached(quoteContext, relative(span.start), relative(span.end)));
  const price = choose('price', admissiblePrices, quoteAmount);
  if (!price && priceFacts.length) report('unresolved-price');
  const attachedBases: Fact[] = [];
  if (price) {
    let previous = price.fact;
    for (const fact of local(basisPattern)) {
      if (!completeBasis(quoteContext, relative(fact.span.end))) continue;
      if (/^для +реб[её]нка$/iu.test(fact.raw)
        && deferredChildPrice.test(surroundingClause(quoteContext, relative(fact.span.end), relative(fact.span.end)).after.trim())) continue;
      const gapLength = fact.span.start - previous.span.end;
      const alternative = attachedBases.length > 0 && gapLength > 0 && gapLength <= contextWidth
        && alternativeBasisGap.test(normalizeHorizontal(source.slice(previous.span.end, fact.span.start)));
      if (!samePriceLine(source, previous, fact) && !alternative) continue;
      attachedBases.push(fact);
      previous = fact;
    }
  }
  const linkedBasis = choose('basis', attachedBases, basis);
  const period = choose('period', local(periodPattern), (raw) => /ночь$/iu.test(raw) ? 'night' as const : 'stay' as const);
  const direction = choose('flight-direction', directions, (raw) => /одну|one/iu.test(raw) ? 'one-way' as const : 'round-trip' as const);
  const linkedPeriod = price && period
    && samePriceLine(source, linkedBasis?.fact ?? price.fact, period.fact) ? period : undefined;
  const ambiguousRange = price?.value.kind === 'range' && !PriceQuoteSchema.shape.original.safeParse(price.value).success;
  const original = ambiguousRange ? { kind: 'unknown' as const } : price?.value ?? { kind: 'unknown' as const };
  if (ambiguousRange) report('invalid-price-range');
  if (price && original.kind !== 'unknown') quoteEvidence.original = confirmed(price.fact);
  if (linkedBasis) quoteEvidence.basis = confirmed(linkedBasis.fact);
  if (linkedPeriod) quoteEvidence.period = confirmed(linkedPeriod.fact);
  let flightDirection: PriceQuote['flightDirection'] = 'unknown';
  if (terms.tripType === 'hotel' && type) {
    flightDirection = 'not-applicable';
    quoteEvidence.flightDirection = confirmed(type.fact, 'lodging-only');
  } else if (direction?.value === 'one-way' && terms.returnDate) {
    report('contradictory-flight-direction');
  } else if (direction) {
    flightDirection = direction.value;
    quoteEvidence.flightDirection = confirmed(direction.fact);
  } else if (terms.returnDate && terms.departureDate) {
    flightDirection = 'round-trip';
    quoteEvidence.flightDirection = { state: 'derived', reason: 'explicit-return-leg',
      locators: [...evidence.departureDate!.locators, ...evidence.returnDate!.locators] };
  }
  terms.quote = {
    original, certainty: original.kind === 'unknown' ? 'unknown' : 'observed',
    basis: linkedBasis?.value ?? { kind: 'unknown' },
    period: linkedPeriod?.value ?? 'unknown', flightDirection,
    eligibility: { kind: 'unknown' }, feeCoverage: 'unknown', supplements: [],
  };

  const candidate = OfferCandidateSchema.safeParse({
    terms, evidence, quoteEvidence, sources: [{ revision: message.revision, links: [...new Set(bookingTargets.filter(({ role }) =>
      (terms.tripType !== 'package' || role !== 'flight') && (terms.tripType !== 'flight' || role !== 'package'))
      .map(({ url }) => url))] }],
  });
  if (!candidate.success) {
    report('candidate-rejected');
    return { issues };
  }
  return { candidate: candidate.data, issues };
}

function samePriceLine(source: string, price: Fact, component: Fact): boolean {
  const length = component.span.start - price.span.end;
  if (length < 0 || length > contextWidth) return false;
  return /^[ /(),]*(?:[;\n][ /(),]*)?$/.test(normalizeHorizontal(source.slice(price.span.end, component.span.start)));
}
