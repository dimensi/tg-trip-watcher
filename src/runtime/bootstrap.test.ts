import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramClient } from 'telegram';
import { onConfigChange, updateJsonConfig } from '../config';
import { writePrivateSession } from '../telegram/session';
import { createTravelHost } from './host';
import { runTravelRuntime, type TravelBootstrapOptions } from './bootstrap';

const owner = 101;
type BotFetch = NonNullable<NonNullable<NonNullable<Parameters<typeof runTravelRuntime>[1]>['botClient']>['fetch']>;
const options: TravelBootstrapOptions = {
  stage1: {
    version: 'fixture-1',
    async parse() { assert.fail('Unexpected source parse'); },
    approveA: () => false,
  },
  matching: { geo: { resolve: () => undefined, contains: () => undefined } },
  itinerary: { airport: () => undefined, verify: () => undefined },
  llmProbe: true,
  createHostWithSources: (bot, host) => createTravelHost(bot, {
    ...host,
    parsing: { ...host.parsing, authorizeStructured: () => false },
    manual: { async previewManualImport() { assert.fail('Unexpected manual import'); } },
  }),
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for offline bootstrap');
    await delay(5);
  }
}

function fixture(t: TestContext, chatId: number | null = null, channels: string[] = [],
  settings: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'travel-bootstrap-'));
  const configPath = join(dir, 'config.json');
  const databasePath = join(dir, 'tours.db');
  const socketPath = join(dir, 'ops.sock');
  const sessionPath = join(dir, 'telegram.session');
  const env = {
    CONFIG_PATH: configPath, SQLITE_PATH: databasePath, OPS_SOCKET_PATH: socketPath,
    TELEGRAM_OWNER_USER_ID: String(owner), BOT_TOKEN: '1:dummy', TELEGRAM_API_ID: '1',
    TELEGRAM_API_HASH: 'dummy', TRIP_COHERE_A: '0', TRIP_COHERE_F: '0', ...settings,
  };
  const initial = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  writeFileSync(configPath, JSON.stringify({ chatId, telegram: { channels, sessionPath } }), { mode: 0o600 });
  const connect = t.mock.method(TelegramClient.prototype, 'connect', async () => true);
  const authorize = t.mock.method(TelegramClient.prototype, 'isUserAuthorized', async () => true);
  const disconnect = t.mock.method(TelegramClient.prototype, 'disconnect', async () => {});
  const replies: { chat_id: number; text: string }[] = [];
  let reloads = 0;
  let pollSignal: AbortSignal | undefined;
  let confirmationSignal: AbortSignal | undefined;
  let holdConfirmation = false;
  let finishInitialization: (() => void) | undefined;
  let holdInitialization = false;
  let enqueue: ((response: Response) => void) | undefined;
  let updateId = 0;
  let run: Promise<void> | undefined;
  const reply = (result: unknown) => Response.json({ ok: true, result });
  const botInfo = { id: 999, is_bot: true, first_name: 'Bot', username: 'fixture_bot' };

  const transport: Parameters<typeof runTravelRuntime>[1] = {
    botClient: {
      fetch: (async (input: string, init: { signal: AbortSignal; body?: string }) => {
        const method = new URL(input).pathname.split('/').at(-1);
        if (method === 'getMe') {
          if (holdInitialization) await new Promise<void>(resolve => { finishInitialization = resolve; });
          return reply(botInfo);
        }
        if (method === 'deleteWebhook' || method === 'setMyCommands') return reply(true);
        if (method === 'sendMessage') {
          const payload = JSON.parse(init.body ?? '');
          replies.push(payload);
          return reply({ message_id: replies.length, date: 1, chat: { id: payload.chat_id, type: 'private' } });
        }
        assert.equal(method, 'getUpdates');
        if (JSON.parse(init.body ?? '{}').limit === 1) {
          confirmationSignal = init.signal;
          if (!holdConfirmation) return reply([]);
          return new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
        }
        assert.equal(JSON.parse(init.body ?? '{}').timeout, 30);
        pollSignal = init.signal;
        return new Promise<Response>((resolve, reject) => {
          const abort = () => { enqueue = undefined; reject(init.signal.reason); };
          init.signal.addEventListener('abort', abort, { once: true });
          enqueue = response => {
            init.signal.removeEventListener('abort', abort);
            enqueue = undefined;
            resolve(response);
          };
        });
      }) as BotFetch,
    },
    async transport() { assert.fail('Unexpected model dispatch'); },
  };

  t.after(async () => {
    if (run) {
      process.emit('SIGTERM');
      await run.catch(() => {});
    }
    for (const [key, value] of Object.entries(initial)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    configPath, socketPath, connect, authorize, disconnect, replies, transport,
    start() {
      run = runTravelRuntime({
        ...options,
        createHostWithSources(bot, input) {
          const host = options.createHostWithSources(bot, input);
          return { ...host, reloadSources() { reloads++; return host.reloadSources(); } };
        },
      }, transport);
      return run;
    },
    reloads: () => reloads,
    pollSignal: () => pollSignal,
    confirmation: () => confirmationSignal,
    holdConfirmation() { holdConfirmation = true; },
    waitForPoll: () => until(() => Boolean(enqueue)),
    async pollResult(response = reply([])) {
      await until(() => Boolean(enqueue));
      enqueue!(response);
      await until(() => Boolean(enqueue));
    },
    async waitForInitialization() { await until(() => Boolean(finishInitialization)); },
    holdInitialization() { holdInitialization = true; },
    finishInitialization() { holdInitialization = false; finishInitialization?.(); },
    async sendStart(id: number) {
      await until(() => Boolean(enqueue));
      enqueue!(reply([{ update_id: ++updateId, message: {
        message_id: updateId, date: 1, text: '/start',
        chat: { id, type: 'private', first_name: 'Fixture' },
        from: { id, is_bot: false, first_name: 'Fixture' },
        entities: [{ type: 'bot_command', offset: 0, length: 6 }],
      } }]));
      await until(() => Boolean(enqueue));
    },
    saveSession() {
      // GramJS wire format, with a synthetic IPv4 address and 256-byte auth key.
      const record = Buffer.alloc(1 + 2 + 9 + 2 + 256, 1);
      record.writeUInt16BE(9, 1);
      record.write('192.0.2.1', 3);
      record.writeUInt16BE(443, 12);
      writePrivateSession(sessionPath, '1' + record.toString('base64'));
    },
  };
}

function readReady(socketPath: string): Promise<{ code?: number; status: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    get({ socketPath, path: '/ready', agent: false }, response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ code: response.statusCode, status: JSON.parse(body).status }));
    }).once('error', reject);
  });
}

