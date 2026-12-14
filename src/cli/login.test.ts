import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLocalLogin, LocalLoginOptions } from './login';
import { readPrivateSession } from '../telegram/session';

test('login refuses noninteractive invocation before constructing any client', async () => {
  await assert.rejects(runLocalLogin({
    interactive: false,
    sessionPath: 'unused',
    createClient: () => assert.fail('constructed client'),
    readSecret: async () => assert.fail('requested secret'),
  }), /interactive terminal/);
});

test('local login uses only the injected adapter, persists authorized sessions and always destroys', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionPath = path.join(dir, 'telegram.session');
  let authorized = false;
  let destroyed = 0;
  const prompts: string[] = [];
  const options: LocalLoginOptions = {
    interactive: true,
    sessionPath,
    readSecret: async (prompt) => {
      prompts.push(prompt);
      return ' synthetic placeholder ';
    },
    createClient: () => ({
      start: async (readCode, readPassword) => {
        assert.equal(await readCode(), 'synthetic placeholder');
        assert.equal(await readPassword(), ' synthetic placeholder ');
      },
      isAuthorized: async () => authorized,
      save: () => 'SyntheticSession',
      destroy: async () => { destroyed += 1; },
    }),
  };
  await assert.rejects(runLocalLogin(options), /did not authorize/);
  assert.equal(readPrivateSession(sessionPath), null);
  assert.equal(destroyed, 1);
  authorized = true;
  await runLocalLogin(options);
  assert.equal(readPrivateSession(sessionPath), 'SyntheticSession');
  assert.equal(destroyed, 2);
  await assert.rejects(runLocalLogin({ ...options, sessionPath: dir }));
  assert.equal(destroyed, 3);
  assert.deepEqual(prompts.slice(0, 2), ['Telegram code: ', 'Telegram 2FA password: ']);
});
