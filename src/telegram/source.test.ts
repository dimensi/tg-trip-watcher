import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { Api, TelegramClient } from 'telegram';
import { _dispatchUpdate, _handleUpdate, addEventHandler, removeEventHandler } from 'telegram/client/updates';
import { BinaryReader } from 'telegram/extensions';
import type { EventBuilder } from 'telegram/events/common';
import { returnBigInt } from 'telegram/Helpers';
import { UpdateConnectionState } from 'telegram/network';
import { canCommitHistory, orderSourceRevisions, sourceRevisionKey, type HistoryCommit, type RawSourceMessage } from '../domain/ingestion';
import { TravelStore } from '../storage';
import { projectParse } from '../services/travelProjection';
import {
  TelegramSourceAdapter, TelegramSourceRunner, type TelegramHistoryLease, type TelegramSourceClient,
  type TelegramSourceSink,
} from './index';

const channelId = returnBigInt('9007199254740993');
const otherId = channelId.add(1);
const peer = new Api.PeerChannel({ channelId });
const peerId = '-1009007199254740993';
const time = 1_800_000_000;
const options = { initialLookbackIds: 7, repairLookbackIds: 7, pageSize: 2, retryBaseMs: 5, reconcileIntervalMs: 10_000 };
const historyId = `telegram.mtproto:${peerId}:history`;
const differenceId = `telegram.mtproto:${peerId}:difference`;

function message(id: number, args: Partial<Api.Message['originalArgs']> = {}) {
  return new Api.Message({ id, peerId: peer, date: time, message: `post ${id}`, ...args });
}

function newUpdate(item: Api.Message) {
  return new Api.UpdateNewChannelMessage({ message: item, pts: 102, ptsCount: 1 });
}

function editUpdate(item: Api.Message) {
  return new Api.UpdateEditChannelMessage({ message: item, pts: 104, ptsCount: 1 });
}

function fullChannel(pts: number) {
  return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({
    id: channelId, pts, about: '', readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
    chatPhoto: new Api.PhotoEmpty({ id: returnBigInt(1) }), notifySettings: new Api.PeerNotifySettings({}), botInfo: [],
  }), chats: [], users: [] });
}

function channel(id = channelId, username = 'holidays') {
  return new Api.Channel({ id, title: 'Travel', date: time, username,
    photo: new Api.ChatPhotoEmpty(), accessHash: returnBigInt(43) });
}

