import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { sourceRevisionKey, type RawSourceMessage, type SearchProfile } from '../domain';
import { matchesFilters } from '../filters/tourFilters';
import type { ParsedTour } from '../types/tour';
import { openSQLiteTravelRuntime } from './sqliteTravelRuntime';
import type { DeliveryPayload, DeliveryResponse, Evaluation, EvaluationInput, ParseResponse, ReadyParse } from './travelPorts';
import { now, iso, raw, parsed } from './travelTestFixtures';

const parserVersion = 'fixture-1';
const leaseMs = 200;
const receipt = (at: number, id = '42') => ({ status: 'receipt' as const, messageId: id, receivedAt: iso(at) });

function quote(peer: string, amount: string, editedAt?: string, currency = "EUR", basis = "room"): RawSourceMessage {
  const message = raw(peer, editedAt);
  const text = `${currency} ${amount} per ${basis}, room only, double, two adults, November 1–5, member discount.`;
  return { ...message, text, revision: { ...message.revision, contentHash: createHash('sha256').update(text).digest('hex') } };
}

function observedQuote(message: RawSourceMessage, amount: string, currency: 'USD' | 'EUR', basis: 'adult' | 'room'): ReadyParse {
  const result = parsed(message, amount);
  const candidate = result.candidates[0];
  const terms = candidate.terms.quote!;
  terms.original = { kind: 'exact', amount: { amount, currency } };
  terms.basis = { kind: basis };
  const evidence = (phrase: string) => {
    const start = message.text!.indexOf(phrase);
    assert.ok(start >= 0);
    return { state: 'observed' as const, locators: [{
      kind: 'text' as const, revision: message.revision, field: 'text' as const, span: { start, end: start + phrase.length },
    }] };
  };
  candidate.quoteEvidence!.original = evidence(`${currency} ${amount}`);
  candidate.quoteEvidence!.basis = evidence(`per ${basis}`);
  return result;
}

