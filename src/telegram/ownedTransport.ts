import { AsyncLocalStorage } from 'node:async_hooks';
import type { TelegramClient } from 'telegram';
import type { Connection, MTProtoSender } from 'telegram/network';
import type { RequestState } from 'telegram/network/RequestState';
import { version } from 'telegram/package.json';

type SenderInternals = {
  _retries: number;
  _delay: number;
  _autoReconnectCallback?: () => Promise<void>;
  _sendQueue: {
    _pendingStates: RequestState[];
    append(state: RequestState | undefined, setReady?: boolean, atStart?: boolean): void;
    prepend(states: RequestState[]): void;
    clear(): void;
  };
};

const closedError = () => new Error('Owned Telegram transport is closing');

/**
 * Instance-only fence for GramJS 2.26.22. Its timer calls _reconnect dynamically,
 * but an already-running _reconnect also needs guards after its disconnect,
 * socket handshake, and before resending or invoking the post-connect refresh.
 */
export function ownTelegramTransport(client: TelegramClient): () => Promise<void> {
  if (version !== '2.26.22' || client._exportedSenderPromises.size ||
      client._sender?.isConnecting || client._sender?.isReconnecting) {
    throw new Error('Unsupported owned Telegram transport');
  }
  let closing = false;
  let cleanupFailed = false;
  const senders = new Map<MTProtoSender, SenderInternals>();
  const connections = new WeakSet<Connection>();
  const pending = new Set<Promise<unknown>>();
  const exporting = new AsyncLocalStorage<boolean>();
  const alive = () => { if (closing) throw closedError(); };

  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    const done = () => { pending.delete(work); };
    void work.then(done, done);
    return work;
  }

  function guardConnection(connection: Connection): void {
    if (connections.has(connection)) return;
    const socket = connection.socket as {
      connect(port: number, ip: string, testServers?: boolean): Promise<unknown>;
      write(data: Buffer): void;
      close(): Promise<void>;
    };
    const socketConnect = socket.connect.bind(socket);
    const socketWrite = socket.write.bind(socket);
    const socketClose = socket.close.bind(socket);
    const connect = connection.connect.bind(connection);
    let attempted = false;
    let close: Promise<void> | undefined;
    connections.add(connection);
    socket.connect = async (...args: Parameters<typeof socketConnect>) => {
      alive();
      attempted = true;
      close = undefined;
      let result: unknown;
      try {
        result = await socketConnect(...args);
      } catch (error) {
        if (!closing) throw error;
      }
      if (closing) {
        // Connection is not yet marked connected, so SDK disconnect would
        // skip this socket. Close it before GramJS can write the handshake.
        try {
          await socket.close();
        } catch {
          cleanupFailed = true;
        }
        throw closedError();
      }
      return result;
    };
    socket.write = data => { if (!closing) socketWrite(data); };
    socket.close = () => {
      close ??= track(Promise.resolve().then(socketClose).catch(error => {
        cleanupFailed = true;
        throw error;
      }));
      return close;
    };
    connection.connect = async () => {
      alive();
      try {
        await connect();
      } catch (error) {
        if (!closing) throw error;
      }
      if (closing && attempted) {
        try {
          if (connection.isConnected()) await connection.disconnect();
          else await socket.close();
        } catch {
          cleanupFailed = true;
        }
      }
      alive();
    };
  }

  function guardSender(sender: MTProtoSender): MTProtoSender {
    if (senders.has(sender)) return sender;
    const internals = sender as unknown as SenderInternals;
    const queue = internals._sendQueue;
    if (!Array.isArray(queue?._pendingStates) || typeof queue.prepend !== 'function' || typeof queue.append !== 'function'
      || typeof internals._retries !== 'number' || typeof internals._delay !== 'number') {
      cleanupFailed = true;
      throw new Error('Unsupported owned Telegram sender');
    }
    const connect = sender.connect.bind(sender);
    const reconnect = sender.reconnect.bind(sender);
    const runReconnect = sender._reconnect.bind(sender);
    const refresh = internals._autoReconnectCallback;
    const prepend = queue.prepend.bind(queue);
    const append = queue.append.bind(queue);
    const remember = sender._pendingState.set.bind(sender._pendingState);
    const queueRequest = sender.addStateToQueue.bind(sender);
    const send = sender.send.bind(sender);

    if (sender._connection) guardConnection(sender._connection);
    senders.set(sender, internals);
    if (closing) sender.userDisconnected = true;
    sender.connect = (connection, force) => {
      if (closing) return Promise.resolve(false);
      guardConnection(connection);
      return track((async () => {
        try {
          return await connect(connection, force);
        } catch (error) {
          if (!closing) throw error;
          return false;
        } finally {
          if (closing) {
            sender.userDisconnected = true;
            sender._userConnected = false;
          }
        }
      })());
    };
    sender.reconnect = () => { if (!closing) reconnect(); };
    sender._reconnect = () => {
      if (closing) return Promise.resolve();
      return track(runReconnect().catch(error => {
        if (!closing) throw error;
      }));
    };
    // A reconnect that passed its first await can reach these even when its
    // guarded connect did not run. Suppress replay and refresh independently.
    queue.prepend = states => { if (!closing) prepend(states); };
    queue.append = (state, ...args) => { if (!closing || !state) append(state, ...args); };
    sender._pendingState.set = (...args) => { if (!closing) remember(...args); };
    if (refresh) internals._autoReconnectCallback = () => closing ? Promise.resolve() : track(refresh());
    sender.addStateToQueue = state => { if (closing) state.reject(closedError()); else queueRequest(state); };
    sender.send = request => closing ? Promise.reject(closedError()) : send(request);
    return sender;
  }

  let main = client._sender && guardSender(client._sender);
  // Initial connect and a DC switch assign a new main sender inside GramJS.
  Object.defineProperty(client, '_sender', {
    configurable: true, enumerable: true,
    get: () => main,
    set: (sender?: MTProtoSender) => { main = sender && guardSender(sender); },
  });

  const createExported = client._createExportedSender.bind(client);
  const connectExported = client._connectSender.bind(client);
  const borrowExported = client._borrowExportedSender.bind(client);
  const connect = client.connect.bind(client);
  client._createExportedSender = dc => { alive(); return guardSender(createExported(dc)); };
  client._connectSender = async (sender, dc) => {
    alive();
    return track(exporting.run(true, () => connectExported(guardSender(sender), dc)));
  };
  client._borrowExportedSender = async (...args) => {
    alive();
    return track(exporting.run(true, () => borrowExported(...args)));
  };
  client.connect = async () => { alive(); return track(connect()); };

  const onError = client._errorHandler;
  return async () => {
    closing = true;
    // Break locked GramJS's exported connect/borrow retry loops on teardown.
    client._errorHandler = async error => {
      if (exporting.getStore()) throw closedError();
      await onError?.(error);
    };
    const timers = (client as unknown as { _exportedSenderReleaseTimeouts: Map<number, NodeJS.Timeout> })
      ._exportedSenderReleaseTimeouts;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const [sender, internals] of senders) {
      sender.userDisconnected = true;
      internals._retries = 0;
      internals._delay = 0;
      // Let held RPC and refresh continuations settle rather than waiting for
      // the receive loop of a socket we are destroying.
      for (const state of new Set([...internals._sendQueue._pendingStates, ...sender._pendingState.values()])) {
        state.reject(closedError());
      }
      sender._pendingState.clear();
      internals._sendQueue.clear();
    }

    // The locked base destroy enumerates exported Maps with Object.values.
    // Explicitly disconnect these owned senders as well as the SDK main sender.
    const disposed = await Promise.allSettled([
      client.destroy(),
      ...[...senders.keys()].filter(sender => sender !== main).map(sender => sender.disconnect()),
    ]);
    while (pending.size) await Promise.allSettled(pending);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    if (cleanupFailed || disposed.some(result => result.status === 'rejected')) throw closedError();
  };
}
