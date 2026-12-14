import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Api, TelegramClient } from 'telegram';
import { _dispatchUpdate, _handleUpdate, addEventHandler, removeEventHandler } from 'telegram/client/updates';
import { FloodWaitError, RPCError, RPCMessageToError } from 'telegram/errors';
import { BinaryReader } from 'telegram/extensions';
import { MemorySession } from 'telegram/sessions';
import { LogLevel } from 'telegram/extensions/Logger';
import type { RequestState } from 'telegram/network/RequestState';
import type { EventBuilder } from 'telegram/events/common';
import { returnBigInt } from 'telegram/Helpers';
import { UpdateConnectionState } from 'telegram/network';
import { canCommitHistory, orderSourceRevisions, sourceRevisionKey, type HistoryCommit, type RawSourceMessage } from '../domain/ingestion';
import {
  TelegramSourceAdapter, TelegramSourceRunner, type TelegramHistoryLease, type TelegramSourceClient,
  type TelegramSourceMetric, type TelegramSourceSink,
} from './index';
import { sqliteTelegramSourceSink } from '../services/sqliteTravelRuntime';
import { TravelStore } from '../storage';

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

test('fresh aliases, private and public links, stable large IDs, same titles and raw routing', async () => {
  const client = new Client();
  client.aliases.set('@renamed', channel(channelId, 'renamed'));
  client.joinedInvites.set('joinedFixture', channel(channelId, 'renamed'));
  const [old, renamed, privateSource, second, numeric] = await Promise.all(
    ['holidays', 'https://t.me/renamed', 'https://t.me/+joinedFixture', '@second', peerId]
      .map((alias) => TelegramSourceAdapter.resolve(client.port, alias, options)),
  );
  for (const source of [old, renamed, privateSource, numeric]) {
    assert.equal(source.peerId, peerId);
    assert.deepEqual(source.normalize(message(8))?.links, ['https://t.me/c/9007199254740993/8']);
  }
  assert.notEqual(second.peerId, old.peerId);
  assert.equal(second.normalize(message(8)), undefined);
  const live = new AbortController();
  const iterator = old.live(live.signal)[Symbol.asyncIterator]();
  const received = iterator.next();
  await client.emit(newUpdate(message(8, { peerId: new Api.PeerChannel({ channelId: otherId }) })));
  await client.emit(editUpdate(message(8, { editDate: time + 2 })));
  assert.equal((await received).value?.revision.editedAt, new Date((time + 2) * 1000).toISOString());
  assert.equal(client.requests.length, 2); // invite check and cold numeric resolution only
  live.abort();
  assert.equal(client.handlers.length, 0);
  assert.equal((await iterator.next()).done, true);
});

