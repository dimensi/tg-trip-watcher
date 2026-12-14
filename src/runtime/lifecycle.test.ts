import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Api, TelegramClient } from 'telegram';
import { ConnectionTCPAbridged, MTProtoSender, UpdateConnectionState } from 'telegram/network';
import { AuthKey } from 'telegram/crypto/AuthKey';
import { MemorySession } from 'telegram/sessions';
import { Logger, LogLevel } from 'telegram/extensions/Logger';
import { FloodWaitError } from 'telegram/errors';
import { invoke } from 'telegram/client/users';
import { returnBigInt } from 'telegram/Helpers';
import { TourDatabase } from '../db';
import { iso, now, parsed, raw } from '../services/travelTestFixtures';
import { TravelStore } from '../storage';
import { createSessionConnection } from '../telegram/session';
import type { TelegramSourceClient } from '../telegram/sourceAdapter';
import { createTravelLifecycle, type TravelLifecycleOptions, type TravelSession } from './lifecycle';

const channelId = returnBigInt('9007199254740993');
const alias = '@offline_private_channel';
const contents = 'private post fixture https://example.invalid/private';
const stream = 'telegram.mtproto:-1009007199254740993:difference';
type Client = TelegramSourceClient & { destroy(): Promise<void> };
type Options = TravelLifecycleOptions<Client>;

class OfflineClient {
  readonly handlers = new Set<(update: unknown) => void>();
  floodSleepThreshold = 60;
  adds = 0;
  destroys = 0;
  beforeResolve?: () => Promise<void>;
  beforeInvoke?: (request: object) => Promise<void>;
  onDestroy?: () => void;

  get port() { return this as unknown as Client; }

  async destroy() {
    this.destroys++;
    this.onDestroy?.();
  }

  async getEntity(name: string) {
    await this.beforeResolve?.();
    if (name !== alias && name !== '@offline_same_peer') throw new Error(contents);
    return new Api.Channel({ id: channelId, date: Math.floor(now / 1000), username: alias.slice(1),
      title: contents, photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(17) });
  }

  addEventHandler(callback: (update: unknown) => void) {
    this.adds++;
    this.handlers.add(callback);
  }

  removeEventHandler(callback: (update: unknown) => void) { this.handlers.delete(callback); }

  emit(id: number) {
    const message = new Api.Message({ id, date: Math.floor(now / 1000),
      peerId: new Api.PeerChannel({ channelId }), message: contents });
    const update = new Api.UpdateNewChannelMessage({ message, pts: 110 + id, ptsCount: 1 });
    for (const handler of this.handlers) handler(update);
  }

  async invoke(request: object) {
    await this.beforeInvoke?.(request);
    if (request instanceof Api.channels.GetFullChannel) {
      return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({
        id: channelId, pts: 100, about: '', readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
        chatPhoto: new Api.PhotoEmpty({ id: returnBigInt(1) }), notifySettings: new Api.PeerNotifySettings({}), botInfo: [],
      }), chats: [], users: [] });
    }
    if (request instanceof Api.messages.GetHistory) return new Api.messages.Messages({ messages: [], chats: [], users: [] });
    if (request instanceof Api.updates.GetChannelDifference) {
      return new Api.updates.ChannelDifferenceEmpty({ pts: request.pts, final: true });
    }
    throw new Error('Unexpected offline RPC');
  }
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3_000;
  while (!await check()) {
    assert.ok(Date.now() < end, 'Timed out waiting for offline lifecycle state');
    await pause(3);
  }
}

function sessions(initial?: OfflineClient) {
  let saved = initial;
  let attempts = 0;
  const manager = createSessionConnection(key => {
    attempts++;
    return key === 'owner' ? saved?.port ?? null : null;
  }, async () => true, () => assert.fail('Offline authorization unexpectedly failed'));
  const session: TravelSession<Client> = {
    acquire: () => manager.acquire('owner'),
    activate: (client, start) => manager.activate(client, 'owner', start),
    release: manager.release,
    shutdown: manager.shutdown,
    settled: manager.settled,
  };
  return { session, save(client: OfflineClient) { saved = client; }, attempts: () => attempts,
    async onboard(start: (client: Client) => Promise<void>) {
      const client = await session.acquire();
      assert.ok(client);
      await session.activate(client, start);
    },
  };
}

