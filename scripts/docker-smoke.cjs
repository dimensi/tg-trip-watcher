const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { statSync } = require('node:fs');
const { createOperations, publishOperations, components } = require('./dist/ops/health');
const { createMiniApp } = require('./dist/runtime/miniApp');
const Database = require('better-sqlite3');

async function main() {
  assert.equal(process.getuid(), 1000);
  assert.equal(statSync('/app/data').uid, 1000);
  assert.equal(statSync('/app/data').mode & 0o777, 0o700);
  assert.equal(new Database(':memory:').pragma('integrity_check', { simple: true }), 'ok');
  const check = (miniAppEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/ops/healthcheck.js'], {
      env: { ...process.env, ...miniAppEnv },
    });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(spawnSync(process.execPath, ['dist/ops/healthcheck.js']).status, 1);
  const ops = createOperations();
  const close = await publishOperations('/tmp/tg-trip-watcher/ops.sock', ops);
  try {
    assert.equal(await check(), 1);
    components.forEach(component => ops.setStatus(component, 'ok'));
    ops.setRunning(true);
    assert.equal(await check(), 0);
    ops.setStatus('db', 'unavailable');
    assert.equal(await check(), 1);
    const app = createMiniApp({ url: 'https://example.invalid/', port: 3000, menu: false }, {});
    await new Promise((resolve, reject) => app.server.once('error', reject).listen(0, '0.0.0.0', resolve));
    const miniAppEnv = {
      TRIP_MINI_APP_URL: 'https://example.invalid/',
      TRIP_MINI_APP_PORT: String(app.server.address().port),
    };
    try {
      assert.equal((await ops.readiness()).ready, false);
      assert.equal(await check(miniAppEnv), 0);
      ops.setRunning(false);
      assert.equal(await check(miniAppEnv), 1);
      ops.setRunning(true);
    } finally {
      await app.close();
    }
    assert.equal(await check(miniAppEnv), 1);
  } finally {
    await close();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