test('canonical caption and UTF-16 entities preserve album members, out-of-order edits and same-second conflicts', async () => {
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

test('truncated ID response keeps the checkpoint fixed until all slots are verified', async () => {
  const client = new Client();
  const source = await TelegramSourceAdapter.resolve(client.port, 'holidays', options);
  const signal = new AbortController().signal;
  client.messages.set(15, message(15));
  client.messages.set(13, message(13));
  const pin = await source.history(null, signal);
  assert.equal(pin.complete, false);
  const first = await source.history(pin.nextCursor, signal);
  assert.equal(first.complete, false);
  client.truncate = true;
  await assert.rejects(source.history(first.nextCursor, signal), /full ID interval/);
  client.truncate = false;
  const next = await source.history(first.nextCursor, signal);
  assert.deepEqual(next.messages.map(({ revision }) => revision.post.messageId), ['13']);
  assert.deepEqual(client.batches, [[15, 14], [13, 12], [13, 12]]);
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

test('too-long and invalid PTS persist bounded repair; temporary replication errors keep the old PTS', async () => {
  const client = new Client();
  const metrics: TelegramSourceMetric[] = [];
  const source = await TelegramSourceAdapter.resolve(client.port, 'holidays', {
    ...options, onMetric: (metric) => metrics.push(metric),
  });
  const signal = new AbortController().signal;
  const initial = (await source.difference(null, signal)).page.nextCursor;
  const promotion = (await source.difference(initial, signal, undefined, true)).page.nextCursor;
  assert.deepEqual(JSON.parse(promotion!), { kind: 'difference-promotion', pts: 100 });
  const cursor = '{"kind":"difference-pts","pts":100}';
  const top = message(25);
  client.messages.set(25, top);
  client.messages.set(20, message(20, { message: 'current edited snapshot', editDate: time + 5 }));
  client.messages.set(18, message(18, { message: 'outside bounded repair', editDate: time + 2 }));
  client.diff = () => new Api.updates.ChannelDifferenceTooLong({
    dialog: new Api.Dialog({ peer, topMessage: 25, pts: 200,
      notifySettings: new Api.PeerNotifySettings({}), readInboxMaxId: 0, readOutboxMaxId: 0,
      unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0 }),
    messages: [top], users: [], chats: [],
  });
  const invalidated = (await source.difference(cursor, signal)).page;
  assert.equal(invalidated.complete, false);
  assert.equal(JSON.parse(invalidated.nextCursor!).pts, 200);
  assert.deepEqual(metrics, ['difference-gap']);
  const resumed = await TelegramSourceAdapter.resolve(client.port, 'holidays', {
    ...options, onMetric: (metric) => metrics.push(metric),
  });
  const recovered: string[] = [];
  // The first implementation wrote repair cursors without a coverage marker.
  let position = '{"kind":"difference-repair","pts":200}';
  while (JSON.parse(position).kind === 'difference-repair') {
    const page = (await resumed.difference(position, signal)).page;
    recovered.push(...page.messages.map((entry) => entry.revision.post.messageId));
    position = page.nextCursor!;
  }
  assert.deepEqual(recovered, ['25', '20']);
  assert.deepEqual(metrics, ['difference-gap', 'difference-gap']);
  assert.equal(JSON.parse(position).pts, 200);
  client.before = (request) => {
    if (request instanceof Api.updates.GetChannelDifference) throw new RPCError('PERSISTENT_TIMESTAMP_OUTDATED', request, 500);
  };
  await assert.rejects(resumed.difference(position, signal), /PERSISTENT_TIMESTAMP_OUTDATED/);
  client.pts = 300;
  client.before = (request) => {
    if (request instanceof Api.updates.GetChannelDifference) throw new RPCError('PERSISTENT_TIMESTAMP_INVALID', request, 400);
  };
  assert.deepEqual(JSON.parse((await resumed.difference(position, signal)).page.nextCursor!), {
    kind: 'difference-repair', pts: 300, coverageGap: true,
  });
});

test('typed FloodWait honors its next RPC deadline, holds the checkpoint, and cancels long retry delays', async (t) => {
  const client = new Client();
  const sink = new Sink();
  client.messages.set(4, message(4));
  let waitSeconds = 1;
  let floodAt = 0;
  let floods = 0;
  const runner = new TelegramSourceRunner(client.port, sink, {
    ...options, onMetric: (metric) => { if (metric === 'flood-wait') floods++; },
  });
  t.after(() => runner.stop());
  client.before = (request) => {
    if (request instanceof Api.channels.GetMessages && waitSeconds) {
      const seconds = waitSeconds;
      waitSeconds = 0;
      floodAt = Date.now();
      throw new FloodWaitError({ capture: String(seconds), request });
    }
  };
  await runner.reload(['holidays']);
  await until(() => floods === 1);
  const stalledCalls = client.requests.length;
  await client.reconnect();
  assert.equal(JSON.parse(sink.checkpoints.get(historyId)!.cursor!).scan.offset, 0);
  await pause(15);
  assert.equal(client.requests.length, stalledCalls);
  await until(() => sink.historyComplete());
  assert.ok(client.requests[stalledCalls].at >= floodAt + 1000);

  waitSeconds = 60;
  client.messages.set(5, message(5));
  await client.reconnect();
  await until(() => floods === 2);
  const stoppingAt = client.requests.length;
  const start = Date.now();
  await runner.stop();
  assert.ok(Date.now() - start < 500);
  assert.equal(client.requests.length, stoppingAt);
  assert.equal(sink.active.size, 0);
  client.floodSleepThreshold = 60;
  await assert.rejects(TelegramSourceAdapter.resolve(client.port, 'holidays', options), /floodSleepThreshold = 0/);
  assert.equal(client.floodSleepThreshold, 60);
});

test('overflow schedules gap recovery and exposes degradation while the admission queue stays bounded', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const metrics: TelegramSourceMetric[] = [];
  const runner = new TelegramSourceRunner(client.port, sink, {
    ...options, liveQueueSize: 1, onMetric: (metric) => metrics.push(metric),
  });
  const held = deferred();
  t.after(async () => { held.resolve(); await runner.stop(); });
  await runner.reload(['holidays']);
  await until(() => sink.historyComplete());
  sink.admission = () => held.promise;
  await client.emit(newUpdate(message(21)));
  await until(() => sink.liveCalls === 1);
  await client.emit(newUpdate(message(22)));
  const dropped = message(2, { message: 'recovered overflow edit', editDate: time + 1 });
  client.diff = (pts) => pts === 100
    ? new Api.updates.ChannelDifference({ pts: 102, final: true, newMessages: [], users: [], chats: [], otherUpdates: [editUpdate(dropped)] })
    : new Api.updates.ChannelDifferenceEmpty({ pts, final: true });
  await client.emit(editUpdate(dropped));
  assert.deepEqual(runner.degradedStatus().get(peerId), ['live-overflow']);
  assert.ok(metrics.includes('reconcile-requested'));
  assert.equal(sink.liveCalls, 1);
  held.resolve();
  await until(() => sink.has(2, 'recovered overflow edit') && sink.liveCalls === 2);
});

test('invalid reload retains a healthy handler, and removing the last channel unregisters it', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const runner = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => runner.stop());
  await runner.reload(['holidays', peerId]);
  const [[builder, callback]] = client.handlers;
  await assert.rejects(runner.reload(['second', 'missing']), /Unknown alias/);
  assert.deepEqual(client.handlers, [[builder, callback]]);
  await client.emit(newUpdate(message(8)));
  await until(() => sink.has(8));
  await runner.reload([]);
  assert.equal(client.handlers.length, 0);
  callback(newUpdate(message(9)));
  await client.reconnect();
  assert.equal(sink.has(9), false);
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

test('12 SQLite runner restart retries an aborted sparse page, fences a stopped RPC and reports lost PTS',
  { timeout: 8000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'travel-source-runtime-'));
    const path = join(dir, 'inbox.sqlite');
    const clock = () => time * 1000;
    let storage = new TravelStore(path, { clock });
    const client = new Client();
    client.messages.set(12, message(12));
    client.messages.set(10, message(10));
    client.messages.set(6, message(6));
    const sql = new Database(path);
    const cursor = (stream: string) =>
      (sql.prepare('SELECT cursor FROM history WHERE stream=?').get(stream) as { cursor: string } | undefined)?.cursor;
    const ids = () => (sql.prepare("SELECT DISTINCT json_extract(message,'$.revision.post.messageId') AS id FROM inbox ORDER BY id + 0")
      .all() as { id: string }[]).map(({ id }) => id);
    const fault = deferred();
    const lateRpc = deferred();
    const entered = deferred();
    let runner = new TelegramSourceRunner(client.port, sqliteTelegramSourceSink(storage, 'fixture-1'), {
      ...options, retryBaseMs: 2000, onMetric(metric) { if (metric === 'retry') fault.resolve(); },
    });
    t.after(async () => {
      lateRpc.resolve();
      await runner.stop();
      storage.close();
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    });
    sql.exec(`CREATE TRIGGER reject_page BEFORE INSERT ON inbox WHEN json_extract(NEW.message,'$.revision.post.messageId')='10'
      BEGIN SELECT raise(ABORT,'page fault'); END`);
    await runner.reload(['holidays']);
    await fault.promise;
    await runner.stop();
    const pinned = cursor(historyId)!;
    assert.deepEqual(JSON.parse(pinned), { kind: 'history-scan', scan: { upper: 12, lower: 5, offset: 11 } });
    assert.deepEqual(ids(), ['12']);
    assert.equal(JSON.parse(cursor(differenceId)!).pts, 100);
    sql.exec('DROP TRIGGER reject_page');
    storage.close();
    storage = new TravelStore(path, { clock });
    client.before = async (request) => {
      if (request instanceof Api.channels.GetMessages) { entered.resolve(); await lateRpc.promise; }
    };
    runner = new TelegramSourceRunner(client.port, sqliteTelegramSourceSink(storage, 'fixture-1'), options);
    await runner.reload(['holidays']);
    await entered.promise;
    const stop = runner.stop();
    lateRpc.resolve();
    await stop;
    assert.equal(cursor(historyId), pinned);
    assert.deepEqual(ids(), ['12']);
    assert.equal(client.handlers.length, 0);

    const historyDone = deferred();
    const repaired = deferred();
    const sink = sqliteTelegramSourceSink(storage, 'fixture-1');
    client.before = undefined;
    client.messages.set(18, message(18));
    const missedEdit = message(6, { message: 'missed edit', editDate: time + 9 });
    client.diff = (pts) => {
      if (pts === 100) return new Api.updates.ChannelDifference({ pts: 110, final: false, newMessages: [],
        otherUpdates: [editUpdate(missedEdit)], chats: [], users: [] });
      if (pts !== 110) return new Api.updates.ChannelDifferenceEmpty({ pts, final: true });
      return new Api.updates.ChannelDifferenceTooLong({
        dialog: new Api.Dialog({ peer, topMessage: 18, pts: 200, notifySettings: new Api.PeerNotifySettings({}),
          readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0 }),
        messages: [message(18)], users: [], chats: [],
      });
    };
    runner = new TelegramSourceRunner(client.port, {
      ...sink,
      async commitHistory(commit) {
        const ok = await sink.commitHistory(commit);
        if (ok && commit.streamId === historyId && commit.page.complete) historyDone.resolve();
        if (ok && commit.streamId === differenceId
          && cursorWithoutIntake(commit.page.nextCursor) === '{"kind":"difference-pts","pts":200,"coverageGap":true}') {
          repaired.resolve();
        }
        return ok;
      },
    }, options);
    await runner.reload(['holidays']);
    await client.emit(newUpdate(message(10)));
    await Promise.all([historyDone.promise, repaired.promise]);
    assert.deepEqual(ids(), ['6', '10', '12', '18']);
    const oldPost = { source: 'telegram.mtproto', peerId, messageId: '6' };
    const editHead = storage.getRevisionHead(oldPost)?.revision;
    assert.ok(editHead);
    assert.equal(storage.getMessage(editHead)?.text, 'missed edit');
    assert.equal(storage.health().jobs.find(({ kind }) => kind === 'parse')?.count, 5);
    assert.deepEqual(runner.degradedStatus().get(peerId), ['difference-gap']);
    assert.equal(typeof JSON.parse(cursor(differenceId)!).intake, 'string');
    await runner.stop();
    storage.close();
    storage = new TravelStore(path, { clock });
    assert.deepEqual(JSON.parse(cursor(differenceId)!), { kind: 'difference-pts', pts: 200, coverageGap: true });
    const gap = deferred();
    runner = new TelegramSourceRunner(client.port, sqliteTelegramSourceSink(storage, 'fixture-1'), {
      ...options, onMetric(metric) { if (metric === 'difference-gap') gap.resolve(); },
    });
    await runner.reload(['holidays']);
    await gap.promise;
    assert.deepEqual(runner.degradedStatus().get(peerId), ['difference-gap']);
  });
test('decoded difference slices and final responses with null timeout commit inbox, PTS and history', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const runner = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => runner.stop());
  sink.checkpoints.set(differenceId, {
    streamId: differenceId, cursor: '{"kind":"difference-pts","pts":100}', complete: true, fenceToken: 'old',
  });
  client.diff = (pts) => {
    if (pts === 100 || pts === 101) {
      const result = wire(new Api.updates.ChannelDifference({
        pts: pts + 1, final: pts === 101, newMessages: pts === 100 ? [message(30)] : [],
        otherUpdates: pts === 101 ? [editUpdate(message(2, { editDate: time + 4 }))] : [], users: [], chats: [],
      }));
      assert.equal(result.timeout, null);
      return result;
    }
    const result = wire(new Api.updates.ChannelDifferenceEmpty({ pts, final: true }));
    assert.equal(result.timeout, null);
    return result;
  };
  await runner.reload(['holidays']);
  await until(() => sink.historyComplete() && sink.has(2));
  assert.equal(sink.has(30), true);
  assert.equal(JSON.parse(sink.checkpoints.get(differenceId)!.cursor!).pts, 102);
  await client.reconnect();
  await until(() => sink.commits.some(({ expectedCursor }) =>
    cursorWithoutIntake(expectedCursor) === '{"kind":"difference-pts","pts":102}'));
});