function fixture(t: TestContext, overrides: Partial<Options> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'travel-life-'));
  const path = join(dir, 'runtime.sqlite');
  const options: Options = {
    databasePath: path, session: sessions().session, source: { initialLookbackIds: 2, reconcileIntervalMs: 30_000 },
    tickIntervalMs: 5, stopTimeoutMs: 35, sourceDrainGraceMs: 5,
    dependencies: {
      parser: { version: 'fixture-1', async parse({ revision }) {
        return { status: 'result', result: { status: 'success', parserVersion: 'fixture-1', revision, candidates: [] } };
      } },
      intelligence: { evaluate() { throw new Error('Unexpected offline estimate'); } },
      delivery: { async send() { throw new Error('Unexpected offline delivery'); } },
    },
    ...overrides,
  };
  const runtimes: ReturnType<typeof createTravelLifecycle<Client>>[] = [];
  const create = (changes: Partial<Options> = {}) => {
    const runtime = createTravelLifecycle({ ...options, ...changes });
    runtimes.push(runtime);
    return runtime;
  };
  t.after(async () => {
    try {
      for (const runtime of runtimes.reverse()) await runtime.stop(1_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  function sql<T>(action: (db: Database.Database) => T): T {
    const db = new Database(path, { fileMustExist: true });
    try { return action(db); } finally { db.close(); }
  }
  const checkpoint = () => sql(db =>
    db.prepare('SELECT cursor, token FROM history WHERE stream=?').get(stream) as { cursor: string; token: string | null } | undefined);
  return { path, options, create, sql, checkpoint, socket: join(dir, 'ops.sock'),
    count: (table: 'inbox' | 'parse_results') => sql(db =>
      (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count),
  };
}

test('settled partial parses and isolated bad posts remain diagnostic while provider retries fail readiness', async t => {
  const f = fixture(t);
  const runtime = f.create({
    operations: { required: ['db', 'queue', 'parser'] },
    pipeline: { baseRetryMs: 20_000, maxRetryMs: 20_000 },
    dependencies: { ...f.options.dependencies, parser: {
      version: 'fixture-1',
      async parse(message) {
        switch (message.revision.post.peerId) {
          case '1':
            return { status: 'result', result: { ...parsed(message), status: 'partial', issues: ['fixture-partial'] } };
          case '2':
            return { status: 'invalid-output' };
          default:
            return { status: 'retry', reason: 'provider' };
        }
      },
    } },
  });
  await runtime.start();
  const app = runtime.application();
  app.acceptMessage(raw('1'));
  app.acceptMessage(raw('2'));
  await until(() => {
    const queue = runtime.health().pipeline?.queue;
    return queue?.partial === 1 && queue.projectionPartial === 1 && queue.quarantined === 1;
  });
  assert.equal((await runtime.operations.readiness()).ready, true);
  assert.equal(runtime.health().pipeline?.queue.terminalParseReasons?.['invalid-output'], 1);
  app.acceptMessage(raw('3'));
  await until(() => runtime.health().pipeline?.queue.parseRetrying === 1);
  const readiness = await runtime.operations.readiness();
  assert.equal(readiness.ready, false);
  assert.equal(readiness.status.parser, 'degraded');
});

const overSocket = (socketPath: string, path: string) => new Promise<number>((resolve, reject) => {
  get({ socketPath, path, agent: false }, response => {
    response.resume();
    response.once('end', () => resolve(response.statusCode!));
  }).once('error', reject);
});

test('explicit start retains offline queue, coexists with TourDatabase, and attaches only through G onboarding', async t => {
  const f = fixture(t);
  const g = sessions();
  const runtime = f.create({ session: g.session, tickIntervalMs: 30_000 });
  assert.equal(existsSync(f.path), false);
  assert.equal(runtime.operations.live(), false);
  await runtime.configureChannels([alias]);
  assert.equal(runtime.start(), runtime.start());
  await runtime.start();
  assert.equal(g.attempts(), 1);
  assert.equal(runtime.health().source.authorization, 'waiting');
  assert.equal((await runtime.operations.readiness()).status.source, 'unavailable');

  const legacy = new TourDatabase(f.path);
  t.after(() => legacy.close());
  legacy.saveTour({ sourceChannel: alias, messageId: 1, text: contents },
    { destination: 'offline', departureCities: [], dateStart: '2026-12-01', confidence: 1 }, true);

  const first = new OfflineClient();
  g.save(first);
  await Promise.all([g.onboard(runtime.onAuthorized), g.onboard(runtime.onAuthorized)]);
  await until(async () => (await runtime.operations.readiness()).ready);
  assert.equal(first.floodSleepThreshold, 0);
  assert.equal(first.handlers.size, 1);

  const competing = new OfflineClient();
  g.save(competing);
  assert.equal(await g.session.acquire(), first.port);
  await assert.rejects(runtime.onAuthorized(competing.port), /unavailable/);
  assert.equal(competing.handlers.size, 0);
  await assert.rejects(runtime.configureChannels(['@unknown_private']), /configuration failed/);
  assert.equal(first.handlers.size, 1);
  assert.equal((await runtime.operations.readiness()).status.source, 'degraded');
  await Promise.all([runtime.configureChannels([alias]), runtime.configureChannels(['@offline_same_peer'])]);
  assert.equal(first.adds, 1);
  first.emit(42);
  await until(() => f.count('inbox') === 1);
  assert.equal(f.count('parse_results'), 0);
  await runtime.configureChannels([]);
  assert.equal(first.handlers.size, 0);
  assert.equal(runtime.health().source.attached, true);
  assert.equal((await runtime.operations.readiness()).status.source, 'disabled');

  await runtime.detachSession(first.port);
  assert.equal(first.destroys, 1);
  assert.equal(first.floodSleepThreshold, 60);
  const replacement = new OfflineClient();
  g.save(replacement);
  await runtime.configureChannels([alias]);
  await g.onboard(runtime.onAuthorized);
  assert.equal(replacement.handlers.size, 1);
  const entered = gate();
  const rpc = gate();
  replacement.beforeResolve = () => { entered.open(); return rpc.wait; };
  replacement.onDestroy = rpc.open;
  const reload = assert.rejects(runtime.configureChannels(['@offline_same_peer']), /configuration failed/);
  await entered.wait;
  assert.equal(replacement.handlers.size, 1);
  assert.equal(await runtime.stop(500), 'stopped');
  await reload;
  assert.equal(replacement.handlers.size, 0);
  assert.equal(replacement.destroys, 1);
  assert.equal(legacy.listTours().length, 1);
  assert.deepEqual(JSON.parse(f.checkpoint()!.cursor), { kind: 'difference-pts', pts: 100 });

  const restarted = f.create({ channels: [alias] });
  await restarted.start();
  await until(() => f.count('parse_results') === 1);
  assert.equal(restarted.health().source.authorization, 'waiting');
  assert.equal(legacy.listTours().length, 1);
  const metrics = runtime.operations.metrics() + restarted.operations.metrics();
  assert.match(metrics, /component="source",outcome="failure"} [1-9]/);
  assert.match(metrics, /component="queue",outcome="success"} [1-9]/);
  for (const secret of [alias, channelId.toString(), contents, 'example.invalid']) assert.ok(!metrics.includes(secret));
});

test('uncertain Telegram checkpoint is recognized on restart and persists separately from queue and pipeline health', async t => {
  const f = fixture(t);
  const seed = f.create();
  await seed.start();
  await seed.stop();
  f.sql(db => db.prepare('INSERT INTO history VALUES (?, ?, 1, NULL, NULL)')
    .run(stream, JSON.stringify({ kind: 'difference-pts', pts: 100, intake: 'previous-process' })));

  const client = new OfflineClient();
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await until(() => runtime.health().source.coverageGap && JSON.parse(f.checkpoint()!.cursor).coverageGap === true);
  assert.equal(runtime.health().queuePressure, 'normal');
  assert.deepEqual(runtime.health().pipeline!.reasons, []);
  assert.equal((await runtime.operations.readiness()).status.source, 'degraded');
  await runtime.stop();
  assert.equal(JSON.parse(f.checkpoint()!.cursor).coverageGap, true);
  assert.equal(JSON.parse(f.checkpoint()!.cursor).intake, undefined);
  assert.equal(f.checkpoint()!.token, null);
});

test('stop during G boot activation unblocks alias resolution via owned transport release', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const entered = gate();
  const rpc = gate();
  client.beforeResolve = () => { entered.open(); return rpc.wait; };
  client.onDestroy = rpc.open;
  const g = sessions(client);
  const runtime = f.create({ session: g.session, channels: [alias] });
  await runtime.start();
  await entered.wait;
  const update = assert.rejects(runtime.configureChannels(['@offline_same_peer']), /stopping/);
  assert.equal(await runtime.stop(500), 'stopped');
  await update;
  assert.equal(client.handlers.size, 0);
  assert.equal(client.adds, 0);
  assert.equal(client.destroys, 1);
  await assert.rejects(runtime.start(), /stopping/);
  assert.equal(await runtime.stop(), 'stopped');
});

test('stop fences late acquire and releases its client without activating it', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const acquire = gate();
  let releases = 0;
  const runtime = f.create({ session: {
    async acquire() { await acquire.wait; return client.port; },
    async activate() { assert.fail('Activation after stop'); },
    async release() { releases++; await client.destroy(); },
    async shutdown() {},
    async settled() { return true; },
  }, channels: [alias] });
  await runtime.start();
  assert.equal(await runtime.stop(5), 'cleanup-in-progress');
  acquire.open();
  assert.equal(await runtime.closed(), 'stopped');
  assert.equal(releases, 1);
  assert.equal(client.adds, 0);
});

