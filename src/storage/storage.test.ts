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
  candidateOfferKey, sourceRevisionKey } from '../domain';
import { installStorageTables } from './schema';
import { key } from './identity';
import { TravelStore, type JobClaim, type Publication } from './index';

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
  assert.equal(db.pragma('user_version', { simple: true }), 11);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal((db.prepare('SELECT count(*) AS n FROM inbox').get() as { n: number }).n, 1);
  assert.equal((db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n, 1);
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
  db.exec('DROP TABLE tez_ignores; DROP TABLE tez_alerts; DROP TABLE tez_search_quotes; PRAGMA user_version=9');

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
  assert.equal(db.pragma('user_version', { simple: true }), 11);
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
