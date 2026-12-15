import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { TourDatabase } from '../db';
import { type OfferCandidate, type ParseResult, type RawSourceMessage, type SearchProfile,
  candidateOfferKey, sourceRevisionKey, strongCrossSourceKey } from '../domain';
import { installStorageTables } from './schema';
import { key } from './identity';
import { TravelStore, type JobClaim, type Publication, materialOfferKey } from './index';
import { sqliteTravelStore } from '../services/sqliteTravelRuntime';

const time = '2026-01-01T00:00:00.000Z';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'travel-storage-'));
  const path = join(dir, 'storage.sqlite');
  let now = Date.parse(time);
  const open = () => {
    const store = new TravelStore(path, { clock: () => now, leaseMs: 1000, maxAttempts: 2 });
    t.after(() => store.close());
    return store;
  };
  const sql = () => {
    const db = new Database(path);
    t.after(() => db.close());
    return db;
  };
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return { path, open, sql, advance: (ms: number) => { now += ms; },
    at: (ms = 0) => new Date(now + ms).toISOString() };
}

function message(messageId: string, amount = '100', editedAt?: string): RawSourceMessage {
  const text = `hotel ${amount}`;
  return {
    revision: { post: { source: 'telegram', peerId: '-10', messageId },
      contentHash: createHash('sha256').update(text).digest('hex'), editedAt },
    postedAt: time, observedAt: editedAt ?? time, text, entities: [],
    links: [`https://example.test/${messageId}`],
  };
}

function priced(raw: RawSourceMessage, amount = '100', parserVersion = 'p1'): { result: ParseResult; publication: Publication } {
  const field = { state: 'observed' as const, locators: [
    { kind: 'text' as const, revision: raw.revision, field: 'text' as const, span: { start: 0, end: raw.text!.length } },
  ] };
  const terms = {
    tripType: 'hotel' as const, destinationId: 'geo', propertyId: 'property', roomId: 'room',
    occupancyId: 'pair', mealPlanId: 'breakfast', checkInDate: '2026-06-10', checkOutDate: '2026-06-12',
    boardAndExtrasId: 'extras',
    quote: {
      original: { kind: 'exact' as const, amount: { currency: 'USD', amount } }, certainty: 'observed' as const,
      eligibility: { kind: 'unrestricted' as const }, basis: { kind: 'unknown' as const },
      period: 'unknown' as const, flightDirection: 'unknown' as const, feeCoverage: 'unknown' as const, supplements: [],
    },
  };
  const candidate: OfferCandidate = {
    identity: { post: raw.revision.post, anchor: 'room' }, terms,
    evidence: { tripType: field, destinationId: field, propertyId: field, roomId: field, occupancyId: field,
      mealPlanId: field, checkInDate: field, checkOutDate: field, boardAndExtrasId: field },
    quoteEvidence: { original: field, eligibility: field },
    sources: [{ revision: raw.revision, links: raw.links }],
  };
  const result: ParseResult = { revision: raw.revision, parserVersion, status: 'success', candidates: [candidate] };
  const source = { ref: { revision: raw.revision, parserVersion, candidateIndex: 0 }, candidate };
  const versionId = 'fixture-version';
  const offer = {
    logicalOfferId: candidateOfferKey(source), versionId, terms, evidence: candidate.evidence,
    quoteEvidence: candidate.quoteEvidence, contributions: [source],
  };
  const publication = { offer, observations: [{ id: 'fixture-price', versionId, source, observedAt: raw.observedAt }] };
  return { result, publication };
}

function claim<K extends 'parse' | 'publish' | 'evaluate'>(store: TravelStore, kind: K): JobClaim<K> {
  const work = store.claimJob(kind);
  assert.ok(work);
  return work;
}

function publish(store: TravelStore, raw: RawSourceMessage, amount: string, add: Partial<Publication> = {}): void {
  const { result, publication } = priced(raw, amount);
  store.ingest(raw, 'p1');
  assert.equal(store.finishParse(claim(store, 'parse'), result), true);
  assert.equal(store.finishPublish(claim(store, 'publish'), [{ ...publication, ...add }]), true);
}