test('socket stays available during bounded shutdown until both stalled source and detached parse settle', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const g = sessions(client);
  const entered = gate();
  const rpc = gate();
  const providerEntered = gate();
  const provider = gate();
  t.after(() => { rpc.open(); provider.open(); });
  client.beforeInvoke = request => {
    if (request instanceof Api.channels.GetFullChannel) { entered.open(); return rpc.wait; }
    return Promise.resolve();
  };
  let providerSignal: AbortSignal | undefined;
  let closes = 0;
  const close = TravelStore.prototype.close;
  t.mock.method(TravelStore.prototype, 'close', function (this: TravelStore) {
    closes++;
    close.call(this);
  });
  const runtime = f.create({ session: g.session, channels: [alias], operations: { socketPath: f.socket },
    dependencies: { ...f.options.dependencies, parser: { version: 'fixture-1', async parse({ revision }, { signal }) {
      providerSignal = signal;
      providerEntered.open();
      await provider.wait;
      return { status: 'result', result: { status: 'success', parserVersion: 'fixture-1', revision, candidates: [] } };
    } } },
  });
  await runtime.start();
  await entered.wait;
  runtime.application().acceptMessage(raw());
  await providerEntered.wait;
  assert.equal(await overSocket(f.socket, '/live'), 200);
  assert.equal(await overSocket(f.socket, '/ready'), 503);
  assert.equal(await runtime.stop(50), 'cleanup-in-progress');
  assert.equal(client.handlers.size, 0);
  assert.equal(client.destroys, 1);
  assert.equal(providerSignal?.aborted, true);
  assert.equal(closes, 0);
  assert.equal(await overSocket(f.socket, '/ready'), 503);
  rpc.open();
  await until(() => f.checkpoint()?.token === null);
  assert.equal(closes, 0);
  provider.open();
  assert.equal(await runtime.closed(), 'stopped');
  assert.equal(await runtime.stop(), 'stopped');
  assert.equal(closes, 1);
  assert.equal(f.checkpoint()!.cursor, null);
  assert.equal(f.count('parse_results'), 0);
  assert.equal(existsSync(f.socket), false);
});

test('failed tick is sanitized and a slow tick cannot claim a second parse lane before completion', async t => {
  const f = fixture(t);
  const slow = gate();
  t.after(slow.open);
  let calls = 0;
  let failClaim = false;
  const runtime = f.create({ pipeline: { parseConcurrency: 2 }, dependencies: { ...f.options.dependencies,
    clock() { if (failClaim) throw new Error(contents); return Date.now(); },
    parser: { version: 'fixture-1', async parse({ revision }) {
      calls++;
      await slow.wait;
      return { status: 'result', result: { status: 'success', parserVersion: 'fixture-1', revision, candidates: [] } };
    } },
  } });
  await runtime.start();
  const db = runtime.application();
  db.acceptMessage(raw('1'));
  await until(() => calls === 1);
  db.acceptMessage(raw('2'));
  await pause(35);
  assert.equal(calls, 1);
  failClaim = true;
  slow.open();
  await until(() => /component="queue",outcome="failure"} [1-9]/.test(runtime.operations.metrics()));
  assert.ok(!runtime.operations.metrics().includes(contents));
  failClaim = false;
  await until(() => calls >= 2 && f.count('parse_results') >= 1);
  assert.equal(await runtime.stop(), 'stopped');
});