test('decoded null dialog PTS falls back to channel PTS and committed coverage loss survives restart', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const runner = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => runner.stop());
  sink.checkpoints.set(differenceId, {
    streamId: differenceId, cursor: '{"kind":"difference-pts","pts":100}', complete: true, fenceToken: 'old',
  });
  client.pts = 200;
  client.messages.set(42, message(42));
  client.messages.set(39, message(39, { editDate: time + 5 }));
  client.diff = (pts) => {
    if (pts !== 100) return wire(new Api.updates.ChannelDifferenceEmpty({ pts, final: true }));
    const result = wire(new Api.updates.ChannelDifferenceTooLong({
      final: true, dialog: new Api.Dialog({ peer, topMessage: 42, notifySettings: new Api.PeerNotifySettings({}),
        readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0 }),
      messages: [], users: [], chats: [],
    }));
    assert.ok(result.dialog instanceof Api.Dialog);
    assert.equal(result.dialog.pts, null);
    return result;
  };
  await runner.reload(['holidays']);
  const repaired = '{"kind":"difference-pts","pts":200,"coverageGap":true}';
  await until(() => sink.commits.some(({ expectedCursor }) => cursorWithoutIntake(expectedCursor) === repaired));
  assert.ok(client.requests.some(({ request }) => request instanceof Api.channels.GetFullChannel));
  assert.ok(sink.commits.some(({ streamId, page }) =>
    streamId === differenceId && page.messages.some(({ revision }) => revision.post.messageId === '39')));
  assert.deepEqual(runner.degradedStatus().get(peerId), ['difference-gap']);
  const firstRepair = sink.commits.find(({ page }) => page.nextCursor?.includes('difference-repair'));
  assert.equal(JSON.parse(firstRepair!.page.nextCursor!).coverageGap, true);
  await runner.stop();

  const restarted = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => restarted.stop());
  const previous = sink.commits.length;
  await restarted.reload(['holidays']);
  await until(() => sink.commits.slice(previous).some(({ expectedCursor }) => cursorWithoutIntake(expectedCursor) === repaired));
  assert.deepEqual(restarted.degradedStatus().get(peerId), ['difference-gap']);
  assert.equal(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor), repaired);
});

