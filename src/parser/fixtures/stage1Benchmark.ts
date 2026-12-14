import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { OfferCandidate, StructuredLlm } from '../../domain';
import { parseStage1, stage1TextMessage } from '../stage1';
import { normalizeStage1Geo } from '../stage1Vocabulary';
import { corpus, publication, type BenchmarkCase, type BenchmarkField, type Facts } from './stage1Corpus';
import type { ParsedTour } from '../../types/tour';

const BASELINE = '921ef2b';
const categories: Record<string, readonly BenchmarkField[]> = {
  priceAndBasis: ['amount', 'amountKind', 'currency', 'basis', 'period'],
  dates: ['departure', 'return', 'checkIn', 'checkOut', 'nights'],
  geo: ['origin', 'destination', 'originAirport', 'destinationAirport'],
};

type Scored = { known: Record<string, string>; unresolved: string[] };

function scored(facts: Facts): Scored {
  const known: Record<string, string> = {};
  const unresolved: string[] = [];
  for (const [key, value] of Object.entries(facts)) {
    if (value === 'unknown') unresolved.push(key);
    else if (value !== undefined) known[key === 'link' ? 'link:' + value : key] = value;
  }
  return { known, unresolved };
}

export function projectStage1({ terms: t, sources, evidence, quoteEvidence }: OfferCandidate): Scored {
  const { tripType, originId, destinationId, originAirport, destinationAirport, departureDate, returnDate,
    checkInDate, checkOutDate, nights, quote, ...additionalTerms } = t;
  const original = quote?.original;
  const money = original?.kind === 'exact' ? original.amount
    : original?.kind === 'from' || original?.kind === 'range' ? original.minimum : undefined;
  const facts = scored({
    type: tripType, origin: originId, destination: destinationId, originAirport, destinationAirport,
    departure: departureDate, return: returnDate, checkIn: checkInDate, checkOut: checkOutDate,
    nights: nights?.toString(), amount: original?.kind === 'range'
      ? original.minimum.amount + '–' + original.maximum.amount : money?.amount,
    amountKind: original?.kind, currency: money?.currency, basis: quote?.basis.kind,
    direction: quote?.flightDirection, period: quote?.period,
  });
  function factsAt(prefix: string, value: unknown): void {
    if (value === 'unknown') facts.unresolved.push(prefix);
    else if (Array.isArray(value)) value.forEach((child, index) => factsAt(prefix + '.' + index, child));
    else if (value !== null && typeof value === 'object') {
      Object.entries(value).forEach(([key, child]) => factsAt(prefix + '.' + key, child));
    } else if (value !== undefined) facts.known[prefix] = String(value);
  }
  Object.entries(additionalTerms).forEach(([key, value]) => factsAt(key, value));
  for (const { links } of sources) for (const url of links) facts.known['link:' + url] = url;
  for (const [key, value] of Object.entries(evidence)) {
    if (value?.state === 'unknown' || value?.state === 'uncertain' && t[key as keyof typeof t] === undefined) {
      facts.unresolved.push('evidence.' + key);
    }
  }
  if (quote) {
    const { original, basis, period, flightDirection, ...other } = quote;
    void original; void period; void flightDirection;
    if (quoteEvidence?.original.state !== 'observed') facts.unresolved.push('quote.original-evidence');
    if (basis.kind === 'specified-party') {
      factsAt('quote.basis.adults', basis.adults);
      factsAt('quote.basis.children', basis.children);
    }
    Object.entries(other).forEach(([key, value]) => factsAt('quote.' + key, value));
  }
  return facts;
}

function projectLegacy(tour: ParsedTour): Scored {
  const result = scored({
    destination: normalizeStage1Geo(tour.destination ?? '')?.id ?? tour.destination,
    origin: normalizeStage1Geo(tour.departureCities?.[0] ?? '')?.id ?? tour.departureCities?.[0],
    departure: tour.dateStart, return: tour.dateEnd, nights: tour.nights?.toString(),
    amount: tour.price?.toString(), link: tour.bookingUrl,
  });
  const seen = new Set([result.known.origin]);
  for (const origin of tour.departureCities?.slice(1) ?? []) {
    const normalized = normalizeStage1Geo(origin)?.id ?? origin;
    if (!seen.has(normalized)) result.known['additional-origin:' + normalized] = normalized;
    seen.add(normalized);
  }
  return result;
}