function profile(id: string, notifications: SearchProfile['notifications'] = {
  timeZone: 'UTC', mode: { kind: 'instant' },
}): SearchProfile {
  return { id, hard: {}, preferred: {}, travelers: [{ id: 'a', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
    rooms: [{ id: 'r', travelerIds: ['a'] }], notifications };
}

function eligible(input: EvaluationInput): Evaluation {
  return { match: { matchId: input.profileId, profileId: input.profileId, versionId: input.offer.versionId,
    status: 'eligible', reasons: [], estimate: { status: 'unknown', explanation: 'fixture' } },
  score: { status: 'sparse', observationIds: [], explanation: 'fixture' }, rank: 5, drop: { status: 'incomparable' } };
}

function fixture(t: TestContext, readLegacyTour?: () => ParsedTour | undefined, maxAttempts = 5) {
  const dir = mkdtempSync(join(tmpdir(), 'travel-runtime-'));
  const path = join(dir, 'runtime.sqlite');
  let time = now;
  let providerCalls = 0;
  let version = parserVersion;
  let evaluation = eligible;
  let parse = (message: RawSourceMessage): ParseResponse => ({ status: 'result', result: parsed(message) });
  let send = (): DeliveryResponse => receipt(time);
  const decisions: EvaluationInput[] = [];
  const sends: { chat: string; payload: DeliveryPayload }[] = [];
  const labels: string[] = [];
  const open = (parser = version) => openSQLiteTravelRuntime(path, {
    clock: () => time, jitter: () => 0.5, authorizeStructured: () => true,
    verifyCanonicalIdentity: () => true,
    verifyTransportPermalink: (message, url) => url === `https://t.me/source${message.revision.post.peerId}/1`,
    parser: { version: parser, async parse(message) {
      providerCalls++;
      const response = parse(message);
      return response.status === 'result' ? { ...response, result: { ...response.result, parserVersion: parser } } : response;
    } },
    readLegacyTour,
    intelligence: { evaluate(input) { decisions.push(input); return evaluation(input); } },
    delivery: { async send({ recipient, payload }) { sends.push({ chat: recipient.chatId, payload }); return send(); } },
    metrics: { count(_metric, label) { labels.push(label); }, duration() {} },
  }, { leaseMs, parseTimeoutMs: 100, deliveryTimeoutMs: 100, baseRetryMs: 10, maxRetryMs: 100, maxAttempts,
    globalIntervalMs: 1, recipientIntervalMs: 1 });
  let runtime = open();
  let { pipeline } = runtime;
  pipeline.start();
  t.after(async () => {
    await pipeline.stop();
    runtime.storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sql = <T>(action: (db: Database.Database) => T): T => {
    const db = new Database(path);
    try { return action(db); } finally { db.close(); }
  };
  return {
    path, sql, decisions, sends, labels, time: () => time, advance: (ms: number) => { time += ms; },
    get pipeline() { return pipeline; }, get storage() { return runtime.storage; }, get store() { return runtime.store; },
    get sourceSink() { return runtime.sourceSink; },
    other(nextVersion: string) {
      const other = open(nextVersion);
      other.pipeline.start();
      t.after(async () => { await other.pipeline.stop(); other.storage.close(); });
      return other;
    },
    get providerCalls() { return providerCalls; },
    parser: (fn: typeof parse) => { parse = fn; }, sender: (fn: typeof send) => { send = fn; },
    evaluator: (fn: typeof evaluation) => { evaluation = fn; },
    async reopen(nextVersion = version) {
      await pipeline.stop();
      runtime.storage.close();
      version = nextVersion;
      runtime = open();
      pipeline = runtime.pipeline;
      pipeline.start();
    },
    add(owner = 'owner', value = profile('first'), expectedRevision: number | null = null) {
      return pipeline.changeProfile(owner, { kind: 'upsert', profile: value, expectedRevision });
    },
    async flush(ticks = 12) { for (let pass = 0; pass < ticks; pass++) { await pipeline.tick(); time++; } },
    deliveries: () => sql((db) => db.prepare('SELECT id,state,outcome,run_after FROM delivery ORDER BY id').all() as
      { id: string; state: string; outcome: string | null; run_after: number }[]),
  };
}

test('8 inbox before profiles, one parse across profiles and one coalesced send after restart', async (t) => {
  const f = fixture(t);
  const message = raw();
  f.pipeline.acceptMessage(message);
  await f.reopen();
  await f.flush();
  assert.equal(f.providerCalls, 1);
  assert.equal(f.decisions.length, 0);
  assert.ok(f.add());
  assert.ok(f.add('owner', profile('second')));
  f.pipeline.bindRecipient('owner', '-10');
  await f.flush();
  assert.deepEqual(f.decisions.map(({ profileId }) => profileId).sort(), ['first', 'second']);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].payload.cards[0].matches.map(({ profileId }) => profileId).sort(), ['first', 'second']);
  for (const match of f.sends[0].payload.cards[0].matches) assert.deepEqual(match.links, message.links);
  assert.equal(JSON.parse(f.deliveries()[0].outcome!).messageId, '42');
  await f.reopen();
  f.pipeline.acceptMessage(message);
  await f.flush();
  assert.equal(f.providerCalls, 1);
  assert.equal(f.sends.length, 1);
});

test('9 comparable channels merge evidence, weak syndication only deduplicates a recipient and unchanged fare', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  f.pipeline.acceptMessage(raw());
  f.pipeline.acceptMessage(raw('2'));
  await f.flush();
  assert.equal(f.sends.length, 1);
  const strong = f.storage.listPublished()[0];
  assert.equal(f.storage.listPublished().length, 1);
  assert.equal(strong.variants.length, 2);
  assert.equal(strong.observations.length, 2);
  assert.deepEqual(f.sends[0].payload.cards[0].matches[0].links, ['https://t.me/source1/1', 'https://t.me/source2/1']);
  assert.deepEqual(f.pipeline.queries.getOffer('owner', strong.offer.logicalOfferId)?.appearanceLinks,
    ['https://t.me/source1/1', 'https://t.me/source2/1']);

  f.parser((message) => {
    const result = parsed(message, message.revision.editedAt ? '90' : '120');
    assert.equal(result.status, 'success');
    result.candidates[0].evidence.propertyId = { state: 'uncertain', reason: 'weak-property',
      locators: result.candidates[0].evidence.propertyId!.locators };
    return { status: 'result', result };
  });
  f.pipeline.acceptMessage(raw('3'));
  f.pipeline.acceptMessage(raw('4'));
  await f.flush();
  assert.equal(f.storage.listPublished().length, 3);
  assert.equal(f.sends.length, 2);
  assert.ok(f.deliveries().some(({ state }) => state === 'suppressed'));
  assert.ok(f.add('other'));
  f.pipeline.bindRecipient('other', '-20');
  await f.flush();
  assert.equal(f.sends.filter(({ chat }) => chat === '-20').length, 2);
  f.advance(1000);
  f.pipeline.acceptMessage(raw('4', iso(f.time())));
  await f.flush();
  assert.equal(f.sends.filter(({ chat }) => chat === '-10').length, 3);
  assert.equal(f.sends.filter(({ chat }) => chat === '-20').length, 3);
});

test('10 observed price history and 11 edited head retain alternate support and reject stale replay', async (t) => {
  const f = fixture(t);
  assert.ok(f.add('owner', profile('first', {
    timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' }, priceDrops: { minimumPercent: 20 },
  })));
  f.pipeline.bindRecipient('owner', '-10');
  const original = quote('1', '120');
  f.pipeline.acceptMessage(original);
  f.pipeline.acceptMessage(quote('2', '120'));
  await f.flush();
  const originalOffer = f.storage.listPublished()[0].offer;
  f.evaluator((input) => {
    const result = eligible(input);
    const quote = input.offer.terms.quote?.original;
    const previous = input.previous[0]?.source.candidate.terms.quote?.original;
    if (quote?.kind === 'exact' && quote.amount.amount === '90' && previous?.kind === 'exact') {
      assert.ok(input.observations.length);
      assert.equal(previous.amount.currency, quote.amount.currency);
      result.drop = { status: 'detected', percent: String(100 * (1 - Number(quote.amount.amount) / Number(previous.amount.amount))) };
    }
    return result;
  });
  f.parser((message) => ({ status: 'result', result: parsed(message, '90') }));
  f.advance(1000);
  const edit = quote('1', '90', iso(f.time()));
  f.pipeline.acceptMessage(edit);
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].payload.cards[0].priority, 'urgent');
  const history = f.pipeline.queries.priceHistory('owner', originalOffer.logicalOfferId).observations;
  assert.equal(history.length, 3);
  assert.deepEqual(history.map(({ source, observedAt }) => {
    const original = source.candidate.terms.quote?.original;
    return [original?.kind === 'exact' && original.amount.amount, observedAt];
  }), [['90', edit.observedAt], ['120.00', original.observedAt], ['120.00', original.observedAt]]);
  assert.equal(new Set(history.map(({ versionId }) => versionId)).size, 2);
  assert.equal(f.storage.getCurrentOffer(originalOffer.versionId)?.variants.length, 1);
  f.advance(1000);
  const incomparable = quote("1", "70", iso(f.time()), "USD", "adult");
  f.parser((message) => ({ status: "result", result: observedQuote(message, "70", "USD", "adult") }));
  f.pipeline.acceptMessage(incomparable);
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.pipeline.queries.priceHistory('owner', originalOffer.logicalOfferId).observations.length, 4);
  const incomparableInput = f.decisions.find(({ offer }) => offer.contributions[0].ref.revision.contentHash === incomparable.revision.contentHash);
  assert.ok(incomparableInput);
  assert.deepEqual(incomparableInput.previous, []);
  const incomparableQuote = incomparableInput.observations[0].source.candidate.terms.quote!;
  assert.equal(incomparableQuote.basis.kind, 'adult');
  assert.equal(incomparableQuote.original.kind === 'exact' && incomparableQuote.original.amount.currency, 'USD');
  const captured = incomparableInput.history?.committed(incomparableInput.observations[0]);
  const evidence = captured?.observation.source.candidate.quoteEvidence;
  for (const [field, expected] of [[evidence?.original, 'USD 70'], [evidence?.basis, 'per adult']] as const) {
    const locator = field?.locators[0];
    assert.ok(locator?.kind === 'text');
    assert.equal(captured?.revisions[0].text?.slice(locator.span.start, locator.span.end), expected);
  }
  const window = Date.parse('2026-10-01T18:00:00Z');
  f.sql((db) => assert.deepEqual(db.prepare('SELECT ready,digest_window,priority FROM delivery_matches WHERE version=?')
    .get(incomparableInput.offer.versionId), { ready: window, digest_window: window, priority: 'digest' }));
  f.advance(1000);
  f.parser((message) => ({ status: 'result', result: message.revision.post.peerId === '2'
    ? { ...parsed(message), candidates: [] } : parsed(message, '95') }));
  const removed = raw('2', iso(f.time()));
  f.pipeline.acceptMessage(removed);
  f.pipeline.acceptMessage(original);
  const stale = quote('1', '95', iso(Date.parse(edit.revision.editedAt!) + 1));
  f.pipeline.acceptMessage(stale);
  await f.flush();
  assert.equal(f.storage.getCurrentOffer(originalOffer.versionId), undefined);
  assert.equal(f.storage.getOffer(originalOffer.versionId)?.variants.length, 2);
  assert.equal(f.storage.getRevisionHead(original.revision.post)?.revision, sourceRevisionKey(incomparable.revision));
  assert.equal(f.storage.getRevisionHead(removed.revision.post)?.revision, sourceRevisionKey(removed.revision));
  assert.equal(f.storage.listPublished().length, 1);
  assert.equal(f.storage.listOfferHistory(originalOffer.logicalOfferId).length, 4);
  assert.equal(f.sends.length, 1);
});