for (const knownBoundary of [true, false]) {
  test(`bootstrap snapshot at PTS 102 ${knownBoundary ? 'replays the earliest dropped edit' : 'persists unknown coverage loss'}`, async (t) => {
    const client = new Client();
    const sink = new Sink();
    const bootstrap = deferred();
    const runner = new TelegramSourceRunner(client.port, sink, { ...options, liveQueueSize: 1 });
    t.after(async () => { bootstrap.resolve(); await runner.stop(); });
    client.aliases.set('@renamed', channel(channelId, 'renamed'));
    client.messages.set(50, message(50));
    client.pts = 102;
    let started = false;
    client.before = async (request) => {
      if (request instanceof Api.channels.GetFullChannel) {
        started = true;
        await bootstrap.promise;
      }
    };
    await runner.reload(['holidays']);
    await until(() => started);
    const [[builder, callback]] = client.handlers;
    await runner.reload(['renamed']);
    assert.deepEqual(client.handlers, [[builder, callback]]);
    const edit = (id: number, pts: number, ptsCount = 1) =>
      new Api.UpdateEditChannelMessage({ message: message(id, { editDate: time + id }), pts, ptsCount });
    await client.emitShort(edit(2, 101));
    if (knownBoundary) await client.emitShort(edit(4, 103));
    await client.emitShort(edit(3, 102, knownBoundary ? 1 : 0));
    assert.equal(sink.liveCalls, 0);
    assert.deepEqual(runner.degradedStatus().get(peerId), ['live-overflow']);
    assert.equal(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor), null);
    client.diff = (pts) => pts === 101
      ? wire(new Api.updates.ChannelDifference({ final: true, pts: 103, newMessages: [], users: [], chats: [],
        otherUpdates: [edit(3, 102), edit(4, 103)] }))
      : wire(new Api.updates.ChannelDifferenceEmpty({ pts, final: true }));
    bootstrap.resolve();
    await until(() => sink.historyComplete() && sink.commits.some(({ streamId, page }) =>
      streamId === differenceId && page.complete));
    assert.equal(sink.liveCalls, 1);
    assert.equal(client.requests.filter(({ request }) => request instanceof Api.channels.GetFullChannel).length, 1);
    const first = client.requests.find(({ request }) => request instanceof Api.updates.GetChannelDifference)?.request;
    assert.ok(first instanceof Api.updates.GetChannelDifference);
    assert.equal(first.pts, knownBoundary ? 101 : 102);
    assert.equal(sink.has(2), true);
    assert.equal(sink.has(3), knownBoundary);
    const checkpoint = JSON.parse(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor)!);
    if (knownBoundary) {
      assert.equal(sink.has(4), true);
      assert.deepEqual(checkpoint, { kind: 'difference-pts', pts: 103 });
    } else {
      const firstCommit = sink.commits.find(({ streamId }) => streamId === differenceId);
      assert.deepEqual(JSON.parse(cursorWithoutIntake(firstCommit!.page.nextCursor)!), { kind: 'difference-bootstrap', pts: 102, coverageGap: true });
      assert.ok(sink.commits.some(({ page }) =>
        cursorWithoutIntake(page.nextCursor) === '{"kind":"difference-repair","pts":102,"coverageGap":true}'));
      assert.deepEqual(checkpoint, { kind: 'difference-pts', pts: 102, coverageGap: true });
    }
    await runner.stop();

    const restart = new TelegramSourceRunner(client.port, sink, options);
    t.after(() => restart.stop());
    const commits = sink.commits.length;
    await restart.reload(['holidays']);
    await until(() => sink.commits.slice(commits).some(({ streamId }) => streamId === differenceId));
    assert.equal(sink.has(3), knownBoundary);
    assert.deepEqual(restart.degradedStatus().get(peerId), knownBoundary ? undefined : ['difference-gap']);
  });
}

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