test('an in-flight checkpoint CAS finishes before SQLite closes after transport release', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const checkpointEntered = gate();
  const resumeCheckpoint = gate();
  t.after(resumeCheckpoint.open);
  const commit = TravelStore.prototype.commitHistory;
  let gated = false;
  // The production source sink awaits commitHistory. Hold its first CAS before
  // executing the original SQLite transaction to model a delayed sink response.
  t.mock.method(TravelStore.prototype, 'commitHistory', function (
    this: TravelStore, ...args: Parameters<TravelStore['commitHistory']>
  ) {
    if (gated) return commit.apply(this, args);
    gated = true;
    checkpointEntered.open();
    return resumeCheckpoint.wait.then(() => commit.apply(this, args));
  });
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await checkpointEntered.wait;
  assert.equal(await runtime.stop(25), 'cleanup-in-progress');
  assert.equal(client.destroys, 1);
  assert.equal(client.handlers.size, 0);
  assert.equal(f.checkpoint()!.cursor, null);
  resumeCheckpoint.open();
  assert.equal(await runtime.closed(), 'stopped');
  const cursor = JSON.parse(f.checkpoint()!.cursor);
  assert.equal(cursor.kind, 'difference-bootstrap');
  assert.equal(cursor.intake, undefined);
  assert.equal(f.checkpoint()!.token, null);
});

const recipient = '987654321';
const receipt = { status: 'receipt' as const, messageId: '123456789', receivedAt: iso(now) };

function deliveryOptions(send: Options['dependencies']['delivery']['send']): Partial<Options> {
  return {
    operations: { required: ['db', 'parser', 'queue', 'notifications', 'llm'], probes: { llm: () => 'ok' } },
    dependencies: {
      parser: { version: 'fixture-1', async parse(message) { return { status: 'result', result: parsed(message) }; } },
      intelligence: { evaluate({ profileId, offer }) {
        return { match: { matchId: profileId, profileId, versionId: offer.versionId, status: 'eligible',
          reasons: [], estimate: { status: 'unknown', explanation: 'fixture' } },
        score: { status: 'sparse', observationIds: [], explanation: 'fixture' }, drop: { status: 'incomparable' } };
      } },
      delivery: { send },
    },
  };
}

