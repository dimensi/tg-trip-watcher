import { isUtf16Span, type RawSourceMessage } from './ingestion';

// This pattern only finds starts. URI payload and prose boundaries are interpreted below.
const wordBoundary = String.raw`(?<![\p{L}\p{N}\p{M}_@.-])`;
const domain = String.raw`(?:[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*\.)+(?:xn--[a-z\d-]+|\p{L}[\p{L}\p{M}]+)(?![\p{L}\p{N}\p{M}_-])`;
const address = String.raw`(?:localhost|\[(?=[a-f\d:.]*:)[a-f\d:.]+\]|(?:\d{1,3}\.){3}\d{1,3}|\d{8,})(?=[/?#]|:\d)`;
const credentials = String.raw`[\p{L}\p{N}\p{M}_.%+-]+(?::[^\s<>|"«»“”‘’@/?#]*)?@(?=[\p{L}\p{N}\[])`;
const uriStart = new RegExp(
  `(?<bare>${wordBoundary}(?:${credentials}|${domain}|${address}))|(?<scheme>${wordBoundary}[a-z][a-z\\d_+.-]*|https?):`, 'giu');
const uriScheme = /^(?:https?|blob|data|file|ftp|ftps|javascript|magnet|mailto|sip|sms|ssh|tel|tg|urn|vbscript|view-source)$/iu;
const ordinaryLabel = /^(?:booking|book_now|url)$/iu;
const quotePairs = new Map([['«', '»'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'"], ['<', '>']]);
const bracketPairs = new Map([['(', ')'], ['[', ']'], ['{', '}']]);
const bracketClosers = new Set(bracketPairs.values());
const httpStart = /^https?:\/\//iu;
const httpAuthority = /^https?:\/\/([^/?#]+)/iu;
const linkEntityKinds = new Set(['url', 'text-url', 'MessageEntityUrl', 'MessageEntityTextUrl']);

type Span = { start: number; end: number };
export type InlineLink = Span & { url: string };
type Entity = RawSourceMessage['entities'][number];

function ownersIn(raw: string, entities: readonly Entity[]): Entity[] {
  return entities.filter(({ kind, span, url }) =>
    (url || linkEntityKinds.has(kind)) && isUtf16Span(raw, span));
}

export function entityFreeInlineLinks(raw: string, entities: readonly Entity[]): InlineLink[] {
  return scanInlineLinks(raw, entities).discovered;
}

export function inlineLinks(raw: string, entities: readonly Entity[] = []): InlineLink[] {
  return scanInlineLinks(raw, entities).links;
}

export function scanInlineLinks(raw: string, entities: readonly Entity[] = []): {
  links: InlineLink[]; discovered: InlineLink[]; masks: Span[];
} {
  const owners = ownersIn(raw, entities);
  const exact = owners.flatMap(({ kind, span, url }) =>
    linkEntityKinds.has(kind) && url && raw.slice(span.start, span.end) === url && isEligibleInlineUrl(url)
      ? [{ ...span, url }] : []);
  const discovered: InlineLink[] = [];
  const masks: Span[] = owners.flatMap(({ kind, span }) =>
    kind === 'url' || kind === 'MessageEntityUrl' ? [span] : []);
  const starts = new RegExp(uriStart);
  for (let match = starts.exec(raw); match; match = starts.exec(raw)) {
    const offset = match.index;
    const scheme = match.groups?.scheme ?? '';
    const afterPrefix = offset + match[0].length;
    const initial = httpAt(raw, ordinaryLabel.test(scheme) ? afterPrefix : offset);
    const run = scanRun(raw, initial
      ? { ...initial, quote: quotePairs.get(raw[offset - 1]) }
      : { start: offset, cursor: afterPrefix, kind: match.groups?.bare ? 'bare' : 'opaque' });
    const token = raw.slice(offset, run.end);
    if (!initial && !match.groups?.bare && !uriScheme.test(scheme) && !token.includes('://')) continue;
    starts.lastIndex = run.end;
    const visibleBoundary = exact.find(link => link.start === offset && link.end < run.end
      && /^[,;]\p{L}[\p{L}\p{N}_-]*:$/u.test(raw.slice(link.end, run.end)) && /\s/u.test(raw.charAt(run.end)));
    // A delimited prose label after an exact entity may start another offer.
    masks.push({ start: offset, end: visibleBoundary?.end ?? Math.max(run.pairedThrough, offset + trimProse(token).length) });
    if (/[\p{L}\p{N}_/]$/u.test(raw.slice(Math.max(0, offset - 2), offset))) continue;
    for (const link of run.links) {
      if (!owners.some(({ span }) => span.start < link.end && link.start < span.end)) discovered.push(link);
    }
  }
  const links = [...exact, ...discovered].sort(byStart);
  return { links, discovered, masks: coalesce(masks) };
}

const byStart = (a: Span, b: Span) => a.start - b.start || b.end - a.end;

function coalesce(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const span of spans.sort(byStart)) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

type Segment = { start: number; cursor: number; kind: 'http' | 'bare' | 'opaque'; quote?: string };
type SegmentEnd = { end: number; targetEnd: number; next?: Segment; ambiguous?: boolean; pairedThrough?: number };

function httpAt(raw: string, start: number): Segment | undefined {
  const prefix = httpStart.exec(raw.slice(start, start + 8));
  return prefix ? { start, cursor: start + prefix[0].length, kind: 'http' } : undefined;
}

function nextHttp(raw: string, separator: number): Segment | undefined {
  if (raw[separator] !== ',' && raw[separator] !== ';') return undefined;
  const start = separator + 1;
  const quote = quotePairs.get(raw[start]);
  const next = httpAt(raw, start + Number(quote !== undefined));
  return next && { ...next, quote };
}

function scanRun(raw: string, first: Segment): { end: number; links: InlineLink[]; pairedThrough: number } {
  const links: InlineLink[] = [];
  let ambiguous = false;
  let end = first.cursor;
  let pairedThrough = 0;
  for (let segment: Segment | undefined = first; segment;) {
    const boundary = scanSegment(raw, segment);
    end = boundary.end;
    pairedThrough = Math.max(pairedThrough, boundary.pairedThrough ?? 0);
    ambiguous ||= boundary.ambiguous ?? false;
    if (segment.kind === 'http') {
      const source = raw.slice(segment.start, boundary.targetEnd);
      const trimmed = trimProse(source);
      const url = segment.quote ? source : source.slice(0,
        Math.max(trimmed.length, (boundary.pairedThrough ?? 0) - segment.start));
      if (isEligibleInlineUrl(url)) links.push({ start: segment.start, end: segment.start + url.length, url });
    }
    segment = boundary.next;
  }
  return { end, links: ambiguous ? [] : links, pairedThrough };
}

function scanSegment(raw: string, segment: Segment): SegmentEnd {
  if (!segment.quote) return scanUnquoted(raw, segment.cursor, segment.kind === 'opaque');
  const close = closingIndex(raw, segment.cursor, segment.quote);
  if (close === undefined) {
    const end = unmatchedEnd(raw, segment.cursor);
    return { end, targetEnd: end, ambiguous: true };
  }
  const after = close + 1;
  const ambiguous = /[«»“”‘’<>"|]|[,=:]'[^']*'/u.test(raw.slice(segment.cursor, close));
  const next = nextHttp(raw, after);
  if (next) return { end: after, targetEnd: close, next, ambiguous };
  let end = after;
  while (/[),.;!\]]/u.test(raw.charAt(end))) end++;
  if (atBoundary(raw, end)) return { end, targetEnd: close, ambiguous };
  // A closing quote followed by an attached suffix does not establish a prose boundary.
  return { ...scanUnquoted(raw, after, true), ambiguous: true };
}

function scanUnquoted(raw: string, from: number, opaque: boolean): SegmentEnd {
  let canSeparate = !opaque;
  let inPayload = opaque;
  let inAssignment = false;
  let ambiguous = false;
  let parentheses = 0;
  let brackets = 0;
  let cursor = from;
  let pairedThrough = 0;
  while (!atBoundary(raw, cursor)) {
    const char = raw[cursor];
    const next = nextHttp(raw, cursor);
    if (next) {
      if (canSeparate && !ambiguous && parentheses === 0 && brackets === 0) {
        return { end: cursor, targetEnd: cursor, next, pairedThrough };
      }
      ambiguous = true;
    }
    const quote = quotePairs.get(char);
    const wordApostrophe = inWordApostrophe(raw, cursor);
    if (wordApostrophe && inAssignment) {
      const close = closingIndex(raw, cursor + 1, "'", 'assignment');
      if (close !== undefined) {
        ambiguous = true;
        cursor = close + 1;
        continue;
      }
    }
    if (quote && !wordApostrophe) {
      ambiguous = true;
      const close = closingIndex(raw, cursor + 1, quote);
      cursor = close === undefined ? unmatchedEnd(raw, cursor + 1) : close + 1;
      continue;
    }
    // A bracketed value touching a URI assignment can contain literal spaces.
    // Ordinary whitespace followed by parenthetical prose still ends the URI.
    const bracket = inPayload && raw[cursor - 1] === '=' ? bracketPairs.get(char) : undefined;
    if (bracket) {
      const close = closingIndex(raw, cursor + 1, bracket);
      if (close !== undefined) {
        ambiguous ||= char === '{' || /[\s|«»“”‘’<>"]|(?:^|[^\p{L}\p{N}])'/u.test(raw.slice(cursor + 1, close));
        cursor = close + 1;
        pairedThrough = cursor;
        continue;
      }
    }
    if (/[»”’>]/u.test(char)) ambiguous = true;
    if (char === '?' || char === '#' || raw.startsWith('://', cursor)) {
      canSeparate = false;
      inPayload = true;
    }
    if (/[?&#]/u.test(char)) inAssignment = false;
    if (char === '=' && inPayload) inAssignment = true;
    if (char === '(') parentheses++;
    if (char === ')') parentheses = Math.max(0, parentheses - 1);
    if (char === '[') brackets++;
    if (char === ']') brackets = Math.max(0, brackets - 1);
    cursor++;
  }
  return { end: cursor, targetEnd: cursor, ambiguous, pairedThrough };
}

function inWordApostrophe(raw: string, cursor: number): boolean {
  return raw[cursor] === "'" && /[\p{L}\p{N}\p{M}]$/u.test(raw.slice(Math.max(0, cursor - 2), cursor))
    && /^[\p{L}\p{N}\p{M}]/u.test(raw.slice(cursor + 1, cursor + 3));
}

function lexicalNeighbor(raw: string, offset: number, direction: -1 | 1): { scalar: string; width: number } {
  const window = direction < 0 ? raw.slice(Math.max(0, offset - 12), offset) : raw.slice(offset, offset + 12);
  const edge = (width: number) => direction < 0 ? window.slice(-width) : window.slice(0, width);
  const escaped = /^(?:%[\da-f]{2})+$/iu;
  if (escaped.test(edge(3))) {
    // A Unicode scalar occupies at most four UTF-8 octets. Keep raw spans untouched.
    for (let width = 3; width <= 12 && width <= window.length; width += 3) {
      const bytes = edge(width);
      if (!escaped.test(bytes)) break;
      try {
        const scalar = decodeURIComponent(bytes);
        if ([...scalar].length === 1) return { scalar, width };
      } catch {
        // A continuation octet or partial scalar may need a wider window.
      }
    }
    return { scalar: '', width: 3 };
  }
  const scalars = [...window];
  const scalar = (direction < 0 ? scalars.at(-1) : scalars[0]) ?? '';
  return { scalar, width: scalar.length };
}

function lexicalValueApostrophe(raw: string, cursor: number, structuralClose: number): boolean {
  const word = /^[\p{L}\p{N}\p{M}]$/u;
  if (!word.test(lexicalNeighbor(raw, cursor, -1).scalar)) return false;
  if (cursor + 1 === structuralClose) return true;
  const right = lexicalNeighbor(raw, cursor + 1, 1);
  return word.test(right.scalar) || (right.scalar === '-'
    && word.test(lexicalNeighbor(raw, cursor + 1 + right.width, 1).scalar));
}

function closingIndex(raw: string, from: number, close: string, apostrophe?: 'assignment' | 'bracket'): number | undefined {
  let closing = [close];
  const alternatives: { cursor: number; closing: string[] }[] = [];
  const attempted = new Set<string>();
  for (let cursor = from; ; cursor++) {
    if (cursor >= raw.length || /[\r\n]/u.test(raw[cursor])) {
      const fallback = alternatives.pop();
      if (!fallback) return undefined;
      closing = fallback.closing;
      cursor = fallback.cursor;
      continue;
    }
    const char = raw[cursor];
    if (char === '\\' && cursor + 1 < raw.length && !/[\r\n]/u.test(raw[cursor + 1])) {
      cursor++;
      continue;
    }
    const expected = closing.at(-1);
    // Do not borrow a closing apostrophe from explicitly separated prose.
    if (apostrophe === 'assignment' && closing.length === 1
      && (char === '|' || (/[,;]/u.test(char) && /\s/u.test(raw.charAt(cursor + 1))))) return undefined;
    if (char === "'" && expected && bracketClosers.has(expected)) {
      // An apostrophe inside a structural pair only opens a quote with its own confirmed closer.
      const nestedClose = closingIndex(raw, cursor + 1, "'", 'bracket');
      if (nestedClose !== undefined) {
        const structuralClose = raw.indexOf(expected, cursor + 1);
        // Try the paired interpretation through the actual outer close. If it cannot
        // complete the structured value, resume with this apostrophe as literal data.
        if (structuralClose >= 0 && structuralClose < nestedClose) {
          // Probe a compact URI value without changing quote parsing or delimiter spelling.
          if (lexicalValueApostrophe(raw, cursor, structuralClose) && !/\s/u.test(raw.slice(from, structuralClose))
            && separatelyClosedValue(raw, structuralClose, closing, nestedClose)) continue;
          const state = cursor + closing.join('');
          if (attempted.has(state)) continue;
          attempted.add(state);
          alternatives.push({ cursor, closing: [...closing] });
        }
        cursor = nestedClose;
      }
      continue;
    }
    if (inWordApostrophe(raw, cursor)) continue;
    if (char === expected) {
      closing.pop();
      if (!closing.length) {
        if (!apostrophe) return cursor;
        const atClose = atBoundary(raw, cursor + 1) || /[)\]}>»”’;,!?&#]/u.test(raw[cursor + 1]);
        if (!atClose) return undefined;
        if (apostrophe === 'assignment' && /\s/u.test(raw.charAt(cursor - 1))
          && /\s/u.test(raw.charAt(cursor + 1)) && beginsPaddedProseQuote(raw, cursor)) return undefined;
        return cursor;
      }
    } else {
      if (expected === '"' && closing.includes('}')) continue;
      const nested = quotePairs.get(char)
        ?? (expected && bracketClosers.has(expected) ? bracketPairs.get(char) : undefined);
      // A symmetric delimiter belonging to an ancestor is literal inside the inner pair.
      if (nested && (char !== nested || !closing.includes(nested))) closing.push(nested);
    }
  }
}

function separatelyClosedValue(raw: string, cursor: number, closing: readonly string[], apostrophe: number): boolean {
  for (let frame = closing.length - 1; frame >= 0; frame--) {
    if (raw[cursor++] !== closing[frame]) return false;
  }
  const afterValue = cursor;
  while (/[),.;!\]]/u.test(raw.charAt(cursor))) cursor++;
  if (!atBoundary(raw, cursor)) return false;
  // Punctuation may still belong to the paired payload. A fresh prose bracket
  // can account for the later closer without extending the URI.
  return inIndependentProseBracket(raw.slice(afterValue), apostrophe - afterValue, closing[0]);
}

function inIndependentProseBracket(text: string, through: number, expectedClose: string): boolean {
  const prose = text.slice(0, through);
  const brackets: string[] = [];
  let labelStart: number | undefined;
  let parentheticalStart: number | undefined;
  let space = false;
  let independent = false;
  for (let cursor = 0; cursor < prose.length; cursor++) {
    const char = prose[cursor];
    const spaced = space;
    space = /\s/u.test(char);
    if (char === '\\') {
      cursor++;
      continue;
    }
    const quote = quotePairs.get(char);
    if (quote && !inWordApostrophe(prose, cursor)) {
      const end = closingIndex(prose, cursor + 1, quote);
      if (end === undefined) return false;
      cursor = end;
      continue;
    }
    if (!brackets.length && /[,;]/u.test(char)) labelStart = cursor + 1;
    const bracket = bracketPairs.get(char);
    if (bracket) {
      if (!brackets.length) {
        // A label may touch the opener when a prose separator introduces the label.
        const labelled = labelStart !== undefined
          && /^\s+\p{L}[\p{L}\p{M}\p{N}_-]*:?$/u.test(prose.slice(labelStart, cursor));
        parentheticalStart = char === '(' ? cursor : undefined;
        independent = (bracket === expectedClose || parentheticalStart !== undefined) && (spaced || labelled);
      }
      brackets.push(bracket);
    } else if (char === brackets.at(-1)) {
      brackets.pop();
      if (!brackets.length) independent = false;
    }
  }
  if (!independent || !brackets.includes(expectedClose)) return false;
  if (parentheticalStart === undefined) return true;
  const end = closingIndex(text, parentheticalStart + 1, ')');
  return end !== undefined && end > through;
}

function beginsPaddedProseQuote(raw: string, cursor: number): boolean {
  const end = closingIndex(raw, cursor + 1, "'", 'bracket');
  if (end === undefined) return false;
  const body = raw.slice(cursor + 1, end);
  return !body.includes('|') && body.trim().length > 0;
}

function atBoundary(raw: string, index: number): boolean {
  return index >= raw.length || /[\s|]/u.test(raw[index]);
}

function unmatchedEnd(raw: string, from: number): number {
  let end = from;
  while (end < raw.length && !/[\r\n|]/u.test(raw[end])) end++;
  return end;
}

function trimProse(url: string): string {
  // Closing prose delimiters are outside the URL when it has no matching opener.
  let closeParens = url.split(')').length - url.split('(').length;
  let closeBrackets = url.split(']').length - url.split('[').length;
  let end = url.length;
  while (/[),.;!\]]/u.test(url.charAt(end - 1))) {
    const last = url.charAt(end - 1);
    if (last === ')' && closeParens-- <= 0) break;
    if (last === ']' && closeBrackets-- <= 0) break;
    end--;
  }
  return url.slice(0, end);
}

// WHATWG URL accepts several repairs that would change source-visible spelling.
export function isEligibleInlineUrl(url: string): boolean {
  const authority = httpAuthority.exec(url)?.[1];
  if (!/^https?:\/\/[^\s<>"|]+$/iu.test(url) || !authority || authority.includes('@') || /[\\\p{Cc}]|%(?![\da-f]{2})/iu.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