/** Real GramJS invocation and TL serialization, with only the sender queue replaced. */
function offlineGramClient(handle: (request: Api.AnyRequest) => Promise<Parameters<typeof wire>[0]> | Parameters<typeof wire>[0]) {
  const client = new TelegramClient(new MemorySession(), 1, 'dummy', { floodSleepThreshold: 0, requestRetries: 1 });
  client.setLogLevel(LogLevel.NONE);
  client.connect = () => assert.fail('Network disabled in Telegram fixture');
  client._selfInputPeer = new Api.InputPeerUser({ userId: returnBigInt(1), accessHash: returnBigInt(2) });
  client._connectedDeferred.resolve();
  const calls: { request: Api.AnyRequest; at: number }[] = [];
  client._sender = {
    addStateToQueue(state: RequestState) {
      const reader = new BinaryReader(state.data);
      const original = state.request as Api.AnyRequest;
      assert.equal(reader.readInt(false), original.CONSTRUCTOR_ID);
      const request = (original.constructor as unknown as { fromReader(reader: BinaryReader): Api.AnyRequest }).fromReader(reader);
      calls.push({ request, at: Date.now() });
      void Promise.resolve().then(() => handle(request)).then((result) => state.resolve(wire(result))).catch(state.reject);
    },
  } as unknown as typeof client._sender;
  return { client, calls };
}

test('real GramJS checks modern and legacy invite hashes verbatim and refuses preview-only access', async () => {
  let joined = true;
  const { client, calls } = offlineGramClient((request) => {
    assert.ok(request instanceof Api.messages.CheckChatInvite);
    assert.equal(request.hash, 'MiXeD_42');
    return joined ? new Api.ChatInviteAlready({ chat: channel() })
      : new Api.ChatInvitePeek({ chat: channel(), expires: time + 1 });
  });
  const resolve = (alias: string) => TelegramSourceAdapter.resolve(client, alias, options);
  assert.equal((await resolve('https://t.me/+MiXeD_42')).peerId, peerId);
  assert.equal((await resolve('https://telegram.me/joinchat/MiXeD_42/')).peerId, peerId);
  joined = false;
  await assert.rejects(resolve('https://t.me/+MiXeD_42'), /existing channel membership/);
  assert.equal(calls.length, 3); // no join/import RPC
});

test('real cold numeric GetChannels preserves typed FloodWait and retries after its deadline', async (t) => {
  let attempts = 0;
  const { client, calls } = offlineGramClient((request) => {
    if (request instanceof Api.channels.GetFullChannel) return fullChannel(100);
    assert.ok(request instanceof Api.channels.GetChannels);
    assert.ok(request.id[0] instanceof Api.InputChannel);
    assert.equal(request.id[0].channelId.toString(), channelId.toString());
    assert.equal(request.id[0].accessHash.toString(), '0');
    if (++attempts < 3) throw RPCMessageToError(new Api.RpcError({ errorMessage: 'FLOOD_WAIT_1', errorCode: 420 }), request);
    return new Api.messages.Chats({ chats: [channel()] });
  });
  await assert.rejects(TelegramSourceAdapter.resolve(client, peerId, options), (error) =>
    error instanceof FloodWaitError && error.seconds === 1);
  const metrics: TelegramSourceMetric[] = [];
  const runner = new TelegramSourceRunner(client, new Sink(), { ...options, onMetric: (metric) => metrics.push(metric) });
  t.after(() => runner.stop());
  await runner.reload([peerId]);
  assert.equal(attempts, 3);
  assert.ok(calls[2].at >= calls[1].at + 1000);
  assert.ok(metrics.includes('flood-wait'));
  await runner.stop();
  assert.equal((await TelegramSourceAdapter.resolve(client, peerId, options)).peerId, peerId);
  assert.equal(calls.filter(({ request }) => request instanceof Api.channels.GetChannels).length, 3);
});