async function queueDelivery(runtime: ReturnType<typeof createTravelLifecycle<Client>>) {
  await runtime.start();
  const app = runtime.application();
  app.changeProfile('owner', { kind: 'upsert', expectedRevision: null, profile: {
    id: 'first', hard: {}, preferred: {}, travelers: [{ id: 'a', role: 'adult',
      age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
    rooms: [{ id: 'r', travelerIds: ['a'] }], notifications: { timeZone: 'UTC', mode: { kind: 'instant' } },
  } });
  app.bindRecipient('owner', recipient);
  app.acceptMessage(raw());
}

test('injected intelligence and F delivery consume C work and emit redacted G outcomes', async t => {
  const f = fixture(t);
  const runtime = f.create(deliveryOptions(async ({ recipient: bound }) => {
    assert.equal(bound.chatId, recipient);
    return receipt;
  }));
  await queueDelivery(runtime);
  await until(() => /component="notifications",outcome="success"} 1/.test(runtime.operations.metrics()));
  assert.equal((await runtime.operations.readiness()).ready, true);
  assert.ok(!runtime.operations.metrics().includes(recipient));
  assert.ok(!runtime.operations.metrics().includes('123456789'));
});

async function prepareWriter(t: TestContext, path: string) {
  const child = spawn(process.execPath, ['--require', './scripts/offline-test.cjs', '-e', `
    const db = new (require('better-sqlite3'))(process.argv[1], {fileMustExist:true});
    process.stdout.write('ready');
    process.stdin.once('data', () => {
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked');
    });
    process.stdin.once('end', () => { db.exec('ROLLBACK'); db.close(); });
  `, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const output = await Promise.race([once(child.stdout, 'data'), exited]);
  assert.equal(String(output[0]), 'ready');
  return async () => {
    const locked = once(child.stdout, 'data');
    child.stdin.write('lock');
    assert.equal(String((await Promise.race([locked, exited]))[0]), 'locked');
    return async () => {
      child.stdin.end();
      assert.equal((await exited)[0], 0);
    };
  };
}

async function holdWriter(t: TestContext, path: string) {
  return (await prepareWriter(t, path))();
}

for (const mode of ['running', 'stopping', 'expired'] as const) {
  test(`cross-process writer contention fences provider receipt settlement when ${mode}`, async t => {
    const ack = gate();
    const entered = gate();
    let sends = 0;
    let time = now;
    const options = deliveryOptions(async () => {
      sends++;
      entered.open();
      await ack.wait;
      return sends === 1 ? receipt : { ...receipt, messageId: '987654322' };
    });
    const f = fixture(t, {
      ...options, dependencies: { ...options.dependencies!, clock: () => time },
      pipeline: { parseTimeoutMs: 200, deliveryTimeoutMs: 5_000, leaseMs: 15_000 },
    });
    const runtime = f.create();
    await runtime.start();
    const lock = await prepareWriter(t, f.path);
    const attempts: { tokens: string[]; outcome: unknown }[] = [];
    const settle = TravelStore.prototype.settleDeliveryBatch;
    let blocked = false;
    t.mock.method(TravelStore.prototype, 'settleDeliveryBatch', function (
      this: TravelStore, ...args: Parameters<TravelStore['settleDeliveryBatch']>
    ) {
      attempts.push({ tokens: args[0].map(lease => lease.token), outcome: args[1] });
      try {
        return settle.apply(this, args);
      } catch (error) {
        if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY') blocked = true;
        throw error;
      }
    });
    await queueDelivery(runtime);
    await entered.wait;
    const unlock = await lock();
    const fence = f.sql(db => db.prepare('SELECT token FROM delivery').pluck().get());
    assert.equal(typeof fence, 'string');
    ack.open();
    await until(() => blocked);
    assert.deepEqual(attempts[0], { tokens: [fence], outcome: receipt });
    if (mode !== 'running') assert.equal(await runtime.stop(15), 'cleanup-in-progress');
    if (mode === 'expired') time += 30_000;
    await unlock();
    if (mode !== 'running') assert.equal(await runtime.closed(), 'stopped');
    const outcome = () => f.sql(db => db.prepare('SELECT outcome FROM delivery').pluck().get());
    if (mode === 'expired') {
      assert.equal(outcome(), null);
      assert.equal(f.sql(db => db.prepare('SELECT state FROM delivery').pluck().get()), 'leased');
      assert.equal(f.sql(db => db.prepare('SELECT token FROM delivery').pluck().get()), fence);
      for (const attempt of attempts) assert.deepEqual(attempt, { tokens: [fence], outcome: receipt });
      assert.equal(sends, 1);
      return;
    }
    await until(() => Boolean(outcome()));
    assert.deepEqual(JSON.parse(String(outcome())), receipt);
    time += 30_000;
    if (mode === 'stopping') await f.create().start();
    await pause(50);
    assert.equal(sends, 1);
    assert.deepEqual(JSON.parse(String(outcome())), receipt);
    for (const attempt of attempts) assert.deepEqual(attempt, { tokens: [fence], outcome: receipt });
  });
}

test('a completed parse settles its existing fence after a cross-process writer releases', async t => {
  const f = fixture(t);
  const parsedStarted = gate();
  const finishParse = gate();
  let parses = 0;
  const runtime = f.create({ dependencies: {
    ...f.options.dependencies,
    parser: { version: 'fixture-1', async parse({ revision }) {
      parses++;
      parsedStarted.open();
      await finishParse.wait;
      return { status: 'result', result: { status: 'success', parserVersion: 'fixture-1', revision, candidates: [] } };
    } },
  } });
  await runtime.start();
  runtime.application().acceptMessage(raw());
  await parsedStarted.wait;
  const unlock = await holdWriter(t, f.path);
  finishParse.open();
  assert.equal(await runtime.stop(15), 'cleanup-in-progress');
  await unlock();
  assert.equal(await runtime.closed(), 'stopped');
  assert.equal(f.count('parse_results'), 1);
  assert.equal(parses, 1);
});

test('clean Telegram shutdown clears the same PTS marker after a cross-process writer releases', async t => {
  const f = fixture(t);
  const runtime = f.create({ channels: [alias], session: sessions(new OfflineClient()).session });
  await runtime.start();
  await until(async () => (await runtime.operations.readiness()).ready);
  const before = JSON.parse(f.checkpoint()!.cursor);
  assert.ok(before.intake);
  const unlock = await holdWriter(t, f.path);
  assert.equal(await runtime.stop(15), 'cleanup-in-progress');
  await pause(100);
  await unlock();
  assert.equal(await runtime.closed(), 'stopped');
  assert.deepEqual(JSON.parse(f.checkpoint()!.cursor), { kind: before.kind, pts: before.pts });
  const reopened = f.create({ channels: [alias], session: sessions(new OfflineClient()).session });
  await reopened.start();
  await until(async () => (await reopened.operations.readiness()).ready);
  assert.equal(reopened.health().source.coverageGap, false);
  assert.equal(JSON.parse(f.checkpoint()!.cursor).pts, before.pts);
});

test('clean Telegram shutdown retries the exact final CAS when the writer locks after acquisition', async t => {
  const f = fixture(t);
  const runtime = f.create({ channels: [alias], session: sessions(new OfflineClient()).session });
  await runtime.start();
  await until(async () => (await runtime.operations.readiness()).ready);
  const before = JSON.parse(f.checkpoint()!.cursor);
  const entered = gate();
  const commit = TravelStore.prototype.commitHistory;
  let releaseWriter: (() => Promise<void>) | undefined;
  let attemptedFence: string | undefined;
  t.mock.method(TravelStore.prototype, 'commitHistory', function (
    this: TravelStore, ...args: Parameters<TravelStore['commitHistory']>
  ) {
    if (attemptedFence) {
      assert.equal(args[0].fenceToken, attemptedFence);
      return commit.apply(this, args);
    }
    attemptedFence = args[0].fenceToken;
    return holdWriter(t, f.path).then(unlock => {
      releaseWriter = unlock;
      entered.open();
      return commit.apply(this, args);
    });
  });
  const stopping = runtime.stop(15);
  await entered.wait;
  assert.equal(await stopping, 'cleanup-in-progress');
  assert.equal(f.checkpoint()!.token, attemptedFence);
  await releaseWriter!();
  assert.equal(await runtime.closed(), 'stopped');
  assert.deepEqual(JSON.parse(f.checkpoint()!.cursor), { kind: before.kind, pts: before.pts });
});

test('socket startup failure rolls back SQLite once and never starts acquisition', async t => {
  const f = fixture(t);
  const g = sessions();
  let closes = 0;
  const close = TravelStore.prototype.close;
  t.mock.method(TravelStore.prototype, 'close', function (this: TravelStore) {
    closes++;
    close.call(this);
  });
  const runtime = f.create({ session: g.session, operations: { socketPath: 'private/invalid-socket' } });
  await assert.rejects(runtime.start(), /^Error: Travel operations startup failed$/);
  assert.equal(await runtime.closed(), 'stopped');
  assert.equal(await runtime.stop(), 'stopped');
  assert.equal(closes, 1);
  assert.equal(g.attempts(), 0);
  assert.equal(runtime.operations.live(), false);
  assert.equal((await runtime.operations.readiness()).ready, false);
});

const secondAlias = '@offline_second_channel';
const secondId = returnBigInt('123456');
class MultiClient extends OfflineClient {
  async getEntity(name: string) {
    if (name !== secondAlias) return super.getEntity(name);
    return new Api.Channel({ id: secondId, date: 0, username: secondAlias.slice(1), title: contents,
      photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(17) });
  }

  async invoke(request: object) {
    if (request instanceof Api.channels.GetFullChannel && request.channel instanceof Api.InputChannel
        && request.channel.channelId.equals(secondId)) {
      await this.beforeInvoke?.(request);
      return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({
        id: secondId, pts: 200, about: '', readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
        chatPhoto: new Api.PhotoEmpty({ id: returnBigInt(1) }), notifySettings: new Api.PeerNotifySettings({}), botInfo: [],
      }), chats: [], users: [] });
    }
    return super.invoke(request);
  }

  update(update: unknown) { for (const handler of this.handlers) handler(update); }
}

for (const mode of ['initial two peers', 'add peer', 'replace peer']) {
  test(`${mode} requires every selected peer to checkpoint`, async t => {
    const f = fixture(t);
    const client = new MultiClient();
    const entered = gate();
    const rpc = gate();
    client.onDestroy = rpc.open;
    client.beforeInvoke = async request => {
      if (request instanceof Api.channels.GetFullChannel && request.channel instanceof Api.InputChannel
          && request.channel.channelId.equals(secondId)) {
        entered.open();
        await rpc.wait;
      }
    };
    // When starting with two peers, allow the first peer to checkpoint
    // while the second peer retries once, then hold its next RPC.
    let retries = 0;
    if (mode === 'initial two peers') {
      const blockSecond = client.beforeInvoke;
      client.beforeInvoke = request => {
        if (request instanceof Api.channels.GetFullChannel && request.channel instanceof Api.InputChannel
            && request.channel.channelId.equals(secondId) && !retries++) throw new Error(contents);
        return blockSecond(request);
      };
    }
    const runtime = f.create({ session: sessions(client).session,
      source: { ...f.options.source, retryBaseMs: 20, retryMaxMs: 20 },
      channels: mode === 'initial two peers' ? [alias, secondAlias] : [alias] });
    await runtime.start();
    if (mode !== 'initial two peers') {
      await until(async () => (await runtime.operations.readiness()).ready);
      await runtime.configureChannels(mode === 'add peer' ? [alias, secondAlias] : [secondAlias]);
    }
    await entered.wait;
    const checkpoint = f.sql(db => db.prepare('SELECT cursor FROM history WHERE stream=?')
      .get('telegram.mtproto:-100123456:difference') as { cursor: string | null });
    assert.equal(checkpoint.cursor, null);
    const readiness = await runtime.operations.readiness();
    assert.equal(readiness.ready, false);
    if (mode === 'initial two peers') assert.equal(readiness.status.source, 'degraded');
    rpc.open();
    await until(async () => (await runtime.operations.readiness()).ready);
  });
}

test('history is required and a retired peer’s late CAS cannot settle its replacement', async t => {
  const f = fixture(t);
  const client = new MultiClient();
  const historyEntered = gate();
  const allowHistory = gate();
  const oldCasEntered = gate();
  const allowOldCas = gate();
  const newRpcEntered = gate();
  const allowNewRpc = gate();
  client.onDestroy = () => { allowHistory.open(); allowOldCas.open(); allowNewRpc.open(); };
  t.after(client.onDestroy);
  client.beforeInvoke = async request => {
    if (request instanceof Api.messages.GetHistory) {
      historyEntered.open();
      await allowHistory.wait;
    }
    if (request instanceof Api.channels.GetFullChannel && request.channel instanceof Api.InputChannel
        && request.channel.channelId.equals(secondId)) {
      newRpcEntered.open();
      await allowNewRpc.wait;
    }
  };
  const commit = TravelStore.prototype.commitHistory;
  let delayOld = false;
  let oldCommitted = false;
  t.mock.method(TravelStore.prototype, 'commitHistory', function (
    this: TravelStore, ...args: Parameters<TravelStore['commitHistory']>
  ) {
    if (!delayOld || args[0].streamId !== stream) return commit.apply(this, args);
    delayOld = false;
    oldCasEntered.open();
    return allowOldCas.wait.then(() => {
      oldCommitted = commit.apply(this, args);
      return oldCommitted;
    });
  });
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await historyEntered.wait;
  assert.ok(f.checkpoint()!.cursor);
  assert.equal((await runtime.operations.readiness()).ready, false);
  allowHistory.open();
  await until(async () => (await runtime.operations.readiness()).ready);
  delayOld = true;
  client.update(new UpdateConnectionState(UpdateConnectionState.connected));
  await oldCasEntered.wait;
  const reload = runtime.configureChannels([secondAlias]);
  // Let alias resolution and deselection run while the old SQLite call is gated.
  await pause(0);
  assert.equal(oldCommitted, false);
  allowOldCas.open();
  await reload;
  await newRpcEntered.wait;
  assert.equal(oldCommitted, true);
  assert.equal((await runtime.operations.readiness()).ready, false);
  allowNewRpc.open();
  await until(async () => (await runtime.operations.readiness()).ready);
});

test('typed broken, disconnected and reconnected states invalidate readiness until durable recovery', async t => {
  const f = fixture(t);
  const client = new MultiClient();
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await until(async () => (await runtime.operations.readiness()).ready);
  const entered = gate();
  const rpc = gate();
  client.onDestroy = rpc.open;
  client.beforeInvoke = async request => {
    if (request instanceof Api.updates.GetChannelDifference) { entered.open(); await rpc.wait; }
  };
  for (const state of [UpdateConnectionState.broken, UpdateConnectionState.disconnected]) {
    client.update(new UpdateConnectionState(state));
    assert.equal((await runtime.operations.readiness()).status.source, 'unavailable');
  }
  client.update(new UpdateConnectionState(UpdateConnectionState.connected));
  await entered.wait;
  assert.equal((await runtime.operations.readiness()).ready, false);
  rpc.open();
  await until(async () => (await runtime.operations.readiness()).ready);
});

for (const change of ['remove', 'replace', 'stop'] as const) {
  test(`a pending Unix readiness probe cannot certify a source after ${change}`, async t => {
    const f = fixture(t);
    const client = new MultiClient();
    const entered = gate();
    const allow = gate();
    let stalled = false;
    const runtime = f.create({ session: sessions(client).session, channels: [alias],
      operations: { socketPath: f.socket, probes: { source: async () => {
        if (stalled) { entered.open(); await allow.wait; }
        return 'ok' as const;
      } } } });
    await runtime.start();
    await until(async () => (await runtime.operations.readiness()).ready);
    stalled = true;
    const readiness = overSocket(f.socket, '/ready');
    await entered.wait;
    if (change === 'stop') {
      assert.equal(await runtime.stop(15), 'cleanup-in-progress');
    } else {
      await runtime.configureChannels(change === 'replace' ? [secondAlias] : []);
      if (change === 'replace') await until(() => runtime.health().source.checkpointed);
      else assert.equal(client.handlers.size, 0);
    }
    allow.open();
    assert.equal(await readiness, 503);
    stalled = false;
    const status = await runtime.operations.readiness();
    assert.equal(status.status.source, change === 'stop' ? 'unavailable' : change === 'replace' ? 'ok' : 'disabled');
    if (change === 'stop') assert.equal(await runtime.closed(), 'stopped');
  });
}

test('G cancellation joins late authorization and the final transport teardown attempt', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const entered = gate();
  const auth = gate();
  const destroy = gate();
  const late = gate();
  const final = gate();
  t.mock.method(client, 'destroy', async () => {
    client.destroys++;
    if (client.destroys === 1) await destroy.wait;
    else { late.open(); await final.wait; }
  });
  const manager = createSessionConnection(() => client.port, async () => {
    entered.open();
    await auth.wait;
    return true;
  }, () => assert.fail('Aborted authorization reported as error'));
  const runtime = f.create({ channels: [alias],
    session: { acquire: () => manager.acquire('owner'), activate: (c, cb) => manager.activate(c, 'owner', cb),
      release: manager.release, shutdown: manager.shutdown, settled: manager.settled } });
  await runtime.start();
  await entered.wait;
  assert.equal(await runtime.stop(5), 'cleanup-in-progress');
  assert.equal(client.destroys, 1);
  assert.equal(client.adds, 0);
  auth.open();
  await late.wait;
  assert.equal(await runtime.stop(5), 'cleanup-in-progress');
  final.open();
  assert.equal(await runtime.closed(), 'stopped');
  destroy.open();
  assert.equal(client.destroys, 2);
});

