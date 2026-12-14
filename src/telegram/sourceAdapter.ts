import { Api, type TelegramClient } from 'telegram';
import { RPCError } from 'telegram/errors';
import { returnBigInt } from 'telegram/Helpers';
import { Raw } from 'telegram/events/Raw';
import { UpdateConnectionState } from 'telegram/network';
import { z } from 'zod';
import type { HistoryPage, RawSourceMessage, SourceAdapter } from '../domain/ingestion';
import { channelPeerId, normalizeTelegramMessage, telegramSource, updateMessage } from './sourceMessage';
import { SourceWakeup } from './sourceQueue';

export type TelegramSourceClient = Pick<TelegramClient,
  'invoke' | 'getEntity' | 'getInputEntity' | 'addEventHandler' | 'removeEventHandler' | 'floodSleepThreshold'>
  & Partial<Pick<TelegramClient, '_entityCache' | 'session'>>;

export type TelegramSourceMetric = 'live-overflow' | 'live-admit-failure' | 'quarantine'
  | 'difference-gap' | 'reconcile-requested' | 'retry' | 'flood-wait' | 'reload' | 'reload-failure' | 'checkpoint-busy';

export interface TelegramSourceOptions {
  pageSize?: number;
  /** Bootstrap deliberately includes this many recent channel ID positions. Older IDs are outside coverage. */
  initialLookbackIds: number;
  /** After PTS loss, refetch this many recent ID positions (max 10,000). Older edits and intermediate revisions may be lost. */
  repairLookbackIds?: number;
  liveQueueSize?: number;
  onMetric?: (metric: TelegramSourceMetric, peerId?: string) => void;
}

const seq = z.number().int().min(0).max(0x7fffffff);
const scanSchema = z.object({ upper: seq, lower: seq, offset: seq }).refine(
  ({ upper, lower, offset }) => lower <= upper && (offset === 0 || (offset > lower && offset <= upper)),
);
const historyCursor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('history-ready'), high: seq }),
  z.object({ kind: z.literal('history-scan'), scan: scanSchema }),
]);
const coverageGap = z.literal(true).optional();
const differenceCursor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('difference-pts'), pts: seq, coverageGap }),
  z.object({ kind: z.literal('difference-bootstrap'), pts: seq, coverageGap }),
  z.object({ kind: z.literal('difference-promotion'), pts: seq, coverageGap }),
  z.object({ kind: z.literal('difference-repair'), pts: seq, coverageGap, scan: scanSchema.optional() }),
]);
type Scan = z.infer<typeof scanSchema>;
type BeforeRpc = () => void;
export type DifferenceIntakeLoss = { readonly replayFrom?: number; readonly coverageGap?: true };

const intakeMarker = z.object({ intake: z.string().optional() });

export function differenceIntake(cursor: string | null): string | undefined {
  return cursor === null ? undefined : intakeMarker.parse(JSON.parse(cursor)).intake;
}

export function markDifferenceIntake(page: HistoryPage, intake: string): HistoryPage {
  if (page.nextCursor === null) throw new Error('Telegram difference checkpoint requires a cursor');
  const state = differenceCursor.parse(JSON.parse(page.nextCursor));
  return { ...page, nextCursor: JSON.stringify({ ...state, intake }) };
}

export function settleDifferenceIntake(cursor: string, intake: string, loss?: DifferenceIntakeLoss): HistoryPage | undefined {
  if (differenceIntake(cursor) !== intake) return undefined;
  const state = differenceCursor.parse(JSON.parse(cursor));
  const pts = Math.min(state.pts, loss?.replayFrom ?? state.pts);
  if (loss?.coverageGap) {
    return { messages: [], complete: false,
      nextCursor: JSON.stringify({ kind: 'difference-repair', pts, coverageGap: true }) };
  }
  const nextCursor = JSON.stringify({ ...state, pts });
  return state.kind === 'difference-pts' ? { messages: [], nextCursor, complete: true }
    : { messages: [], nextCursor, complete: false };
}

export function sourceMetric(options: TelegramSourceOptions, metric: TelegramSourceMetric, peerId?: string): void {
  try {
    options.onMetric?.(metric, peerId);
  } catch {
    // Telemetry must not change admission or checkpoint behavior.
  }
}