function profile(id: string): SearchProfile {
  return { id, hard: {}, preferred: {}, travelers: [{ id: 'a', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
    rooms: [{ id: 'r', travelerIds: ['a'] }], notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } };
}

function evaluation(work: JobClaim<'evaluate'>, ready = time) {
  return {
    match: { matchId: `match-${work.id}`, profileId: work.payload.profileId, versionId: work.payload.versionId,
      status: 'eligible' as const, reasons: [], estimate: { status: 'unknown' as const, explanation: 'fixture' } },
    delivery: { availableAt: ready },
  };
}

function legacy(db: Database.Database, shape: 'old' | 'current', table = 'tours'): void {
  const index = shape === 'current' ? ', offer_index INTEGER NOT NULL DEFAULT 0' : '';
  const fields = shape === 'current' ? ', offer_index' : '';
  db.exec(`CREATE TABLE ${table} (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_channel TEXT NOT NULL, message_id INTEGER NOT NULL
    ${index}, raw_text TEXT NOT NULL, parsed_json TEXT NOT NULL, matched_filters INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(source_channel,message_id${fields})
  )`);
}

function legacyRows(db: Database.Database, table: string, text = 'fixture'): void {
  db.prepare(`INSERT INTO ${table}(id,source_channel,message_id,raw_text,parsed_json,matched_filters,created_at)
    VALUES (4,'fixture-title',7,?,'{"a":1}',1,?), (200,'fixture-title',8,'deleted','{}',0,?)`).run(text, time, time);
  db.exec(`DELETE FROM ${table} WHERE id=200`);
}

function legacyReceipt(db: Database.Database, tourId: number): void {
  db.pragma('foreign_keys = OFF');
  db.exec(`CREATE TABLE sent_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT,
    tour_id INTEGER NOT NULL UNIQUE REFERENCES tours(id),sent_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.prepare('INSERT INTO sent_notifications VALUES (15,?,?)').run(tourId, time);
  db.prepare('INSERT INTO sent_notifications VALUES (250,999,?)').run(time);
  db.exec('DELETE FROM sent_notifications WHERE id=250');
}

for (const shape of ['fresh', 'old', 'current', 'empty-stage', 'exact-stage', 'stage-only', 'restart'] as const) {
  test(`migrates ${shape} and retains surviving AUTOINCREMENT high-water`, (t) => {
    const { path, sql, open } = fixture(t);
    const db = sql();
    if (shape !== 'fresh') {
      const hasStage = ['empty-stage', 'exact-stage', 'stage-only', 'restart'].includes(shape);
      const hasOriginal = shape !== 'stage-only';
      if (hasOriginal) {
        legacy(db, shape === 'current' || shape === 'restart' ? 'current' : 'old');
        if (shape !== 'restart') legacyRows(db, 'tours');
      }
      if (hasStage) {
        legacy(db, 'current', 'tours_new');
        if (shape !== 'empty-stage') legacyRows(db, 'tours_new');
        else db.exec("INSERT INTO sqlite_sequence(name,seq) VALUES ('tours_new',300)");
      }
      if (shape === 'current') db.prepare(`INSERT INTO tours(id,source_channel,message_id,offer_index,raw_text,parsed_json,matched_filters,created_at)
        VALUES (5,'fixture-title',7,1,'other offer','{"a":2}',0,?)`).run(time);
      legacyReceipt(db, 4);
    }
    const store = open();
    assert.equal(store.claimJob('parse'), null);
    assert.equal(db.pragma('user_version', { simple: true }), 10);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    const tours = new TourDatabase(path);
    t.after(() => tours.close());
    if (shape !== 'fresh') {
      assert.equal(tours.hasNotification(4), true);
      const rows = tours.listTours().sort((a, b) => a.id - b.id);
      assert.deepEqual(rows[0], { id: 4, source_channel: 'fixture-title', message_id: 7,
        offer_index: 0, raw_text: 'fixture', parsed_json: '{"a":1}', matched_filters: 1, created_at: time });
      assert.deepEqual(rows.slice(1), shape === 'current' ? [{ id: 5, source_channel: 'fixture-title', message_id: 7,
        offer_index: 1, raw_text: 'other offer', parsed_json: '{"a":2}', matched_filters: 0, created_at: time }] : []);
      assert.deepEqual(db.prepare('SELECT id,tour_id,sent_at FROM sent_notifications').get(),
        { id: 15, tour_id: 4, sent_at: time });
    }
    const next = tours.saveTour({ sourceChannel: 'next', messageId: 1, text: 'next' },
      { destination: 'fixture', departureCities: [], dateStart: '2026-01-01', confidence: 1 }, false);
    assert.equal(next, shape === 'fresh' ? 1 : shape === 'empty-stage' ? 301 : 201);
    if (shape === 'current') {
      const context = { sourceChannel: 'fixture-title', messageId: 7, text: 'third offer' };
      const parsed = { destination: 'fixture', departureCities: [], dateStart: '2026-01-01', confidence: 1 };
      assert.equal(tours.saveTour(context, parsed, false, 2), 202);
      assert.equal(tours.saveTour(context, parsed, false, 1), null);
      assert.deepEqual(tours.listTours().filter(({ message_id }) => message_id === 7)
        .map(({ offer_index }) => offer_index).sort(), [0, 1, 2]);
    }
    assert.throws(() => tours.markNotificationSent(9_999), /FOREIGN KEY/);
    tours.markNotificationSent(next);
    assert.deepEqual(db.prepare('SELECT id,tour_id FROM sent_notifications WHERE tour_id=?').get(next),
      { id: shape === 'fresh' ? 1 : 251, tour_id: next });
    const bridge = sqliteTravelStore(store);
    const raw = message('500');
    bridge.admit(raw, 'p1', Date.parse(time));
    const work = bridge.claimWork({ kind: 'parse', now: Date.parse(time), leaseMs: 1000, parserVersion: 'p1' });
    assert.equal(work?.kind, 'parse');
    assert.equal(store.getMessage(sourceRevisionKey(raw.revision))?.text, raw.text);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
}

for (const kind of ['conflict', 'orphan', 'unsupported', 'malformed'] as const) {
  test(`fails closed on ${kind} legacy fixture`, (t) => {
    const { path, sql } = fixture(t);
    const db = sql();
    legacy(db, 'old');
    legacyRows(db, 'tours');
    legacy(db, 'current', 'tours_new');
    legacyRows(db, 'tours_new', kind === 'conflict' ? 'conflict' : 'fixture');
    legacyReceipt(db, kind === 'orphan' ? 10 : 4);
    if (kind === 'unsupported') db.pragma('user_version = 77');
    if (kind === 'malformed') db.exec("UPDATE tours SET parsed_json='invalid'; UPDATE tours_new SET parsed_json='invalid'");
    assert.throws(() => new TravelStore(path));
    assert.equal(db.pragma('user_version', { simple: true }), kind === 'unsupported' ? 77 : 0);
    assert.equal((db.prepare('SELECT count(*) AS n FROM tours').get() as { n: number }).n, 1);
    assert.equal((db.prepare('SELECT count(*) AS n FROM tours_new').get() as { n: number }).n, 1);
  });
}

test('concurrent processes serialize a stranded rebuild and first admission', async (t) => {
  const { path, sql } = fixture(t);
  const db = sql();
  legacy(db, 'current', 'tours_new');
  legacyRows(db, 'tours_new');
  legacyReceipt(db, 4);
  const run = promisify(execFile);
  const code = `
    const { TravelStore } = require('./src/storage/index.ts');
    const store = new TravelStore(process.argv[1]);
    store.ingest(JSON.parse(process.argv[2]), 'p1');
    store.close();
  `;
  await Promise.all(Array.from({ length: 3 }, () => run(process.execPath,
    ['--import', 'tsx', '-e', code, path, JSON.stringify(message('1'))], { env: { ...process.env, DOTENV_CONFIG_PATH: '/dev/null' } })));
  assert.equal(db.pragma('user_version', { simple: true }), 10);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal((db.prepare('SELECT count(*) AS n FROM inbox').get() as { n: number }).n, 1);
  assert.equal((db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n, 1);
});

test('history rollback, idempotent replay and fenced takeover across two handles', (t) => {
  const { open, sql, advance } = fixture(t);
  const first = open(), second = open(), db = sql();
  const a = message('1'), b = message('2');
  assert.throws(() => first.ingest({ ...a, postedAt: 'bad' }, 'p1'));
  db.exec(`CREATE TRIGGER inject_history BEFORE INSERT ON jobs
    WHEN (SELECT count(*) FROM inbox)>1 BEGIN SELECT raise(ABORT,'history fault'); END`);
  const lease = first.beginHistory('stream')!;
  const commit = { streamId: 'stream', expectedCursor: null, fenceToken: lease.fenceToken!,
    page: { messages: [a, b], nextCursor: 'checkpoint', complete: false as const } };
  assert.throws(() => first.commitHistory(commit, 'p1'), /history fault/);
  assert.equal(second.getMessage(sourceRevisionKey(a.revision)), undefined);
  assert.equal(second.claimJob('parse'), null);
  assert.equal(second.beginHistory('stream'), null);
  db.exec('DROP TRIGGER inject_history');
  assert.equal(first.commitHistory(commit, 'p1'), true);
  assert.equal(second.commitHistory(commit, 'p1'), false);
  assert.equal(second.ingest(a, 'p1'), sourceRevisionKey(a.revision));
  advance(1000);
  const takeover = second.beginHistory('stream')!;
  assert.equal(takeover.cursor, 'checkpoint');
  assert.equal(first.releaseHistory('stream', lease.fenceToken!), false);
  assert.equal(second.commitHistory({ ...commit, expectedCursor: 'checkpoint', fenceToken: takeover.fenceToken!,
    page: { messages: [], nextCursor: null, complete: true } }, 'p1'), true);
  assert.equal(first.beginHistory('stream')!.complete, true);
  assert.equal(first.beginHistory('stream', true)!.cursor, 'checkpoint');
});

test('parked budget does not spend retries, stale leases cannot consume, parse and publish restart independently', (t) => {
  const { open, advance } = fixture(t);
  const first = open();
  const a = message('2');
  const { result, publication } = priced(a);
  const revision = first.ingest(a, 'p1');
  const lease = claim(first, 'parse');
  const second = open();
  assert.equal(second.claimJob('parse'), null);
  assert.equal(first.parkJob(lease), true);
  assert.equal(second.claimJob('parse'), null);
  assert.equal(second.resumeBudget(), 1);
  const parked = claim(second, 'parse');
  assert.equal(parked.attempts, 2);
  assert.equal(first.finishParse(lease, result), false);
  advance(1000);
  const current = claim(first, 'parse');
  assert.notEqual(current.token, parked.token);
  assert.equal(second.finishParse(parked, result), false);
  assert.throws(() => first.finishParse(current, { ...result, revision: message('3').revision }));
  assert.equal(first.finishParse(current, result), true);
  const restarted = open();
  assert.deepEqual(restarted.getParseResult(revision, 'p1'), JSON.parse(JSON.stringify(result)));
  assert.equal(restarted.claimJob('parse'), null);
  const projection = claim(restarted, 'publish');
  assert.equal(restarted.finishPublish(projection, [publication], restarted.getProjectionSnapshot(revision, 'p1')?.fence), true);
  assert.equal(open().listPublished().length, 1);
});

test('structured admission validates evidence and bypasses raw parse work', (t) => {
  const { open } = fixture(t);
  const store = open();
  const a = { ...message('1'), structuredFacts: { trip: 'hotel' } };
  const result: ParseResult = { revision: a.revision, parserVersion: 'structured:p2', status: 'success', candidates: [{
    terms: { tripType: 'hotel' },
    evidence: { tripType: { state: 'observed', locators: [{ kind: 'structured', revision: a.revision, field: 'trip' }] } },
    sources: [{ revision: a.revision, links: [] }],
  }] };
  assert.throws(() => store.ingestStructured({ ...a, structuredFacts: { wrong: 'hotel' } }, result), /Evidence missing/);
  assert.equal(store.getMessage(sourceRevisionKey(a.revision)), undefined);
  assert.equal(store.ingestStructured(a, result), sourceRevisionKey(a.revision));
  assert.throws(() => store.ingest(a, 'structured:p2'), /namespace/);
  assert.equal(store.claimJob('parse'), null);
  assert.throws(() => store.ingestStructured(a, { ...result, candidates: [] }), /immutable/);
  assert.ok(store.claimJob('publish'));
});

test('late results and conflicting edit revisions cannot promote old appearances', (t) => {
  const { open } = fixture(t);
  const store = open();
  const original = message('1');
  const old = priced(original);
  store.ingest(original, 'p1');
  store.finishParse(claim(store, 'parse'), old.result);
  const oldWork = claim(store, 'publish');
  const editedAt = '2026-01-02T00:00:00.000Z';
  const revised = message('1', '90', editedAt);
  publish(store, revised, '90');
  assert.equal(store.finishPublish(oldWork, [old.publication]), true);
  assert.equal(store.listPublished().length, 1);
  const newer = store.listPublished()[0];
  assert.equal(newer.observations[0].source.ref.revision.contentHash, revised.revision.contentHash);
  store.ingest(message('1', '80', editedAt), 'p1');
  assert.equal(store.getRevisionHead(original.revision.post)?.conflict, 'conflicting-revisions');
  assert.equal(store.listPublished().length, 0);
  assert.equal(store.listOfferHistory(newer.offer.logicalOfferId).length, 2);
});

test('binding transfers only current deliverable links and leaves dormant waiting intents fenced', (t) => {
  const { open, sql } = fixture(t);
  const store = open(), db = sql();
  const versions = new Map<string, string>();
  for (const id of ['1', '2', '3', '4']) {
    publish(store, message(id), '100');
    const offer = store.listPublished().find(({ offer }) => offer.contributions[0].ref.revision.post.messageId === id)!.offer;
    versions.set(offer.versionId, id);
  }
  for (const id of ['disabled', 'off', 'valid']) {
    assert.ok(store.saveProfile('owner', null, { kind: 'native', profile: profile(id) }));
  }
  for (let job = store.claimJob('evaluate'); job; job = store.claimJob('evaluate')) {
    const version = versions.get(job.payload.versionId);
    const id = job.payload.profileId;
    const deliver = version === '4' || (version === '1' && id === 'disabled')
      || (version === '2' && id === 'off') || (version === '3' && id === 'valid');
    const result = evaluation(job);
    assert.ok(store.finishEvaluation(job, { ...result, delivery: deliver ? result.delivery : undefined }));
  }
  assert.ok(store.saveProfile('owner', 1, { kind: 'native', profile: profile('disabled'),
    preferences: { name: 'Disabled', enabled: false, instantExceptionalDeals: false } }));
  const off = profile('off');
  off.notifications.mode = { kind: 'off' };
  assert.ok(store.saveProfile('owner', 1, { kind: 'native', profile: off }));
  const dismissedVersion = [...versions].find(([, id]) => id === '3')![0];
  const dismissed = store.getOffer(dismissedVersion)!.offer.logicalOfferId;
  assert.ok(store.setOwnerPreference('owner', dismissed, { dismissed: true }));

  const reopened = open();
  assert.equal(reopened.bindRecipient('owner', '-123'), 1);
  const deliveries = () => db.prepare(`SELECT d.recipient,d.version,m.profile FROM delivery d JOIN delivery_matches m
    ON d.id=m.item WHERE d.recipient IS NOT NULL ORDER BY d.version,m.profile`).all() as
    { recipient: string; version: string; profile: string }[];
  assert.deepEqual(deliveries().map(({ recipient, version, profile }) => [recipient, versions.get(version), profile]),
    [['-123', '4', 'valid']]);
  const claim = reopened.claimDelivery('-123')!;
  assert.deepEqual(claim.matches.map(({ profileId }) => profileId), ['valid']);
  const receipt = { status: 'receipt' as const, messageId: '34', receivedAt: time };
  assert.ok(reopened.settleDelivery(claim, receipt));
  assert.equal(reopened.bindRecipient('owner', '-456'), 0);
  assert.equal(reopened.claimDelivery('-456'), null);
  assert.deepEqual(reopened.getDeliveryOutcome('owner', claim.itemId)?.outcome, receipt);

  assert.ok(reopened.setOwnerPreference('owner', dismissed, { dismissed: false }));
  assert.equal(reopened.bindRecipient('owner', '-456'), 1);
  assert.equal(reopened.claimDelivery('-456')?.versionId, dismissedVersion);
});

test('profile CAS and match/outbox trigger rollback, waiting binding, retained ambiguity and receipt', (t) => {
  const { open, sql, advance, at } = fixture(t);
  const store = open(), second = open(), db = sql();
  publish(store, message('1'), '100');
  const initial = store.saveProfile('owner', null, { kind: 'native', profile: profile('profile') })!;
  const work = claim(store, 'evaluate');
  const revised = second.saveProfile('owner', initial.revision, { kind: 'native', profile: profile('profile') })!;
  assert.equal(store.saveProfile('owner', initial.revision, { kind: 'native', profile: profile('profile') }), null);
  assert.equal(store.finishEvaluation(work, evaluation(work)), false);
  assert.equal(store.getProfileGeneration('owner'), 2);
  assert.equal(store.claimJob('parse'), null);
  const active = claim(store, 'evaluate');
  assert.equal(active.payload.profileRevision, revised.revision);
  db.exec(`CREATE TRIGGER inject_match BEFORE INSERT ON delivery_matches
    BEGIN SELECT raise(ABORT,'outbox fault'); END`);
  assert.throws(() => store.finishEvaluation(active, evaluation(active)), /outbox fault/);
  assert.deepEqual(second.listMatches('owner', 'history'), []);
  db.exec('DROP TRIGGER inject_match');
  assert.equal(store.finishEvaluation(active, evaluation(active)), true);
  assert.equal(second.claimDelivery(), null);
  assert.equal(second.bindRecipient('owner', '-123'), 1);
  const first = store.claimDelivery()!;
  assert.equal(first.recipient.chatId, '-123');
  assert.equal(second.claimDelivery(), null);
  assert.deepEqual(store.getDeliveryOutcome('owner', first.itemId)?.outcome, null);
  store.bindRecipient('owner', '-456');
  assert.equal(store.settleDelivery(first, { status: 'retry', reason: 'timeout', acceptance: 'unknown', availableAt: at(1000) }), true);
  assert.equal(second.claimDelivery(), null);
  advance(1000);
  const unsent = second.claimDelivery()!;
  assert.equal(unsent.priorUnknownAcceptance, true);
  assert.equal(store.settleDeliveryBatch([first], { status: 'unsubmitted' }), false);
  assert.equal(store.settleDeliveryBatch([unsent], { status: 'unsubmitted' }), true);
  assert.deepEqual(second.getDeliveryOutcome('owner', unsent.itemId), {
    state: 'pending', attempts: 1, priorUnknownAcceptance: true,
    outcome: { status: 'retry', reason: 'timeout', acceptance: 'unknown', availableAt: at() },
  });
  const retry = second.claimDelivery()!;
  assert.equal(retry.attempts, unsent.attempts);
  assert.equal(retry.recipient.chatId, '-123');
  assert.equal(retry.priorUnknownAcceptance, true);
  const receipt = { status: 'receipt' as const, receivedAt: at(), messageId: '42' };
  assert.equal(store.settleDelivery(first, receipt), false);
  assert.equal(store.settleDelivery(retry, receipt), true);
  assert.deepEqual(second.getDeliveryOutcome('owner', retry.itemId)?.outcome, receipt);
  assert.equal(second.getDeliveryOutcome('other', retry.itemId), undefined);
  assert.equal(second.claimDelivery(), null);
});

test('strong variants keep alternate links and observed prices, exact syndication only suppresses delivery', (t) => {
  const { open } = fixture(t);
  const store = open();
  const known = (id: string) => ({ kind: 'resolved', id });
  const strongKey = strongCrossSourceKey({
    tripType: 'hotel', destinationId: known('geo'), room: {
      propertyId: known('property'), roomId: known('room'), occupancyId: known('pair'), mealPlanId: known('breakfast'),
      checkInDate: '2026-06-10', checkOutDate: '2026-06-12',
    }, boardAndExtrasId: known('extras'), eligibility: { kind: 'unrestricted' },
  })!;
  publish(store, message('1'), '100', { strongKey, syndicationKey: 'cohort' });
  publish(store, message('2', '100.00'), '100.00', { strongKey, syndicationKey: 'cohort' });
  publish(store, message('3'), '100', { syndicationKey: 'cohort' });
  assert.equal(materialOfferKey(priced(message('1')).publication.offer.terms),
    materialOfferKey(priced(message('2'), '100.00').publication.offer.terms));
  const prior = store.listPublished();
  assert.equal(prior.length, 2);
  const combined = prior.find(({ variants }) => variants.length === 2)!;
  assert.equal(combined.observations.length, 2);
  assert.deepEqual(new Set(combined.variants.flatMap(({ contributions }) =>
    contributions.flatMap(({ candidate }) => candidate.sources.flatMap(({ links }) => links)))),
  new Set(['https://example.test/1', 'https://example.test/2']));
  publish(store, message('1', '90', '2026-01-02T00:00:00.000Z'), '90', { strongKey, syndicationKey: 'cohort' });
  const history = store.listOfferHistory(combined.offer.logicalOfferId);
  assert.equal(history.length, 2);
  assert.equal(store.listPublished().find(({ offer }) => offer.versionId === combined.offer.versionId)?.variants.length, 1);
  store.bindRecipient('owner', '-123');
  store.saveProfile('owner', null, { kind: 'native', profile: profile('profile') });
  for (let job = store.claimJob('evaluate'); job; job = store.claimJob('evaluate')) store.finishEvaluation(job, evaluation(job));
  const delivered: string[] = [];
  for (let item = store.claimDelivery(); item; item = store.claimDelivery()) {
    delivered.push(item.versionId);
    store.settleDelivery(item, { status: 'receipt', messageId: '1', receivedAt: time });
  }
  assert.equal(delivered.length, 2);
  assert.equal(store.listPublished().length, 3);
});

test('digest grouped receipt is atomic and rate deadlines survive another handle', (t) => {
  const { open, at, advance } = fixture(t);
  const first = open(), second = open();
  publish(first, message('1'), '100');
  publish(first, message('2', '105'), '105');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('profile') });
  for (let job = first.claimJob('evaluate'); job; job = first.claimJob('evaluate')) {
    const result = evaluation(job);
    first.finishEvaluation(job, { ...result, delivery: { ...result.delivery, priority: 'digest', digestWindow: 5 } });
  }
  const leases = first.claimDeliveryBatch({ maxCards: 2, recipientIntervalMs: 100, globalIntervalMs: 100 });
  assert.equal(leases.length, 2);
  assert.equal(second.claimDelivery(), null);
  const receipt = { status: 'receipt' as const, messageId: '1', receivedAt: at() };
  assert.equal(second.settleDigest([leases[0], { ...leases[1], token: 'wrong' }], receipt), false);
  assert.equal(second.getDeliveryOutcome('owner', leases[0].itemId)?.state, 'leased');
  assert.equal(second.settleDigest(leases, receipt), true);
  advance(101);
  assert.equal(second.claimDelivery(), null);
});

test('parse/result projection insert fault rolls back and partial outcome remains distinct after retry', (t) => {
  const { open, sql } = fixture(t);
  const first = open(), second = open(), db = sql();
  const a = message('1');
  const revisionKey = first.ingest(a, 'p1');
  const lease = claim(first, 'parse');
  const result: ParseResult = {
    revision: a.revision, parserVersion: 'p1', status: 'partial', issues: ['missing-detail'], candidates: [],
  };
  db.exec(`CREATE TRIGGER inject_projection BEFORE INSERT ON jobs
    WHEN NEW.kind='publish' BEGIN SELECT raise(ABORT,'projection fault'); END`);
  assert.throws(() => first.finishParse(lease, result), /projection fault/);
  assert.equal(second.getParseResult(revisionKey, 'p1'), undefined);
  assert.equal(second.claimJob('publish'), null);
  db.exec('DROP TRIGGER inject_projection');
  assert.equal(first.finishParse(lease, result), true);
  assert.equal(second.getParseResult(revisionKey, 'p1')?.status, 'partial');
  assert.equal(second.health().partialParses, 1);
  assert.equal(second.health().emptyParses, 0);
});

test('a separate album observation resolves evidence and an edited member invalidates its appearances', (t) => {
  const { open } = fixture(t);
  const store = open();
  const primary = { ...message('1'), albumId: 'album' };
  const member: RawSourceMessage = { ...message('2'), albumId: 'album', text: undefined };
  const fullMember = { ...member, caption: 'hotel', observedAt: '2026-01-01T00:00:00.100Z' };
  store.ingest(primary, 'p1');
  const lease = claim(store, 'parse');
  const result: ParseResult = { revision: primary.revision, parserVersion: 'p1', status: 'success', candidates: [{
    identity: { post: primary.revision.post, anchor: 'album' }, terms: { tripType: 'hotel' },
    evidence: { tripType: { state: 'observed', locators: [
      { kind: 'text', revision: member.revision, field: 'caption', span: { start: 0, end: 5 } },
    ] } },
    sources: [
      { revision: primary.revision, links: [], verifiedAlbumId: 'album' },
      { revision: member.revision, links: [], verifiedAlbumId: 'album' },
    ],
  }] };
  assert.throws(() => store.finishParse(lease, result), /Missing candidate revision/);
  store.ingest(member, 'p1');
  assert.throws(() => store.finishParse(lease, result), /Evidence missing/);
  store.ingest(fullMember, 'p1');
  assert.equal(store.getMessage(sourceRevisionKey(member.revision))?.caption, undefined);
  assert.equal(store.finishParse(lease, result), true);
  const candidate = result.candidates[0];
  const contribution = { ref: { revision: primary.revision, parserVersion: 'p1', candidateIndex: 0 }, candidate };
  assert.equal(store.finishPublish(claim(store, 'publish'), [{
    offer: { logicalOfferId: candidateOfferKey(contribution), versionId: 'fixture',
      terms: { tripType: 'hotel' }, evidence: candidate.evidence, contributions: [contribution] },
  }]), true);
  assert.equal(store.listPublished().length, 1);
  store.ingest({ ...message('2', '80', '2026-01-02T00:00:00.000Z'), albumId: 'album' }, 'p1');
  assert.equal(store.listPublished().length, 0);
});

test('publish generation schedules fresh evaluation and fences prior evaluation and unsent delivery', (t) => {
  const { open } = fixture(t);
  const store = open();
  publish(store, message('1'), '100');
  store.bindRecipient('owner', '-123');
  store.saveProfile('owner', null, { kind: 'native', profile: profile('profile') });
  const initial = claim(store, 'evaluate');
  const snapshot = store.getEvaluationSnapshot(initial.payload)!;
  assert.equal(store.finishEvaluation(initial, evaluation(initial), snapshot.fence), true);
  const raw = message('1', '100.00', '2026-01-02T00:00:00.000Z');
  publish(store, raw, '100.00');
  assert.equal(store.claimDelivery(), null);
  assert.equal(store.claimJob('parse'), null);
  const current = claim(store, 'evaluate');
  assert.equal(current.payload.versionId, initial.payload.versionId);
  assert.ok(current.payload.versionGeneration > initial.payload.versionGeneration);
  assert.equal(store.getEvaluationSnapshot(initial.payload), undefined);
  assert.equal(store.finishEvaluation(current, evaluation(current), snapshot.fence), false);
  const retried = claim(store, 'evaluate');
  assert.equal(store.finishEvaluation(retried, evaluation(retried)), true);
  assert.ok(store.claimDelivery());
  assert.equal(store.listMatches('owner').length, 1);
  assert.equal(store.listMatches('owner', 'history').length, 2);
});

test('expired delivery lease is ambiguous and becomes terminal at the attempt limit', (t) => {
  const { open, at, advance } = fixture(t);
  const first = open(), second = open();
  publish(first, message('1'), '100');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('profile') });
  first.bindRecipient('owner', '-123');
  const job = claim(first, 'evaluate');
  first.finishEvaluation(job, evaluation(job));
  const delivery = first.claimDelivery()!;
  advance(1000);
  const receipt = { status: 'receipt' as const, messageId: '42', receivedAt: at() };
  assert.equal(first.settleDelivery(delivery, receipt), false);
  const next = second.claimDelivery()!;
  assert.equal(next.priorUnknownAcceptance, true);
  assert.notEqual(next.token, delivery.token);
  advance(1000);
  assert.equal(first.claimDelivery(), null);
  assert.equal(second.getDeliveryOutcome('owner', delivery.itemId)?.state, 'terminal');
  assert.equal(second.getDeliveryOutcome('owner', delivery.itemId)?.priorUnknownAcceptance, true);
  assert.equal(second.settleDelivery(next, receipt), false);
  assert.equal(second.health().unknownAcceptance, 1);
});

test('SIGKILL during parent rebuild leaves old rows, FK, sequence and version intact before two-handle reopen', (t) => {
  const { path, sql, open } = fixture(t);
  const db = sql();
  db.pragma('journal_mode=WAL');
  legacy(db, 'old');
  legacyRows(db, 'tours');
  legacyReceipt(db, 4);
  const child = spawnSync(process.execPath, ['--import','tsx','-e', `
    const DB = require('better-sqlite3');
    const exec = DB.prototype.exec;
    DB.prototype.exec = function (query) {
      const value = exec.call(this, query);
      if (query.includes('DROP TABLE tours;')) {
        require('fs').writeSync(1, 'after rebuild before commit');
        process.kill(process.pid, 'SIGKILL');
      }
      return value;
    };
    new (require('./src/db.ts').TourDatabase)(process.argv[1]);
  `, path], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(child.stdout, 'after rebuild before commit');
  assert.equal(db.pragma('user_version', { simple: true }), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('tours') WHERE name='offer_index'").pluck().get(), 0);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='tours'").pluck().get(), 200);
  const first = open(), second = open();
  first.ingest(message('1'), 'p1');
  assert.equal(claim(second, 'parse').payload.revisionKey, sourceRevisionKey(message('1').revision));
  const legacyApp = new TourDatabase(path);
  t.after(() => legacyApp.close());
  assert.equal(legacyApp.hasNotification(4), true);
  assert.equal(legacyApp.saveTour({ sourceChannel:'next',messageId:3,text:'x' },
    {destination:'next',departureCities:[],dateStart:'2026-01-01',confidence:1}, false), 201);
  assert.throws(() => legacyApp.markNotificationSent(999), /FOREIGN KEY/);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('SIGKILL after history cursor and first admission have been written rolls back all three before reopen', (t) => {
  const {path,open,sql,advance} = fixture(t);
  const a=open(), db=sql();
  const lease=a.beginHistory('stream')!;
  const input={streamId:'stream',expectedCursor:null,fenceToken:lease.fenceToken!,
    page:{messages:[message('1'),message('2')],nextCursor:'page2',complete:false}};
  const child=spawnSync(process.execPath,['--import','tsx','-e',`
    const DB = require('better-sqlite3');
    const proto = Object.getPrototypeOf(new DB(':memory:').prepare('select 1'));
    const run = proto.run;
    proto.run = function (...params) {
      const value = run.apply(this,params);
      if (this.source.includes('INSERT OR IGNORE INTO jobs')) {
        require('fs').writeSync(1, 'after inbox and job before commit');
        process.kill(process.pid,'SIGKILL');
      }
      return value;
    };
    const store = new (require('./src/storage').TravelStore)(process.argv[1], {clock: () => Date.parse('${time}'),leaseMs:1000});
    store.commitHistory(JSON.parse(process.argv[2]),'p1');
  `,path,JSON.stringify(input)],{encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(child.stdout,'after inbox and job before commit');
  assert.equal(db.prepare('SELECT cursor FROM history').pluck().get(),null);
  assert.equal(db.prepare('SELECT count(*) FROM inbox').pluck().get(),0);
  assert.equal(db.prepare('SELECT count(*) FROM jobs').pluck().get(),0);
  advance(1000);
  const b=open(), next=b.beginHistory('stream')!;
  assert.equal(next.cursor,null);
  assert.notEqual(next.fenceToken,lease.fenceToken);
  assert.equal(a.commitHistory(input,'p1'),false);
  assert.equal(b.commitHistory({...input,fenceToken:next.fenceToken!},'p1'),true);
  assert.equal(db.prepare('SELECT count(*) FROM inbox').pluck().get(),2);
  assert.equal(db.prepare('SELECT count(*) FROM jobs').pluck().get(),2);
});

test('unknown schema tagged as v2 must reject before handing out a handle', (t) => {
  const {open,sql} = fixture(t);
  sql().pragma('user_version=2');
  assert.throws(open, /schema|table/i);
});

test('legacy current column names with pre-offer UNIQUE must reject or rebuild', (t) => {
  const {path,sql} = fixture(t);
  const db=sql();
  db.exec(`CREATE TABLE tours (
    id INTEGER PRIMARY KEY AUTOINCREMENT,source_channel TEXT NOT NULL,message_id INTEGER NOT NULL,
    offer_index INTEGER NOT NULL DEFAULT 0,raw_text TEXT NOT NULL,parsed_json TEXT NOT NULL,
    matched_filters INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(source_channel,message_id))`);
  assert.throws(() => new TourDatabase(path), /storage schema/);
  assert.equal(db.pragma('user_version', { simple: true }), 0);
});

test('database rejects a foreign recipient when owner binding is absent', (t) => {
  const {open}=fixture(t);
  const a=open(), b=open();
  publish(a,message('1'),'100');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  const job=claim(a,'evaluate');
  const output=evaluation(job);
  try { a.finishEvaluation(job,{...output,delivery:{...output.delivery,recipient:{chatId:'-999'}}}); }
  catch (e) { assert.match(String(e),/binding|recipient/i); }
  assert.equal(b.claimDelivery(),null,'unbound owner must never result in a sendable chat');
});

test('later urgent match can accelerate a version initially enqueued for a future digest', (t) => {
  const {open,at}=fixture(t);
  const a=open(),b=open();
  publish(a,message('1'),'100');
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('digest')});
  const digest=claim(a,'evaluate');
  const d=evaluation(digest,at(60_000));
  a.finishEvaluation(digest,{...d,delivery:{...d.delivery,priority:'digest'}});
  a.saveProfile('owner',null,{kind:'native',profile:profile('urgent')});
  const urgent=claim(b,'evaluate');
  const u=evaluation(urgent);
  b.finishEvaluation(urgent,{...u,delivery:{...u.delivery,priority:'urgent'}});
  assert.equal(a.claimDelivery()?.priority,'urgent');
});

test('exact syndication suppresses notifications without sticking to a superseded cohort', (t) => {
  const {open,at}=fixture(t);
  const a=open(),b=open();
  publish(a,message('1'),'100',{syndicationKey:'old-copy'});
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  const old=claim(a,'evaluate');
  a.finishEvaluation(old,evaluation(old,at(60_000)));
  publish(a,message('2'),'100',{syndicationKey:'old-copy'});
  const copy=claim(a,'evaluate');
  a.finishEvaluation(copy,evaluation(copy));
  const sent=b.claimDelivery()!;
  assert.equal(sent.versionId,copy.payload.versionId);
  b.settleDelivery(sent,{status:'receipt',messageId:'7',receivedAt:at()});
  publish(a,message('1','100.00',at(1)),'100.00',{syndicationKey:'different-copy'});
  const newest=claim(b,'evaluate');
  assert.equal(newest.payload.versionId,old.payload.versionId);
  assert.equal(b.finishEvaluation(newest,evaluation(newest)),true);
  assert.equal(a.claimDelivery()?.versionId,newest.payload.versionId);
});

test('v9 filter retirement fences old evaluations and pending delivery across restarts', (t) => {
  const { open, sql } = fixture(t);
  const previous = open();
  const db = sql();
  previous.bindRecipient('old-owner', '-100');
  previous.bindRecipient('native-owner', '-101');
  previous.saveProfile('old-owner', null, { kind: 'native', profile: profile('beijing-filter') });
  const native = previous.saveProfile('native-owner', null, { kind: 'native', profile: profile('legacy') });
  assert.equal(previous.applyOwnerMutation('old-owner', 'source', { kind: 'add-source', locator: '@fixture_channel' }), 'applied');
  const sources = previous.ownerSourceSnapshot('old-owner');
  publish(previous, message('1'), '100');
  for (let n = 0; n < 2; n++) {
    const work = claim(previous, 'evaluate');
    assert.ok(previous.finishEvaluation(work, evaluation(work)));
  }
  const history = previous.listMatches('old-owner', 'history');
  assert.equal(history.length, 1);

  publish(previous, message('2'), '101');
  const pending = db.prepare(`SELECT id FROM jobs WHERE kind='evaluate'
    AND state='pending' AND json_extract(payload,'$.ownerId')='old-owner'`).pluck().get();
  assert.ok(pending);
  db.prepare("UPDATE jobs SET state='leased',token='old-token',expires=? WHERE id=?").run(Date.parse(time) + 1000, pending);
  db.prepare("UPDATE profiles SET data=? WHERE owner='old-owner'").run(JSON.stringify({
    kind: 'legacy', filters: { departureCities: ['Москва'], arrivalCities: ['Пекин'] }, notifications: 'instant',
  }));
  db.exec('PRAGMA user_version=9');

  const migrated = open();
  assert.deepEqual(migrated.listProfiles('old-owner'), []);
  assert.deepEqual(migrated.listProfiles('native-owner'), [native]);
  assert.equal(migrated.getProfileGeneration('old-owner'), 2);
  assert.equal(migrated.getProfileGeneration('native-owner'), 1);
  assert.ok(migrated.hasRecipientBinding('old-owner', '-100'));
  assert.deepEqual(migrated.ownerSourceSnapshot('old-owner'), sources);
  assert.deepEqual(migrated.listMatches('old-owner', 'history'), history);
  assert.deepEqual(db.prepare('SELECT state,token,expires FROM jobs WHERE id=?').get(pending),
    { state: 'obsolete', token: null, expires: null });
  assert.equal(migrated.claimDelivery('-100'), null);
  const delivery = migrated.claimDelivery('-101');
  assert.equal(delivery?.matches[0].profileId, 'legacy');

  const restarted = open();
  assert.equal(restarted.getProfileGeneration('old-owner'), 2);
  assert.equal(restarted.claimDelivery('-100'), null);
  const recreated = restarted.saveProfile('old-owner', null, { kind: 'native', profile: profile('beijing-filter') });
  assert.equal(recreated?.revision, 3);
  assert.equal(restarted.claimDelivery('-100'), null);
});

test('price observation must come from the captures that verified its album', (t) => {
  const {open,at}=fixture(t);
  const a=open(),b=open();
  const raw={...message('1'),albumId:'verified'};
  const unrelated={...raw,albumId:'other',observedAt:at(10)};
  const {result,publication}=priced(raw);
  const candidate=publication.offer.contributions[0].candidate;
  candidate.sources[0].verifiedAlbumId='verified';
  publication.observations![0].observedAt=unrelated.observedAt;
  a.ingest(raw,'p1');
  b.ingest(unrelated,'p1');
  assert.equal(a.finishParse(claim(a,'parse'),result),true);
  const work=claim(b,'publish');
  assert.throws(()=>b.finishPublish(work,[publication]), /album|capture|provenance/i);
  assert.equal(a.listPublished().length,0);
});

test('historical price projected late re-evaluates the surviving current version', (t) => {
  const {open,at}=fixture(t);
  const a=open(),b=open();
  publish(a,message('1','90',at(10)),'90');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  const initial=claim(a,'evaluate');
  assert.deepEqual(a.getEvaluationSnapshot(initial.payload)?.previous,[]);
  a.finishEvaluation(initial,evaluation(initial));
  publish(b,message('1','100'),'100');
  assert.equal(b.listPublished()[0].offer.versionId,initial.payload.versionId);
  assert.equal(b.listOfferHistory(b.listPublished()[0].offer.logicalOfferId).length,2);
  const update=b.claimJob('evaluate');
  assert.ok(update,'new price history must queue evaluation for the current version');
  assert.equal(a.getEvaluationSnapshot(update.payload)?.previous.length,1);
});

test('offer detail/history/preference cannot be accessed by owner without matching offer', (t) => {
  const {open}=fixture(t);
  const a=open(),b=open();
  publish(a,message('1'),'100');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  const job=claim(a,'evaluate');
  a.finishEvaluation(job,evaluation(job));
  const identifier=a.listMatches('owner')[0].logicalOfferId;
  assert.deepEqual(b.listMatches('unrelated'),[]);
  assert.equal(b.getOwnerOffer('unrelated', identifier), undefined);
  assert.deepEqual(b.listOwnerPriceHistory('unrelated', identifier), []);
  assert.deepEqual(a.getOwnerOffer('owner', identifier, 'p')?.links, ['https://example.test/1']);
  assert.equal(a.getOwnerOffer('owner', identifier, 'unrelated-profile'), undefined);
  assert.equal(a.listOwnerPriceHistory('owner', identifier, 50, 'p').length, 1);
  assert.throws(()=>b.setPreference('unrelated',identifier,'favorite',true),/owner|authorize|visible|unknown/i);
});

test('a rate reservation fault rolls back the lease and both durable deadlines', (t) => {
  const {open,sql}=fixture(t);
  const a=open(),b=open(),db=sql();
  publish(a,message('1'),'100');
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  const job=claim(a,'evaluate');
  a.finishEvaluation(job,evaluation(job));
  db.exec(`CREATE TRIGGER inject_reservation BEFORE INSERT ON rate_limits WHEN new.scope LIKE 'recipient:%'
    BEGIN SELECT raise(ABORT,'recipient reservation fault'); END`);
  assert.throws(()=>a.claimDeliveryBatch({globalIntervalMs:1000,recipientIntervalMs:1000}),/reservation fault/);
  assert.equal(db.prepare('SELECT count(*) FROM rate_limits').pluck().get(),0);
  assert.equal(db.prepare('SELECT attempts FROM delivery').pluck().get(),0);
  db.exec('DROP TRIGGER inject_reservation');
  const delivery=b.claimDeliveryBatch({globalIntervalMs:1000,recipientIntervalMs:1000})[0];
  assert.equal(delivery.attempts,1);
  assert.equal(db.prepare('SELECT count(*) FROM rate_limits').pluck().get(),2);
});

test('a price or retry reason never appears in health and parse snapshot survives a killed process', (t) => {
  const {path,open,advance}=fixture(t);
  const a=open();
  const raw=message('1','100');
  a.ingest(raw,'p1');
  const original=claim(a,'parse');
  a.retryJob(original,'private sample https://example.test/token',time);
  const child=spawnSync(process.execPath,['--import','tsx','-e',`
    const a=new (require('./src/storage').TravelStore)(process.argv[1],{clock:()=>Date.parse('${time}'),leaseMs:1000});
    const job=a.claimJob('parse');
    if(!a.finishParse(job,JSON.parse(process.argv[2]))) throw new Error('parse did not commit');
    require('fs').writeSync(1,'parse persisted');
    process.kill(process.pid,'SIGKILL');
  `,path,JSON.stringify(priced(raw).result)],{encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(child.stdout,'parse persisted');
  advance(1001);
  const b=open();
  assert.equal(b.claimJob('parse'),null);
  assert.equal(claim(b,'publish').payload.revisionKey,sourceRevisionKey(raw.revision));
  const health=JSON.stringify(b.health());
  assert.match(health,/job.other/);
  assert.doesNotMatch(health,/private sample|example.test|hotel 100/);
});

test('structured namespace cannot consume a leased text job and publishes after reopen', (t) => {
  const { open } = fixture(t);
  const first = open();
  const raw = { ...message('1'), structuredFacts: { 'price.amount': '100' } };
  const revision = first.ingest(raw, 'p1');
  const textLease = claim(first, 'parse');
  const result = { revision: raw.revision, parserVersion: 'p1', status: 'success' as const, candidates: [] };
  assert.throws(() => first.ingestStructured(raw, result), /namespace/);
  assert.equal(first.ingestStructured(raw, { ...result, parserVersion: 'structured:p1' }), revision);
  const second = open();
  const projection = second.claimJob('publish', { parserVersion: 'p1' })!;
  assert.equal(projection.payload.parserVersion, 'structured:p1');
  assert.equal(first.finishParse(textLease, result), true);
  assert.equal(second.finishPublish(projection, []), true);
  assert.equal(claim(second, 'publish').payload.parserVersion, 'p1');
});

test('a 429 retry and its global deadline are committed atomically for other handles', (t) => {
  const {open,sql,at}=fixture(t);
  const a=open(),b=open(),db=sql();
  publish(a,message('1'),'100');
  publish(a,message('2','200'),'200');
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  for (let job=a.claimJob('evaluate'); job; job=a.claimJob('evaluate')) a.finishEvaluation(job,evaluation(job));
  const claimed=a.claimDelivery()!;
  assert.equal(a.settleDeliveryBatch([claimed], {
    status: 'retry', reason: 'rate-limit', acceptance: 'rejected', availableAt: at(1000),
  }, { scope: 'global', until: Date.parse(at(1000)) }), true);
  assert.equal(db.prepare("SELECT deadline FROM rate_limits WHERE scope='global'").pluck().get(),Date.parse(at(1000)));
  assert.equal(b.claimDelivery(),null);
});

test('same observed source price across parser upgrades counts once', (t) => {
  const {open}=fixture(t);
  const a=open(),b=open();
  const raw=message('1');
  publish(a,raw,'100');
  const next=priced(raw,'100','p0');
  b.ingest(raw,'p0');
  assert.equal(b.finishParse(claim(b,'parse'),next.result),true);
  assert.equal(b.finishPublish(claim(b,'publish'),[next.publication]),true);
  const published=a.listPublished();
  assert.equal(published.length,1);
  assert.equal(published[0].observations.length,1);
  assert.equal(published[0].offer.contributions[0].ref.parserVersion, 'p0');
});

test('maxCards bounds the ready-item rows loaded from SQLite', (t) => {
  const {open,sql}=fixture(t);
  const a=open(),db=sql();
  for(let index=1;index<=12;index++) publish(a,message(String(index)), '100');
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  for(let work=a.claimJob('evaluate');work;work=a.claimJob('evaluate')) a.finishEvaluation(work,evaluation(work));
  const statementPrototype=Object.getPrototypeOf(db.prepare('SELECT 1'));
  const all=statementPrototype.all;
  let loaded=0;
  statementPrototype.all=function(...args:unknown[]){
    const rows=all.apply(this,args);
    if(this.source.includes('WITH ready AS')) loaded=rows.length;
    return rows;
  };
  try {
    assert.equal(a.claimDeliveryBatch({maxCards:1}).length,1);
  } finally {
    statementPrototype.all=all;
  }
  assert.equal(loaded,1);
});

test('settling only part of a leased digest is rejected and leaves every lease live', (t) => {
  const {open,at}=fixture(t);
  const a=open(),b=open();
  publish(a,message('1'),'100');
  publish(a,message('2','200'),'200');
  a.bindRecipient('owner','-123');
  a.saveProfile('owner',null,{kind:'native',profile:profile('p')});
  for (let job=a.claimJob('evaluate'); job; job=a.claimJob('evaluate')) {
    const output=evaluation(job);
    a.finishEvaluation(job,{...output,delivery:{...output.delivery,priority:'digest',digestWindow:5}});
  }
  const batch=a.claimDeliveryBatch({maxCards:2});
  assert.equal(batch.length,2);
  assert.equal(b.settleDigest(batch.slice(0,1),{status:'receipt',messageId:'8',receivedAt:at()}),false);
  assert.ok(batch.every(({itemId})=>a.getDeliveryOutcome('owner',itemId)?.state==='leased'));
});


test('future digest quiet policy gates urgent, with a durable independent hold', (t) => {
  const { open, advance, at } = fixture(t);
  const first = open();
  publish(first, message('1'), '100');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('digest') });
  const digest = claim(first, 'evaluate');
  const pending = evaluation(digest, at(60_000));
  first.finishEvaluation(digest, { ...pending, delivery: { ...pending.delivery, priority: 'digest' } });
  first.saveProfile('owner', null, { kind: 'native', profile: profile('urgent') });
  const urgent = claim(first, 'evaluate');
  const ready = evaluation(urgent);
  first.finishEvaluation(urgent, { ...ready, delivery: { ...ready.delivery, priority: 'urgent' } });
  const second = open();
  assert.deepEqual(second.claimDeliveryBatch({ quietUntil: (profiles) => {
    assert.deepEqual(profiles.map(({ profileId }) => profileId).sort(), ['digest', 'urgent']);
    return Date.parse(at(2000));
  } }), []);
  assert.equal(first.claimDelivery(), null);
  advance(2000);
  const lease = open().claimDelivery()!;
  assert.equal(lease.priority, 'urgent');
  assert.deepEqual(lease.matches.map(({ profileId }) => profileId), ['urgent']);
});

test('a stale provider rate limit cannot affect a valid batch or another recipient', (t) => {
  const { open, sql, advance, at } = fixture(t);
  const first = open();
  publish(first, message('1'), '100');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  const owner = claim(first, 'evaluate');
  first.finishEvaluation(owner, evaluation(owner));
  const old = first.claimDelivery()!;
  advance(1000);
  const second = open();
  const next = second.claimDelivery()!;
  assert.equal(next.priorUnknownAcceptance, true);
  const outcome = { status: 'retry' as const, reason: 'rate-limit', acceptance: 'rejected' as const, availableAt: at() };
  assert.equal(first.settleDeliveryBatch([old], outcome, { scope: 'global', until: Date.parse(at(10_000)) }), false);
  assert.equal(second.settleDeliveryBatch([next], outcome, { scope: 'recipient', until: Date.parse(at(10_000)) }), true);
  const db = sql();
  assert.deepEqual(db.prepare('SELECT scope FROM rate_limits').all(), [{ scope: 'recipient:-123' }]);
  assert.deepEqual(second.getDeliveryOutcome('owner', next.itemId)?.outcome,
    { status: 'terminal', reason: 'rate-limit', acceptance: 'unknown' });
  second.bindRecipient('other', '-321');
  second.saveProfile('other', null, { kind: 'native', profile: profile('p') });
  const other = claim(second, 'evaluate');
  second.finishEvaluation(other, evaluation(other));
  assert.equal(open().claimDelivery()?.recipient.chatId, '-321');
});

test('same-recipient independent leases cannot be mixed into one receipt batch', (t) => {
  const { open } = fixture(t);
  const first = open(), second = open();
  publish(first, message('1'), '100');
  publish(first, message('2'), '100');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  for (let work = first.claimJob('evaluate'); work; work = first.claimJob('evaluate')) first.finishEvaluation(work, evaluation(work));
  const a = first.claimDelivery()!, b = second.claimDelivery()!;
  assert.notEqual(a.batchId, b.batchId);
  const receipt = { status: 'receipt' as const, messageId: '42', receivedAt: time };
  assert.equal(open().settleDeliveryBatch([a, b], receipt), false);
  assert.equal(first.settleDelivery(a, receipt), true);
  assert.equal(second.settleDelivery(b, receipt), true);
});

test('an exhausted pending digest item never terminalizes its fresh companion', (t) => {
  const { open, path } = fixture(t);
  const first = open();
  publish(first, message('1'), '100');
  publish(first, message('2'), '100');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  for (let work = first.claimJob('evaluate'); work; work = first.claimJob('evaluate')) {
    const result = evaluation(work);
    first.finishEvaluation(work, { ...result, delivery: { ...result.delivery, priority: 'digest', digestWindow: 5 } });
  }
  const older = first.claimDelivery()!;
  first.settleDelivery(older, { status: 'retry', reason: 'timeout', acceptance: 'unknown', availableAt: time });
  const next = new TravelStore(path, { clock: () => Date.parse(time), maxAttempts: 1 });
  t.after(() => next.close());
  const remaining = next.claimDeliveryBatch({ maxCards: 2 });
  assert.equal(remaining.length, 1);
  assert.notEqual(remaining[0].itemId, older.itemId);
  assert.equal(next.getDeliveryOutcome('owner', older.itemId)?.state, 'terminal');
});

test('health distinguishes empty projection, partial projection, reconciliation and exhausted parse', (t) => {
  const { open } = fixture(t);
  const store = open();
  const empty = message('1');
  store.ingest(empty, 'p1');
  store.finishParse(claim(store, 'parse'), { revision: empty.revision, parserVersion: 'p1', status: 'success', candidates: [] });
  store.finishPublish(claim(store, 'publish'), []);
  const incomplete = message('2');
  store.ingest(incomplete, 'p1');
  store.finishParse(claim(store, 'parse'), priced(incomplete).result);
  store.finishPublish(claim(store, 'publish'), [], undefined, { status: 'partial', invalidCandidates: 1 });
  const contested = message('3', '90', '2026-01-02T00:00:00.000Z');
  store.ingest(contested, 'p1');
  store.finishParse(claim(store, 'parse'), priced(contested, '90').result);
  store.ingest(message('3', '80', '2026-01-02T00:00:00.000Z'), 'p1');
  store.finishPublish(claim(store, 'publish'), []);
  for (let i = 0; i < 5; i++) {
    const work = claim(store, 'parse');
    assert.equal(work.attempts, i + 1);
    assert.equal(work.chargedAttempt, 1);
    store.parkJob(work);
    store.resumeBudget();
  }
  store.retryJob(claim(store, 'parse'), 'provider', time);
  const paid = claim(store, 'parse');
  assert.equal(paid.chargedAttempt, 2);
  store.retryJob(paid, 'provider', time);
  assert.equal(store.health().emptyProjections, 1);
  assert.equal(store.health().incompleteProjections, 1);
  assert.equal(store.health().reconciliationProjections, 1);
  assert.equal(store.health().exhaustedParses, 1);
});

test('owner keyset pages filter by profile before ranking even with tied ranks', (t) => {
  const { open } = fixture(t);
  const store = open();
  for (let i = 1; i <= 3; i++) publish(store, message(String(i)), '100');
  for (const name of ['one', 'two']) store.saveProfile('owner', null, { kind: 'native', profile: profile(name) });
  for (let work = store.claimJob('evaluate'); work; work = store.claimJob('evaluate')) {
    const result = evaluation(work);
    store.finishEvaluation(work, { ...result, rank: 10,
      match: work.payload.profileId === 'one' ? result.match : { ...result.match, status: 'ineligible',
        reasons: [{ constraint: 'fixture', priority: 'hard', outcome: 'unmet', explanation: 'fixture' }] } });
  }
  assert.deepEqual(store.listOwnerOffers('owner', { profileId: 'two' }).offers, []);
  const query = { profileId: 'one', order: 'best' as const, limit: 1 };
  const observed = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = store.listOwnerOffers('owner', { ...query, cursor });
    assert.equal(page.offers.length, 1);
    observed.add(page.offers[0].offer.versionId);
    if (page.nextCursor) assert.throws(() => store.listOwnerOffers('other', { ...query, cursor: page.nextCursor }));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(observed.size, 3);
});

test('legacy receipt and staging constraints are checked before selecting authority', (t) => {
  const { open, sql } = fixture(t);
  const db = sql();
  legacy(db, 'old');
  legacyRows(db, 'tours');
  db.exec(`CREATE TABLE tours_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_channel TEXT NOT NULL, message_id INTEGER NOT NULL,
    offer_index INTEGER NOT NULL DEFAULT 0, raw_text TEXT NOT NULL, parsed_json TEXT NOT NULL,
    matched_filters INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(source_channel,message_id))`);
  assert.throws(open, /schema/);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tours_new'").get());
  db.exec('DROP TABLE tours_new');
  db.exec(`CREATE TABLE sent_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT,
    tour_id INTEGER NOT NULL REFERENCES tours(id), sent_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  assert.throws(open, /schema/);
  assert.equal(db.pragma('user_version', { simple: true }), 0);
  assert.equal(db.prepare('SELECT id FROM tours').pluck().get(), 4);
});