test('G reports authoritative destroy failure without exposing the exception', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  t.mock.method(client, 'destroy', async () => {
    client.destroys++;
    throw new Error(contents);
  });
  const runtime = f.create({ channels: [alias], session: sessions(client).session });
  await runtime.start();
  await until(async () => (await runtime.operations.readiness()).ready);
  assert.equal(await runtime.stop(500), 'cleanup-failed');
  assert.equal(await runtime.closed(), 'cleanup-failed');
  assert.equal(client.destroys, 1);
  assert.match(runtime.operations.metrics(), /component="source",outcome="failure"} 1/);
  assert.ok(!runtime.operations.metrics().includes(contents));
});

test('retained C methods and destructured queries fence reads and writes during and after shutdown', async t => {
  const f = fixture(t);
  const acquired = gate();
  const runtime = f.create({ session: { ...sessions().session, async acquire() { await acquired.wait; return null; } } });
  await runtime.start();
  const app = runtime.application();
  const { listProfiles } = app.queries;
  const { acceptMessage } = app;
  assert.deepEqual(listProfiles('owner'), []);
  assert.equal(await runtime.stop(5), 'cleanup-in-progress');
  assert.throws(() => runtime.application(), /not running/);
  assert.throws(() => listProfiles('owner'), /not running/);
  assert.throws(() => acceptMessage(raw()), /not running/);
  acquired.open();
  assert.equal(await runtime.closed(), 'stopped');
  assert.throws(() => listProfiles('owner'), /not running/);
  assert.throws(() => acceptMessage(raw()), /not running/);
});

