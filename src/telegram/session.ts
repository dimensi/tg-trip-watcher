import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TelegramClient } from 'telegram';
import { ownTelegramTransport } from './ownedTransport';

const MAX_SESSION_BYTES = 4096;
const validSession = (value: string): boolean =>
  value.length <= MAX_SESSION_BYTES && /^[A-Za-z0-9+/=_-]+$/.test(value);

// Requires a local POSIX volume whose ownership and mode bits govern access.
// Operators must disallow ACL grants and volume mappings that bypass these checks.
// Trust root and the service user. A root-owned sticky ancestor (such as
// /tmp) protects their existing entries, but cannot be the session directory.
const resolveSessionFile = (file: string, create: boolean): string | null => {
  let resolved = path.resolve(file);
  if (process.platform === 'darwin' && /^\/(var|tmp)(\/|$)/.test(resolved)) {
    resolved = `/private${resolved}`;
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Private sessions require POSIX file ownership');
  const directory = path.dirname(resolved);
  const root = path.parse(directory).root;
  let current = root;
  const segments = directory.slice(root.length).split('/').filter(Boolean);
  for (const segment of ['', ...segments]) {
    current = path.join(current, segment);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return null;
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      stat = fs.lstatSync(current);
    }
    const writable = (stat.mode & 0o022) !== 0;
    const stickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    const trustedOwner = stat.uid === 0 || stat.uid === uid;
    if (!stat.isDirectory() || !trustedOwner || (writable && !stickyRoot) ||
        (current === directory && (stat.uid !== uid || writable))) {
      throw new Error('Telegram session path has an unsafe directory');
    }
  }
  return resolved;
};

export const readPrivateSession = (file: string): string | null => {
  const resolved = resolveSessionFile(file, false);
  if (!resolved) return null;
  let fd: number;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Unable to open Telegram session safely');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('Telegram session must be a private, owner-only regular file');
    }
    const buffer = Buffer.alloc(MAX_SESSION_BYTES + 1);
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const session = buffer.subarray(0, count).toString('utf8').trim();
    if (count > MAX_SESSION_BYTES || !validSession(session)) throw new Error('Invalid Telegram session file');
    return session;
  } finally {
    fs.closeSync(fd);
  }
};

export const writePrivateSession = (file: string, session: string): void => {
  if (!validSession(session)) throw new Error('Invalid Telegram session');
  const resolved = resolveSessionFile(file, true);
  if (!resolved) throw new Error('Unable to create Telegram session directory');
  const temp = path.join(path.dirname(resolved), `.telegram-session-${randomUUID()}`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, session, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, resolved);
  } finally {
    fs.rmSync(temp, { force: true });
  }
};

export const destroyTelegramClient = async (client: { destroy(): Promise<void> }): Promise<void> => {
  try {
    // GramJS destroy sets the flag that terminates its update loop.
    await client.destroy();
  } catch {
    // Transport cleanup can fail and must not obscure the operation that failed.
  }
};

type ManagedClient = { destroy(): Promise<void> };

// A client is owned from construction through watcher activation. A release
// fences new work immediately and keeps its slot until activation and disposal finish.
export const createSessionConnection = <Client extends ManagedClient>(
  createClient: (key: string) => Client | null,
  authorize: (client: Client, key: string, signal: AbortSignal) => Promise<boolean>,
  onFailure: () => void,
) => {
  type Slot = {
    key: string;
    connection: Promise<Client | null>;
    connect: Promise<Client | null>;
    abort: AbortController;
    pendingClient?: Client;
    client?: Client;
    activation?: Promise<void>;
    disposal?: Promise<void>;
    release?: Promise<void>;
    destroy?: () => Promise<void>;
  };
  let slot: Slot | undefined;
  let closing: Promise<void> | undefined;
  let settlement: Promise<boolean> | undefined;
  let teardownFailed = false;

  const dispose = (current: Slot, client: Client): Promise<void> => {
    current.disposal ??= Promise.resolve().then(() => current.destroy ? current.destroy() : client.destroy()).catch(() => {
      teardownFailed = true;
    }).finally(() => {
      if (slot === current) slot = undefined;
    });
    return current.disposal;
  };

  const release = (client: Client): Promise<void> => {
    const current = slot;
    if (!current || current.client !== client) return Promise.resolve();
    current.release ??= Promise.resolve().then(async () => {
      await current.activation?.catch(() => {});
      await dispose(current, client);
    });
    return current.release;
  };

  const acquire = (key: string): Promise<Client | null> => {
    if (closing) return Promise.resolve(null);
    if (slot) return slot.key === key && !slot.release && !slot.disposal ? slot.connection : Promise.resolve(null);
    const abort = new AbortController();
    const canceled = new Promise<null>((resolve) => {
      abort.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    const connect = Promise.resolve().then(async () => {
      let client: Client | null = null;
      try {
        if (abort.signal.aborted) return null;
        client = createClient(key);
        if (!client) return null;
        current.pendingClient = client;
        if (client instanceof TelegramClient) {
          try {
            current.destroy = ownTelegramTransport(client);
          } catch (error) {
            teardownFailed = true;
            throw error;
          }
        }
        const authorized = await authorize(client, key, abort.signal);
        if (abort.signal.aborted) return null;
        if (!authorized) throw new Error('Session authorization failed');
        current.client = client;
        return client;
      } catch {
        if (!abort.signal.aborted) onFailure();
        return null;
      } finally {
        delete current.pendingClient;
        if (!current.client) {
          // A transport can settle after the first destroy and reopen resources.
          if (client) await dispose(current, client);
          if (slot === current) slot = undefined;
        }
      }
    });
    const current: Slot = { key, abort, connect, connection: Promise.race([connect, canceled]) };
    slot = current;
    return current.connection;
  };

  const activate = (client: Client, key: string | null, start: (client: Client) => Promise<void>): Promise<void> => {
    const current = slot;
    if (closing || !current || current.client !== client || current.key !== key || current.release || current.disposal) {
      return Promise.reject(new Error('Telegram session is no longer available'));
    }
    current.activation ??= Promise.resolve().then(async () => {
      if (closing || current.release || current.disposal) throw new Error('Telegram session is closing');
      try {
        await start(client);
      } catch (error) {
        if (!current.release) await dispose(current, client);
        throw error;
      }
    });
    return current.activation;
  };

  const shutdown = (): Promise<void> => {
    if (closing) return closing;
    const current = slot;
    const client = current?.client;
    closing = Promise.resolve().then(async () => {
      if (client) await release(client);
    });
    if (current && !client) {
      current.abort.abort();
      // Trigger teardown immediately without trusting a pending transport to settle.
      if (current.pendingClient) {
        if (current.destroy) void current.destroy().catch(() => {});
        else void destroyTelegramClient(current.pendingClient);
      }
    }
    // The authorization continuation disposes again after any late transport
    // reopen. That final disposal is authoritative even if the first attempt hangs.
    settlement = Promise.all([closing, current?.connect.catch(() => {})]).then(() => !teardownFailed);
    return closing;
  };

  /** Join real transport ownership after the legacy cancellation has been signaled. */
  const settled = (): Promise<boolean> => {
    void shutdown();
    return settlement!;
  };

  return { acquire, activate, release, shutdown, settled };
};