test('the current schema rejects extra uniqueness constraints and missing tables', (t) => {
  const { open, sql } = fixture(t);
  open();
  const db = sql();
  db.exec('CREATE UNIQUE INDEX extra ON delivery(recipient)');
  assert.throws(open, /unique index/);
  db.exec('DROP INDEX extra; DROP TABLE projection_results');
  assert.throws(open, /versioned storage schema/);
  assert.equal(db.pragma('user_version', { simple: true }), 10);
});

test('a settlement fault rolls back the scope deadline and every digest lease', (t) => {
  const { open, sql, at } = fixture(t);
  const first = open();
  publish(first, message('1'), '100');
  publish(first, message('2'), '100');
  first.bindRecipient('owner', '-123');
  first.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  for (let job = first.claimJob('evaluate'); job; job = first.claimJob('evaluate')) {
    const result = evaluation(job);
    first.finishEvaluation(job, { ...result, delivery: { ...result.delivery, priority: 'digest', digestWindow: 5 } });
  }
  const batch = first.claimDeliveryBatch({ maxCards: 2 });
  assert.equal(batch.length, 2);
  const db = sql();
  db.exec(`CREATE TRIGGER inject_settlement BEFORE UPDATE ON delivery WHEN new.state='pending'
    AND (SELECT count(*) FROM delivery WHERE state='leased')=1 BEGIN SELECT raise(ABORT,'settlement fault'); END`);
  const second = open();
  const retry = { status: 'retry' as const, reason: 'rate-limit', availableAt: at(), acceptance: 'rejected' as const };
  const rate = { scope: 'global' as const, until: Date.parse(at(5000)) };
  assert.throws(() => second.settleDeliveryBatch(batch, retry, rate), /settlement fault/);
  assert.equal(db.prepare('SELECT count(*) FROM rate_limits').pluck().get(), 0);
  assert.ok(batch.every(({ itemId }) => first.getDeliveryOutcome('owner', itemId)?.state === 'leased'));
  db.exec('DROP TRIGGER inject_settlement');
  assert.equal(open().settleDeliveryBatch(batch, retry, rate), true);
  assert.equal(db.prepare('SELECT min(run_after) FROM delivery').pluck().get(), rate.until);
});