function wire<T extends { getBytes(): Buffer }>(value: T): T {
  return new BinaryReader(value.getBytes()).tgReadObject() as T;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class Client {
  private readonly dispatchState = {
    _eventBuilders: [] as [EventBuilder, CallableFunction][],
    _entityCache: { add: () => {} },
    session: { processEntities: () => {} },
    _selfInputPeer: { userId: returnBigInt(1) },
  };

  private get gramjs(): TelegramClient {
    // Exercise the locked dispatcher and handler registry against fake connection state.
    return this.dispatchState as unknown as TelegramClient;
  }

  floodSleepThreshold = 0;
  joinedInvites = new Map<string, Api.Channel>();
  aliases = new Map([['@holidays', channel()], ['@second', channel(otherId, 'second')]]);
  messages = new Map<number, Api.Message>();
  pts = 100;
  requests: { request: object; at: number }[] = [];
  batches: number[][] = [];
  before?: (request: object) => Promise<void> | void;
  resolveBefore?: () => Promise<void>;
  diff?: (pts: number) => Api.updates.TypeChannelDifference;
  truncate: boolean = false;

  get handlers() { return this.dispatchState._eventBuilders; }
  addEventHandler(callback: CallableFunction, builder: EventBuilder) { addEventHandler(this.gramjs, callback, builder); }
  removeEventHandler(callback: CallableFunction, builder: EventBuilder) { removeEventHandler(this.gramjs, callback, builder); }

  async emit(update: unknown) { await _dispatchUpdate(this.gramjs, { update }); }
  async reconnect() { await this.emit(new UpdateConnectionState(UpdateConnectionState.connected)); }
  async emitShort(update: Api.TypeUpdate) {
    (_handleUpdate as unknown as (client: TelegramClient, update: Api.TypeUpdates) => void)(
      this.gramjs, wire(new Api.UpdateShort({ update, date: time })));
    await pause(0);
  }
  async getEntity(alias: string) {
    await this.resolveBefore?.();
    const found = this.aliases.get(alias);
    if (!found) throw new Error('Unknown alias');
    return found;
  }

  async getInputEntity(id: { toString(): string }) {
    assert.equal(id.toString(), peerId);
    return new Api.InputPeerChannel({ channelId, accessHash: returnBigInt(43) });
  }

  async invoke(request: object): Promise<unknown> {
    assert.ok('getBytes' in request && typeof request.getBytes === 'function');
    assert.ok(request.getBytes().length > 4);
    this.requests.push({ request, at: Date.now() });
    await this.before?.(request);
    if (request instanceof Api.messages.CheckChatInvite) {
      const joined = this.joinedInvites.get(request.hash);
      if (!joined) throw new Error('Unknown invite');
      return new Api.ChatInviteAlready({ chat: joined });
    }
    if (request instanceof Api.channels.GetChannels) {
      assert.ok(request.id[0] instanceof Api.InputChannel);
      assert.equal(request.id[0].channelId.toString(), channelId.toString());
      return new Api.messages.Chats({ chats: [channel()] });
    }
    if (request instanceof Api.messages.GetHistory) {
      assert.equal(request.limit, 1);
      const top = this.messages.get(Math.max(...this.messages.keys()));
      return new Api.messages.Messages({ messages: top ? [top] : [], users: [], chats: [] });
    }
    if (request instanceof Api.channels.GetMessages) {
      assert.ok(request.channel instanceof Api.InputChannel);
      const ids = request.id.map((entry) => {
        assert.ok(entry instanceof Api.InputMessageID);
        return entry.id;
      });
      this.batches.push(ids);
      const rows = ids.map((id) => this.messages.get(id) ?? new Api.MessageEmpty({ id }));
      return new Api.messages.ChannelMessages({ pts: this.pts, count: rows.length,
        messages: this.truncate ? rows.slice(0, -1) : rows, users: [], chats: [], topics: [] } as Api.messages.ChannelMessages['originalArgs']);
    }
    if (request instanceof Api.channels.GetFullChannel) return wire(fullChannel(this.pts));
    if (request instanceof Api.updates.GetChannelDifference) {
      assert.ok(request.channel instanceof Api.InputChannel);
      assert.ok(request.filter instanceof Api.ChannelMessagesFilterEmpty);
      assert.ok(!request.force);
      return this.diff?.(request.pts) ?? new Api.updates.ChannelDifferenceEmpty({ pts: request.pts, final: true });
    }
    throw new Error('Unexpected fake RPC');
  }

  get port(): TelegramSourceClient { return this as unknown as TelegramSourceClient; }
}

function cursorWithoutIntake(cursor: string | null | undefined) {
  if (!cursor) return cursor;
  const fields = JSON.parse(cursor);
  delete fields.intake;
  return JSON.stringify(fields);
}

class Sink implements TelegramSourceSink {
  rows = new Map<string, RawSourceMessage>();
  parseJobs = new Set<string>();
  checkpoints = new Map<string, TelegramHistoryLease>();
  active = new Set<string>();
  commits: HistoryCommit[] = [];
  attempts: HistoryCommit[] = [];
  admission?: (message: RawSourceMessage) => Promise<void>;
  rejectCommit?: (commit: HistoryCommit) => boolean;
  liveCalls = 0;
  fence = 0;

  async admit(message: RawSourceMessage) {
    this.liveCalls++;
    await this.admission?.(message);
    this.write(message);
  }

  private write(message: RawSourceMessage) {
    const key = sourceRevisionKey(message.revision);
    this.rows.set(key, message);
    this.parseJobs.add(key);
  }

  async beginHistory(streamId: string, reopen: boolean) {
    if (this.active.has(streamId)) return null;
    const old = this.checkpoints.get(streamId);
    const lease = { streamId, cursor: old?.cursor ?? null, complete: !reopen && Boolean(old?.complete),
      fenceToken: String(++this.fence) };
    this.active.add(streamId);
    this.checkpoints.set(streamId, lease);
    return lease;
  }

  async commitHistory(commit: HistoryCommit) {
    this.attempts.push(commit);
    const current = this.checkpoints.get(commit.streamId);
    if (!current || !this.active.has(commit.streamId) || !canCommitHistory(current, commit)) return false;
    if (this.rejectCommit?.(commit)) throw new Error('Fake atomic apply failure');
    for (const item of commit.page.messages) this.write(item);
    this.checkpoints.set(commit.streamId, { ...current, cursor: commit.page.nextCursor, complete: commit.page.complete });
    this.commits.push(commit);
    return true;
  }

  async releaseHistory(streamId: string, fenceToken: string) {
    assert.equal(this.checkpoints.get(streamId)?.fenceToken, fenceToken);
    assert.equal(this.active.delete(streamId), true);
  }

  historyComplete() {
    return this.commits.some((commit) => commit.streamId === historyId && commit.page.complete);
  }

  has(id: number, body?: string) {
    return [...this.rows.values()].some((message) =>
      message.revision.post.messageId === String(id) && (body === undefined || message.text === body));
  }
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'fixture did not reach expected state');
    await pause(2);
  }
}