for (const holdMs of [25, 5_200]) {
  test(`canceled first checkpoint releases its SQLite fence after a ${holdMs} ms writer lock`, async t => {
    const f = fixture(t);
    const client = new OfflineClient();
    const entered = gate();
    const rpc = gate();
    client.onDestroy = rpc.open;
    client.beforeInvoke = async request => {
      if (request instanceof Api.channels.GetFullChannel) { entered.open(); await rpc.wait; }
    };
    const runtime = f.create({ session: sessions(client).session, channels: [alias] });
    await runtime.start();
    await entered.wait;
    const unlock = await holdWriter(t, f.path);
    const original = f.checkpoint();
    assert.ok(original?.token);
    try {
      const time = performance.now();
      const stopping = runtime.stop(15);
      rpc.open();
      const result = await stopping;
      const elapsed = Math.round(performance.now() - time);
      t.diagnostic(`stop(15) took ${elapsed} ms, returned ${result}`);
      assert.equal(result, 'cleanup-in-progress');
      assert.ok(elapsed < 500);
      await pause(holdMs);
      assert.equal(await runtime.stop(15), 'cleanup-in-progress');
      assert.deepEqual(f.checkpoint(), original);
    } finally {
      await unlock();
    }
    assert.equal(await runtime.closed(), 'stopped');
    assert.deepEqual(f.checkpoint(), { token: null, cursor: null });
    const restarted = f.create({ session: sessions(new OfflineClient()).session, channels: [alias] });
    await restarted.start();
    await until(async () => (await restarted.operations.readiness()).ready);
    assert.equal(restarted.health().source.coverageGap, false);
  });
}

test('a real non-busy SQLite release failure before the first CAS reports sanitized cleanup failure', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const entered = gate();
  const rpc = gate();
  client.onDestroy = rpc.open;
  client.beforeInvoke = async request => {
    if (request instanceof Api.channels.GetFullChannel) { entered.open(); await rpc.wait; }
  };
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await entered.wait;
  const checkpoint = f.checkpoint();
  assert.ok(checkpoint?.token);
  f.sql(db => db.exec(`CREATE TRIGGER fail_history_release BEFORE UPDATE OF token ON history
    WHEN OLD.token IS NOT NULL AND NEW.token IS NULL
    BEGIN SELECT RAISE(ABORT, 'private release error'); END`));
  assert.equal(await runtime.stop(500), 'cleanup-failed');
  assert.equal(await runtime.closed(), 'cleanup-failed');
  assert.deepEqual(f.checkpoint(), checkpoint);
  assert.match(runtime.operations.metrics(), /component="source",outcome="failure"} 1/);
  assert.doesNotMatch(runtime.operations.metrics(), /private release error/);
});