test('projection counts distinct current versions and committed candidates, not repeated proposals', (t) => {
  const { open, sql } = fixture(t);
  const first = open(), second = open();
  const raw = message('1');
  const { result, publication } = priced(raw);
  const candidate = publication.offer.contributions[0].candidate;
  first.ingest(raw, 'p1');
  first.finishParse(claim(first, 'parse'), {
    ...result, status: 'success', candidates: [candidate, {
      ...candidate, identity: { post: raw.revision.post, anchor: 'unprojected' },
    }],
  });
  assert.equal(second.finishPublish(claim(second, 'publish'), [publication, publication], undefined, { status: 'success' }), true);
  assert.deepEqual(sql().prepare('SELECT status,offered,invalid_candidates FROM projection_results').get(),
    { status: 'partial', offered: 1, invalid_candidates: 1 });
});

test('a stale album contribution records no current publication', (t) => {
  const { open, sql, at } = fixture(t);
  const first = open(), second = open();
  const primary = { ...message('1'), albumId: 'album' };
  const member = { ...message('2'), albumId: 'album' };
  const { publication, result } = priced(primary);
  const { candidate } = publication.offer.contributions[0];
  candidate.sources[0].verifiedAlbumId = 'album';
  candidate.sources.push({ revision: member.revision, links: member.links, verifiedAlbumId: 'album' });
  first.ingest(primary, 'p1');
  const text = claim(first, 'parse');
  second.ingest(member, 'p1');
  first.finishParse(text, result);
  second.ingest({ ...message('2', '140', at(1)), albumId: 'album' }, 'p1');
  assert.equal(first.finishPublish(claim(second, 'publish'), [publication]), true);
  assert.deepEqual(sql().prepare('SELECT status,offered,invalid_candidates FROM projection_results').get(),
    { status: 'partial', offered: 0, invalid_candidates: 1 });
});

