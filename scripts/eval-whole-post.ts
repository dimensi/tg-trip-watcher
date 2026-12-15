import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type OfferCandidate, type RawSourceMessage } from '../src/domain';
import { captureStage1InlineLinks, createStage1HostPorts } from '../src/runtime/parsing';
import { openAiWholePostTransport, wholePostParser } from '../src/runtime/wholePost';
import { dryRunManualPaste } from '../src/sources/manual';

const date = z.iso.date();
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/);
const labels = z.strictObject({
  tripType: z.enum(['package', 'flight', 'hotel']),
  originId: z.string().nullable(), destinationId: z.string().nullable(),
  originAirport: z.string().nullable(), destinationAirport: z.string().nullable(),
  departureDate: date.nullable(), returnDate: date.nullable(),
  checkInDate: date.nullable(), checkOutDate: date.nullable(),
  nights: z.number().int().positive().nullable(),
  priceKind: z.enum(['exact', 'from', 'range']).nullable(),
  amount: decimal.nullable(), maximum: decimal.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  basis: z.enum(['person', 'adult', 'child', 'pair', 'room', 'group', 'unknown']).nullable(),
  links: z.array(z.httpUrl()),
});
const corpus = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  postedAt: z.iso.datetime({ offset: true }),
  text: z.string().min(1).max(16_000).optional(),
  caption: z.string().min(1).max(16_000).optional(),
  expected: z.array(labels).max(32),
})).min(1);
type Labels = z.infer<typeof labels>;

function project({ terms, sources }: OfferCandidate) {
  const quote = terms.quote;
  const price = quote?.original;
  const observed = price?.kind !== 'unknown' ? price : undefined;
  const start = observed?.kind === 'exact' ? observed.amount : observed?.minimum;

  return {
    tripType: terms.tripType, originId: terms.originId ?? null, destinationId: terms.destinationId ?? null,
    originAirport: terms.originAirport ?? null, destinationAirport: terms.destinationAirport ?? null,
    departureDate: terms.departureDate ?? null, returnDate: terms.returnDate ?? null,
    checkInDate: terms.checkInDate ?? null, checkOutDate: terms.checkOutDate ?? null, nights: terms.nights ?? null,
    priceKind: observed?.kind ?? null, amount: start?.amount ?? null, currency: start?.currency ?? null,
    maximum: price?.kind === 'range' ? price.maximum.amount : null, basis: quote?.basis.kind ?? null,
    links: [...new Set(sources.flatMap(source => source.links))].sort(),
  };
}
type Actual = ReturnType<typeof project>;
const supplied = (value: unknown) => value !== null && (!Array.isArray(value) || value.length > 0);

function compare(expected: Labels[], actual: Actual[]) {
  const keys = Object.keys(labels.shape) as (keyof Labels)[];
  const same = (gold: Labels, found: Actual, key: keyof Labels) =>
    supplied(gold[key]) && isDeepStrictEqual(gold[key], found[key]);
  const owns = (gold: Labels, found: Actual) => {
    const link = gold.links.some(url => found.links.includes(url));
    const destination = same(gold, found, 'destinationId');
    const date = same(gold, found, 'departureDate') || same(gold, found, 'checkInDate');
    const price = same(gold, found, 'amount') && same(gold, found, 'currency');
    return link || destination && (date || price) || date && price;
  };
  const edges = expected.map(gold => actual.map((found, index) => ({
    index, score: keys.filter(key => same(gold, found, key)).length, supported: owns(gold, found),
  })).filter(edge => edge.supported).sort((a, b) => b.score - a.score));
  const paired = new Map<number, number>();
  function pair(gold: number, visited: Set<number>): boolean {
    for (const { index } of edges[gold]) {
      if (visited.has(index)) continue;
      visited.add(index);
      const prior = paired.get(index);
      if (prior === undefined || pair(prior, visited)) {
        paired.set(index, gold);
        return true;
      }
    }
    return false;
  }
  const missedOffers = expected.flatMap((offer, index) => pair(index, new Set()) ? [] : [{ index, offer }]);
  const falsePositiveOffers = actual.flatMap((offer, index) => paired.has(index) ? [] : [{ index, offer }]);
  const fieldErrors = [...paired].flatMap(([output, gold]) => keys.flatMap(field => {
    const want = expected[gold][field];
    const got = actual[output][field];
    if (isDeepStrictEqual(want, got)) return [];
    return [{ gold, output, field, expected: want, actual: got,
      kind: !supplied(got) ? 'missed' : !supplied(want) ? 'false-positive' : 'wrong' }];
  }));

  return { matched: paired.size, missedOffers, falsePositiveOffers, fieldErrors };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3 || !['--check', '--live'].includes(args[0])) {
    throw new Error('Usage: npm run eval:whole-post -- (--check|--live) /absolute/local/corpus.json max-calls');
  }
  const [mode, path, cap] = args;
  const maxCalls = z.coerce.number().int().min(1).max(100).parse(cap);
  const posts = corpus.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (posts.length > maxCalls) throw new Error(`${posts.length} publications exceed the ${maxCalls}-call budget`);
  deepStrictEqual(new Set(posts.map(post => post.id)).size, posts.length, 'Publication IDs must be unique');
  const inputs = posts.map(({ id, postedAt, text, caption, expected }, index) => ({
    id, expected: expected.map(offer => ({ ...offer, links: [...offer.links].sort() })),
    message: captureStage1InlineLinks(dryRunManualPaste({
      revision: { post: { source: 'telegram', peerId: '-1001', messageId: String(index + 1) } },
      text, caption, postedAt, observedAt: postedAt,
    })),
  }));
  if (mode === '--check') {
    console.log(`Validated ${posts.length} labeled publications (budget ${maxCalls} calls); no provider calls`);
    return;
  }
  const key = process.env.WHOLE_POST_EVAL_OPENAI_KEY?.trim();
  if (!key) throw new Error('Set WHOLE_POST_EVAL_OPENAI_KEY to a dedicated budgeted project key');
  const transport = openAiWholePostTransport(key);
  const approved = new Set<RawSourceMessage>(inputs.map(({ message }) => message));
  const local = createStage1HostPorts();
  let calls = 0;
  const parser = wholePostParser(local.parsing.parser, message => approved.has(message), (request, signal) => {
    if (calls >= maxCalls) throw new Error('Evaluation call budget exhausted');
    calls++;
    return transport(request, signal);
  });
  const summary = { posts: inputs.length, matches: 0, missedOffers: 0, falsePositiveOffers: 0, fieldErrors: 0, retries: 0 };
  for (const { id, expected, message } of inputs) {
    const response = await parser.parse(message, { signal: AbortSignal.timeout(20_000) });
    const parsed = response.status === 'result' && response.result.status !== 'retryable-failure' && response.result;
    const score = compare(expected, parsed ? parsed.candidates.map(project) : []);
    summary.matches += score.matched;
    summary.missedOffers += score.missedOffers.length;
    summary.falsePositiveOffers += score.falsePositiveOffers.length;
    summary.fieldErrors += score.fieldErrors.length;
    if (!parsed) summary.retries++;
    const status = parsed ? parsed.status : response.status === 'result' ? response.result.status : response.status;
    console.log(JSON.stringify({ id, status, ...score }));
  }
  console.log(JSON.stringify({ ...summary, calls, maxCalls, parser: parser.version }));
  if (summary.retries || summary.missedOffers || summary.falsePositiveOffers || summary.fieldErrors) process.exitCode = 1;
}

void main().catch(error => { console.error(error instanceof z.ZodError ? error.issues : error.message); process.exitCode = 1; });