export function scorePair(gold: Record<string, string>, prediction: Record<string, string>): number {
  if (gold.destination && prediction.destination && gold.destination !== prediction.destination) return 0;
  if (gold.type && prediction.type && gold.type !== prediction.type) return 0;
  const sameAmount = gold.amount !== undefined && gold.amount === prediction.amount;
  const sameDate = ['departure', 'return', 'checkIn', 'checkOut']
    .some((key) => gold[key] !== undefined && gold[key] === prediction[key]);
  const sameDestination = gold.destination !== undefined && gold.destination === prediction.destination;
  const sameLink = Object.keys(gold).some((key) => key.startsWith('link:') && gold[key] === prediction[key]);
  if (sameLink && (sameDestination || sameDate || sameAmount)) return 8 + Number(sameDestination) + Number(sameDate);
  if (sameDestination && sameDate && sameAmount) return 7;
  if (sameDestination && sameDate) return 6;
  if (sameDestination && sameAmount) return 5;
  if (sameDate && sameAmount) return 4;
  if (sameDestination && (!gold.amount || !prediction.amount) && gold.type === prediction.type) return 2;
  return Object.keys(gold).length === 1 && gold.type && gold.type === prediction.type ? 1 : 0;
}

/** Maximum safe cardinality first, followed by total pair confidence. */
export function matchOffers(scores: readonly (readonly number[])[]): Map<number, number> {
  const size = Math.max(scores.length, scores[0]?.length ?? 0);
  const maximumScore = scores.reduce((max, row) => row.reduce((m, score) => Math.max(m, score), max), 0);
  const cardinalityWeight = size * maximumScore + 1;
  const weight = (row: number, col: number) => {
    const score = scores[row - 1]?.[col - 1] ?? 0;
    return score > 0 ? cardinalityWeight + score : 0;
  };
  // Hungarian assignment with zero-weight dummy or unsupported edges. Stable
  // row and column iteration resolves otherwise equivalent assignments.
  const rowPotential = new Array<number>(size + 1).fill(0);
  const columnPotential = new Array<number>(size + 1).fill(0);
  const owner = new Array<number>(size + 1).fill(0);
  const previous = new Array<number>(size + 1).fill(0);
  for (let row = 1; row <= size; row++) {
    owner[0] = row;
    const distance = new Array<number>(size + 1).fill(Infinity);
    const used = new Uint8Array(size + 1);
    let column = 0;
    do {
      used[column] = 1;
      const current = owner[column];
      let step = Infinity;
      let next = 0;
      for (let candidate = 1; candidate <= size; candidate++) {
        if (used[candidate]) continue;
        const cost = -weight(current, candidate) - rowPotential[current] - columnPotential[candidate];
        if (cost < distance[candidate]) {
          distance[candidate] = cost;
          previous[candidate] = column;
        }
        if (distance[candidate] < step) {
          step = distance[candidate];
          next = candidate;
        }
      }
      for (let candidate = 0; candidate <= size; candidate++) {
        if (used[candidate]) {
          rowPotential[owner[candidate]] += step;
          columnPotential[candidate] -= step;
        } else {
          distance[candidate] -= step;
        }
      }
      column = next;
    } while (owner[column] !== 0);
    do {
      const next = previous[column];
      owner[column] = owner[next];
      column = next;
    } while (column !== 0);
  }
  return new Map(owner.flatMap((row, column) => weight(row, column) ? [[row - 1, column - 1] as const] : []));
}

type Item = { entry: BenchmarkCase; predictions: Scored[]; status: string };

function grade(items: Item[], calls: number) {
  let gold = 0;
  let predicted = 0;
  let matched = 0;
  let correct = 0;
  let expectedFields = 0;
  let fabricatedFields = 0;
  let fieldsOnUnmatchedOffers = 0;
  let unresolvedFields = 0;
  const dimensions = Object.fromEntries(Object.keys(categories).map((key) => [key, { correct: 0, expected: 0 }]));
  const statuses: Record<string, number> = {};
  const perCase = [];
  for (const { entry, predictions, status } of items) {
    statuses[status] = (statuses[status] ?? 0) + 1;
    gold += entry.expected.length;
    predicted += predictions.length;
    const labels = entry.expected.map((facts) => {
      const { known } = scored(facts);
      if (facts.amount && facts.currency) known['quote.certainty'] = 'observed';
      return known;
    });
    const byGold = matchOffers(labels.map((truth) => predictions.map(({ known }) => scorePair(truth, known))));
    const assigned = new Set(byGold.values());
    matched += assigned.size;
    predictions.forEach(({ known, unresolved }, index) => {
      if (!assigned.has(index)) fieldsOnUnmatchedOffers += Object.keys(known).length;
      unresolvedFields += unresolved.length;
    });
    labels.forEach((truth, index) => {
      const matchedIndex = byGold.get(index);
      const value = matchedIndex === undefined ? {} : predictions[matchedIndex].known;
      expectedFields += Object.keys(truth).length;
      for (const [key, supplied] of Object.entries(value)) {
        if (truth[key] === supplied) correct += 1;
        else fabricatedFields += 1;
      }
      for (const [name, keys] of Object.entries(categories)) {
        for (const key of keys) {
          if (truth[key] === undefined) continue;
          dimensions[name].expected += 1;
          if (truth[key] === value[key]) dimensions[name].correct += 1;
        }
      }
    });
    perCase.push({ id: entry.id, expected: entry.expected.length, predicted: predictions.length, matched: assigned.size, status });
  }
  return {
    offers: { matched, predicted, gold, precision: matched / predicted, recall: matched / gold },
    completeness: { correct, expected: expectedFields, rate: correct / expectedFields },
    ...dimensions, fabricatedFields, fieldsOnUnmatchedOffers, unresolvedFields, statuses, calls,
    costUsd: 0, perCase,
  };
}

