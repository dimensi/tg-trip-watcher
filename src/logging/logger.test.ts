import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('logger imports without credentials and emits metadata without inspecting raw payloads', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { createLogger } = require('./src/logging/logger');
    createLogger('bot').error({
      err: new Error('SYNTHETIC_PRIVATE_ERROR'),
      update: { text: 'SYNTHETIC_PRIVATE_UPDATE' },
      message: 'SYNTHETIC_PRIVATE_MESSAGE',
      preview: 'SYNTHETIC_PRIVATE_PREVIEW',
      attempt: 2,
      usage: { total_tokens: 19, extra: 'SYNTHETIC_PRIVATE_USAGE' },
      get payload() { throw new Error('raw payload getter ran'); },
    }, 'Bot handler error', 'SYNTHETIC_PRIVATE_ARGUMENT');
    createLogger('bot').error('SYNTHETIC_PRIVATE_FREEFORM');
  `], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /SYNTHETIC_PRIVATE/);
  const [record] = run.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(record.module, 'bot');
  assert.equal(record.attempt, 2);
  assert.deepEqual(record.usage, { total_tokens: 19 });
  assert.equal(record.msg, 'Bot handler error');
});

test('runtime log level updates children created before runtime environment loading', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { createLogger, configureRuntimeLogLevel } = require('./src/logging/logger');
    const child = createLogger('bot');
    child.debug('Tour saved');
    process.env.LOG_LEVEL = 'debug';
    configureRuntimeLogLevel();
    child.debug('Tour saved');
    createLogger('onboarding').debug('Auto-connect failed');
    process.env.LOG_LEVEL = 'error';
    configureRuntimeLogLevel();
    child.debug('Tour saved');
    child.error('Bot handler error');
  `], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const records = run.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => [record.module, record.level]), [
    ['bot', 20], ['onboarding', 20], ['bot', 50],
  ]);
});