test('13 rate-limited send stays queued across reopen and stale lease cannot settle', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  let failedAt = 0;
  f.sender(() => {
    failedAt = f.time();
    return { status: 'retry', reason: 'rate-limit', retryAfterMs: 500, acceptance: 'rejected' };
  });
  f.pipeline.acceptMessage(raw());
  await f.flush();
  const [failed] = f.deliveries();
  assert.equal(failed.state, 'pending');
  const retry = f.storage.getDeliveryOutcome('owner', failed.id)?.outcome;
  assert.deepEqual(retry, { status: 'retry', reason: 'rate-limit', acceptance: 'rejected', availableAt: iso(failedAt + 500) });
  assert.equal(failed.run_after, failedAt + 500);
  f.sql((db) => assert.deepEqual(db.prepare("SELECT deadline FROM rate_limits WHERE scope='global'").get(),
    { deadline: failed.run_after }));
  await f.reopen();
  assert.ok(f.add('other'));
  f.pipeline.bindRecipient('other', '-20');
  await f.flush();
  assert.equal(f.sends.length, 1);
  const [sameOffer] = f.pipeline.queries.listOffers('other', {}).offers;
  assert.ok(f.pipeline.queries.setPreference('other', sameOffer.offer.logicalOfferId, { dismissed: true }));
  f.advance(failed.run_after - f.time() - 1);
  await f.flush(1);
  assert.equal(f.sends.length, 1);
  const stale = f.storage.claimDeliveryBatch({ leaseMs, chatId: '-10' })[0];
  assert.equal(stale.itemId, failed.id);
  f.advance(leaseMs);
  let sentAt = 0;
  f.sender(() => { sentAt = f.time(); return receipt(sentAt); });
  await f.flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.storage.settleDelivery(stale, receipt(f.time(), '999')), false);
  const done = f.storage.getDeliveryOutcome('owner', failed.id);
  assert.equal(done?.state, 'receipt');
  assert.equal(done?.priorUnknownAcceptance, true);
  assert.deepEqual(done?.outcome, receipt(sentAt));
});

test('14 SQLite abort rolls back outbox and match after publication, then reopen delivers once', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  f.pipeline.acceptMessage(raw());
  await f.flush(2);
  assert.equal(f.storage.listPublished().length, 1);
  assert.equal(f.storage.health().jobs.find(({ kind }) => kind === 'evaluate')?.state, 'pending');
  f.sql((db) => db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON delivery_matches BEGIN SELECT raise(ABORT,'injected'); END"));
  await f.flush(1);
  assert.ok(f.labels.includes('store-error'));
  assert.equal(f.storage.listMatches('owner', 'history').length, 0);
  assert.equal(f.deliveries().length, 0);
  await f.reopen();
  f.sql((db) => db.exec('DROP TRIGGER fail_outbox'));
  f.advance(leaseMs);
  await f.flush();
  assert.equal(f.providerCalls, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.deliveries().length, 1);
  assert.equal(f.deliveries()[0].state, 'receipt');
  assert.equal(JSON.parse(f.deliveries()[0].outcome!).messageId, '42');
  assert.equal(f.storage.listMatches('owner').length, 1);
  assert.equal(f.storage.listMatches('owner', 'history').length, 1);
});