test('adding captured permalinks across reopen preserves the first price observation ID', (t) => {
  const { open } = fixture(t);
  const raw = message('1');
  const first = open();
  publish(first, raw, '100');
  const original = first.listPublished()[0].observations[0];
  const enriched = { ...raw, links: [...raw.links, 'https://example.test/metadata'] };
  const second = open();
  second.ingest(enriched, 'p2');
  const next = priced(enriched, '100', 'p2');
  second.finishParse(claim(second, 'parse'), next.result);
  second.finishPublish(claim(second, 'publish'), [next.publication]);
  assert.deepEqual(first.listPublished()[0].observations, [original]);
  assert.ok(first.listPublished()[0].offer.contributions[0].candidate.sources[0].links.includes(enriched.links[1]));
});

test('recipient-scoped expiration recovery is paged and leaves other chats alone', (t) => {
  const { open, sql, advance } = fixture(t);
  const first = open(), second = open();
  for (let index = 1; index <= 67; index++) publish(first, message(String(index)), '100');
  for (const [owner, chat] of [['mine', '-100'], ['other', '-200']]) {
    first.bindRecipient(owner, chat);
    first.saveProfile(owner, null, { kind: 'native', profile: profile('p') });
  }
  for (let work = first.claimJob('evaluate'); work; work = first.claimJob('evaluate')) first.finishEvaluation(work, evaluation(work));
  for (let index = 1; index <= 67; index++) assert.ok(first.claimDelivery('-100'));
  assert.ok(first.claimDelivery('-200'));
  advance(1000);
  assert.equal(second.claimDelivery('-100')?.priorUnknownAcceptance, true);
  const db = sql();
  assert.equal(db.prepare("SELECT count(*) FROM delivery WHERE recipient='-100' AND state='leased' AND unknown_acceptance=0").pluck().get(), 2);
  assert.equal(db.prepare("SELECT count(*) FROM delivery WHERE recipient='-200' AND state='leased' AND unknown_acceptance=0").pluck().get(), 1);
});

