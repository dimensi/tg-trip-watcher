import { randomUUID } from 'node:crypto';
import { Api } from 'telegram';
import { FloodTestPhoneWaitError, FloodWaitError } from 'telegram/errors';
import type { HistoryCommit, HistoryPage, RawSourceMessage } from '../domain/ingestion';
import {
  differenceIntake, markDifferenceIntake, settleDifferenceIntake, sourceMetric, subscribeTelegramUpdates, TelegramSourceAdapter,
  type DifferenceIntakeLoss, type TelegramSourceClient,
  type TelegramSourceMetric, type TelegramSourceOptions,
} from './sourceAdapter';
import { channelPeerId } from './sourceMessage';
import { SourceWakeup } from './sourceQueue';

export interface TelegramHistoryLease {
  streamId: string;
  cursor: string | null;
  fenceToken: string;
  complete: boolean;
}

export interface TelegramSourceSink {
  /** Deduplicate source revisions and admit the message and its parse work durably. */
  admit(message: RawSourceMessage): Promise<void>;
  /** Reopen a completed stream without dropping its cursor. Resume incomplete work verbatim. */
  beginHistory(streamId: string, reopen: boolean): Promise<TelegramHistoryLease | null>;
  /** CAS the cursor and fence, writing the page's inbox and parse jobs in the same transaction. */
  commitHistory(commit: HistoryCommit): Promise<boolean>;
  /** Release only the matching fence, including when the operation aborted or failed. */
  releaseHistory(streamId: string, fenceToken: string): Promise<void>;
}

export interface TelegramRunnerOptions extends TelegramSourceOptions {
  reconcileIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Pause reconciliation on typed transport disconnects until GramJS reconnects. */
  trackConnectionState?: boolean;
}

interface Job {
  kind: 'history' | 'difference';
  due: number;
  failures: number;
  settledRecovery?: number;
  checkpointBusy?: boolean;
}
interface Peer {
  adapter: TelegramSourceAdapter;
  controller: AbortController;
  history: Job;
  difference: Job;
  differenceStarted: boolean;
  intakeLoss?: DifferenceIntakeLoss;
  intake: string;
  checkpointAttempted: boolean;
  bootstrapCursor?: string;
  baselineEstablished: boolean;
  recovery: number;
}
interface PendingAdmission {
  peer: Peer;
  message: RawSourceMessage;
  replayFrom: number | null;
  bootstrap: boolean;
}
interface Generation {
  controller: AbortController;
  wakeup: SourceWakeup;
  peers: Map<string, Peer>;
  pending: PendingAdmission[];
  unsubscribe: () => void;
  done: Promise<void>;
  nextJob: number;
  connected: boolean;
  active?: { peer: Peer; done: Promise<void> };
}

type RecoveryReason = 'live-overflow' | 'live-admit-failure' | 'difference-gap' | 'quarantine';

class RpcDeferred extends Error {}

function duration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0x7fffffff) throw new Error('Invalid Telegram runner limit');
  return value;
}

/**
 * Single subscription and one reconciliation page in flight across all selected peers.
 * A failed CAS or canceled RPC leaves durable position with the sink. GramJS does not
 * cancel an invoked RPC. Stop prevents subsequent admissions and joins in-flight work.
 */
export class TelegramSourceRunner {
  private lifecycle: Promise<void> = Promise.resolve();
  private lifecycleEpoch = 0;
  private readinessEpoch = 0;
  private checkpointWriteFailed = false;
  private resolving?: AbortController;
  private current?: Generation;
  private peerIdsByAlias = new Map<string, string>();
  private rpcAfter = 0;
  private readonly reconcileMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly liveLimit: number;
  private readonly degraded = new Map<string, Set<RecoveryReason>>();

  constructor(private readonly client: TelegramSourceClient, private readonly sink: TelegramSourceSink,
    private readonly options: TelegramRunnerOptions) {
    this.reconcileMs = duration(options.reconcileIntervalMs ?? 60_000);
    this.retryBaseMs = duration(options.retryBaseMs ?? 1_000);
    this.retryMaxMs = duration(options.retryMaxMs ?? 60_000);
    this.liveLimit = duration(options.liveQueueSize ?? 1000);
  }

