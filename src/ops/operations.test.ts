import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { StringSession } from 'telegram/sessions';
import { AuthKey } from 'telegram/crypto/AuthKey';
import { backupData, restoreData } from './data';
import { createOperations, publishOperations } from './health';
import { resolveOperationsSocketPath } from './socketPath';

function checkReadiness(socketPath: string) {
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const check = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'healthcheck.ts')], {
      env: { ...process.env, OPS_SOCKET_PATH: socketPath },
    });
    let stderr = '';
    check.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    check.once('error', reject);
    check.once('close', code => resolve({ code, stderr }));
  });
}

test('readiness follows the app and probe, and metrics have fixed labels', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tw-'));
  const socket = join(directory, 'ops');
  let healthy = true;
  const ops = createOperations({ db: () => healthy ? 'ok' : 'unavailable' }, ['db']);
  const close = await publishOperations(socket, ops);
  const query = (path: string) => new Promise<{ code?: number; body: string }>((resolve, reject) => {
    get({ socketPath: socket, path }, response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ code: response.statusCode, body }));
      response.on('error', reject);
    }).on('error', reject);
  });
  try {
    assert.equal((await stat(socket)).mode & 0o777, 0o600);
    assert.equal((await query('/live')).code, 503);
    assert.equal((await query('/ready')).code, 503);
    ops.setRunning(true);
    assert.equal((await query('/live')).code, 200);
    assert.equal((await query('/ready')).code, 200);
    assert.equal((await checkReadiness(socket)).code, 0);
    healthy = false;
    assert.equal((await query('/ready')).code, 503);
    ops.record('db', 'failure');
    const metrics = await query('/metrics');
    assert.equal(metrics.body.trim().split('\n').length, 24);
    assert.match(metrics.body, /component="db",outcome="failure"\} 1/);
    assert.equal((await query('/unknown')).code, 404);
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('timeouts fail readiness without starting another pending probe', async () => {
  let calls = 0;
  const ops = createOperations({
    db: () => {
      calls++;
      return new Promise(() => {});
    },
  }, ['db'], 10);
  ops.setRunning(true);
  const first = await ops.readiness();
  assert.equal(first.ready, false);
  assert.equal(first.status.db, 'unavailable');
  assert.equal((await ops.readiness()).ready, false);
  assert.equal(calls, 1);
});

test('backup and restore preserve committed WAL data and private files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'trip-data-'));
  const database = join(directory, 'live.db');
  const config = join(directory, 'config.json');
  const session = join(directory, 'telegram.session');
  const db = new Database(database);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec("CREATE TABLE trips (name TEXT); INSERT INTO trips VALUES ('from WAL')");
    assert.ok((await stat(database + '-wal')).size > 0);
    const originalConfig = '{"telegram":{"channels":["@fixture"]}}';
    const gramjs = new StringSession('');
    gramjs.setDC(1, '192.0.2.1', 443);
    const key = new AuthKey();
    await key.setKey(Buffer.alloc(256, 42));
    gramjs.authKey = key;
    const syntheticSession = gramjs.save();
    await writeFile(config, originalConfig);
    await writeFile(session, syntheticSession);
    const badDatabase = database + ' ';
    await writeFile(badDatabase, 'different literal file');
    await assert.rejects(backupData({ database: badDatabase, config, session },
      join(directory, 'rejected')), /literal SQLite file path/);
    const backup = join(directory, 'backup');
    const restored = join(directory, 'restored');
    await backupData({ database, config, session }, backup);
    db.exec("INSERT INTO trips VALUES ('after backup')");
    await restoreData(backup, restored);
    await assert.rejects(restoreData(backup, restored), { code: 'EEXIST' });
    for (const folder of [backup, restored]) {
      assert.equal((await stat(folder)).mode & 0o777, 0o700);
      for (const name of ['tours.db', 'config.json', 'telegram.session']) {
        assert.equal((await stat(join(folder, name))).mode & 0o777, 0o600);
      }
    }
    assert.equal(await readFile(join(restored, 'config.json'), 'utf8'), originalConfig);
    assert.equal(await readFile(join(restored, 'telegram.session'), 'utf8'), syntheticSession);
    const rejected = join(directory, 'rejected');
    await writeFile(join(backup, 'config.json'), '{"telegram":{"channels":[5]}}');
    await assert.rejects(restoreData(backup, rejected));
    await assert.rejects(stat(rejected), { code: 'ENOENT' });
    await writeFile(join(backup, 'config.json'), originalConfig);
    await writeFile(join(backup, 'telegram.session'), '1invalid');
    await assert.rejects(restoreData(backup, rejected));
    await assert.rejects(stat(rejected), { code: 'ENOENT' });
    const recovered = new Database(join(restored, 'tours.db'), { readonly: true });
    try {
      assert.deepEqual(recovered.prepare('SELECT name FROM trips').all(), [{ name: 'from WAL' }]);
    } finally {
      recovered.close();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the CLI rejects truncated responses even after receiving HTTP 200', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tw-'));
  const socketPath = join(directory, 'ops');
  const fixture = createServer(socket => {
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nx'));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.once('error', reject);
      fixture.listen(socketPath, resolve);
    });
    assert.equal((await checkReadiness(socketPath)).code, 1);
  } finally {
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('publisher and probe reject empty, blank and relative socket configuration', async () => {
  assert.equal(resolveOperationsSocketPath(undefined), '/tmp/tg-trip-watcher/ops.sock');
  const ops = createOperations();
  for (const socketPath of ['', ' ', 'relative.sock']) {
    await assert.rejects(publishOperations(socketPath, ops), /absolute Unix socket file path/);
    const check = await checkReadiness(socketPath);
    assert.equal(check.code, 1);
    assert.match(check.stderr, /absolute Unix socket file path/);
  }
});