test('15 parse claimant exits without settlement, durable raw reclaims and fences its old token', async (t) => {
  const f = fixture(t);
  const message = raw();
  f.pipeline.acceptMessage(message);
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { openSQLiteTravelRuntime } = require('./src/services/sqliteTravelRuntime');
    const { store, pipeline } = openSQLiteTravelRuntime(process.argv[1], {
      clock: () => Number(process.argv[2]),
      parser: { version: '${parserVersion}', async parse() { process.exit(23); } },
      intelligence: { evaluate() { throw Error('unexpected evaluate'); } },
      delivery: { async send() { throw Error('unexpected send'); } },
    }, { leaseMs: ${leaseMs}, parseTimeoutMs: 100, deliveryTimeoutMs: 100 });
    const claim = store.claimWork;
    store.claimWork = (opts) => {
      const job = claim(opts);
      if (job) require('node:fs').writeSync(1, JSON.stringify(job));
      return job;
    };
    pipeline.start();
    void pipeline.tick();
  `, f.path, String(f.time())], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 23, child.stderr);
  const stale = JSON.parse(child.stdout);
  await f.reopen();
  await f.flush();
  assert.equal(f.providerCalls, 0);
  f.advance(leaseMs);
  await f.flush();
  const revision = sourceRevisionKey(message.revision);
  assert.deepEqual(f.storage.getMessage(revision), message);
  assert.deepEqual(f.storage.getParseResult(revision, parserVersion), parsed(message));
  assert.equal(f.storage.finishParse(stale, parsed(message, '999')), false);
  assert.equal(f.providerCalls, 1);
});

test('16 typed provider outage remains delayed while authorized structured ingest bypasses it', async (t) => {
  const f = fixture(t);
  f.parser(() => ({ status: 'retry', reason: 'provider', retryAfterMs: 500 }));
  f.pipeline.acceptMessage(raw());
  await f.flush();
  const health = f.pipeline.health();
  assert.deepEqual(health.queue.parserReasons, { provider: 1 });
  assert.ok(health.reasons.includes('parser-retrying'));
  assert.ok(!JSON.stringify(health).includes(raw().text!));
  const facts = { ...raw('2'), structuredFacts: { provider: 'fixture' } };
  const structured: ReadyParse = { ...parsed(facts, '80'), parserVersion: 'structured:fixture' };
  f.pipeline.acceptStructured(facts, structured);
  await f.flush();
  assert.equal(f.storage.listPublished().length, 1);
  assert.equal(f.providerCalls, 1);
  await f.reopen();
  await f.flush(1);
  assert.equal(f.providerCalls, 1);
  assert.deepEqual(f.pipeline.health().queue.parserReasons, { provider: 1 });
  f.advance(500);
  f.parser((message) => ({ status: 'result', result: parsed(message) }));
  await f.flush();
  assert.equal(f.providerCalls, 2);
  assert.equal(f.pipeline.health().queue.parseRetrying, 0);
});

test('17 denied budget parks raw without provider work or a retry loop, explicit resume recovers', async (t) => {
  const f = fixture(t);
  let allowed = false;
  let paidCalls = 0;
  f.parser((message) => {
    if (!allowed) return { status: 'budget-rejected' };
    paidCalls++;
    return { status: 'result', result: parsed(message) };
  });
  const message = raw();
  f.pipeline.acceptMessage(message);
  await f.flush();
  assert.equal(f.pipeline.health().queue.budgetParked, 1);
  await f.reopen();
  f.advance(60_000);
  await f.flush();
  assert.deepEqual(f.storage.getMessage(sourceRevisionKey(message.revision)), message);
  assert.equal(f.providerCalls, 1);
  assert.equal(paidCalls, 0);
  for (let cycle = 0; cycle < 6; cycle++) {
    assert.equal(f.pipeline.resumeBudget(), 1);
    await f.flush(1);
    assert.equal(f.pipeline.health().queue.budgetParked, 1);
  }
  assert.equal(paidCalls, 0);
  allowed = true;
  assert.equal(f.pipeline.resumeBudget(), 1);
  await f.flush();
  assert.equal(paidCalls, 1);
  assert.equal(f.storage.listPublished().length, 1);
});

test('19 profile CAS fences a prior evaluator, refreshes saved offers and supports owner queries', async (t) => {
  const f = fixture(t);
  f.pipeline.acceptMessage(raw());
  await f.flush();
  assert.ok(f.add());
  await f.flush();
  assert.equal(f.pipeline.health().queue.deliveryUnbound, 1);
  const page = f.pipeline.queries.listOffers('owner', { order: 'recent' });
  const [offer] = page.offers;
  assert.ok(offer);
  assert.deepEqual(f.pipeline.queries.listOffers('owner', { order: 'best' }).offers, [offer]);
  assert.equal(f.pipeline.queries.getOffer('other', offer.offer.logicalOfferId), undefined);
  assert.deepEqual(f.pipeline.queries.priceHistory('other', offer.offer.logicalOfferId).observations, []);
  assert.equal(f.pipeline.queries.priceHistory('owner', offer.offer.logicalOfferId).observations.length, 1);
  assert.ok(f.pipeline.queries.setPreference('owner', offer.offer.logicalOfferId, { favorite: true, dismissed: true }));
  assert.deepEqual(f.pipeline.queries.listOffers('owner', { favoritesOnly: true }).offers, []);
  assert.ok(f.pipeline.queries.setPreference('owner', offer.offer.logicalOfferId, { dismissed: false }));
  assert.deepEqual(f.pipeline.queries.listOffers('owner', { favoritesOnly: true }).offers, [offer]);
  const updated = profile('first', { timeZone: 'Europe/Moscow', mode: { kind: 'instant' } });
  assert.ok(f.add('owner', updated, 1));
  const stale = f.store.claimWork({ kind: 'evaluate', now, leaseMs });
  assert.ok(stale?.kind === 'evaluate');
  assert.ok(!f.add('owner', updated, 1));
  assert.ok(f.add('owner', updated, 2));
  assert.equal(f.store.settleWork(stale, { status: 'evaluated', evaluation: eligible(stale.input),
    intent: { priority: 'instant', availableAt: now } }, now), false);
  assert.equal(f.pipeline.queries.getOffer('owner', offer.offer.logicalOfferId), undefined);
  await f.reopen();
  f.pipeline.bindRecipient('owner', '-10');
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.providerCalls, 1);
  assert.deepEqual(f.decisions.map(({ profileRevision }) => profileRevision), [1, 3]);
  assert.equal(f.storage.listMatches('owner', 'history').length, 2);
  assert.equal(f.storage.listMatches('owner').length, 1);
  assert.deepEqual(f.pipeline.queries.getOffer('owner', offer.offer.logicalOfferId, 'first'), offer);
  assert.equal(f.pipeline.queries.getOffer('owner', offer.offer.logicalOfferId, 'missing'), undefined);
});

test('unbound urgent coalescing honors a later digest profile’s quiet hours and batches digest cards after reopen', async (t) => {
  const f = fixture(t);
  assert.ok(f.add('owner', profile('instant', {
    timeZone: 'UTC', mode: { kind: 'instant' }, priceDrops: { minimumPercent: 20 },
  })));
  assert.ok(f.add('owner', profile('quiet', {
    timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' },
    quietHours: { start: '11:00', end: '13:00' },
  })));
  f.evaluator((input) => ({ ...eligible(input), drop: { status: 'detected', percent: '30' } }));
  f.pipeline.acceptMessage(raw());
  await f.flush();
  assert.equal(f.pipeline.health().queue.deliveryUnbound, 1);
  assert.equal(f.sends.length, 0);
  await f.reopen();
  f.pipeline.bindRecipient('owner', '-10');
  await f.flush();
  assert.equal(f.pipeline.health().queue.deliveryUnbound, 0);
  assert.equal(f.sends.length, 0);
  const opening = Date.parse('2026-10-01T13:00:00Z');
  f.sql((db) => assert.deepEqual(db.prepare('SELECT until FROM delivery_quiet').get(), { until: opening }));
  f.advance(opening - f.time());
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].payload.cards[0].priority, 'urgent');
  assert.ok(f.pipeline.changeProfile('owner', { kind: 'remove', profileId: 'instant', expectedRevision: 1 }));
  f.parser((message) => {
    const result = parsed(message, message.revision.post.peerId === '2' ? '80' : '90');
    assert.equal(result.status, 'success');
    result.candidates[0].terms.propertyId = `distinct-${message.revision.post.peerId}`;
    return { status: 'result', result };
  });
  f.pipeline.acceptMessage(raw('2'));
  f.pipeline.acceptMessage(raw('3'));
  await f.flush();
  const first = f.pipeline.queries.listOffers('owner', { order: 'best', limit: 1 });
  assert.ok(first.nextCursor);
  const second = f.pipeline.queries.listOffers('owner', { order: 'best', limit: 1, cursor: first.nextCursor });
  assert.notEqual(first.offers[0].offer.versionId, second.offers[0].offer.versionId);
  assert.throws(() => f.pipeline.queries.listOffers('other', { order: 'best', cursor: first.nextCursor }), /invalid_value/);
  await f.reopen();
  const window = Date.parse('2026-10-01T18:00:00Z');
  f.advance(window - f.time() - 1);
  await f.flush(1);
  assert.equal(f.sends.length, 1);
  await f.flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].payload.kind, 'digest');
  assert.equal(f.sends[1].payload.cards.length, 2);
  assert.equal(f.deliveries().filter(({ state }) => state === 'receipt').length, 3);
});

test('structured authority wins both arrival orders and older provider projections stay historical after upgrade', async (t) => {
  const f = fixture(t);
  const first = { ...raw('1'), structuredFacts: { amount: 80 } };
  const second = { ...raw('2'), structuredFacts: { amount: 80 } };
  const leased = { ...raw('3'), structuredFacts: { amount: 80 } };
  const pending = { ...raw('4'), structuredFacts: { amount: 80 } };
  const upgraded = raw('5');
  const auth = (message: RawSourceMessage) => ({ ...parsed(message, '80'), parserVersion: 'structured:fixture' });
  const activePrice = (message: RawSourceMessage) => f.storage.listPublished(250).flatMap(({ variants }) =>
    variants.filter(({ contributions }) => contributions[0].ref.revision.post.peerId === message.revision.post.peerId)
      .map(({ terms }) => terms.quote?.original.kind === 'exact' && terms.quote.original.amount.amount));
  f.pipeline.acceptStructured(first, auth(first));
  assert.throws(() => f.pipeline.acceptStructured(first, { ...auth(first), candidates: parsed(first, '70').candidates }), /immutable/);
  f.pipeline.acceptMessage(first);
  f.pipeline.acceptMessage(second);
  await f.flush();
  assert.equal(f.providerCalls, 1);
  assert.deepEqual(activePrice(second), ['120.00']);
  f.pipeline.acceptStructured(second, auth(second));
  f.pipeline.acceptMessage(leased);
  const lease = f.store.claimWork({ kind: 'parse', parserVersion, now: f.time(), leaseMs });
  assert.ok(lease?.kind === 'parse');
  f.pipeline.acceptStructured(leased, auth(leased));
  assert.equal(f.store.settleWork(lease, { status: 'parsed', result: parsed(leased) }, f.time()), true);
  f.pipeline.acceptMessage(pending);
  f.pipeline.acceptStructured(pending, auth(pending));
  f.pipeline.acceptMessage(upgraded);
  await f.flush(1);
  assert.equal(f.providerCalls, 2);
  const oldPending = raw('6');
  f.pipeline.acceptMessage(oldPending);
  await f.reopen('fixture-2');
  f.pipeline.acceptMessage(first);
  f.pipeline.acceptMessage(second);
  await f.flush();
  for (const message of [first, second, leased, pending]) assert.deepEqual(activePrice(message), ['80']);
  assert.deepEqual(activePrice(upgraded), []);
  assert.ok(f.storage.getParseResult(sourceRevisionKey(upgraded.revision), parserVersion));
  assert.equal(f.storage.getParseResult(sourceRevisionKey(pending.revision), parserVersion), undefined);
  assert.equal(f.storage.getParseResult(sourceRevisionKey(oldPending.revision), parserVersion), undefined);
  assert.ok(f.storage.getMessage(sourceRevisionKey(oldPending.revision)));
  f.parser((message) => ({ status: 'result', result: parsed(message, '70') }));
  f.pipeline.acceptMessage(upgraded);
  await f.flush();
  assert.deepEqual(activePrice(upgraded), ['70']);
  assert.equal(f.providerCalls, 4);
  assert.ok(f.storage.getParseResult(sourceRevisionKey(oldPending.revision), "fixture-2"));
  assert.ok(f.storage.getParseResult(sourceRevisionKey(upgraded.revision), "fixture-2"));
});

test('as-of candidates precede the SQLite cap and fenced facts distinguish retired observations', async (t) => {
  const f = fixture(t);
  function structured(index: number, amount: string, observed: number) {
    const message = { ...quote('1', amount, index ? iso(now + index * 1000) : undefined),
      observedAt: iso(observed), structuredFacts: { amount } };
    f.pipeline.acceptStructured(message, { ...parsed(message, amount), parserVersion: 'structured:fixture' });
  }
  structured(0, '999', now);
  for (let index = 1; index <= 250; index++) structured(index, String(1000 + index), now + 1_000_000 + index);
  structured(251, '190', now + 500_000);
  await f.flush(253);
  assert.ok(f.add('owner', profile('first', { timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' },
    priceDrops: { minimumPercent: 10 } })));
  f.pipeline.bindRecipient('owner', '-10');
  await f.flush();
  const input = f.decisions.at(-1)!;
  assert.equal(input.previous.length, 1);
  assert.equal(input.previous[0].observedAt, iso(now));
  assert.equal(input.history?.truncated, false);
  const prior = input.history?.committed(input.previous[0]);
  assert.equal(prior?.active, false);
  assert.equal(prior?.parse.parserVersion, 'structured:fixture');
  assert.equal(prior?.revisions[0].structuredFacts?.amount, '999');
  assert.equal(input.history?.committed(input.observations[0])?.active, true);
  assert.equal(input.history?.committed({ ...input.previous[0], observedAt: iso(now + 1) }), undefined);
  f.sql((db) => assert.deepEqual(db.prepare('SELECT count(*) AS count FROM observations').get(), { count: 252 }));
  f.evaluator((input) => ({ ...eligible(input), drop: { status: 'detected', percent: '90' } }));
  structured(252, '180', now + 2_000_000);
  await f.flush();
  const clipped = f.decisions.at(-1)!;
  assert.equal(clipped.previous.length, 250);
  assert.equal(clipped.history?.truncated, true);
  assert.ok(clipped.history?.comparisonLimitations?.includes('truncated-history'));
  assert.ok(clipped.previous.every(({ source }) => {
    const original = source.candidate.terms.quote?.original;
    return original?.kind === 'exact' && Number(original.amount.amount) > 200;
  }));
  assert.equal(f.sends.length, 0);
  f.sql((db) => assert.deepEqual(db.prepare('SELECT priority FROM delivery_matches WHERE version=?')
    .get(clipped.offer.versionId), { priority: 'digest' }));
});

test('retired sibling captures keep history and cannot become current evaluation inputs', async (t) => {
  const f = fixture(t);
  const first = { ...raw('1'), postedAt: iso(now - 2000), observedAt: iso(now - 1000) };
  f.pipeline.acceptMessage(first);
  f.pipeline.acceptMessage(raw('2'));
  await f.flush();
  const original = f.storage.listPublished()[0].offer;
  assert.ok(f.add());
  await f.flush();
  const initial = f.decisions.at(-1)!;
  assert.deepEqual(initial.previous.map(({ source }) => source.ref.revision.post.peerId), ['1']);
  f.parser((message) => ({ status: 'result', result: parsed(message, '90') }));
  f.advance(1000);
  f.pipeline.acceptMessage({ ...raw('1', iso(f.time())), postedAt: first.postedAt });
  await f.flush();
  const remaining = f.decisions.filter(({ offer }) => offer.versionId === original.versionId).at(-1)!;
  assert.deepEqual(remaining.observations.map(({ source }) => source.ref.revision.post.peerId), ['2']);
  assert.equal(remaining.history?.committed(remaining.previous[0])?.active, false);
  assert.equal(f.pipeline.queries.priceHistory('owner', original.logicalOfferId).observations.length, 3);
});

test('same-price parser upgrade and structured takeover preserve one observation with active facts', async (t) => {
  const f = fixture(t);
  const rawQuote = { ...quote('1', '120'), structuredFacts: { amount: 120 } };
  f.parser((message) => ({ status: 'result', result: observedQuote(message, '120', 'EUR', 'room') }));
  assert.ok(f.add());
  f.pipeline.acceptMessage(rawQuote);
  f.pipeline.acceptMessage(quote('2', '120'));
  await f.flush();
  const first = f.decisions.at(-1)!;
  const capture = first.observations.find(({ source }) => source.ref.revision.post.peerId === '1')!;
  assert.ok(capture);
  function verify(parser: string) {
    const input = f.decisions.at(-1)!;
    const observation = input.observations.find(({ id }) => id === capture.id)!;
    assert.equal(observation.source.ref.parserVersion, parser);
    assert.equal(input.offer.versionId, first.offer.versionId);
    const facts = input.history?.committed(observation);
    assert.equal(facts?.parse.parserVersion, parser);
    assert.equal(facts?.active, true);
    assert.deepEqual(facts?.revisions, [rawQuote]);
    assert.deepEqual(input.observations.filter(({ source }) => source.ref.revision.post.peerId === '2')
      .map(({ source }) => source.ref.parserVersion), ['fixture-1']);
    assert.deepEqual(f.pipeline.queries.priceHistory('owner', input.offer.logicalOfferId).observations
      .map(({ id }) => id).sort(), first.observations.map(({ id }) => id).sort());
  }
  await f.reopen('fixture-2');
  f.sql((db) => db.exec(`CREATE TRIGGER reject_association BEFORE INSERT ON observation_associations
    WHEN json_extract(NEW.source,'$.ref.parserVersion')='fixture-2'
    BEGIN SELECT raise(ABORT,'association fault'); END`));
  f.pipeline.acceptMessage(rawQuote);
  await f.flush(2);
  assert.ok(f.labels.includes('store-error'));
  assert.equal(f.storage.getCurrentOffer(first.offer.versionId)?.variants.find(({ contributions }) =>
    contributions[0].ref.revision.post.peerId === '1')?.contributions[0].ref.parserVersion, 'fixture-1');
  f.sql((db) => db.exec('DROP TRIGGER reject_association'));
  f.advance(leaseMs);
  await f.flush();
  verify('fixture-2');
  f.pipeline.acceptStructured(rawQuote, { ...observedQuote(rawQuote, '120', 'EUR', 'room'), parserVersion: 'structured:equal' });
  await f.flush();
  verify('structured:equal');
  const associations = () => f.sql((db) => db.prepare(`SELECT json_extract(source,'$.ref.parserVersion') AS parser
    FROM observation_associations WHERE observation=? ORDER BY parser`).all(capture.id));
  const expected = ['fixture-1', 'fixture-2', 'structured:equal'].map((parser) => ({ parser }));
  assert.deepEqual(associations(), expected);
  await f.reopen();
  assert.deepEqual(associations(), expected);
  assert.ok(f.add('owner', profile('first'), 1));
  await f.flush();
  verify('structured:equal');
});

test('stale history and live intake use active parser while the old claimant can only commit historical evidence', async (t) => {
  const f = fixture(t);
  const leased = raw('9');
  const unprocessed = [raw('1'), raw('2'), raw('3')];
  f.pipeline.acceptMessage(leased);
  const claim = f.store.claimWork({ kind: 'parse', parserVersion, now: f.time(), leaseMs });
  assert.ok(claim?.kind === 'parse');
  f.pipeline.acceptMessage(unprocessed[0]);
  const streamId = 'fixture-history';
  const history = await f.sourceSink.beginHistory(streamId, true);
  assert.ok(history);
  const newer = f.other('fixture-2');
  assert.equal(await f.sourceSink.commitHistory({ streamId, expectedCursor: history.cursor,
    fenceToken: history.fenceToken, page: { messages: [unprocessed[1]], complete: true, nextCursor: 'page-1' } }), true);
  await f.sourceSink.admit(unprocessed[2]);
  assert.equal(f.store.settleWork(claim, { status: 'parsed', result: parsed(leased, '130') }, f.time()), true);
  assert.equal(f.store.settleWork(claim, { status: 'parsed', result: parsed(leased, '150') }, f.time()), false);
  for (let tick = 0; tick < 8; tick++) await newer.pipeline.tick();
  assert.equal(f.providerCalls, 3);
  for (const message of unprocessed) assert.ok(newer.storage.getParseResult(sourceRevisionKey(message.revision), 'fixture-2'));
  f.sql((db) => assert.deepEqual(db.prepare('SELECT cursor,complete FROM history WHERE stream=?').get(streamId),
    { cursor: 'page-1', complete: 1 }));
  assert.ok(newer.storage.getParseResult(sourceRevisionKey(leased.revision), parserVersion));
  assert.ok(newer.storage.listPublished().every(({ variants }) =>
    variants.every(({ contributions }) => contributions[0].ref.parserVersion === 'fixture-2')));
  f.advance(leaseMs);
  for (let tick = 0; tick < 4; tick++) await newer.pipeline.tick();
  assert.ok(newer.storage.getParseResult(sourceRevisionKey(leased.revision), 'fixture-2'));
});

test('incompatible simultaneous observations reach fenced history and block an urgent verdict', async (t) => {
  const f = fixture(t);
  const commit = (peer: string, amount: string, currency: 'EUR' | 'USD', edit?: string) => {
    const message = { ...quote(peer, amount, edit, currency), structuredFacts: { amount } };
    f.pipeline.acceptStructured(message, { ...observedQuote(message, amount, currency, 'room'), parserVersion: 'structured:fixture' });
  };
  commit('1', '120', 'EUR');
  commit('2', '99', 'USD');
  await f.flush();
  f.advance(1000);
  commit('1', '80', 'EUR', iso(f.time()));
  await f.flush();
  assert.ok(f.add('owner', profile('first', { timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' },
    priceDrops: { minimumPercent: 10 } })));
  f.pipeline.bindRecipient('owner', '-10');
  const edited = (input: EvaluationInput) => input.offer.terms.quote?.original.kind === 'exact'
    && input.offer.terms.quote.original.amount.amount === '80';
  f.evaluator((input) => ({ ...eligible(input), drop: edited(input) ? { status: 'detected', percent: '33.33' }
    : { status: 'incomparable' } }));
  await f.flush();
  const input = f.decisions.find(edited)!;
  assert.equal(input.previous.length, 1);
  assert.equal(input.history?.truncated, false);
  const simultaneous = input.history?.context?.filter(({ observedAt }) => observedAt === iso(now)) ?? [];
  assert.equal(simultaneous.length, 2);
  assert.deepEqual(simultaneous.map((entry) => input.history?.committed(entry)?.revisions[0].text?.split(' per ')[0]).sort(),
    ['EUR 120', 'USD 99']);
  assert.ok(input.history?.comparisonLimitations?.includes('conflicting-captures'));
  assert.equal(f.sends.length, 0);
  f.sql((db) => assert.deepEqual(db.prepare('SELECT priority FROM delivery_matches WHERE version=?')
    .get(input.offer.versionId), { priority: 'digest' }));
});

test('three parser activations preserve quota, lease and parked floors from the live predecessor', async (t) => {
  const f = fixture(t);
  const message = raw('1');
  f.pipeline.acceptMessage(message);
  await f.reopen('fixture-2');
  f.parser(() => ({ status: 'retry', reason: 'quota', retryAfterMs: 5000 }));
  await f.flush(1);
  assert.equal(f.providerCalls, 1);

  const budget = raw('2');
  f.pipeline.acceptMessage(budget);
  f.parser(() => ({ status: 'budget-rejected' }));
  await f.flush(1);
  const leased = raw('3');
  f.pipeline.acceptMessage(leased);
  const live = f.store.claimWork({ kind: 'parse', parserVersion: 'fixture-2', now: f.time(), leaseMs })!;
  assert.ok(live.kind === 'parse');
  await f.reopen('fixture-3');
  const active = f.sql((db) => db.prepare(`SELECT state,reason,run_after FROM jobs
    WHERE kind='parse' AND json_extract(payload,'$.parserVersion')='fixture-3' ORDER BY run_after`).all());
  assert.deepEqual(active, [
    { state: 'parked', reason: 'budget', run_after: now + 2 },
    { state: 'pending', reason: null, run_after: live.expiresAt },
    { state: 'pending', reason: 'quota', run_after: now + 5000 },
  ]);
  f.parser((rawMessage) => ({ status: 'result', result: parsed(rawMessage) }));
  await f.flush(1);
  assert.equal(f.providerCalls, 2);
  f.advance(live.expiresAt - f.time());
  await f.flush(1);
  assert.ok(f.storage.getParseResult(sourceRevisionKey(leased.revision), 'fixture-3'));
  f.advance(now + 4999 - f.time());
  await f.flush(1);
  assert.equal(f.providerCalls, 3);
  assert.equal(f.storage.getParseResult(sourceRevisionKey(message.revision), 'fixture-3'), undefined);
  await f.flush(1);
  assert.equal(f.providerCalls, 4);
  assert.ok(f.storage.getParseResult(sourceRevisionKey(message.revision), 'fixture-3'));
  assert.equal(f.storage.getParseResult(sourceRevisionKey(budget.revision), 'fixture-3'), undefined);
});

for (const gate of ['quota', 'budget'] as const) {
  test(`parser rollback replaces an expired target lease and inherits ${gate}`, async (t) => {
    const f = fixture(t);
    const message = raw('1');
    const parserRow = (version: string) => f.sql((db) => db.prepare(`
      SELECT state,reason,run_after,attempts,charged,token,expires FROM jobs
      WHERE kind='parse' AND json_extract(payload,'$.parserVersion')=?`).get(version));
    f.pipeline.acceptMessage(message);
    const expired = f.store.claimWork({ kind: 'parse', parserVersion, now: f.time(), leaseMs })!;
    await f.reopen('fixture-2');
    await f.flush(1);
    assert.equal(f.providerCalls, 0);
    f.advance(expired.expiresAt - f.time());
    const quotaFloor = f.time() + 5000;
    f.parser(() => gate === 'quota' ? { status: 'retry', reason: 'quota', retryAfterMs: 5000 } : { status: 'budget-rejected' });
    await f.flush(1);
    assert.equal(f.providerCalls, 1);
    await f.reopen('fixture-3');
    const inherited = { state: gate === 'quota' ? 'pending' : 'parked', reason: gate,
      run_after: gate === 'quota' ? quotaFloor : f.time() };
    assert.deepEqual(parserRow('fixture-3'), { ...inherited, attempts: 0, charged: 0, token: null, expires: null });
    await f.reopen(parserVersion);
    assert.deepEqual(parserRow(parserVersion), { ...inherited, attempts: 1, charged: 1, token: null, expires: null });
    assert.equal(f.store.settleWork(expired, { status: 'parsed', result: parsed(message) }, f.time()), false);
    f.parser((rawMessage) => ({ status: 'result', result: parsed(rawMessage) }));
    if (gate === 'quota') {
      f.advance(quotaFloor - f.time() - 1);
      await f.flush(1);
      assert.equal(f.providerCalls, 1);
    } else {
      f.advance(5000);
      await f.flush(1);
      assert.equal(f.providerCalls, 1);
      assert.equal(f.pipeline.resumeBudget(), 1);
    }
    await f.flush(1);
    assert.equal(f.providerCalls, 2);
    assert.ok(f.storage.getParseResult(sourceRevisionKey(message.revision), parserVersion));
  });
}

test('parser rollback preserves a live target lease and its settlement fence', async (t) => {
  const f = fixture(t);
  const message = raw('1');
  f.pipeline.acceptMessage(message);
  const live = f.store.claimWork({ kind: 'parse', parserVersion, now, leaseMs })!;
  await f.reopen('fixture-2');
  await f.reopen(parserVersion);
  await f.flush(1);
  assert.equal(f.providerCalls, 0);
  assert.equal(f.store.settleWork(live, { status: 'parsed', result: parsed(message) }, f.time()), true);
  assert.ok(f.storage.getParseResult(sourceRevisionKey(message.revision), parserVersion));
});

test('quiet policy removal releases a due instant after reopen and a later urgent wins an existing digest', async (t) => {
  const f = fixture(t);
  assert.ok(f.add('owner', profile('digest', { timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' },
    quietHours: { start: '11:00', end: '13:00' } })));
  f.pipeline.bindRecipient('owner', '-10');
  f.pipeline.acceptMessage(raw());
  await f.flush();
  f.evaluator((input) => ({ ...eligible(input), drop: { status: 'detected', percent: '30' } }));
  assert.ok(f.add('owner', profile('urgent', { timeZone: 'UTC', mode: { kind: 'instant' }, priceDrops: { minimumPercent: 20 } })));
  await f.flush();
  assert.equal(f.sends.length, 0);
  f.sql((db) => assert.deepEqual(db.prepare('SELECT until FROM delivery_quiet').get(), { until: now + 3_600_000 }));
  assert.ok(f.pipeline.changeProfile('owner', { kind: 'remove', profileId: 'digest', expectedRevision: 1 }));
  await f.reopen();
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].payload.cards[0].priority, 'urgent');
  assert.ok(f.time() < now + 3_600_000);
});

test('off and failed evaluations cannot hold a due recipient, and legacy originals preserve literal parity', async (t) => {
  let original: ParsedTour | undefined = {
    destination: ' Côte d’Azur ', departureCities: ['New York '], price: 100, nights: 4,
    dateStart: '2026-11-01', dateEnd: '2026-11-05', confidence: 1,
  };
  const f = fixture(t, () => original);
  const filters = { departureCities: ['NEW YORK ', 'NEW YORK '], arrivalCities: [' Azur '],
    maxPrice: 100, minNights: 4, maxNights: 4, dateFrom: '2026-11-01', dateTo: '2026-11-05' };
  assert.ok(f.storage.seedLegacyProfile('legacy-owner', filters));
  assert.ok(f.storage.seedLegacyProfile('disabled-owner', { departureCities: [], arrivalCities: [] }));
  assert.ok(f.add('owner', profile('off', { timeZone: 'UTC', mode: { kind: 'off' } })));
  assert.ok(f.add('owner', profile('failing')));
  assert.ok(f.add('owner', profile('due')));
  f.pipeline.bindRecipient('legacy-owner', '-20');
  f.pipeline.bindRecipient('disabled-owner', '-10');
  f.pipeline.bindRecipient('owner', '-10');
  const parity: boolean[] = [];
  f.evaluator((input) => {
    if (input.profileId === 'off' || input.profileId === 'failing' || input.ownerId === 'disabled-owner') {
      throw new Error('private reason fixture');
    }
    if (input.profile.kind === 'legacy') {
      assert.deepEqual(input.profile.filters, filters);
      if (input.legacySource?.status === 'original') parity.push(matchesFilters(input.legacySource.tour, input.profile.filters));
      else assert.equal(input.legacySource?.status, 'needs-evidence');
    }
    return eligible(input);
  });
  f.pipeline.acceptMessage(raw());
  await f.flush(25);
  assert.deepEqual(parity, [true]);
  assert.equal(f.sends.filter(({ chat }) => chat === '-10').length, 1);
  assert.ok(f.pipeline.health().reasons.includes('evaluation-error'));
  assert.ok(!JSON.stringify(f.pipeline.health()).includes('private reason fixture'));
  original = { ...original, price: undefined, nights: undefined };
  await f.reopen();
  f.pipeline.acceptMessage(raw('2', iso(f.time())));
  await f.flush();
  original = undefined;
  f.pipeline.acceptMessage(raw('3', iso(f.time())));
  await f.flush();
  assert.deepEqual(parity, [true, false]);
  assert.ok(f.decisions.some(({ ownerId, legacySource }) => ownerId === 'legacy-owner' && legacySource?.status === 'needs-evidence'));
});

test('runtime validates SQLite caps and deadlines before opening the database', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'must-not-open.sqlite');
  const deps = { parser: { version: parserVersion, async parse() { return { status: 'budget-rejected' as const }; } },
    intelligence: { evaluate: eligible }, delivery: { async send() { return receipt(now); } } };
  for (const options of [{ maxDigestCards: 251 }, { maxAttempts: 101 }, { leaseMs: 100 },
    { leaseMs: 86_400_001 }, { recipientIntervalMs: 86_400_001 }, { globalIntervalMs: 86_400_001 }]) {
    assert.throws(() => openSQLiteTravelRuntime(path, deps, options), /lease|options/);
    assert.equal(existsSync(path), false);
  }
  assert.throws(() => openSQLiteTravelRuntime(path, deps, { maxAttempts: 5 }, { maxAttempts: 1 }), /options/);
  assert.equal(existsSync(path), false);
});

test('shared attempt cap exhausts retry separately from quarantine and projection disposition', async (t) => {
  const f = fixture(t, undefined, 2);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  f.parser((message) => {
    if (message.revision.post.peerId === '1') return { status: 'retry', reason: 'provider' };
    if (message.revision.post.peerId === '2') return { status: 'invalid-output' };
    const result = parsed(message);
    if (message.revision.post.peerId === '3') {
      delete result.candidates[0].terms.checkInDate;
      delete result.candidates[0].evidence.checkInDate;
    }
    return { status: 'result', result };
  });
  f.sender(() => ({ status: 'retry', reason: 'server', acceptance: 'rejected' }));
  for (const id of ['1', '2', '3', '4']) f.pipeline.acceptMessage(raw(id));
  await f.flush(30);
  await f.reopen();
  await f.flush(30);
  const health = f.pipeline.health();
  assert.equal(health.queue.parseExhausted, 1);
  assert.equal(health.queue.quarantined, 1);
  assert.equal(health.queue.projectionPartial, 1);
  assert.equal(health.queue.deliveryDead, 1);
  assert.equal(health.queue.terminalParseReasons?.provider, 1);
  assert.equal(health.queue.terminalParseReasons?.['invalid-output'], 1);
  assert.equal(f.sends.length, 2);
  assert.equal(f.providerCalls, 5);
});

test('fresh overlapping evaluation defers a due card for at most 250 ms', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  f.pipeline.acceptMessage(raw());
  await f.flush(3);
  assert.equal(f.deliveries()[0].state, 'pending');
  assert.ok(f.add('owner', profile('held')));
  const held = f.store.claimWork({ kind: 'evaluate', now: f.time(), leaseMs: 1000 });
  assert.ok(held?.kind === 'evaluate');
  await f.flush(1);
  assert.equal(f.sends.length, 0);
  f.advance(249);
  await f.flush(1);
  assert.equal(f.sends.length, 1);
  assert.ok(held.expiresAt > f.time());
});

test('recipient 429 is atomic with batch settlement and cannot be imposed by a stale token', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.pipeline.bindRecipient('owner', '-10');
  f.pipeline.acceptMessage(raw());
  await f.flush(3);
  const options = { now: f.time(), leaseMs, maxCards: 4, globalIntervalMs: 1,
    recipientIntervalMs: 1, quietUntil: () => undefined };
  const batch = f.store.claimDelivery(options)!;
  const until = f.time() + 300;
  const retry = { status: 'retry' as const, reason: 'rate-limit', acceptance: 'rejected' as const, availableAt: iso(until) };
  f.sql((db) => db.exec(`CREATE TRIGGER fail_quota BEFORE INSERT ON rate_limits
    WHEN NEW.scope='recipient:-10' BEGIN SELECT raise(ABORT,'quota fault'); END`));
  assert.throws(() => f.store.settleDelivery(batch, retry, f.time(), { scope: 'recipient', until }), /quota fault/);
  assert.deepEqual(f.deliveries().map(({ state, outcome }) => [state, outcome]), [['leased', null]]);
  f.sql((db) => db.exec('DROP TRIGGER fail_quota'));
  assert.ok(f.store.settleDelivery(batch, retry, f.time(), { scope: 'recipient', until }));
  await f.reopen();
  assert.equal(f.store.settleDelivery(batch, retry, f.time(), { scope: 'recipient', until: until + 1000 }), false);
  f.sql((db) => assert.deepEqual(db.prepare("SELECT deadline FROM rate_limits WHERE scope='recipient:-10'").get(), { deadline: until }));
  assert.equal(f.deliveries()[0].state, 'pending');
});

test('version and profile history exclude an ineligible edit and current queries sort unequal ranks', async (t) => {
  const f = fixture(t);
  assert.ok(f.add());
  f.evaluator((input) => {
    const result = eligible(input);
    const { post, editedAt } = input.offer.contributions[0].ref.revision;
    result.rank = Number(post.peerId);
    if (editedAt) result.match = { ...result.match, status: 'ineligible',
      reasons: [{ constraint: 'destination', priority: 'hard', outcome: 'unmet', explanation: 'fixture' }] };
    return result;
  });
  f.parser((message) => {
    const { post, editedAt } = message.revision;
    const result = parsed(message, post.peerId === '1' ? editedAt ? '90' : '120' : '99');
    result.candidates[0].terms.propertyId = `property-${post.peerId}`;
    return { status: 'result', result };
  });
  f.pipeline.acceptMessage(raw());
  f.pipeline.acceptMessage(raw('2'));
  await f.flush();
  const best = f.pipeline.queries.listOffers('owner', { order: 'best', profileId: 'first' });
  assert.deepEqual(best.offers.map(({ offer }) => offer.contributions[0].ref.revision.post.peerId), ['2', '1']);
  const logical = best.offers[1].offer.logicalOfferId;
  assert.deepEqual(f.pipeline.queries.getOffer('owner', logical, 'first'), best.offers[1]);
  f.advance(50);
  f.pipeline.acceptMessage(raw('1', iso(f.time())));
  await f.flush();
  assert.equal(f.pipeline.queries.getOffer('owner', logical, 'first'), undefined);
  assert.equal(f.pipeline.queries.setPreference('owner', logical, { favorite: true }, 'first'), false);
  assert.equal(f.pipeline.queries.setPreference('stranger', logical, { favorite: true }), false);
  const history = f.pipeline.queries.priceHistory('owner', logical, { limit: 1, profileId: 'first' });
  assert.equal(history.observations.length, 1);
  assert.equal(history.observations[0].observedAt, iso(now));
  assert.equal(history.nextCursor, undefined);
  for (const owner of ['stranger', 'owner']) {
    assert.deepEqual(f.pipeline.queries.priceHistory(owner, logical, { profileId: 'missing' }).observations, []);
  }
});