  /** Reasons observed for selected peers during this runner's lifetime. PTS loss cannot be certified repaired. */
  degradedStatus(): ReadonlyMap<string, readonly RecoveryReason[]> {
    return new Map([...this.degraded].map(([peerId, reasons]) => [peerId, [...reasons]]));
  }

  /** A failed final write leaves the durable marker for conservative recovery. */
  checkpointSettlementFailed(): boolean { return this.checkpointWriteFailed; }

  /** Aggregate only current generation state. A successful page certifies its own peer and stream. */
  readiness() {
    const generation = this.current;
    const active = generation && !generation.controller.signal.aborted ? generation : undefined;
    const peers = active ? [...active.peers.values()] : [];
    const reasons = peers.flatMap(peer => [...(this.degraded.get(peer.adapter.peerId) ?? [])]);
    return {
      epoch: this.readinessEpoch,
      monitoring: peers.length > 0,
      connected: active?.connected ?? false,
      settled: peers.length > 0 && peers.every(peer => [peer.difference, peer.history]
        .every(job => job.settledRecovery === peer.recovery)),
      retrying: peers.some(peer => [peer.difference, peer.history]
        .some(job => job.failures > 0 || job.checkpointBusy)),
      degraded: reasons.length > 0,
      coverageGap: reasons.includes('difference-gap'),
    };
  }

  /** Synchronous lookup from the applied catalog, scoped to this exact generation and adapter. */
  lookupPeer(target: { kind: 'username' | 'peer'; value: string }) {
    const generation = this.current;
    if (!generation || !this.readiness().connected) return undefined;
    const matches = (alias: string, id: string) => target.kind === 'peer' ? id === target.value
      : /^(?:@|https:\/\/(?:t\.me|telegram\.me)\/)?([a-z][a-z0-9_]{3,31})\/?$/i.exec(alias)?.[1]
        ?.toLowerCase() === target.value.toLowerCase();
    const ids = new Set([...this.peerIdsByAlias].filter(([alias, id]) => matches(alias, id)).map(([, id]) => id));
    if (ids.size !== 1) return undefined;
    const [id] = ids;
    const peer = generation.peers.get(id);
    if (!peer || peer.controller.signal.aborted) return undefined;
    const adapter = peer.adapter;
    const recovery = peer.recovery;
    return {
      peer: adapter.peer,
      authorized: () => this.current === generation && this.readiness().connected &&
        generation.peers.get(id) === peer && peer.adapter === adapter && peer.recovery === recovery &&
        !peer.controller.signal.aborted &&
        [...this.peerIdsByAlias].some(([alias, mapped]) => mapped === id && matches(alias, mapped)),
    };
  }