test('locked GramJS never requeues a disconnected RPC after a late FloodWait', async t => {
  const f = fixture(t);
  const client = new OfflineClient();
  const entered = gate();
  let failRequest!: () => void;
  let sends = 0;
  const fakeGramState = {
    _connectedDeferred: { promise: Promise.resolve() },
    _requestRetries: 2,
    _log: { info() {}, warn() {} },
    async getInputEntity(entity: Api.InputChannel) {
      return new Api.InputPeerChannel({ channelId: entity.channelId, accessHash: entity.accessHash });
    },
    get floodSleepThreshold() { return client.floodSleepThreshold; },
    _sender: { addStateToQueue(state: { reject(error: Error): void }) {
      sends++;
      if (sends === 1) {
        failRequest = () => state.reject(new FloodWaitError({ capture: 1, request: null }));
        entered.open();
      } else state.reject(new Error(contents));
    } },
  };
  const original = client.invoke.bind(client);
  t.mock.method(client, 'invoke', async (request: object) => request instanceof Api.channels.GetFullChannel
    ? invoke(fakeGramState as unknown as Parameters<typeof invoke>[0], request) : original(request));
  client.onDestroy = () => {
    assert.equal(client.floodSleepThreshold, 0);
    failRequest();
  };
  const runtime = f.create({ session: sessions(client).session, channels: [alias] });
  await runtime.start();
  await entered.wait;
  assert.equal(client.floodSleepThreshold, 0);
  assert.equal(await runtime.stop(250), 'stopped');
  assert.equal(client.floodSleepThreshold, 60);
  assert.equal(sends, 1);
});

for (const phase of ['queued', 'disconnect', 'handshake', 'refresh', 'running', 'exported'] as const) {
  test(`owned locked GramJS sender reconnect: ${phase}`, async t => {
    const f = fixture(t);
    const entered = gate();
    const proceed = gate();
    const log = new Logger(LogLevel.NONE);
    const sockets: OfflineSocket[] = [];
    let refreshes = 0;
    class OfflineSocket {
      connected = false;
      opens = 0;
      writes = 0;
      closes = 0;
      readonly drained = gate();
      readonly index = sockets.push(this);

      async connect() {
        this.opens++;
        if (this.index === 2 && phase === 'handshake') {
          entered.open();
          await proceed.wait;
        }
        this.connected = true;
      }

      write() { this.writes++; }

      async read() {
        await this.drained.wait;
        throw new Error('Offline socket closed');
      }

      async close() {
        this.closes++;
        this.connected = false;
        this.drained.open();
        if (this.index === 1 && phase === 'disconnect') {
          entered.open();
          await proceed.wait;
        }
      }
    }
    const client = new TelegramClient(new MemorySession(), 1, 'offline', {
      baseLogger: log, networkSocket: OfflineSocket as unknown as TelegramClient['networkSocket'],
    });
    const destroy = t.mock.method(client, 'destroy');
    t.mock.method(client, 'getMe', async () => {
      refreshes++;
      if (phase === 'refresh') {
        entered.open();
        await proceed.wait;
        await sender.send(new Api.help.GetConfig());
      }
    });
    t.after(proceed.open);
    const key = new AuthKey();
    await key.setKey(Buffer.alloc(256, 1));
    let sender!: MTProtoSender;
    let exported: MTProtoSender | undefined;
    const openSender = (owned: MTProtoSender, dcId: number) => owned.connect(new ConnectionTCPAbridged({
      ip: 'offline.invalid', port: 1, dcId, loggers: log, socket: client.networkSocket, testServers: false,
    }), false);
    const manager = createSessionConnection(() => client, async () => {
      sender = new MTProtoSender(key, {
        logger: log, dcId: 1, retries: 1, delay: 1, reconnectRetries: 2, autoReconnect: true,
        connectTimeout: 1, authKeyCallback: undefined, isMainSender: true, client, securityChecks: true,
        autoReconnectCallback: client._handleReconnect.bind(client), _exportedSenderPromises: client._exportedSenderPromises,
      });
      client._sender = sender;
      const connected = await openSender(sender, 1);
      if (phase === 'exported') {
        t.mock.method(client.session, 'getAuthKey', () => key);
        exported = client._createExportedSender(2);
        assert.equal(await openSender(exported, 2), true);
        client._exportedSenderPromises.set(2, Promise.resolve(exported));
      }
      return connected;
    }, () => assert.fail('Unexpected offline GramJS authorization failure'));
    const runtime = f.create({ session: {
      acquire: () => manager.acquire('owner'), activate: (c, cb) => manager.activate(c as TelegramClient, 'owner', cb),
      release: c => manager.release(c as TelegramClient), shutdown: manager.shutdown, settled: manager.settled,
    } });
    await runtime.start();
    await until(() => runtime.health().source.attached);
    assert.equal(sockets.length, phase === 'exported' ? 2 : 1);
    assert.equal(sockets[0].writes, 1);
    sender.reconnect();
    if (phase === 'running') {
      await until(() => refreshes === 1);
      assert.equal(sockets[1].connected, true);
    } else if (phase === 'disconnect' || phase === 'handshake' || phase === 'refresh') {
      await entered.wait;
      assert.equal(await runtime.stop(25), 'cleanup-in-progress');
      proceed.open();
    }
    assert.equal(await runtime.stop(500), 'stopped');
    if (phase === 'queued' || phase === 'exported') await pause(1_100);
    assert.equal(await runtime.closed(), 'stopped');
    assert.equal(destroy.mock.callCount(), 1);
    assert.equal(sender.userDisconnected, true);
    assert.equal(sender.isConnected(), false);
    assert.equal(sockets.reduce((count, socket) => count + socket.opens, 0),
      phase === 'queued' || phase === 'disconnect' ? 1 : 2);
    assert.ok(sockets.every(socket => !socket.connected && socket.closes === socket.opens));
    if (exported) assert.equal(exported.userDisconnected, true);
    assert.equal(refreshes, phase === 'running' || phase === 'refresh' ? 1 : 0);
    if (phase === 'handshake') assert.equal(sockets[1].writes, 0);
    if (phase === 'refresh') assert.equal(sockets[1].writes, 1);
  });
}