test('canonical caption and UTF-16 entities preserve album members, out-of-order edits and same-second conflicts', async t => {
  const client = new Client();
  const source = await TelegramSourceAdapter.resolve(client.port, 'holidays', options);
  const photo = (id: string, fileReference: string) => new Api.MessageMediaPhoto({
    photo: new Api.Photo({ id: returnBigInt(id), accessHash: returnBigInt(47), fileReference: Buffer.from(fileReference),
      date: time, sizes: [], dcId: 2 }),
  });
  const fixture = { groupedId: returnBigInt('9007199254741999'), message: '🌴 Details',
    entities: [new Api.MessageEntityTextUrl({ offset: 3, length: 7, url: 'https://example.test/itinerary' })],
    editDate: time + 2 };
  const live = source.normalize(message(15, { ...fixture, media: photo('55', 'temporary reference A') }))!;
  client.messages.set(15, message(15, { ...fixture, media: photo('55', 'temporary reference B') }));
  const signal = new AbortController().signal;
  const pin = await source.history(null, signal);
  const history = await source.history(pin.nextCursor, signal);
  const replay = history.messages[0];
  assert.equal(sourceRevisionKey(live.revision), sourceRevisionKey(replay.revision));
  assert.equal(live.caption, fixture.message);
  assert.equal(live.caption?.slice(live.entities[0].span.start, live.entities[0].span.end), 'Details');
  assert.equal(live.entities[0].field, 'caption');
  assert.equal(live.structuredFacts?.['telegram.mediaRef'], 'photo:55');
  assert.ok(!JSON.stringify(live).includes('temporary reference'));
  const member = source.normalize(message(16, { ...fixture, media: photo('56', 'temporary reference') }))!;
  assert.equal(live.albumId, member.albumId);
  assert.notEqual(live.revision.post.messageId, member.revision.post.messageId);
  const older = source.normalize(message(15, { ...fixture, editDate: time + 1 }))!;
  const equalTime = source.normalize(message(15, { ...fixture, media: photo('56', 'temporary reference') }))!;
  assert.deepEqual(orderSourceRevisions([live.revision, older.revision]), { status: 'ordered', revisions: [older.revision, live.revision] });
  assert.deepEqual(orderSourceRevisions([live.revision, equalTime.revision]), {
    status: 'requires-reconciliation', reason: 'conflicting-revisions',
  });

  const text = '1234567890 ₽';
  const plain = source.normalize(message(18, { message: text, editDate: time + 2 }))!;
  const tagged = source.normalize(message(18, { message: text, editDate: time + 2,
    entities: [new Api.MessageEntityPhone({ offset: 0, length: 10 })] }))!;
  assert.deepEqual(tagged.revision, plain.revision);
  const changed = source.normalize(message(18, { message: '1234567891 ₽', editDate: time + 2 }))!;
  assert.notEqual(changed.revision.contentHash, plain.revision.contentHash);

  // Seed a pre-fix tie with one committed parse blocked at publication.
  const dir = mkdtempSync(join(tmpdir(), 'phone-recovery-'));
  const path = join(dir, 'store.sqlite');
  const store = new TravelStore(path);
  const sql = new Database(path);
  t.after(() => { sql.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const entities = [{ field: 'text' as const, kind: 'MessageEntityPhone', span: { start: 0, end: 10 } }];
  const contentHash = createHash('sha256').update(JSON.stringify([{ text }, entities])).digest('hex');
  const legacy = { ...plain, entities, revision: { ...plain.revision, contentHash } };
  const current = store.ingest(plain, 'p1');
  assert.ok(store.finishParse(store.claimJob('parse')!, { status: 'success', candidates: [],
    revision: plain.revision, parserVersion: 'p1' }));
  const previous = store.ingest(legacy, 'p1');
  sql.exec("UPDATE post_heads SET revision=NULL, conflict='conflicting-revisions'");
  assert.ok(store.finishPublish(store.claimJob('publish')!, []));
  assert.equal(store.health().reconciliationProjections, 1);
  store.activateTextParser('p1');
  assert.equal(store.health().revisionConflicts, 0);
  assert.deepEqual(store.getRevisionHead(plain.revision.post), { revision: current, conflict: null });
  assert.equal(store.listRawObservations(previous).length, 1);
  const replayJob = store.claimJob('publish')!;
  assert.equal(replayJob.payload.revisionKey, current);
  const snapshot = store.getProjectionSnapshot(current, 'p1')!;
  assert.ok(snapshot.result.status !== 'retryable-failure');
  assert.equal(projectParse({ ...snapshot, result: snapshot.result }).status, 'current');
  assert.ok(store.finishPublish(replayJob, [], snapshot.fence));
  store.activateTextParser('p1');
  assert.equal(store.claimJob('publish'), null);
  assert.equal(store.health().reconciliationProjections, 0);
  const next = source.normalize(message(18, { message: text, editDate: time + 3 }))!;
  store.ingest(next, 'p1');
  assert.equal(store.getRevisionHead(next.revision.post)?.revision, sourceRevisionKey(next.revision));
  store.ingest(changed, 'p1');
  store.activateTextParser('p1');
  assert.equal(store.getRevisionHead(plain.revision.post)?.conflict, 'conflicting-revisions');
});

test('atomic page failure, restart and live overlap preserve the pinned interval and parse work', async (t) => {
  const client = new Client();
  const sink = new Sink();
  client.messages.set(12, message(12));
  client.messages.set(10, message(10));
  client.messages.set(6, message(6));
  client.messages.set(4, message(4)); // outside initial lookback
  const first = new TelegramSourceRunner(client.port, sink, { ...options, retryBaseMs: 500 });
  t.after(() => first.stop());
  sink.rejectCommit = (commit) => commit.streamId === historyId
    && commit.page.messages.some((item) => item.revision.post.messageId === '10');
  await first.reload(['holidays']);
  await until(() => sink.attempts.some((commit) => sink.rejectCommit?.(commit)));
  await first.stop();
  const checkpoint = sink.checkpoints.get(historyId)?.cursor;
  assert.ok(checkpoint);
  assert.equal(sink.has(10), false);
  assert.deepEqual(client.batches.slice(0, 2), [[12, 11], [10, 9]]);

  sink.rejectCommit = undefined;
  client.messages.set(18, message(18));
  const second = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => second.stop());
  await second.reload(['holidays']);
  await client.emit(newUpdate(message(10)));
  await until(() => sink.historyComplete());
  assert.deepEqual(client.batches[2], [10, 9]);
  assert.equal(sink.has(6), true);
  assert.equal(sink.has(4), false);
  assert.equal(sink.has(18), false);
  assert.equal(sink.rows.size, 3);
  assert.equal(sink.parseJobs.size, 3);
  assert.ok(sink.commits.some((commit) => commit.expectedCursor === checkpoint));
  await client.reconnect();
  await until(() => sink.has(18));
  assert.equal(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor), JSON.stringify({ kind: 'difference-pts', pts: 100 }));
});

