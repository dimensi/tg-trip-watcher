import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import { now } from '../services/travelTestFixtures';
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