test('database triggers fence stale clients from inserting unbound work or allocating batchless leases', (t) => {
  const { open, sql } = fixture(t);
  const store = open();
  publish(store, message('1'), '100');
  store.bindRecipient('owner', '-100');
  store.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  const job = claim(store, 'evaluate');
  store.finishEvaluation(job, evaluation(job));
  const db = sql();
  assert.throws(() => db.exec(`INSERT INTO delivery(id,owner,recipient,version,cohort,state,run_after,created)
    SELECT 'unsafe',owner,'-200',version,cohort,'pending',run_after,created FROM delivery`), /owner binding/);
  assert.throws(() => db.exec("UPDATE delivery SET state='leased',token='old',expires=1"), /requires current storage/);
  assert.equal(store.claimDelivery()?.recipient.chatId, '-100');
});

function predecessorFixture(t: TestContext, version: 2 | 3 | 4 | 5 | 6, seed: (store: TravelStore) => void, draft = false) {
  const latest = fixture(t), previous = fixture(t);
  seed(latest.open());
  const db = previous.sql();
  db.pragma('foreign_keys = OFF');
  legacy(db, 'current');
  legacyRows(db, 'tours');
  legacyReceipt(db, 4);
  installStorageTables(db, draft ? 3 : version);
  db.prepare('ATTACH DATABASE ? AS latest').run(latest.path);
  if (draft) {
    const runtimeTables = version === 4 ? ['runtime_text_parser', 'delivery_quiet']
      : ['runtime_text_parser', 'delivery_quiet', 'observation_associations', 'observation_duplicates'];
    for (const name of runtimeTables) {
      const entry = db.prepare('SELECT sql FROM latest.sqlite_schema WHERE name=?').get(name) as { sql: string };
      db.exec(entry.sql);
    }
  }
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name NOT IN ('tours','sent_notifications','sqlite_sequence')`).pluck().all() as string[];
  for (const table of tables) {
    const columns = (db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table) as string[]).join(',');
    // The names come from the installed predecessor schema.
    db.exec(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM latest.${table}`);
  }
  db.exec('DETACH DATABASE latest');
  db.pragma(`user_version = ${version}`);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  return { ...previous, db };
}