function inputChannel(entity: unknown): Api.InputPeerChannel {
  if (!(entity instanceof Api.Channel) || entity.min || !entity.accessHash) {
    throw new Error('Telegram alias did not resolve to an accessible channel');
  }
  return new Api.InputPeerChannel({ channelId: entity.id, accessHash: entity.accessHash });
}

function cachedChannel(client: TelegramSourceClient, markedId: string): Api.InputPeerChannel | undefined {
  // Both lookups are local in locked GramJS. getInputEntity also tries the network
  // and its cold GetChannels fallback swallows typed RPC errors.
  for (const lookup of [() => client._entityCache?.get(markedId), () => client.session?.getInputEntity(returnBigInt(markedId))]) {
    try {
      const peer: unknown = lookup();
      if (peer instanceof Api.InputPeerChannel && channelPeerId(peer.channelId) === markedId) return peer;
    } catch {
      // A missing cache entry is reported as an exception.
    }
  }
  return undefined;
}

async function resolveMarkedChannel(client: TelegramSourceClient, markedId: string, beforeRpc?: BeforeRpc): Promise<Api.InputPeerChannel> {
  const cached = cachedChannel(client, markedId);
  if (cached) return cached;
  const id = returnBigInt(markedId.slice(4));
  beforeRpc?.();
  const result = await client.invoke(new Api.channels.GetChannels({
    id: [new Api.InputChannel({ channelId: id, accessHash: returnBigInt(0) })],
  }));
  const channel = result.chats.find((entity) => entity instanceof Api.Channel && entity.id.equals(id));
  if (!channel) throw new Error('Telegram marked ID did not resolve to an accessible channel');
  return inputChannel(channel);
}

function bounded(value: number, max = 0x7fffffff): number {
  return z.number().int().min(1).max(max).parse(value);
}

/**
 * A source uses an existing authenticated client. Configure its public floodSleepThreshold
 * to 0 before handing it over, or supply a compatible transport that surfaces FloodWaitError.
 * This package uses the owner's connection and leaves its options in the owner's control.
 * History coverage is for readable source snapshots. Telegram can return MessageEmpty
 * for a deleted or inaccessible post. PTS bootstrap starts at the current channel state.
 */
export class TelegramSourceAdapter implements SourceAdapter {
  readonly peerId: string;
  readonly historyStreamId: string;
  readonly differenceStreamId: string;
  private readonly channel: Api.InputChannel;
  private readonly pageSize: number;
  private readonly initialLookback: number;
  private readonly repairLookback: number;
  private readonly liveLimit: number;
  private coverageGapReported = false;

  constructor(private readonly client: TelegramSourceClient, readonly peer: Api.InputPeerChannel,
    private readonly options: TelegramSourceOptions, private readonly beforeRpc?: BeforeRpc) {
    this.peerId = channelPeerId(peer.channelId);
    this.historyStreamId = `${telegramSource}:${this.peerId}:history`;
    this.differenceStreamId = `${telegramSource}:${this.peerId}:difference`;
    this.channel = new Api.InputChannel({ channelId: peer.channelId, accessHash: peer.accessHash });
    this.pageSize = bounded(options.pageSize ?? 50, 100);
    this.initialLookback = bounded(options.initialLookbackIds);
    this.repairLookback = bounded(options.repairLookbackIds ?? Math.min(this.initialLookback, 500), 10_000);
    this.liveLimit = bounded(options.liveQueueSize ?? 1000);
  }

  static async resolve(client: TelegramSourceClient, alias: string, options: TelegramSourceOptions,
    beforeRpc?: BeforeRpc): Promise<TelegramSourceAdapter> {
    requireExplicitFloodWait(client);
    const value = alias.trim();
    let peer: Api.InputPeerChannel;
    if (/^-100[1-9]\d*$/.test(value)) {
      peer = await resolveMarkedChannel(client, value, beforeRpc);
    } else {
      const name = /^(?:@|https:\/\/(?:t\.me|telegram\.me)\/)?([a-z][a-z0-9_]{3,31})\/?$/i.exec(value)?.[1];
      const inviteHash = /^https:\/\/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([a-z0-9_-]+)\/?$/i.exec(value)?.[1];
      if (inviteHash) {
        beforeRpc?.();
        const invite = await client.invoke(new Api.messages.CheckChatInvite({ hash: inviteHash }));
        if (!(invite instanceof Api.ChatInviteAlready)) throw new Error('Telegram invite requires existing channel membership');
        peer = inputChannel(invite.chat);
      } else {
        if (!name) throw new Error('Expected a Telegram channel username, link or marked channel ID');
        // getEntity resolves usernames afresh. getInputEntity can return an old session username.
        beforeRpc?.();
        peer = inputChannel(await client.getEntity(`@${name}`));
      }
    }
    return new TelegramSourceAdapter(client, peer, options, beforeRpc);
  }

