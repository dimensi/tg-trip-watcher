import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionConnection, readPrivateSession, writePrivateSession } from './session';

test('session writes are private and replace the old inode atomically', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private', 'telegram.session');
  assert.equal(readPrivateSession(file), null);
  writePrivateSession(file, 'SyntheticSessionOne');
  const previous = fs.statSync(file);
  assert.equal(previous.mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  writePrivateSession(file, 'SyntheticSessionTwo');
  assert.notEqual(fs.statSync(file).ino, previous.ino);
  assert.equal(readPrivateSession(file), 'SyntheticSessionTwo');
  assert.throws(() => writePrivateSession(file, 'invalid session'));
  assert.equal(readPrivateSession(file), 'SyntheticSessionTwo');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['telegram.session']);
});

test('private legacy sessions work and exposed files and symlinks are refused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'old.session');
  const link = path.join(dir, 'linked.session');
  fs.writeFileSync(file, 'SyntheticSession\n', { mode: 0o600 });
  assert.equal(readPrivateSession(file), 'SyntheticSession');
  fs.chmodSync(file, 0o644);
  assert.throws(() => readPrivateSession(file), /private/);
  fs.chmodSync(file, 0o600);
  fs.symlinkSync(file, link);
  assert.throws(() => readPrivateSession(link), /safely/);
});

test('session paths reject writable ancestors and symlinked directories', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unsafe = path.join(dir, 'unsafe');
  const nested = path.join(unsafe, 'nested');
  fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
  const file = path.join(nested, 'telegram.session');
  writePrivateSession(file, 'SyntheticSession');
  fs.chmodSync(unsafe, 0o777);
  assert.throws(() => readPrivateSession(file), /unsafe directory/);
  assert.throws(() => writePrivateSession(file, 'Replacement'), /unsafe directory/);
  fs.chmodSync(unsafe, 0o700);
  assert.equal(readPrivateSession(file), 'SyntheticSession');
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(nested, alias);
  assert.throws(() => readPrivateSession(path.join(alias, 'telegram.session')), /unsafe directory/);
  assert.throws(() => writePrivateSession(path.join(alias, 'missing', 'telegram.session'), 'Replacement'), /unsafe directory/);
  assert.equal(fs.existsSync(path.join(nested, 'missing')), false);
});

test('bootstrap and onboarding share one client and one activation until release', async () => {
  let opens = 0;
  let stops = 0;
  let starts = 0;
  const manager = createSessionConnection(
    () => { opens += 1; return { destroy: async () => { stops += 1; } }; },
    async () => true,
    () => assert.fail('unexpected connection error'),
  );
  const bootstrap = manager.acquire('owner');
  assert.equal(bootstrap, manager.acquire('owner'));
  const client = await bootstrap;
  assert.ok(client);
  assert.equal(await manager.acquire('different-owner'), null);
  const first = manager.activate(client, 'owner', async () => { starts += 1; });
  const second = manager.activate(client, 'owner', async () => assert.fail('started twice'));
  assert.equal(first, second);
  await second;
  await manager.release(client);
  await manager.release(client);
  assert.equal(opens, 1);
  assert.equal(starts, 1);
  assert.equal(stops, 1);
  assert.notEqual(await manager.acquire('owner'), client);
  await manager.shutdown();
  assert.equal(stops, 2);
});

test('failed connection and watcher activation destroy the client before retry', async () => {
  let destroyed = 0;
  let authorized = false;
  let failures = 0;
  const manager = createSessionConnection(
    () => ({ destroy: async () => { destroyed += 1; } }),
    async () => {
      if (!authorized) throw new Error('connect failed');
      return true;
    },
    () => { failures += 1; },
  );
  assert.equal(await manager.acquire('owner'), null);
  assert.equal(destroyed, 1);
  assert.equal(failures, 1);
  authorized = true;
  const client = await manager.acquire('owner');
  assert.ok(client);
  await assert.rejects(manager.activate(client, 'owner', async () => { throw new Error('watcher failed'); }), /watcher failed/);
  assert.equal(destroyed, 2);
  assert.notEqual(await manager.acquire('owner'), client);
  await manager.shutdown();
  assert.equal(destroyed, 3);
});

for (const lateResult of ['success', 'rejection'] as const) {
  test(`shutdown destroys a pending client before transport settles and handles late ${lateResult}`, async () => {
    let finishAuthorization!: (authorized: boolean) => void;
    let failAuthorization!: (error: Error) => void;
    let markStarted!: () => void;
    let markLateDestroy!: () => void;
    const authorized = new Promise<boolean>((resolve, reject) => {
      finishAuthorization = resolve;
      failAuthorization = reject;
    });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const lateDestroy = new Promise<void>((resolve) => { markLateDestroy = resolve; });
    let destroyed = 0;
    let failures = 0;
    const client = {
      destroy: async () => {
        destroyed += 1;
        if (destroyed === 1) await new Promise<void>(() => {});
        else markLateDestroy();
      },
    };
    const manager = createSessionConnection(
      () => client,
      async () => { markStarted(); return authorized; },
      () => { failures += 1; },
    );
    const connecting = manager.acquire('owner');
    await started;
    const shutdown = manager.shutdown();
    assert.equal(shutdown, manager.shutdown());
    await shutdown;
    assert.equal(destroyed, 1);
    assert.equal(await connecting, null);
    assert.equal(await manager.acquire('owner'), null);

    if (lateResult === 'success') finishAuthorization(true);
    else failAuthorization(new Error('late transport rejection'));
    await lateDestroy;
    assert.equal(destroyed, 2);
    assert.equal(failures, 0);
    assert.equal(await manager.acquire('owner'), null);
    await assert.rejects(manager.activate(client, 'owner', async () => assert.fail('republished client')));
  });
}

test('release fences new clients while existing watcher activation drains', async () => {
  let finishActivation!: () => void;
  let markStarted!: () => void;
  const finish = new Promise<void>((resolve) => { finishActivation = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let destroyed = 0;
  const manager = createSessionConnection(
    () => ({ destroy: async () => { destroyed += 1; } }),
    async () => true,
    () => assert.fail('unexpected connection error'),
  );
  const client = await manager.acquire('owner');
  assert.ok(client);
  const activation = manager.activate(client, 'owner', async () => { markStarted(); await finish; });
  await started;
  const release = manager.release(client);
  assert.equal(await manager.acquire('owner'), null);
  assert.equal(destroyed, 0);
  finishActivation();
  await activation;
  await release;
  assert.equal(destroyed, 1);
});