for (const [version, draft] of [[4, false], [5, false], [6, false], [4, true], [5, true]] as const) {
  test(`v7 migrates ${draft ? 'runtime draft' : 'standalone'} v${version} with live lease and durable delivery deadlines`, (t) => {
    let lease!: NonNullable<ReturnType<TravelStore['claimDelivery']>>;
    const migrated = predecessorFixture(t, version, (store) => {
      seedMigratedDelivery(store, true);
      lease = store.claimDelivery()!;
      assert.ok(lease);
      store.setRateLimit('-123', new Date(Date.parse(time) + 8_000).toISOString());
    }, draft);
    const { db, open } = migrated;
    const hold = Date.parse(time) + 8_000;
    db.prepare('UPDATE delivery SET run_after=? WHERE id=?').run(hold, lease.itemId);
    if (draft) {
      db.prepare('INSERT INTO runtime_text_parser VALUES (1,?)').run('p1');
      db.prepare('INSERT INTO delivery_quiet VALUES (?,?)').run(lease.itemId, hold + 1000);
    }
    const price = db.prepare('SELECT id,version,data FROM observations').get() as { id: string; version: string; data: string };
    if (draft) {
      db.prepare('UPDATE observations SET capture_key=? WHERE id=?').run('draft-capture-key', price.id);
      db.prepare(`INSERT INTO observations(id,version,observed,data)
        SELECT 'legacy-duplicate',version,observed,json_set(data,'$.id','legacy-duplicate') FROM observations WHERE id=?`).run(price.id);
    }
    const store = open();
    assert.equal(db.pragma('user_version', { simple: true }), 10);
    assert.deepEqual(db.prepare('SELECT token,expires,batch,run_after FROM delivery WHERE id=?').get(lease.itemId), {
      token: lease.token, expires: Date.parse(lease.expiresAt), batch: lease.batchId, run_after: hold,
    });
    assert.equal(db.prepare("SELECT deadline FROM rate_limits WHERE scope='recipient:-123'").pluck().get(), hold);
    if (draft) {
      assert.equal(db.prepare('SELECT until FROM delivery_quiet WHERE item=?').pluck().get(lease.itemId), hold + 1000);
      assert.equal(db.prepare('SELECT parser FROM runtime_text_parser').pluck().get(), 'p1');
      assert.equal(db.prepare("SELECT canonical FROM observation_duplicates WHERE observation='legacy-duplicate'").pluck().get(), price.id);
    }
    assert.deepEqual(store.getOffer(price.version)?.observations.map(({ id }) => id), [price.id]);
    assert.deepEqual(db.prepare('SELECT data FROM observations WHERE id=?').pluck().get(price.id), price.data);
    const receipt = { status: 'receipt' as const, messageId: '44', receivedAt: time };
    assert.equal(store.settleDelivery(lease, receipt), true);
    assert.equal(store.settleDelivery(lease, receipt), false);
    assert.deepEqual(store.getDeliveryOutcome('legacy-owner', lease.itemId)?.outcome, receipt);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
}

for (const state of ['quiet-only', 'rejected-retry', 'unknown-retry'] as const) {
  test(`v7 separates a recognized v6 quiet deadline and conserves the ${state} retry floor`, (t) => {
    const openedAt = Date.parse(time);
    const quietEnd = openedAt + 3_600_000;
    const retryAt = openedAt + 500;
    const { db, open, advance } = predecessorFixture(t, 6, (store) => {
      seedMigratedDelivery(store, true);
      const quiet = profile('quiet');
      quiet.notifications = { timeZone: 'UTC', mode: { kind: 'digest', localTime: '18:00' },
        quietHours: { start: '23:00', end: '01:00' } };
      store.saveProfile('legacy-owner', null, { kind: 'native', profile: quiet });
      const job = claim(store, 'evaluate');
      assert.equal(store.finishEvaluation(job, evaluation(job)), true);
    });
    if (state !== 'quiet-only') {
      db.prepare('UPDATE delivery SET attempts=1,unknown_acceptance=?,outcome=?').run(
        state === 'unknown-retry' ? 1 : 0, JSON.stringify({ status: 'retry', reason: 'server',
          acceptance: state === 'unknown-retry' ? 'unknown' : 'rejected', availableAt: new Date(retryAt).toISOString() }));
    }
    db.prepare('UPDATE delivery SET run_after=?').run(quietEnd);
    const store = open();
    const ambiguous = state === 'unknown-retry';
    assert.deepEqual(db.prepare('SELECT until FROM delivery_quiet').all(), ambiguous ? [] : [{ until: quietEnd }]);
    assert.ok(store.deleteProfile('legacy-owner', 'quiet', 1));
    if (state !== 'quiet-only') {
      assert.equal(store.claimDelivery(), null);
      advance(ambiguous ? quietEnd - openedAt : retryAt - openedAt);
    }
    assert.deepEqual(store.claimDelivery()?.matches.map(({ profileId }) => profileId), ['p']);
  });
}

test('runtime migration rolls back DDL and data after an actual SQLite capture rewrite fault', (t) => {
  const { db, open } = predecessorFixture(t, 6, (store) => seedMigratedDelivery(store, true));
  const original = db.prepare('SELECT id,capture_key FROM observations').all();
  db.exec(`CREATE TRIGGER migration_fault BEFORE UPDATE OF capture_key ON observations
    BEGIN SELECT raise(ABORT,'capture rewrite fault'); END`);
  assert.throws(open, /capture rewrite fault/);
  assert.equal(db.pragma('user_version', { simple: true }), 6);
  assert.deepEqual(db.prepare('SELECT id,capture_key FROM observations').all(), original);
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_schema WHERE name='runtime_text_parser'").pluck().get(), 0);
  db.exec('DROP TRIGGER migration_fault');
  open();
  assert.equal(db.pragma('user_version', { simple: true }), 10);
});

test('runtime migration rejects partial and malformed draft markers before any upgrade', (t) => {
  const { db, open } = predecessorFixture(t, 5, () => {}, true);
  db.exec('DROP TABLE observation_duplicates');
  assert.throws(open, /runtime storage schema/);
  db.exec('CREATE TABLE observation_duplicates(observation TEXT,canonical TEXT)');
  assert.throws(open, /versioned storage schema/);
  assert.equal(db.pragma('user_version', { simple: true }), 5);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='legacy_parse_identities'").get(), undefined);
});

function seedMigratedDelivery(store: TravelStore, bind: boolean): void {
  publish(store, message('1'), '100');
  if (bind) store.bindRecipient('legacy-owner', '-123');
  store.saveProfile('legacy-owner', null, { kind: 'native', profile: profile('p') });
  const job = claim(store, 'evaluate');
  store.finishEvaluation(job, evaluation(job));
}

function forcePredecessorRecipient(db: Database.Database, chat: string): string {
  const version = db.prepare('SELECT version FROM delivery').pluck().get() as string;
  const id = key('delivery', ['telegram', chat], version);
  db.prepare("UPDATE delivery SET id=?,recipient=?,state='pending'").run(id, chat);
  db.prepare('UPDATE delivery_matches SET item=?').run(id);
  return id;
}

test('a zero-attempt quarantine keeps its audit links while a different owner sends to the same chat', (t) => {
  const { db, open } = predecessorFixture(t, 2, (store) => seedMigratedDelivery(store, true));
  const auditId = forcePredecessorRecipient(db, '-999');
  const store = open();
  assert.equal(store.claimDelivery('-999'), null);
  const old = store.getDeliveryOutcome('legacy-owner', auditId);
  assert.equal(old?.state, 'quarantined');
  store.bindRecipient('new-owner', '-999');
  store.saveProfile('new-owner', null, { kind: 'native', profile: profile('p') });
  const job = claim(store, 'evaluate');
  const result = evaluation(job);
  store.finishEvaluation(job, result);
  const item = open().claimDelivery('-999')!;
  assert.notEqual(item.itemId, auditId);
  assert.deepEqual(item.matches.map(({ matchId }) => matchId), [result.match.matchId]);
  assert.deepEqual(store.getDeliveryOutcome('legacy-owner', auditId), old);
});

test('the v2 binder delete sequence cannot strand recovered waiting work', (t) => {
  const { db, open } = predecessorFixture(t, 2, (store) => seedMigratedDelivery(store, false));
  const auditId = forcePredecessorRecipient(db, '-999');
  const store = open();
  db.transaction(() => {
    db.exec("INSERT INTO bindings VALUES ('legacy-owner','-999')");
    db.prepare(`INSERT OR IGNORE INTO delivery_matches SELECT ?,m.owner,m.profile,m.revision,m.version,
      m.generation,m.links,m.ready,m.priority,m.digest_window FROM delivery d JOIN delivery_matches m ON m.item=d.id
      WHERE d.state='waiting'`).run(auditId);
    db.exec("DELETE FROM delivery_matches WHERE item IN (SELECT id FROM delivery WHERE state='waiting')");
    db.exec("DELETE FROM delivery WHERE state='waiting'");
  }).immediate();
  assert.equal(store.bindRecipient('legacy-owner', '-999'), 1);
  assert.equal(open().claimDelivery()?.recipient.chatId, '-999');
  assert.equal(store.getDeliveryOutcome('legacy-owner', auditId)?.state, 'quarantined');
});

test('mixed migrated waiting links transfer once across receipts and rebinding while quarantine remains an audit', (t) => {
  const { db, open } = predecessorFixture(t, 2, (store) => {
    seedMigratedDelivery(store, false);
    store.saveProfile('legacy-owner', null, { kind: 'native', profile: profile('dormant') });
    const job = claim(store, 'evaluate');
    assert.ok(store.finishEvaluation(job, evaluation(job)));
  });
  const auditId = forcePredecessorRecipient(db, '-999');
  const migrated = open();
  const audit = migrated.getDeliveryOutcome('legacy-owner', auditId);
  assert.equal(audit?.state, 'quarantined');
  assert.ok(migrated.deleteProfile('legacy-owner', 'dormant', 1));
  assert.equal(migrated.bindRecipient('legacy-owner', '-123'), 1);
  const sent = migrated.claimDelivery('-123')!;
  assert.deepEqual(sent.matches.map(link => link.profileId), ['p']);
  const receipt = { status: 'receipt' as const, messageId: '81', receivedAt: time };
  assert.ok(migrated.settleDelivery(sent, receipt));
  assert.equal(db.prepare('SELECT binding_recovered FROM delivery WHERE id=?').pluck().get(auditId), 1);
  // A v8 database from the older binder can still have an unmarked audit after the receipt.
  db.prepare('UPDATE delivery SET binding_recovered=0 WHERE id=?').run(auditId);

  const reopened = open();
  assert.equal(reopened.bindRecipient('legacy-owner', '-999'), 0);
  assert.equal(reopened.claimDelivery('-999'), null);
  assert.deepEqual(reopened.getDeliveryOutcome('legacy-owner', sent.itemId)?.outcome, receipt);
  assert.deepEqual(reopened.getDeliveryOutcome('legacy-owner', auditId), audit);
  assert.deepEqual(db.prepare('SELECT profile FROM delivery_matches WHERE item=? ORDER BY profile').pluck().all(auditId), ['dormant', 'p']);
  assert.deepEqual(db.prepare(`SELECT m.profile FROM delivery_matches m JOIN delivery d ON m.item=d.id
    WHERE d.state='waiting'`).pluck().all(), ['dormant']);
});

test('C health omits aged dormant waiting rows from unbound readiness but retains their storage counts', (t) => {
  const { open, advance } = fixture(t);
  const storage = open();
  seedMigratedDelivery(storage, false);
  const store = sqliteTravelStore(storage);
  const [card] = storage.listOwnerOffers('legacy-owner').offers;
  advance(360_000);
  const health = () => store.health(Date.parse(time) + 360_000);
  assert.equal(health().deliveryUnbound, 1);
  assert.equal(health().oldestPendingAgeMs, 360_000);
  assert.ok(storage.setOwnerPreference('legacy-owner', card.offer.logicalOfferId, { dismissed: true }));
  assert.equal(storage.bindRecipient('legacy-owner', '-123'), 0);
  assert.equal(health().deliveryUnbound, 0);
  assert.equal(health().oldestPendingAgeMs, undefined);
  assert.equal(storage.health().delivery.find(({ state }) => state === 'waiting')?.count, 1);
  assert.ok(storage.setOwnerPreference('legacy-owner', card.offer.logicalOfferId, { dismissed: false }));
  assert.equal(health().deliveryUnbound, 1);
  assert.equal(storage.bindRecipient('legacy-owner', '-123'), 1);
  assert.equal(health().deliveryUnbound, 0);
  assert.equal(health().deliveryPending, 1);
});

test('v4 quarantined zero deadlines acquire an unknown outcome and lose their unusable token', (t) => {
  const { db, open } = predecessorFixture(t, 4, (store) => seedMigratedDelivery(store, true));
  db.exec(`UPDATE delivery SET state='quarantined',attempts=1,binding_provenance='uncertain',
    expires=0,token='obsolete',batch=NULL`);
  const store = open();
  assert.equal(store.claimDelivery(), null);
  assert.equal(store.health().unknownAcceptance, 1);
  assert.deepEqual(db.prepare('SELECT state,token,expires,batch FROM delivery').get(),
    { state: 'quarantined', token: null, expires: null, batch: null });
  const item = db.prepare('SELECT id FROM delivery').pluck().get() as string;
  assert.deepEqual(store.getDeliveryOutcome('legacy-owner', item)?.outcome,
    { status: 'terminal', reason: 'legacy-lease-deadline-lost', acceptance: 'unknown' });
});

test('a migrated text parse keeps its candidate provenance while real structured intake gets the original namespace', (t) => {
  const raw = message('1');
  const original = priced(raw, '100', 'structured:fixture').result;
  const revision = sourceRevisionKey(raw.revision);
  const { db, open } = predecessorFixture(t, 2, (store) => {
    store.ingest(raw, 'p1');
    store.finishParse(claim(store, 'parse'), priced(raw).result);
  });
  const payload = { revisionKey: revision, parserVersion: original.parserVersion };
  db.prepare('UPDATE parse_results SET parser=?,result=?').run(original.parserVersion, JSON.stringify(original));
  for (const kind of ['parse', 'publish']) {
    db.prepare('UPDATE jobs SET id=?,payload=? WHERE kind=?').run(key(kind, payload), JSON.stringify(payload), kind);
  }
  const first = open(), second = open();
  const archive = first.getLegacyParseResult(revision, original.parserVersion)!;
  assert.equal(archive.reason, 'legacy-reserved-text-parser');
  assert.deepEqual(archive.result, JSON.parse(JSON.stringify(original)));
  assert.equal(first.getParseResult(revision, archive.storageParser)?.parserVersion, archive.storageParser);
  assert.equal(first.claimJob('publish'), null);
  const structured = { revision: raw.revision, parserVersion: original.parserVersion, status: 'success' as const, candidates: [] };
  second.ingestStructured({ ...raw, structuredFacts: { 'trip.kind': 'hotel' } }, structured);
  assert.equal(claim(first, 'publish').payload.parserVersion, original.parserVersion);
  assert.deepEqual(first.getParseResult(revision, original.parserVersion), JSON.parse(JSON.stringify(structured)));
  assert.deepEqual(second.getLegacyParseResult(revision, original.parserVersion), archive);
});

test('historical observation and exact variant resolve the archived candidate without changing anchorless identity', (t) => {
  const revision = message('1');
  const raw = { ...revision, structuredFacts: { 'hotel.offer': '80' } };
  const label = 'structured:legacy-text';
  const original = priced(raw, '100', label);
  const oldSource = original.publication.offer.contributions[0];
  delete oldSource.candidate.identity;
  original.publication.offer.logicalOfferId = candidateOfferKey(oldSource);
  let published!: NonNullable<ReturnType<TravelStore['getOffer']>>;
  const { db, open } = predecessorFixture(t, 4, (store) => {
    store.ingestStructured(raw, original.result);
    store.finishPublish(claim(store, 'publish'), [original.publication]);
    published = store.listPublished()[0];
  });
  const revisionKey = sourceRevisionKey(raw.revision);
  const payload = { revisionKey, parserVersion: label };
  const legacyJobId = key('parse', payload);
  db.prepare(`INSERT INTO jobs(id,kind,payload,state,run_after,created,attempts,charged)
    VALUES (?,'parse',?,'done',0,0,1,1)`).run(legacyJobId, JSON.stringify({ ...payload, parserVersion: 'p1' }));
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), legacyJobId);
  const upgraded = open();
  upgraded.saveProfile('owner', null, { kind: 'native', profile: profile('p') });
  const bridge = sqliteTravelStore(upgraded);
  const evaluation = bridge.claimWork({ kind: 'evaluate', now: Date.parse(time), leaseMs: 1000 });
  assert.ok(evaluation?.kind === 'evaluate');
  const reference = evaluation.input.history?.reference;
  assert.ok(reference);
  const facts = evaluation.input.history?.committed(reference);
  assert.ok(facts);
  assert.equal(facts.parse.parserVersion, label);
  assert.match(facts.storageRef!.parserVersion, /^legacy-storage:/);
  assert.equal(facts.observation.id, published.observations[0].id);
  assert.deepEqual(facts.observation.source, published.observations[0].source);
  const replacement = priced(raw, '80', label);
  const newSource = replacement.publication.offer.contributions[0];
  delete newSource.candidate.identity;
  replacement.publication.offer.logicalOfferId = candidateOfferKey(newSource);
  upgraded.ingestStructured(raw, replacement.result);
  upgraded.finishPublish(claim(upgraded, 'publish'), [replacement.publication]);
  const oldObservation = published.observations[0];
  const historical = upgraded.getOffer(published.offer.versionId)!;
  assert.deepEqual(historical, published);
  assert.equal(historical.offer.logicalOfferId, candidateOfferKey(historical.offer.contributions[0]));
  const oldResolution = upgraded.resolveObservationCandidate(oldObservation.id)!;
  assert.deepEqual(upgraded.resolveVariantCandidate(historical.offer, 0), oldResolution);
  assert.deepEqual(oldResolution.source, oldObservation.source);
  assert.match(oldResolution.storageRef.parserVersion, /^legacy-storage:/);
  const archived = upgraded.getParseResult(revisionKey, oldResolution.storageRef.parserVersion)!;
  assert.ok(archived.status !== 'retryable-failure');
  assert.deepEqual(archived.candidates[oldResolution.storageRef.candidateIndex], oldObservation.source.candidate);
  const current = upgraded.listPublished()[0];
  assert.equal(upgraded.resolveObservationCandidate(current.observations[0].id)?.storageRef.parserVersion, label);
  assert.equal(upgraded.resolveVariantCandidate(current.offer, 0)?.storageRef.parserVersion, label);
});