test('periodic and reconnect difference recover old-ID edits without moving history or accepting live PTS', async (t) => {
  const client = new Client();
  const sink = new Sink();
  client.messages.set(20, message(20));
  const runner = new TelegramSourceRunner(client.port, sink, { ...options, reconcileIntervalMs: 20 });
  t.after(() => runner.stop());
  await runner.reload(['holidays']);
  await until(() => sink.historyComplete());
  const edit = message(2, { message: 'offline edit', editDate: time + 2 });
  const secondEdit = message(2, { message: 'second offline edit', editDate: time + 3 });
  await client.emit(editUpdate(edit));
  await until(() => sink.has(2, 'offline edit'));
  assert.equal(JSON.parse(sink.checkpoints.get(differenceId)!.cursor!).pts, 100);
  client.diff = (pts) => {
    if (pts === 100) return new Api.updates.ChannelDifference({ pts: 104, newMessages: [], users: [], chats: [],
      otherUpdates: [editUpdate(edit)] });
    if (pts === 104) return new Api.updates.ChannelDifference({ pts: 105, final: true, newMessages: [], users: [], chats: [],
      otherUpdates: [editUpdate(secondEdit)] });
    return new Api.updates.ChannelDifferenceEmpty({ pts, final: true });
  };
  await until(() => sink.has(2, 'second offline edit'));
  assert.equal(sink.rows.size, 3);
  assert.deepEqual(sink.commits.filter((commit) => commit.streamId === differenceId && commit.page.messages.length)
    .map((commit) => [JSON.parse(commit.expectedCursor!).pts, JSON.parse(commit.page.nextCursor!).pts]), [[100, 104], [104, 105]]);
  assert.equal(JSON.parse(sink.checkpoints.get(historyId)!.cursor!).high, 20);
});