  reload(aliases: readonly string[]): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const requested = [...new Set(aliases)];
    return this.serialize(async () => {
      if (epoch !== this.lifecycleEpoch) return;
      const controller = new AbortController();
      this.resolving = controller;
      try {
        const adapters = new Map<string, TelegramSourceAdapter>();
        const peerIdsByAlias = new Map<string, string>();
        for (const alias of requested) {
          const adapter = await this.resolveAlias(alias, controller.signal);
          adapters.set(adapter.peerId, adapter);
          peerIdsByAlias.set(alias, adapter.peerId);
        }
        controller.signal.throwIfAborted();
        this.peerIdsByAlias = peerIdsByAlias;
        if (adapters.size) {
          if (this.current) await this.updatePeers(this.current, adapters);
          else this.current = this.openGeneration(adapters);
        } else {
          await this.closeGeneration();
        }
        controller.signal.throwIfAborted();
        for (const peerId of this.degraded.keys()) {
          if (!adapters.has(peerId)) this.degraded.delete(peerId);
        }
        this.metric('reload');
      } catch (error) {
        if (!controller.signal.aborted) {
          this.metric('reload-failure');
          throw error;
        }
      } finally {
        this.resolving = undefined;
      }
    });
  }

  /** Remove intake permissions using the last applied alias resolution, without waiting on a new lookup. */
  fenceRemovedAliases(aliases: readonly string[]): Promise<void> {
    const requested = new Set(aliases);
    for (const alias of this.peerIdsByAlias.keys()) {
      if (!requested.has(alias)) this.peerIdsByAlias.delete(alias);
    }
    const generation = this.current;
    if (!generation || !this.peerIdsByAlias.size) return this.fence();

    this.lifecycleEpoch++;
    this.resolving?.abort();
    const retained = new Set(this.peerIdsByAlias.values());
    const settle = this.retirePeers(generation, id => !retained.has(id));
    return this.serialize(settle);
  }

  private fence(): Promise<void> {
    this.lifecycleEpoch++;
    this.resolving?.abort();
    this.peerIdsByAlias.clear();
    if (this.current) this.abortGeneration(this.current);
    return this.serialize(() => this.closeGeneration());
  }

  async stop(): Promise<void> {
    await this.fence();
    this.degraded.clear();
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.then(operation);
    this.lifecycle = result.catch(() => {});
    return result;
  }

  private async resolveAlias(alias: string, signal: AbortSignal): Promise<TelegramSourceAdapter> {
    const wakeup = new SourceWakeup();
    let retryAfter = 0;
    while (true) {
      signal.throwIfAborted();
      const wait = Math.max(this.rpcAfter, retryAfter) - Date.now();
      if (wait > 0) {
        await wakeup.wait(signal, Math.min(wait, 0x7fffffff));
        continue;
      }
      try {
        return await TelegramSourceAdapter.resolve(this.client, alias, {
          ...this.options, onMetric: (metric, peerId) => this.metric(metric, peerId),
        }, () => this.checkRpcDeadline());
      } catch (error) {
        if (error instanceof RpcDeferred) continue;
        const flooded = this.recordFlood(error);
        if (signal.aborted || !flooded) throw error;
        // Give retained peers a chance at the shared deadline before retrying the
        // alias that established it. A repeatedly flooded reload must not starve reconciliation.
        retryAfter = this.rpcAfter + Math.min(this.retryBaseMs, 100);
      }
    }
  }

  private newPeer(adapter: TelegramSourceAdapter): Peer {
    return {
      adapter, controller: new AbortController(),
      history: { kind: 'history', due: 0, failures: 0 },
      difference: { kind: 'difference', due: 0, failures: 0 },
      differenceStarted: false, baselineEstablished: false, recovery: 0, intake: randomUUID(), checkpointAttempted: false,
    };
  }

  private retirePeers(generation: Generation, retire: (id: string) => boolean): () => Promise<void> {
    const { peers, active } = generation;
    const removed: Peer[] = [];
    for (const [id, peer] of peers) {
      if (!retire(id)) continue;
      peer.controller.abort();
      peers.delete(id);
      removed.push(peer);
    }
    if (removed.length) {
      this.readinessEpoch++;
      this.discardClosedIntake(generation);
      generation.wakeup.wake();
    }
    return async () => {
      if (active?.peer.controller.signal.aborted) await active.done;
      for (const peer of removed) await this.flushIntake(peer);
    };
  }

  private async updatePeers(generation: Generation, adapters: ReadonlyMap<string, TelegramSourceAdapter>): Promise<void> {
    const { peers } = generation;
    if ([...adapters.keys()].some(id => !peers.has(id))) this.readinessEpoch++;
    const settle = this.retirePeers(generation, id => !adapters.has(id));
    for (const [id, adapter] of adapters) {
      const peer = peers.get(id);
      if (!peer) {
        peers.set(id, this.newPeer(adapter));
        continue;
      }
      // Keep the live intake and its in-flight bootstrap on the same peer state.
      // A refreshed access hash applies to subsequent RPCs.
      const sameAccess = peer.adapter.peer.accessHash.equals(adapter.peer.accessHash);
      if (!sameAccess) peer.adapter = adapter;
      this.requireRecovery(generation, peer, sameAccess);
    }
    generation.wakeup.wake();
    await settle();
  }

  private openGeneration(adapters: ReadonlyMap<string, TelegramSourceAdapter>): Generation {
    const peers = new Map([...adapters].map(([id, adapter]) => [id, this.newPeer(adapter)]));
    const generation: Generation = {
      controller: new AbortController(), wakeup: new SourceWakeup(), peers, pending: [],
      unsubscribe: () => {}, done: Promise.resolve(), nextJob: 0, connected: true,
    };
    generation.unsubscribe = subscribeTelegramUpdates(this.client,
      (raw, replayFrom) => this.enqueue(generation, raw, replayFrom),
      (peerId) => {
        if (generation.controller.signal.aborted) return;
        for (const [id, peer] of peers) {
          if (peerId === undefined || peerId === id) this.requireRecovery(generation, peer);
        }
      }, this.options.trackConnectionState ? connected => {
        if (generation.controller.signal.aborted) return;
        generation.connected = connected;
        for (const peer of peers.values()) this.requireRecovery(generation, peer);
      } : undefined);
    this.readinessEpoch++;
    generation.done = this.run(generation);
    return generation;
  }

  private abortGeneration(generation: Generation): void {
    if (!generation.controller.signal.aborted) this.readinessEpoch++;
    generation.controller.abort();
    generation.unsubscribe();
    for (const peer of generation.peers.values()) peer.controller.abort();
    this.discardClosedIntake(generation);
  }

  private discardClosedIntake(generation: Generation): void {
    generation.pending = generation.pending.filter(({ peer, replayFrom }) => {
      if (!peer.controller.signal.aborted) return true;
      this.noteIntakeLoss(peer, replayFrom);
      return false;
    });
  }

  private async closeGeneration(): Promise<void> {
    const generation = this.current;
    if (!generation) return;
    this.abortGeneration(generation);
    await generation.done;
    for (const peer of generation.peers.values()) await this.flushIntake(peer);
    this.current = undefined;
  }

  private enqueue(generation: Generation, raw: Api.Message, replayFrom: number | null): void {
    if (generation.controller.signal.aborted || !(raw.peerId instanceof Api.PeerChannel)) return;
    const peer = generation.peers.get(channelPeerId(raw.peerId.channelId));
    if (!peer) return;
    if (generation.pending.length >= this.liveLimit) {
      this.noteIntakeLoss(peer, replayFrom);
      this.metric('live-overflow', peer.adapter.peerId);
      this.requireRecovery(generation, peer);
      return;
    }
    try {
      const message = peer.adapter.normalize(raw);
      if (message) generation.pending.push({ peer, message, replayFrom, bootstrap: !peer.baselineEstablished });
      generation.wakeup.wake();
    } catch {
      this.noteIntakeLoss(peer, replayFrom);
      this.requireRecovery(generation, peer);
    }
  }

  private noteIntakeLoss(peer: Peer, replayFrom: number | null): void {
    const previous = peer.intakeLoss;
    if (replayFrom === null) {
      if (!previous?.coverageGap) peer.intakeLoss = { ...previous, coverageGap: true };
    } else if (previous?.replayFrom === undefined || replayFrom < previous.replayFrom) {
      peer.intakeLoss = { ...previous, replayFrom };
    }
  }

  private requireRecovery(generation: Generation, peer: Peer, preserveSettled = false): void {
    this.readinessEpoch++;
    peer.recovery++;
    // Keep retry backoff intact even if many live events arrive during an outage.
    for (const job of [peer.history, peer.difference]) {
      if (preserveSettled && job.settledRecovery === peer.recovery - 1) job.settledRecovery = peer.recovery;
      if (!job.failures) job.due = 0;
    }
    this.metric('reconcile-requested', peer.adapter.peerId);
    generation.wakeup.wake();
  }

  private async trackWork(generation: Generation, peer: Peer, done: Promise<void>): Promise<void> {
    generation.active = { peer, done };
    try {
      await done;
    } finally {
      generation.active = undefined;
    }
  }

  private async admit(generation: Generation, { peer, message, replayFrom, bootstrap }: PendingAdmission): Promise<void> {
    try {
      await this.sink.admit(message);
    } catch {
      if (!peer.controller.signal.aborted) {
        this.metric('live-admit-failure', peer.adapter.peerId);
        const pendingBootstrap = bootstrap && (!peer.baselineEstablished || peer.bootstrapCursor !== undefined);
        if (pendingBootstrap && !peer.controller.signal.aborted) {
          try {
            await this.sink.admit(message);
            return;
          } catch {
            // Use the original packet boundary if the retry also fails.
          }
        }
      }
      this.noteIntakeLoss(peer, replayFrom);
      if (!peer.controller.signal.aborted) this.requireRecovery(generation, peer);
    }
  }

  private async flushIntake(peer: Peer): Promise<void> {
    if (!peer.checkpointAttempted) return;
    const streamId = peer.adapter.differenceStreamId;
    try {
      const lease = await this.sink.beginHistory(streamId, true);
      if (!lease) return;
      try {
        if (lease.streamId !== streamId || lease.complete || lease.cursor === null) return;
        const page = settleDifferenceIntake(lease.cursor, peer.intake, peer.intakeLoss);
        if (page) await this.sink.commitHistory({
          streamId, expectedCursor: lease.cursor, fenceToken: lease.fenceToken, page,
        });
      } finally {
        await this.releaseHistory(lease);
      }
    } catch {
      this.checkpointWriteFailed = true;
    }
  }

  private async releaseHistory(lease: TelegramHistoryLease): Promise<void> {
    try {
      await this.sink.releaseHistory(lease.streamId, lease.fenceToken);
    } catch (error) {
      this.checkpointWriteFailed = true;
      throw error;
    }
  }

  private async run(generation: Generation): Promise<void> {
    const { signal } = generation.controller;
    while (!signal.aborted) {
      const pending = generation.pending.shift();
      if (pending) {
        await this.trackWork(generation, pending.peer, this.admit(generation, pending));
      }
      if (signal.aborted) break;
      if (!generation.connected) {
        if (!generation.pending.length) await generation.wakeup.wait(signal, 0x7fffffff);
        continue;
      }
      const jobs = [...generation.peers.values()].flatMap((peer) =>
        [{ peer, job: peer.difference }, { peer, job: peer.history }]);
      const now = Date.now();
      let nextDue = Infinity;
      let worked = false;
      for (let index = 0; index < jobs.length; index++) {
        const position = (generation.nextJob + index) % jobs.length;
        const { peer, job } = jobs[position];
        // Capture initial PTS before building the first history view.
        if (job.kind === 'history' && !peer.differenceStarted) continue;
        if (job.kind === 'difference' && peer.bootstrapCursor
          && generation.pending.some((entry) => entry.peer === peer && entry.bootstrap)) continue;
        const due = Math.max(job.due, this.rpcAfter);
        nextDue = Math.min(nextDue, due);
        if (due > now) continue;
        generation.nextJob = (position + 1) % jobs.length;
        await this.trackWork(generation, peer, this.runJob(peer, job));
        worked = true;
        break;
      }
      if (!worked && !generation.pending.length) {
        await generation.wakeup.wait(signal, Math.min(0x7fffffff, Math.max(0, nextDue - Date.now())));
      }
    }
  }

  private async runJob(peer: Peer, job: Job): Promise<void> {
    const { signal } = peer.controller;
    const difference = job.kind === 'difference';
    const streamId = difference ? peer.adapter.differenceStreamId : peer.adapter.historyStreamId;
    const recovery = peer.recovery;
    try {
      const lease = await this.sink.beginHistory(streamId, true);
      if (!lease) {
        job.checkpointBusy = true;
        this.metric('checkpoint-busy', peer.adapter.peerId);
        job.due = Date.now() + this.retryBaseMs;
        return;
      }
      try {
        signal.throwIfAborted();
        if (lease.streamId !== streamId || lease.complete) throw new Error('Invalid Telegram checkpoint lease');
        this.checkRpcDeadline();
        let page: HistoryPage;
        let coveredLoss: DifferenceIntakeLoss | undefined;
        let timeoutMs: number | undefined;
        let provisional: true | undefined;
        if (difference) {
          if (!peer.baselineEstablished && lease.cursor !== null) {
            // This checkpoint predates the runner and already supplies the replay baseline.
            peer.baselineEstablished = true;
          }
          const owner = differenceIntake(lease.cursor);
          ({ page, timeoutMs, provisional } = await peer.adapter.difference(lease.cursor, signal, () => {
            coveredLoss = peer.intakeLoss;
            return coveredLoss;
          }, peer.bootstrapCursor !== undefined && peer.bootstrapCursor === lease.cursor,
          owner !== undefined && owner !== peer.intake));
          // Every advancing CAS carries the same marker until shutdown settles intake.
          page = markDifferenceIntake(page, peer.intake);
        } else {
          page = await peer.adapter.history(lease.cursor, signal);
        }
        signal.throwIfAborted();
        if (difference) peer.checkpointAttempted = true;
        if (!await this.sink.commitHistory({
          streamId, expectedCursor: lease.cursor, fenceToken: lease.fenceToken, page,
        })) {
          job.checkpointBusy = true;
          this.metric('checkpoint-busy', peer.adapter.peerId);
          job.due = Date.now() + this.retryBaseMs;
          return;
        }
        if (difference) {
          peer.differenceStarted = true;
          peer.baselineEstablished = true;
          peer.bootstrapCursor = provisional ? page.nextCursor ?? undefined : undefined;
          if (peer.intakeLoss === coveredLoss) peer.intakeLoss = undefined;
        }
        job.failures = 0;
        job.checkpointBusy = false;
        if (page.complete && !signal.aborted && recovery === peer.recovery) job.settledRecovery = recovery;
        const delay = difference && lease.cursor === null ? 0 : Math.max(this.reconcileMs, timeoutMs ?? 0);
        job.due = page.complete && recovery === peer.recovery ? Date.now() + delay : 0;
      } catch (error) {
        // GramJS can reject after deselection or stop. Keep the transport-wide deadline
        // before cancellation or lease cleanup can consume or mask the error.
        this.recordFlood(error, peer.adapter.peerId);
        throw error;
      } finally {
        await this.releaseHistory(lease);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RpcDeferred) {
        job.due = this.rpcAfter;
        return;
      }
      const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(job.failures++, 30));
      job.due = Date.now() + delay + this.jitter(delay);
      this.metric('retry', peer.adapter.peerId);
    }
  }

  private checkRpcDeadline(): void {
    if (Date.now() < this.rpcAfter) throw new RpcDeferred();
  }

  private recordFlood(error: unknown, peerId?: string): boolean {
    if (!(error instanceof FloodWaitError || error instanceof FloodTestPhoneWaitError)) return false;
    const delay = Math.max(this.retryBaseMs, error.seconds * 1000);
    this.rpcAfter = Math.max(this.rpcAfter, Date.now() + delay + this.jitter(delay));
    this.current?.wakeup.wake();
    this.metric('flood-wait', peerId);
    return true;
  }

  private jitter(delay: number): number {
    return Math.floor(Math.random() * Math.min(1000, delay / 4));
  }

  private metric(metric: TelegramSourceMetric, peerId?: string): void {
    if (peerId && (metric === 'live-overflow' || metric === 'live-admit-failure'
      || metric === 'difference-gap' || metric === 'quarantine')) {
      const reasons = this.degraded.get(peerId) ?? new Set<RecoveryReason>();
      reasons.add(metric);
      this.degraded.set(peerId, reasons);
    }
    sourceMetric(this.options, metric, peerId);
  }
}