test('historical-prefix v2 jobs are quarantined before charge and old fences cannot settle', (t) => {
  const raw = message('1');
  const reserved = 'legacy-storage:historical-fixture';
  const { db, open } = predecessorFixture(t, 2, (store) => {
    store.ingest(raw, 'queued');
    store.ingest(message('2'), 'in-flight');
    claim(store, 'parse');
  });
  const rows = db.prepare('SELECT id,payload,token FROM jobs').all() as { id: string; payload: string; token: string | null }[];
  for (const row of rows) {
    db.prepare('UPDATE jobs SET payload=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(row.payload), parserVersion: reserved }), row.id);
  }
  const before = db.prepare('SELECT attempts,charged FROM jobs ORDER BY id').all();
  const upgraded = open();
  assert.equal(upgraded.claimJob('parse'), null);
  assert.deepEqual(db.prepare('SELECT attempts,charged FROM jobs ORDER BY id').all(), before);
  assert.deepEqual(db.prepare('SELECT DISTINCT state,reason,token,expires FROM jobs').all(),
    [{ state: 'degraded', reason: 'reserved-historical-parser-namespace', token: null, expires: null }]);
  const inFlight = rows.find(({ token }) => token)!;
  assert.equal(upgraded.finishParse({ id: inFlight.id, token: inFlight.token! }, priced(raw, '100', reserved).result), false);
  assert.throws(() => db.exec("UPDATE jobs SET state='leased'"), /Historical parser work/);
  upgraded.ingest(message('3'), 'p1');
  const live = claim(upgraded, 'parse');
  db.prepare("UPDATE jobs SET payload=json_set(payload,'$.parserVersion',?) WHERE id=?").run(reserved, live.id);
  assert.equal(upgraded.finishParse(live, priced(message('3'), '100', reserved).result), false);
});
