import { instant } from '../domain/common';
import type { SearchProfile } from '../domain';
import { resolveStage1Date, stage1DateToken } from '../parser/stage1Dates';
import { ageIntervalAt } from '../pricing/occupancy';

// Recognize complete supplier statements on the same single-offer field as the
// price. General words such as «только» in notes about meals or excursions carry
// no tariff or room meaning here.
const unavailable = /^(?:все места (?:уже )?распроданы|распродано|недоступно|стоп[- ]сейл|мест нет|нет (?:мест|номеров)|(?:предложение|тур|тариф|номер) (?:уже )?(?:недоступен|закрыт|распродан|продан)|(?:акция|продажа) (?:уже )?закончилась|(?:срок действия|тариф) (?:уже )?ист[её]к|sold out|no rooms available)(?:$|[ ,])/iu;
const adultOnly = /^(?:(?:тариф|отель|размещение) )?(?:(?:только|исключительно) для (?:(?:двух|двоих) )?взрослых|без (?:размещения )?детей|детей не (?:принимают|размещают|допускают)|не (?:принимаем|размещаем|допускаем) детей|с детьми (?:нельзя|не заселяют)|adults[- ]only)(?:$|[ ,])/iu;
const conditional = /^(?:(?:цена|тариф|стоимость)(?: (?:действует|доступна|доступен|указана|применяется))* (?:при\s+|только\s+|исключительно\s+|по (?:карт|промокод|подписк)\p{L}*|для (?:молодож[её]нов|участников|членов|держателей|резидентов)(?!\p{L}))|(?:только )?при (?:оплате|предъявлении)(?=\s|$)|(?:бронирование|бронь) (?:только|при условии)\s+)/iu;
const unresolvedAllocation = /^(?:группа из\s+\d|(?:семейный|второй) номер для\s+\d|допустимый возраст (?:взрослых|детей|гостей)\s+\d)/iu;
const minGuestAge = /^(?:(?:отель|гостиница) принимает гостей|(?:возраст гостей|размещение|заезд)) от (\d{1,3}) лет$/iu;
const ageMarker = /^(?:(?:отель|гостиница|размещение|заезд)[: ]+)?(\d{2})\+$/iu;
const maxGuestCount = /^(?:в номере (?:размещают|размещается) не более|номер рассчитан (?:максимум )?на|вместимость номера|максимум)[: ]+(одного|двух|тр[её]х|четыр[её]х|\d{1,2}) (?:гостей|гостя|человек)$/iu;
const numberWords: Readonly<Record<string, number>> = { одного: 1, двух: 2, трех: 3, трёх: 3, четырех: 4, четырёх: 4 };
const deadlinePrefix = /^(?:(?:предложение|тариф|акция|цена) (?:действует|действителен|актуальна)|бронь|бронирование|оплата|акция|valid) (?:до|until|through) /iu;
const calendarDeadline = new RegExp(`^(${stage1DateToken})(?: (\\d{2}:\\d{2}) UTC)?$`, 'iu');

function bookingCutoff(text: string, publishedDay: string): string | undefined {
  const match = calendarDeadline.exec(text);
  if (!match || !/^\d/u.test(match[1]) || /^\d{1,2}\.\d{1,2}\.\d{2}$/u.test(match[1])) return;
  const day = resolveStage1Date(match[1], publishedDay, publishedDay.slice(0, 4) + '-01-01')?.value;
  const hasFullYear = /(?:^\d{4}-|[ .]\d{4}$)/u.test(match[1]);
  if (!day || (!hasFullYear && day.slice(0, 4) !== publishedDay.slice(0, 4))) return;
  const cutoff = instant.safeParse(day + 'T' + (match[2] ?? '00:00') + ':00Z');
  return cutoff.success ? cutoff.data : undefined;
}

export function indicativeTerms(text: string, priceEnd: number, publishedAt: string, start: string | undefined,
  profile: SearchProfile, children: number, adults: number) {
  // The price suffix may carry its own caveat. Complete clauses elsewhere in
  // this field need their own tariff, availability or lodging subject.
  const clauses = text.split(/[;\r\n]+|[.!?](?=\s|$)/u);
  const result: { incompatible: boolean; unresolved: boolean; cutoff?: string } = {
    incompatible: false, unresolved: text.length > 4096 || clauses.length > 48,
  };
  if (result.unresolved) return result;
  const tail = text.slice(priceEnd).split(/[;\r\n]|[.!?](?=\s|$)/u, 1)[0];
  const caveat = /(?:^|[ ,])((?:только|исключительно) для .+|при оплате .+)$/iu.exec(tail)?.[1];
  if (caveat) {
    clauses.push(caveat);
    if (!adultOnly.test(caveat)) result.unresolved = true;
  }
  for (const raw of clauses) {
    const clause = raw.replace(/^[\s•▪●–—\-\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+/u, '').trim().replace(/\s+/gu, ' ');
    if (unavailable.test(clause) || (children > 0 && adultOnly.test(clause))) result.incompatible = true;
    else if (adultOnly.test(clause) && /(?:двух|двоих)/iu.test(clause) && adults !== 2) result.incompatible = true;
    else if (unresolvedAllocation.test(clause) || (conditional.test(clause) && !adultOnly.test(clause))) {
      result.unresolved = true;
    }
    const age = minGuestAge.exec(clause) ?? ageMarker.exec(clause);
    if (age) {
      const ages = profile.travelers.map(traveler => start && ageIntervalAt(traveler.age, start));
      if (ages.some(interval => interval && interval.max < Number(age[1]))) result.incompatible = true;
      else if (ages.some(interval => !interval || interval.min < Number(age[1]))) result.unresolved = true;
    }
    const occupancy = maxGuestCount.exec(clause);
    if (occupancy) {
      const limit = numberWords[occupancy[1].toLowerCase()] ?? Number(occupancy[1]);
      if (profile.rooms.some(room => room.travelerIds.length > limit)) result.incompatible = true;
    }
    const prefix = deadlinePrefix.exec(clause);
    if (prefix) {
      const cutoff = bookingCutoff(clause.slice(prefix[0].length), publishedAt.slice(0, 10));
      if (!cutoff) result.unresolved = true;
      else if (!result.cutoff || cutoff < result.cutoff) result.cutoff = cutoff;
    }
  }
  return result;
}