test('local readiness, owner-only /start, saved session activation and signal-driven restart', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const signalListeners = process.listenerCount('SIGTERM');
  const first = f.start();
  await f.pollResult();
  assert.equal((await readReady(f.socketPath)).code, 200);
  assert.equal((await readReady(f.socketPath)).status.llm, 'disabled');
  assert.equal(f.connect.mock.callCount(), 0);

  await f.sendStart(111);
  assert.equal(JSON.parse(readFileSync(f.configPath, 'utf8')).chatId, null);
  assert.equal(f.replies.length, 0);
  await f.sendStart(owner);
  assert.equal(JSON.parse(readFileSync(f.configPath, 'utf8')).chatId, owner);
  assert.match(f.replies.at(-1)!.text, /npm run login/);
  assert.equal(f.connect.mock.callCount(), 0);

  f.saveSession();
  await f.sendStart(owner);
  assert.equal(f.replies.at(-1)!.text, 'Telegram подключён.');
  assert.equal(f.authorize.mock.callCount(), 1);

  process.emit('SIGTERM');
  await first;
  assert.equal(existsSync(f.socketPath), false);
  assert.equal(f.disconnect.mock.callCount(), 1);
  assert.equal(process.listenerCount('SIGTERM'), signalListeners);

  const second = f.start();
  await f.pollResult();
  await until(() => f.authorize.mock.callCount() === 2);
  assert.equal((await readReady(f.socketPath)).code, 200);
  process.emit('SIGINT');
  await second;
  assert.equal(existsSync(f.socketPath), false);
  assert.equal(f.disconnect.mock.callCount(), 2);
});

test('startup failure after socket publication joins cleanup before returning', { timeout: 10_000 }, async t => {
  const f = fixture(t, owner, ['invalid alias']);
  const listeners = process.listenerCount('SIGINT');
  await assert.rejects(f.start(), /Invalid Telegram channel configuration/);
  assert.equal(existsSync(f.socketPath), false);
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.equal(f.connect.mock.callCount(), 0);
});

test('readiness waits for polling and a configured source remains unavailable without a session',
  { timeout: 10_000 }, async t => {
    const f = fixture(t, owner, ['@offline_channel']);
    f.holdInitialization();
    const run = f.start();
    try {
      await f.waitForInitialization();
      const before = await readReady(f.socketPath);
      assert.equal(before.code, 503);
      assert.equal(before.status.notifications, 'unavailable');
      f.finishInitialization();
      await f.pollResult();
      const after = await readReady(f.socketPath);
      assert.equal(after.code, 503);
      assert.equal(after.status.notifications, 'ok');
      assert.equal(after.status.source, 'unavailable');
    } finally {
      f.finishInitialization();
      process.emit('SIGTERM');
      await run;
    }
  });