  normalize(message: Api.Message): RawSourceMessage | undefined {
    if (!(message.peerId instanceof Api.PeerChannel) || channelPeerId(message.peerId.channelId) !== this.peerId) return undefined;
    try {
      return normalizeTelegramMessage(message, new Date().toISOString());
    } catch {
      sourceMetric(this.options, 'quarantine', this.peerId);
      throw new Error('Invalid Telegram source message');
    }
  }

  /** Synchronous callback registration. The callback should enqueue rather than await sink I/O. */
  subscribe(onMessage: (message: RawSourceMessage) => void, onGap: () => void): () => void {
    return subscribeTelegramUpdates(this.client, (message) => {
      let normalized: RawSourceMessage | undefined;
      try {
        normalized = this.normalize(message);
      } catch {
        onGap();
        return;
      }
      if (normalized) onMessage(normalized);
    }, (peerId) => {
      if (!peerId || peerId === this.peerId) onGap();
    });
  }

  /** Standalone iterator throws on gaps/overflow. Use the runner for scheduled durable recovery. */
  async *live(signal: AbortSignal): AsyncIterable<RawSourceMessage> {
    if (signal.aborted) return;
    const wakeup = new SourceWakeup();
    const pending: RawSourceMessage[] = [];
    let gap = false;
    const stop = this.subscribe((message) => {
      if (signal.aborted || gap) return;
      if (pending.length < this.liveLimit) pending.push(message);
      else {
        sourceMetric(this.options, 'live-overflow', this.peerId);
        gap = true;
      }
      wakeup.wake();
    }, () => {
      gap = true;
      wakeup.wake();
    });
    signal.addEventListener('abort', stop, { once: true });
    try {
      while (!signal.aborted) {
        if (gap) throw new Error('Telegram live stream requires reconciliation');
        const message = pending.shift();
        if (message) yield message;
        else await wakeup.wait(signal);
      }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  }

  private async getHead(signal: AbortSignal) {
    signal.throwIfAborted();
    requireExplicitFloodWait(this.client);
    this.beforeRpc?.();
    const result = await this.client.invoke(new Api.messages.GetHistory({ peer: this.peer, limit: 1 }));
    signal.throwIfAborted();
    if (result instanceof Api.messages.MessagesNotModified) throw new Error('Unexpected Telegram history response');
    return result.messages;
  }

  private async pin(lower: number | undefined, lookback: number, signal: AbortSignal): Promise<Scan> {
    const head = await this.getHead(signal);
    const upper = Math.max(lower ?? 0, ...head.map(({ id }) => seq.parse(id)));
    return { upper, lower: lower ?? Math.max(0, upper - lookback), offset: 0 };
  }

  private async scan(range: Scan, signal: AbortSignal) {
    const { upper, lower, offset } = range;
    if (upper === lower) return { messages: [], next: undefined };
    // Telegram puts an explicit MessageEmpty in each unavailable slot for GetMessages.
    // GetHistory is used only to pin the head, since its retained window can omit older IDs.
    const high = offset ? offset - 1 : upper;
    const size = Math.min(high - lower, this.pageSize);
    const ids = Array.from({ length: size }, (_, index) => new Api.InputMessageID({ id: high - index }));
    signal.throwIfAborted();
    requireExplicitFloodWait(this.client);
    this.beforeRpc?.();
    const result = await this.client.invoke(new Api.channels.GetMessages({ channel: this.channel, id: ids }));
    signal.throwIfAborted();
    if (result instanceof Api.messages.MessagesNotModified) throw new Error('Unexpected Telegram history response');
    const expected = new Set(ids.map(({ id }) => id));
    const messages: RawSourceMessage[] = [];
    for (const item of result.messages) {
      if (!expected.delete(item.id)) throw new Error('Unexpected Telegram history message ID');
      if (item instanceof Api.Message) {
        const normalized = this.normalize(item);
        if (!normalized) throw new Error('Telegram history returned another channel');
        messages.push(normalized);
      }
    }
    if (expected.size) throw new Error('Telegram history page did not verify the full ID interval');
    const lowest = high - size + 1;
    return { messages, next: lowest > lower + 1 ? { ...range, offset: lowest } : undefined };
  }

  async history(cursor: string | null, signal: AbortSignal): Promise<HistoryPage> {
    const state = cursor === null ? undefined : historyCursor.parse(JSON.parse(cursor));
    if (state?.kind !== 'history-scan') {
      const scan = await this.pin(state?.high, this.initialLookback, signal);
      if (scan.lower === scan.upper) return this.historyPage(scan.upper, []);
      return { messages: [], nextCursor: JSON.stringify({ kind: 'history-scan', scan }), complete: false };
    }
    const { messages, next } = await this.scan(state.scan, signal);
    return this.historyPage(state.scan.upper, messages, next);
  }

  private historyPage(high: number, messages: RawSourceMessage[], next?: Scan): HistoryPage {
    return next ? { messages, nextCursor: JSON.stringify({ kind: 'history-scan', scan: next }), complete: false }
      : { messages, nextCursor: JSON.stringify({ kind: 'history-ready', high }), complete: true };
  }

  private async channelPts(signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    this.beforeRpc?.();
    const result = await this.client.invoke(new Api.channels.GetFullChannel({ channel: this.channel }));
    signal.throwIfAborted();
    if (!(result.fullChat instanceof Api.ChannelFull)) throw new Error('Telegram channel PTS unavailable');
    return seq.parse(result.fullChat.pts);
  }

  /**
   * Durable PTS is advanced only with an atomic inbox commit. When Telegram cannot replay
   * the gap, a persisted repair scans current snapshots of a bounded interval before resuming
   * at the replacement PTS. The cursor retains the coverage gap and reports it on resume.
   */
  async difference(cursor: string | null, signal: AbortSignal, readIntakeLoss?: () => DifferenceIntakeLoss | undefined,
    ownsBootstrap = false, uncleanIntake = false):
  Promise<{ page: HistoryPage; timeoutMs?: number; provisional?: true }> {
    signal.throwIfAborted();
    requireExplicitFloodWait(this.client);
    const state = cursor === null ? undefined : differenceCursor.parse(JSON.parse(cursor));
    if (!state) {
      const snapshot = await this.channelPts(signal);
      const loss = readIntakeLoss?.();
      const pts = Math.min(snapshot, loss?.replayFrom ?? snapshot);
      const coverageGap = loss?.coverageGap;
      // Intake can still change while the sink awaits the first CAS. Only the
      // owner that drained that intake can promote this to a normal PTS cursor.
      return { provisional: true, page: { messages: [], complete: false,
        nextCursor: JSON.stringify({ kind: 'difference-bootstrap', pts, coverageGap }) } };
    }
    const lateLoss = readIntakeLoss?.();
    const replayPts = Math.min(state.pts, lateLoss?.replayFrom ?? state.pts);
    const provisional = state.kind === 'difference-bootstrap' || state.kind === 'difference-promotion';
    const gap = state.coverageGap || lateLoss?.coverageGap || uncleanIntake || (provisional && !ownsBootstrap);
    if ((gap || state.kind === 'difference-repair') && !this.coverageGapReported) {
      sourceMetric(this.options, 'difference-gap', this.peerId);
      this.coverageGapReported = true;
    }
    if (uncleanIntake || (provisional && gap)) return { page: this.repairPage(replayPts, []) };
    if (state.kind === 'difference-bootstrap') {
      // A promotion CAS still races with intake. Keep it distinguishable on
      // reopen until the owner has had a chance to apply the server difference.
      return { provisional: true, page: { messages: [], complete: false,
        nextCursor: JSON.stringify({ kind: 'difference-promotion', pts: replayPts }) } };
    }
    if (state.kind === 'difference-repair') {
      if (replayPts < state.pts) return { page: this.repairPage(replayPts, [], state.scan) };
      if (!state.scan) {
        const scan = await this.pin(undefined, this.repairLookback, signal);
        return { page: this.repairPage(state.pts, [], scan) };
      }
      const { messages, next } = await this.scan(state.scan, signal);
      return { page: next ? this.repairPage(state.pts, messages, next) : this.ptsPage(state.pts, messages, false, true) };
    }
    if (lateLoss?.coverageGap) return { page: this.repairPage(replayPts, []) };
    if (state.kind === 'difference-pts' && replayPts < state.pts) {
      return { page: this.ptsPage(replayPts, [], false, state.coverageGap) };
    }
    this.beforeRpc?.();
    const result = await this.client.invoke(new Api.updates.GetChannelDifference({
      channel: this.channel, pts: replayPts, limit: Math.max(this.pageSize, 10), filter: new Api.ChannelMessagesFilterEmpty(),
    })).catch((error: unknown) => {
      if (error instanceof RPCError
        && ['PERSISTENT_TIMESTAMP_EMPTY', 'PERSISTENT_TIMESTAMP_INVALID'].includes(error.errorMessage)) return undefined;
      throw error;
    });
    signal.throwIfAborted();
    if (!result || result instanceof Api.updates.ChannelDifferenceTooLong) {
      sourceMetric(this.options, 'difference-gap', this.peerId);
      this.coverageGapReported = true;
      const pts = result?.dialog instanceof Api.Dialog && result.dialog.pts != null
        ? seq.parse(result.dialog.pts) : await this.channelPts(signal);
      const messages = result?.messages.flatMap((item) => this.fromDifference(item)) ?? [];
      return { page: this.repairPage(pts, messages) };
    }
    const messages = result instanceof Api.updates.ChannelDifference
      ? [...result.newMessages, ...result.otherUpdates.map(updateMessage)].flatMap((item) => this.fromDifference(item))
      : [];
    const pts = seq.parse(result.pts);
    if (pts < replayPts || (!result.final && pts === replayPts)) throw new Error('Telegram difference did not advance');
    return {
      page: this.ptsPage(pts, messages, Boolean(result.final), state.coverageGap),
      timeoutMs: result.timeout == null ? undefined : seq.parse(result.timeout) * 1000,
    };
  }

  private fromDifference(item: Api.TypeMessage | undefined): RawSourceMessage[] {
    if (!(item instanceof Api.Message)) return [];
    const message = this.normalize(item);
    if (!message) throw new Error('Telegram difference returned another channel');
    return [message];
  }

  private ptsPage(pts: number, messages: RawSourceMessage[], complete: boolean, coverageGap?: true): HistoryPage {
    const nextCursor = JSON.stringify({ kind: 'difference-pts', pts, coverageGap });
    return complete ? { messages, nextCursor, complete: true } : { messages, nextCursor, complete: false };
  }

  private repairPage(pts: number, messages: RawSourceMessage[], scan?: Scan): HistoryPage {
    return { messages, nextCursor: JSON.stringify({ kind: 'difference-repair', pts, scan, coverageGap: true }), complete: false };
  }
}

function requireExplicitFloodWait(client: TelegramSourceClient): void {
  if (client.floodSleepThreshold !== 0) throw new Error('Telegram source transport requires floodSleepThreshold = 0');
}

/** GramJS dispatches connection states through Raw alongside unwrapped TL updates. */
export function subscribeTelegramUpdates(client: TelegramSourceClient, onMessage: (message: Api.Message, replayFrom: number | null) => void,
  onGap: (peerId?: string) => void, onConnection?: (connected: boolean) => void): () => void {
  const builder = new Raw({});
  let active = true;
  const callback = (update: unknown) => {
    if (!active) return;
    if (update instanceof UpdateConnectionState) {
      if (update.state === UpdateConnectionState.connected) {
        if (onConnection) onConnection(true);
        else onGap();
      } else if (update.state === UpdateConnectionState.disconnected || update.state === UpdateConnectionState.broken) {
        onConnection?.(false);
      }
    }
    if (update instanceof Api.UpdatesTooLong) onGap();
    if (update instanceof Api.UpdateChannelTooLong) onGap(channelPeerId(update.channelId));
    const message = updateMessage(update);
    if (message && (update instanceof Api.UpdateNewChannelMessage || update instanceof Api.UpdateEditChannelMessage)) {
      const before = update.pts - update.ptsCount;
      const boundary = seq.safeParse(before);
      onMessage(message, boundary.success && before > 0 && Number.isInteger(update.ptsCount) && update.ptsCount > 0 ? before : null);
    }
  };
  client.addEventHandler(callback, builder);
  return () => {
    if (!active) return;
    active = false;
    client.removeEventHandler(callback, builder);
  };
}
