import { FxProvenanceSchema, MoneySchema, PriceQuoteSchema,
  type FxProvenance, type Money, type PriceQuote } from '../domain';
import { date, instant } from '../domain/common';
import { DAY_MS, parseDottedDate } from './dates';
import { sourceHttp, type SourceHttpOptions } from './http';

const ENDPOINT = 'https://www.cbr.ru/scripts/XML_daily.asp';
const SOURCE = 'cbr-xml-daily';
export type CbrDailyRates = { effectiveDate: string; rates: Readonly<Partial<Record<string, FxProvenance>>> };

const invalidXml = () => new Error('Invalid CBR daily XML');
const unsafeText = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)|[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]|\]\]>/u;
const xmlSpace = /^[ \t\r\n]*$/;

function validXmlText(text: string): boolean {
  if (unsafeText.test(text)) return false;
  for (const [, hex, decimal] of text.matchAll(/&#(?:x([0-9a-fA-F]+)|(\d+));/g)) {
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    if (code !== 9 && code !== 10 && code !== 13 && !(code >= 0x20 && code <= 0xd7ff)
      && !(code >= 0xe000 && code <= 0xfffd) && !(code >= 0x10000 && code <= 0x10ffff)) return false;
  }
  return true;
}

function readAttributes(text: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const attribute = /[ \t\r\n]+([A-Za-z_][\w.-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/gy;
  let end = 0;
  for (const match of text.matchAll(attribute)) {
    const [, key, doubleQuoted, singleQuoted] = match;
    const value = doubleQuoted ?? singleQuoted;
    if (attributes.has(key) || key === 'xmlns' || !validXmlText(value)) throw invalidXml();
    attributes.set(key, value);
    end = match.index + match[0].length;
  }
  if (!xmlSpace.test(text.slice(end))) throw invalidXml();
  return attributes;
}

export function parseCbrDaily(xml: string, observedAt: string): CbrDailyRates {
  if (xml.length > 512_000 || !instant.safeParse(observedAt).success) throw invalidXml();
  const declaration = /^\uFEFF?(?:<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>)?/;
  const root = /^[ \t\r\n]*<ValCurs((?:[ \t\r\n][^<>]*)?)>([\s\S]*)<\/ValCurs[ \t\r\n]*>[ \t\r\n]*$/
    .exec(xml.replace(declaration, ''));
  if (!root) throw invalidXml();
  const effectiveDate = parseDottedDate(readAttributes(root[1]).get('Date'));
  if (!effectiveDate) throw invalidXml();
  const rates: Record<string, FxProvenance> = Object.create(null);
  const records = /[ \t\r\n]*<Valute((?:[ \t\r\n][^<>]*)?)>([\s\S]*?)<\/Valute[ \t\r\n]*>[ \t\r\n]*/gy;

  let end = 0;
  for (const record of root[2].matchAll(records)) {
    end = record.index + record[0].length;
    readAttributes(record[1]);
    const fields = new Map<string, string>();
    const field = /[ \t\r\n]*<(NumCode|CharCode|Nominal|Name|Value|VunitRate)[ \t\r\n]*>([^<]*)<\/\1[ \t\r\n]*>[ \t\r\n]*/gy;
    let fieldEnd = 0;
    for (const { 0: match, 1: tag, 2: value, index } of record[2].matchAll(field)) {
      if (fields.has(tag) || !validXmlText(value)) throw invalidXml();
      fields.set(tag, value.trim());
      fieldEnd = index + match.length;
    }
    const code = fields.get('CharCode') ?? '';
    const nominal = fields.get('Nominal') ?? '';
    const value = fields.get('Value') ?? '';
    if (!xmlSpace.test(record[2].slice(fieldEnd)) || !/^[A-Z]{3}$/.test(code) || rates[code]
      || !/^[1-9]\d*$/.test(nominal) || !/^\d{1,20}(?:,\d{1,20})?$/.test(value)) throw invalidXml();
    const rate = FxProvenanceSchema.safeParse({
      baseCurrency: code, quoteCurrency: 'RUB', nominal: Number(nominal),
      rate: value.replace(',', '.'), source: SOURCE, effectiveDate, observedAt,
    });
    if (!rate.success) throw invalidXml();
    rates[code] = Object.freeze(rate.data);
  }
  if (!end || !xmlSpace.test(root[2].slice(end))) throw invalidXml();
  return { effectiveDate, rates: Object.freeze(rates) };
}

export type CbrRateLookup =
  | { status: 'ok'; provenance: FxProvenance; ageDays: number }
  | { status: 'future-rate' | 'stale-rate'; effectiveDate: string }
  | { status: 'future-request' | 'unsupported-currency' };

export function createCbrFx(options: SourceHttpOptions = {}) {
  const { get, now } = sourceHttp(options);
  const cache = new Map<string, Promise<CbrDailyRates>>();
  const moscowDate = new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  });

  function getDay(requested: string, today: string) {
    const saved = cache.get(requested);
    if (saved) return saved;
    const url = new URL(ENDPOINT);
    url.searchParams.set('date_req', requested.split('-').reverse().join('/'));
    const pending = get(url, async (response) => {
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > 512_000) throw new Error('Oversized CBR response');
      return new TextDecoder('windows-1251').decode(bytes);
    }).then((xml) => {
      const document = parseCbrDaily(xml, now().toISOString());
      if (cache.get(requested) === pending && (document.effectiveDate > requested
        || (document.effectiveDate < requested && requested === today))) cache.delete(requested);
      return document;
    }).catch((error: unknown) => {
      if (cache.get(requested) === pending) cache.delete(requested);
      throw error;
    });
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(requested, pending);
    return pending;
  }

  return {
    async getRate(baseCurrency: string, requested: string, maxAgeDays = 0): Promise<CbrRateLookup> {
      const parts = Object.fromEntries(moscowDate.formatToParts(now()).map(({ type, value }) => [type, value]));
      const today = [parts.year, parts.month, parts.day].join('-');
      if (!date.safeParse(requested).success || !Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0) {
        throw new Error('Invalid CBR rate date or freshness policy');
      }
      if (requested > today) return { status: 'future-request' };
      if (!/^[A-Z]{3}$/.test(baseCurrency) || baseCurrency === 'RUB') return { status: 'unsupported-currency' };
      const document = await getDay(requested, today);
      const effectiveDate = document.effectiveDate;
      const ageDays = (Date.parse(requested) - Date.parse(effectiveDate)) / DAY_MS;
      if (ageDays < 0) return { status: 'future-rate', effectiveDate };
      if (ageDays > maxAgeDays) return { status: 'stale-rate', effectiveDate };
      const provenance = document.rates[baseCurrency];
      return provenance ? { status: 'ok', provenance, ageDays } : { status: 'unsupported-currency' };
    },
  };
}