test('typed FloodWait from a deselected in-flight bootstrap delays the replacement peer RPC', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const held = deferred();
  const metrics: TelegramSourceMetric[] = [];
  const runner = new TelegramSourceRunner(client.port, sink, { ...options, onMetric: (metric) => metrics.push(metric) });
  t.after(async () => { held.resolve(); await runner.stop(); });
  let entered = false;
  let rejectedAt = 0;
  client.before = async (request) => {
    if (!entered && request instanceof Api.channels.GetFullChannel) {
      entered = true;
      await held.promise;
      rejectedAt = Date.now();
      throw RPCMessageToError(new Api.RpcError({ errorMessage: 'FLOOD_WAIT_1', errorCode: 420 }), request);
    }
  };
  await runner.reload(['holidays']);
  await until(() => entered);
  let resolved = false;
  client.resolveBefore = async () => { resolved = true; };
  const replacement = runner.reload(['second']);
  await until(() => resolved);
  held.resolve();
  await replacement;
  assert.ok(metrics.includes('flood-wait'));
  assert.equal(client.handlers.length, 1);
  assert.equal(sink.commits.length, 0);
  await until(() => client.requests.length > 1);
  assert.ok(client.requests[1].at >= rejectedAt + 1000);
});

test('cold-alias FloodWait defers a source job after lease acquisition and releases its fence', async (t) => {
  let floodAt = 0;
  const { client, calls } = offlineGramClient((request) => {
    if (request instanceof Api.contacts.ResolveUsername) {
      return new Api.contacts.ResolvedPeer({ peer, chats: [channel()], users: [] });
    }
    if (request instanceof Api.channels.GetFullChannel) return fullChannel(100);
    if (request instanceof Api.updates.GetChannelDifference) {
      return new Api.updates.ChannelDifferenceEmpty({ pts: request.pts, final: true });
    }
    if (request instanceof Api.messages.GetHistory) return new Api.messages.Messages({ messages: [], users: [], chats: [] });
    assert.ok(request instanceof Api.channels.GetChannels);
    floodAt ||= Date.now();
    throw RPCMessageToError(new Api.RpcError({ errorMessage: 'FLOOD_WAIT_1', errorCode: 420 }), request);
  });
  const sink = new Sink();
  const leaseGate = deferred();
  const originalBegin = sink.beginHistory.bind(sink);
  let acquiring = false;
  sink.beginHistory = async (streamId, reopen) => {
    if (streamId === historyId && !acquiring) {
      acquiring = true;
      await leaseGate.promise;
    }
    return originalBegin(streamId, reopen);
  };
  const metrics: TelegramSourceMetric[] = [];
  const runner = new TelegramSourceRunner(client, sink, { ...options, onMetric: (metric) => metrics.push(metric) });
  t.after(async () => { leaseGate.resolve(); await runner.stop(); });
  await runner.reload(['holidays']);
  await until(() => acquiring);
  const reload = runner.reload(['holidays', `-100${otherId}`]);
  await until(() => metrics.includes('flood-wait'));
  const firstFlood = floodAt;
  leaseGate.resolve();
  await until(() => sink.checkpoints.has(historyId) && !sink.active.has(historyId));
  assert.equal(sink.checkpoints.get(historyId)?.cursor, null);
  assert.equal(calls.some(({ request }) => request instanceof Api.messages.GetHistory), false);
  await until(() => calls.some(({ request }) => request instanceof Api.messages.GetHistory));
  const read = calls.find(({ request }) => request instanceof Api.messages.GetHistory)!;
  assert.ok(read.at >= firstFlood + 1000);
  await runner.stop();
  await reload;
});

test('stop during the first checkpoint leaves a provisional cursor that repairs and reports lost intake on restart', async (t) => {
  const client = new Client();
  const sink = new Sink();
  const hold = deferred();
  const runner = new TelegramSourceRunner(client.port, sink, { ...options, liveQueueSize: 1 });
  t.after(async () => { hold.resolve(); await runner.stop(); });
  client.pts = 102;
  client.messages.set(50, message(50));
  client.messages.set(48, message(48, { editDate: time + 3 }));
  client.diff = () => wire(new Api.updates.ChannelDifferenceEmpty({ pts: 102, final: true }));
  const commitHistory = sink.commitHistory.bind(sink);
  let committing = false;
  sink.commitHistory = async (commit) => {
    if (commit.streamId === differenceId && commit.expectedCursor === null) {
      assert.deepEqual(JSON.parse(cursorWithoutIntake(commit.page.nextCursor)!), { kind: 'difference-bootstrap', pts: 102 });
      committing = true;
      await hold.promise;
    }
    return commitHistory(commit);
  };
  await runner.reload(['holidays']);
  await until(() => committing);
  for (const id of [2, 3]) {
    await client.emitShort(new Api.UpdateEditChannelMessage({
      message: message(id, { editDate: time + id }), pts: 99 + id, ptsCount: 1,
    }));
  }
  assert.deepEqual(runner.degradedStatus().get(peerId), ['live-overflow']);
  const stop = runner.stop();
  hold.resolve();
  await stop;
  assert.equal(sink.liveCalls, 0);
  assert.equal(sink.active.size, 0);

  const restart = new TelegramSourceRunner(client.port, sink, options);
  t.after(() => restart.stop());
  await restart.reload(['holidays']);
  const repaired = '{"kind":"difference-pts","pts":102,"coverageGap":true}';
  await until(() => sink.commits.some(({ page }) => page.complete && cursorWithoutIntake(page.nextCursor) === repaired));
  assert.deepEqual(restart.degradedStatus().get(peerId), ['difference-gap']);
  assert.ok(sink.commits.some(({ streamId, page }) =>
    streamId === differenceId && page.messages.some(({ revision }) => revision.post.messageId === '48')));
  assert.equal(sink.has(3), false); // Outside bounded repair.
  assert.equal(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor), repaired);
});