async function benchmark(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'stage1-benchmark-'));
  const fetchBefore = globalThis.fetch;
  const old: Item[] = [];
  const modern: Item[] = [];
  let legacyCalls = 0;
  let stage1Calls = 0;
  try {
    const git = { env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } };
    const revision = execFileSync('git', ['rev-parse', BASELINE], { ...git, encoding: 'utf8' }).trim();
    const archive = execFileSync('git', ['archive', revision, 'src', 'package.json', 'package-lock.json', 'tsconfig.json'], git);
    execFileSync('tar', ['-xf', '-', '-C', temp], { input: archive });
    symlinkSync(resolve('node_modules'), join(temp, 'node_modules'), 'dir');
    process.env.CONFIG_PATH = join(temp, 'config.json');
    process.env.DOTENV_CONFIG_PATH = join(temp, 'intentionally-absent.env');
    process.env.OPENROUTER_API_KEY = 'offline-fixture-key';
    process.env.TELEGRAM_API_ID = '12345';
    process.env.TELEGRAM_API_HASH = 'offline-fixture-hash';
    process.env.BOT_TOKEN = 'offline-fixture-token';
    process.env.LOG_LEVEL = 'silent';
    let active: BenchmarkCase | undefined;
    let replayMismatch = false;
    globalThis.fetch = async (url, init) => {
      if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions' || init?.method !== 'POST' || !active) {
        throw new Error('Unexpected request in offline benchmark');
      }
      legacyCalls += 1;
      const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
      const input = body.messages[1].content.split('\nText:\n').at(-1);
      const combined = [active.text, active.caption].filter(Boolean).join('\n\n');
      if (input !== combined.slice(0, 4000)) replayMismatch = true;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ tours: active.legacy }) } }], usage: { cost: 0 },
      }), { headers: { 'Content-Type': 'application/json' } });
    };
    const { initJsonConfig } = await import(join(temp, 'src/config/jsonConfig.ts')) as typeof import('../../config/jsonConfig');
    const { parseTourWithTrace } = await import(join(temp, 'src/parser/index.ts')) as typeof import('../index');
    initJsonConfig();
    for (const entry of corpus) {
      active = entry;
      const combined = [entry.text, entry.caption].filter(Boolean).join('\n\n');
      let baseline: Item;
      try {
        const trace = await parseTourWithTrace(combined);
        baseline = { entry, predictions: trace.results.map(projectLegacy), status: trace.route };
      } catch {
        baseline = { entry, predictions: [], status: 'failed' };
      }
      old.push(baseline);
      const message = stage1TextMessage(entry.text ?? '', publication);
      const llm: StructuredLlm = { async generate() {
        stage1Calls += 1;
        return { status: 'output', value: { offers: entry.stage1 ?? [] } };
      } };
      const parsed = await parseStage1({
        ...message, caption: entry.caption, entities: entry.entities ?? [],
        revision: { ...message.revision, contentHash: createHash('sha256')
          .update(JSON.stringify([entry.text, entry.caption, entry.entities])).digest('hex') },
      }, { model: { llm, reserve: async ({ callIndex }) => entry.id + '-' + callIndex } });
      modern.push({
        entry, status: parsed.status,
        predictions: parsed.status === 'retryable-failure' ? [] : parsed.candidates.map(projectStage1),
      });
    }
    if (replayMismatch) throw new Error('Unexpected legacy replay input');
    console.log(JSON.stringify({
      corpus: 'clean-room-v1', sha256: createHash('sha256').update(JSON.stringify(corpus)).digest('hex'),
      baseline: revision, posts: corpus.length,
      offline: { legacy: grade(old, legacyCalls), stage1: grade(modern, stage1Calls) },
      live: { executed: false, calls: 0, costUsd: null },
    }, null, 2));
  } finally {
    globalThis.fetch = fetchBefore;
    rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) void benchmark().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