function integerDecimal(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

export function convertCbrMoney(money: Money, provenance: FxProvenance): Money | undefined {
  const original = MoneySchema.parse(money);
  const fx = FxProvenanceSchema.parse(provenance);
  if (fx.source !== SOURCE || fx.baseCurrency !== original.currency || fx.quoteCurrency !== 'RUB') {
    throw new Error('Incompatible CBR conversion');
  }
  const amount = integerDecimal(original.amount);
  const rate = integerDecimal(fx.rate);
  const nominal = BigInt(fx.nominal);
  let units = amount.units * rate.units;
  let scale = amount.scale + rate.scale;
  // A safe integer nominal has at most 53 factors of two. A remainder after
  // that many shifts has a prime factor other than two or five.
  for (let shifts = 0; shifts < 53 && units % nominal; shifts++) {
    units *= 10n;
    scale++;
  }
  if (units % nominal) return undefined;
  const digits = (units / nominal).toString().padStart(scale + 1, '0');
  const converted = scale === 0 ? digits
    : (digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
  return { currency: 'RUB', amount: converted };
}

export function convertCbrQuote(quote: PriceQuote, provenance: FxProvenance) {
  const { original } = PriceQuoteSchema.parse(quote);
  switch (original.kind) {
    case 'exact': {
      const amount = convertCbrMoney(original.amount, provenance);
      return amount && { original, converted: { kind: 'exact' as const, amount }, provenance };
    }
    case 'from': {
      const minimum = convertCbrMoney(original.minimum, provenance);
      return minimum && { original, converted: { kind: 'from' as const, minimum }, provenance };
    }
    case 'range': {
      const minimum = convertCbrMoney(original.minimum, provenance);
      const maximum = convertCbrMoney(original.maximum, provenance);
      return minimum && maximum && { original, converted: { kind: 'range' as const, minimum, maximum }, provenance };
    }
    case 'unknown':
      return undefined;
  }
}