test('overlapping reload and stop join admission and ignore stale raw callbacks and reconnects', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const runner = new TelegramSourceRunner(client.port, sink, options);
  const admission = deferred();
  const resolution = deferred();
  t.after(async () => { admission.resolve(); resolution.resolve(); await runner.stop(); });
  await runner.reload(['holidays']);
  await until(() => sink.historyComplete());
  const callback = client.handlers[0][1];
  sink.admission = () => admission.promise;
  await client.emit(newUpdate(message(7)));
  await until(() => sink.liveCalls === 1);
  let resolving = false;
  client.resolveBefore = async () => { resolving = true; await resolution.promise; };
  const reload = runner.reload(['second']);
  await until(() => resolving);
  let stopped = false;
  const stop = runner.stop().then(() => { stopped = true; });
  const again = runner.stop();
  assert.equal(client.handlers.length, 0);
  callback(editUpdate(message(8, { editDate: time + 3 })));
  await client.reconnect();
  resolution.resolve();
  await reload;
  assert.equal(stopped, false);
  admission.resolve();
  await Promise.all([stop, again]);
  assert.equal(client.handlers.length, 0);
  assert.equal(sink.active.size, 0);
  callback(newUpdate(message(9)));
  assert.equal(sink.liveCalls, 1);
  assert.equal(sink.has(7), true);
  assert.equal(sink.has(8), false);
  assert.equal(sink.has(9), false);
});

test('stop discards a late history RPC result before commit and releases its fence', async (t) => {
  const client = new Client();
  const sink = new Sink();
  client.messages.set(15, message(15));
  const runner = new TelegramSourceRunner(client.port, sink, options);
  const rpc = deferred();
  t.after(async () => { rpc.resolve(); await runner.stop(); });
  let entered = false;
  client.before = async (request) => {
    if (request instanceof Api.channels.GetMessages) {
      entered = true;
      await rpc.promise;
    }
  };
  await runner.reload(['holidays']);
  await until(() => entered);
  const stop = runner.stop();
  rpc.resolve();
  await stop;
  assert.ok(!sink.attempts.some((commit) => commit.streamId === historyId && commit.expectedCursor !== null));
  assert.equal(sink.active.size, 0);
  assert.equal(client.handlers.length, 0);
});

test('authored attachments stay in revision identity while a generated webpage preview does not', async () => {
  const client = new Client();
  const source = await TelegramSourceAdapter.resolve(client.port, 'holidays', options);
  const url = 'https://example.test/fare';
  const fields = { message: url, entities: [new Api.MessageEntityUrl({ offset: 0, length: url.length })] };
  const webpage = new Api.WebPage({ id: returnBigInt(99), url, displayUrl: url, hash: 2 });
  const plain = source.normalize(wire(message(8, fields)))!;
  const generated = source.normalize(wire(message(8, { ...fields, media: new Api.MessageMediaWebPage({ webpage }) })))!;
  const manual = source.normalize(wire(message(8, { ...fields, media: new Api.MessageMediaWebPage({ webpage, manual: true }) })))!;
  assert.equal(sourceRevisionKey(plain.revision), sourceRevisionKey(generated.revision));
  assert.deepEqual(plain.entities, generated.entities);
  assert.equal(generated.structuredFacts, undefined);
  assert.notEqual(sourceRevisionKey(plain.revision), sourceRevisionKey(manual.revision));
  assert.equal(manual.structuredFacts?.['telegram.mediaRef'], 'webpage:99');
});