for (const transient of [true, false]) {
  test(`rejected wire edit queued during bootstrap ${transient ? 'survives one sink failure' : 'marks unknown coverage durably'}`, async (t) => {
    const client = new Client();
    const sink = new Sink();
    const hold = deferred();
    const runner = new TelegramSourceRunner(client.port, sink, options);
    t.after(async () => { hold.resolve(); await runner.stop(); });
    client.pts = 102;
    client.messages.set(50, message(50));
    let entered = false;
    client.before = async (request) => {
      if (request instanceof Api.channels.GetFullChannel) {
        entered = true;
        await hold.promise;
      }
    };
    sink.admission = async () => {
      if (transient && sink.liveCalls > 1) return;
      throw new Error('Offline sink admission fixture');
    };
    await runner.reload(['holidays']);
    await until(() => entered);
    await client.emitShort(new Api.UpdateEditChannelMessage({
      message: message(3, { editDate: time + 2 }), pts: 102, ptsCount: transient ? 1 : 0,
    }));
    hold.resolve();
    await until(() => sink.liveCalls === 2 && sink.commits.some(({ streamId, page }) =>
      streamId === differenceId && page.complete));
    assert.equal(sink.has(3), transient);
    assert.equal(JSON.parse(sink.checkpoints.get(differenceId)!.cursor!).coverageGap, transient ? undefined : true);
    assert.ok(runner.degradedStatus().get(peerId)?.includes('live-admit-failure'));
  });
}

for (const stage of ['drain', 'promotion', 'unknown', 'stop-known', 'stop-unknown', 'stop-rejected'] as const) {
  test(`reordered overflow during bootstrap ${stage} preserves replay or coverage loss`, async (t) => {
    const stops = stage.startsWith('stop-');
    const known = stage !== 'unknown' && stage !== 'stop-unknown';
    const rejectsCorrection = stage === 'stop-rejected';
    const client = new Client();
    const sink = new Sink();
    const firstCommit = deferred();
    const laterWork = deferred();
    const runner = new TelegramSourceRunner(client.port, sink, { ...options, liveQueueSize: 1 });
    t.after(async () => { firstCommit.resolve(); laterWork.resolve(); await runner.stop(); });
    client.pts = 104;
    client.messages.set(50, message(50));
    const packet = (id: number, pts: number, ptsCount = 1) => new Api.UpdateEditChannelMessage({
      message: message(id, { editDate: time + id }), pts, ptsCount,
    });
    const delayed = packet(3, 102, known ? 1 : 0);
    const packets = [packet(2, 101), delayed, packet(4, 104), packet(5, 105)];
    client.diff = (pts) => wire(new Api.updates.ChannelDifference({
      final: true, pts: 105, newMessages: [], users: [], chats: [], otherUpdates: packets.filter((event) => event.pts > pts),
    }));
    let committing = false;
    let blocked = false;
    const commitHistory = sink.commitHistory.bind(sink);
    sink.commitHistory = async (commit) => {
      if (commit.streamId === differenceId && commit.expectedCursor === null) {
        committing = true;
        await firstCommit.promise;
      } else if (stage !== 'drain' && !blocked && commit.streamId === differenceId
        && commit.expectedCursor?.includes('difference-bootstrap')) {
        blocked = true;
        assert.deepEqual(JSON.parse(cursorWithoutIntake(commit.page.nextCursor)!), { kind: 'difference-promotion', pts: 103 });
        await laterWork.promise;
      } else if (rejectsCorrection && commit.expectedCursor?.includes('difference-promotion')
        && commit.page.nextCursor?.includes('difference-promotion')) {
        return false;
      }
      return commitHistory(commit);
    };
    if (stage === 'drain') {
      sink.admission = async () => {
        if (blocked) return;
        blocked = true;
        await laterWork.promise;
      };
    }
    await runner.reload(['holidays']);
    await until(() => committing);
    await client.emitShort(packets[0]);
    await client.emitShort(packets[2]); // Overflow with replay boundary 103.
    firstCommit.resolve();
    await until(() => blocked);
    await client.emitShort(packets[3]);
    await client.emitShort(delayed); // Overflow again, after the first CAS settled.
    const stop = stops ? runner.stop() : undefined;
    laterWork.resolve();
    let active = runner;
    if (stop) {
      await stop;
      assert.equal(client.handlers.length, 0);
      assert.equal(sink.active.size, 0);
      const cursor = sink.checkpoints.get(differenceId)!.cursor!;
      const saved = JSON.parse(cursorWithoutIntake(cursor)!);
      assert.equal(Boolean(JSON.parse(cursor).intake), rejectsCorrection);
      assert.deepEqual(saved, { kind: known ? 'difference-promotion' : 'difference-repair',
        pts: known && !rejectsCorrection ? 101 : 103, ...(!known ? { coverageGap: true } : {}) });
      const restarted = new TelegramSourceRunner(client.port, sink, options);
      t.after(() => restarted.stop());
      active = restarted;
      await active.reload(['holidays']);
    }
    await until(() => sink.commits.some(({ streamId, page }) =>
      streamId === differenceId && page.complete && JSON.parse(page.nextCursor!).pts === 105));
    const firstRequest = client.requests.find(({ request }) => request instanceof Api.updates.GetChannelDifference)?.request;
    assert.ok(firstRequest instanceof Api.updates.GetChannelDifference);
    const checkpoint = JSON.parse(cursorWithoutIntake(sink.checkpoints.get(differenceId)?.cursor)!);
    const recovered = known && !rejectsCorrection;
    assert.equal(firstRequest.pts, recovered ? 101 : 103);
    assert.equal(sink.has(3), recovered);
    const degraded = !recovered || stops;
    assert.equal(checkpoint.coverageGap, degraded ? true : undefined);
    assert.equal(active.degradedStatus().get(peerId)?.includes('difference-gap') ?? false, degraded);
  });
}