test('a pending provider catalog leaves local readiness available and is aborted on shutdown',
  { timeout: 10_000 }, async t => {
    const f = fixture(t, null, [], {
      TRIP_COHERE_F: '1', TRIP_COHERE_ACCOUNT_ATTESTED: '1',
      TRIP_COHERE_DAILY_USD: '1', TRIP_COHERE_MONTHLY_USD: '5',
      TRIP_COHERE_DAILY_ATTEMPTS: '10', TRIP_COHERE_MONTHLY_ATTEMPTS: '50',
      OPENROUTER_COHERE_API_KEY: 'dummy-credit-key',
    });
    let catalogSignal: AbortSignal | undefined;
    f.transport.acquireCatalog = signal => {
      catalogSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const run = f.start();
    await f.pollResult();
    await until(() => Boolean(catalogSignal));
    const result = await readReady(f.socketPath);
    assert.equal(result.code, 200);
    assert.equal(result.status.llm, 'unavailable');
    process.emit('SIGTERM');
    await run;
    assert.equal(catalogSignal?.aborted, true);
    assert.equal(existsSync(f.socketPath), false);
  });

test('readiness tracks successful getUpdates across initial and later retries', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const realTimer = setTimeout;
  let expireAttempt: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 40_000) expireAttempt = () => callback(...args);
    return realTimer(callback, ms, ...args);
  });
  void f.start();
  await f.waitForPoll();
  async function verify(code: number, notifications: string) {
    const result = await readReady(f.socketPath);
    assert.equal(result.code, code);
    assert.equal(result.status.notifications, notifications);
  }
  const retry = () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 0 } });
  await verify(503, 'unavailable');
  await f.pollResult(retry());
  await verify(503, 'degraded');
  await f.pollResult();
  await verify(200, 'ok');
  await f.pollResult(retry());
  await verify(503, 'degraded');
  await f.pollResult();
  await verify(200, 'ok');

  const stalled = f.pollSignal();
  assert.ok(stalled);
  assert.ok(expireAttempt);
  expireAttempt();
  assert.equal(stalled.aborted, true);
  await until(() => f.pollSignal() !== stalled);
  await verify(503, 'degraded');
  await f.pollResult();
  await verify(200, 'ok');
});

test('missing and malformed owner settings fail before opening operations', async t => {
  const f = fixture(t);
  delete process.env.TELEGRAM_OWNER_USER_ID;
  await assert.rejects(f.start(), /TELEGRAM_OWNER_USER_ID/);
  process.env.TELEGRAM_OWNER_USER_ID = '9007199254740992';
  await assert.rejects(f.start(), /TELEGRAM_OWNER_USER_ID/);
  assert.equal(existsSync(f.socketPath), false);
});

test('stored owner mismatch stays unavailable until migration and irrelevant config skips reload',
  { timeout: 10_000 }, async t => {
    const f = fixture(t, 111);
    void f.start();
    await f.sendStart(owner);
    assert.equal(JSON.parse(readFileSync(f.configPath, 'utf8')).chatId, 111);
    assert.equal(f.replies.length, 0);
    assert.equal((await readReady(f.socketPath)).code, 503);
    assert.equal(f.connect.mock.callCount(), 0);

    let notifications = 0;
    const unsubscribe = onConfigChange(() => { notifications++; });
    try {
      updateJsonConfig(config => { config.openRouter.model = 'another-fixture'; });
      await until(() => notifications >= 2); // Synchronous write plus file-watch echo.
      assert.equal(f.reloads(), 0);
      updateJsonConfig(config => { config.chatId = null; });
      assert.equal(f.reloads(), 1);
      assert.equal((await readReady(f.socketPath)).code, 200);
      await f.sendStart(owner);
      assert.equal(JSON.parse(readFileSync(f.configPath, 'utf8')).chatId, owner);
      assert.match(f.replies.at(-1)!.text, /npm run login/);
    } finally {
      unsubscribe();
    }
  });

test('shutdown joins the final offset request and aborts it at its own deadline', { timeout: 5_000 }, async t => {
  const f = fixture(t);
  f.holdConfirmation();
  const run = f.start();
  const rejected = assert.rejects(run, /Travel runtime cleanup failed/);
  await f.pollResult();
  process.emit('SIGTERM');
  await until(() => Boolean(f.confirmation()));
  assert.equal(f.confirmation()?.aborted, false);
  await rejected;
  assert.equal(f.confirmation()?.aborted, true);
  assert.equal(existsSync(f.socketPath), false);
});

test('a bot-only runtime rejects an invalid live channel edit until the valid list returns', async t => {
  const f = fixture(t);
  void f.start();
  await f.pollResult();
  assert.equal((await readReady(f.socketPath)).code, 200);
  updateJsonConfig(config => { config.telegram.channels = [' @bad_source']; });
  const invalid = await readReady(f.socketPath);
  assert.equal(invalid.code, 503);
  assert.equal(invalid.status.source, 'degraded');

  updateJsonConfig(config => { config.telegram.channels = []; });
  const valid = await readReady(f.socketPath);
  assert.equal(valid.code, 200);
  assert.equal(valid.status.source, 'disabled');
});