for (const outcome of ['known', 'unknown', 'rejected', 'clean'] as const) {
  test(`first server-backed CAS at PTS 105 reopens safely after ${outcome} shutdown`, async (t) => {
    const client = new Client();
    const sink = new Sink();
    const initialCommit = deferred();
    const serverCommit = deferred();
    const runner = new TelegramSourceRunner(client.port, sink, { ...options, liveQueueSize: 1 });
    t.after(async () => { initialCommit.resolve(); serverCommit.resolve(); await runner.stop(); });
    client.pts = 104;
    client.messages.set(50, message(50));
    client.messages.set(48, message(48, { editDate: time + 3 }));
    const packet = (id: number, pts: number, ptsCount = 1) => new Api.UpdateEditChannelMessage({
      message: message(id, { editDate: time + id }), pts, ptsCount,
    });
    const late = packet(3, 102, outcome === 'unknown' ? 0 : 1);
    const packets = [packet(2, 101), late, packet(4, 104), packet(5, 105)];
    client.diff = (pts) => wire(new Api.updates.ChannelDifference({ final: true, pts: 105,
      newMessages: [], users: [], chats: [], otherUpdates: packets.filter((event) => event.pts > pts),
    }));
    let initial = false;
    let server = false;
    const commitHistory = sink.commitHistory.bind(sink);
    sink.commitHistory = async (commit) => {
      if (commit.streamId === differenceId && commit.expectedCursor === null) {
        initial = true;
        await initialCommit.promise;
      } else if (commit.streamId === differenceId && commit.expectedCursor?.includes('difference-promotion') && !server) {
        assert.equal(JSON.parse(commit.page.nextCursor!).pts, 105);
        assert.equal(typeof JSON.parse(commit.page.nextCursor!).intake, 'string');
        server = true;
        await serverCommit.promise;
      } else if (commit.streamId === differenceId && outcome === 'rejected'
        && commit.expectedCursor?.includes('"intake"') && !commit.page.nextCursor?.includes('"intake"')) {
        return false;
      }
      return commitHistory(commit);
    };
    await runner.reload(['holidays']);
    await until(() => initial);
    await client.emitShort(packets[0]);
    await client.emitShort(packets[2]);
    initialCommit.resolve();
    await until(() => server);
    if (outcome !== 'clean') {
      await client.emitShort(packets[3]);
      await client.emitShort(late);
    }
    const stopped = runner.stop();
    serverCommit.resolve();
    await stopped;
    const saved = JSON.parse(sink.checkpoints.get(differenceId)!.cursor!);
    assert.equal(Boolean(saved.intake), outcome === 'rejected');
    const replayFrom = outcome === 'known' ? 101 : outcome === 'unknown' ? 104 : 105;
    assert.equal(saved.pts, replayFrom);
    assert.equal(saved.kind, outcome === 'unknown' ? 'difference-repair' : 'difference-pts');
    assert.equal(sink.active.size, 0);
    assert.equal(client.handlers.length, 0);
    const previousCalls = client.requests.length;

    const restarted = new TelegramSourceRunner(client.port, sink, options);
    t.after(() => restarted.stop());
    await restarted.reload(['holidays']);
    await until(() => client.requests.slice(previousCalls).some(({ request }) => request instanceof Api.updates.GetChannelDifference)
      && sink.checkpoints.get(differenceId)?.complete === true
      && Boolean(JSON.parse(sink.checkpoints.get(differenceId)!.cursor!).intake));
    const first = client.requests.slice(previousCalls).find(({ request }) => request instanceof Api.updates.GetChannelDifference)?.request;
    assert.ok(first instanceof Api.updates.GetChannelDifference);
    assert.equal(first.pts, replayFrom);
    assert.equal(sink.has(3), outcome === 'known');
    const repaired = outcome === 'unknown' || outcome === 'rejected';
    assert.equal(Boolean(JSON.parse(sink.checkpoints.get(differenceId)!.cursor!).coverageGap), repaired);
    assert.equal(restarted.degradedStatus().get(peerId)?.includes('difference-gap') ?? false, repaired);
    assert.equal(sink.commits.some(({ streamId, page }) => streamId === differenceId
      && page.messages.some(({ revision }) => revision.post.messageId === '48')), repaired);
  });
}
