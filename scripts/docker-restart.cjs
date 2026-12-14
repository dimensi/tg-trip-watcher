const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const Database = require('better-sqlite3');
const { createOperations, publishOperations } = require('./dist/ops/health');
const { openSQLiteTravelRuntime } = require('./dist/services/sqliteTravelRuntime');
const { now, iso, raw, parsed } = require('./dist/services/travelTestFixtures');

const path = '/app/data/docker-restart.sqlite';
const socket = '/tmp/tg-trip-watcher/ops.sock';
const first = raw('1');
const second = raw('2');
const owner = 'docker-fixture';
const chat = '-10';
const receiptId = '42';

function healthcheck(expected) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/ops/healthcheck.js']);
    child.once('error', reject);
    child.once('exit', (status, signal) => {
      if (status === expected && signal === null) resolve();
      else reject(new Error(`Healthcheck expected ${expected}, got status=${status} signal=${signal}`));
    });
  });
}

// Read-only inspection of state written exclusively through the runtime.
function snapshot() {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    return {
      sqlite: db.prepare('SELECT sqlite_version()').pluck().get(),
      jobs: db.prepare('SELECT id, kind, state, attempts FROM jobs ORDER BY id').all(),
      delivery: db.prepare('SELECT id, state, attempts, outcome FROM delivery ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

function queued(state) {
  const pending = state.jobs.filter(job => job.state !== 'done');
  assert.deepEqual(pending.map(({ kind, state, attempts }) => ({ kind, state, attempts })),
    [{ kind: 'parse', state: 'pending', attempts: 0 }]);
  for (const kind of ['parse', 'publish', 'evaluate']) {
    assert.equal(state.jobs.filter(job => job.kind === kind && job.state === 'done').length, 1);
  }
  assert.equal(state.delivery.length, 1);
  assert.equal(state.delivery[0].state, 'pending');
  assert.equal(state.delivery[0].attempts, 0);
  assert.equal(state.delivery[0].outcome, null);
  return pending[0].id;
}

async function main(phase) {
  assert.ok(phase === 'stage' || phase === 'resume');
  assert.equal(existsSync(path), phase === 'resume');
  assert.equal(existsSync(socket), false);
  await healthcheck(1);

  let time = phase === 'stage' ? now : now + 60_000;
  const parses = [];
  const sends = [];
  const runtime = openSQLiteTravelRuntime(path, {
    clock: () => time,
    verifyTransportPermalink: (message, url) => message.links.includes(url),
    parser: { version: 'fixture-1', async parse(message) {
      parses.push(message.revision.post.peerId);
      const result = parsed(message);
      // The second message exercises parse and publication without creating a second alert.
      if (message.revision.post.peerId === '2') result.candidates = [];
      return { status: 'result', result };
    } },
    intelligence: { evaluate({ profileId, offer }) {
      return {
        match: { matchId: profileId, profileId, versionId: offer.versionId, status: 'eligible',
          reasons: [], estimate: { status: 'unknown', explanation: 'fixture' } },
        score: { status: 'sparse', observationIds: [], explanation: 'fixture' },
        rank: 5, drop: { status: 'incomparable' },
      };
    } },
    delivery: { async send({ recipient, payload }) {
      sends.push({ chat: recipient.chatId, links: payload.cards.flatMap(card =>
        card.matches.flatMap(match => match.links)) });
      return { status: 'receipt', messageId: receiptId, receivedAt: iso(time) };
    } },
  }, { globalIntervalMs: 1, recipientIntervalMs: 1 });
  const { pipeline, storage } = runtime;
  const ops = createOperations({ db: () => { storage.health(); return 'ok'; } }, ['db']);
  let closeSocket;
  try {
    closeSocket = await publishOperations(socket, ops);
    await healthcheck(1);
    pipeline.start();
    ops.setRunning(true);
    await healthcheck(0);

    const tick = async () => { await pipeline.tick(); time++; };
    let state;
    if (phase === 'stage') {
      assert.equal(pipeline.changeProfile(owner, {
        kind: 'upsert', expectedRevision: null,
        profile: { id: 'first', hard: {}, preferred: {},
          travelers: [{ id: 'a', role: 'adult', age: { kind: 'age', years: 31, asOf: '2026-01-01' } }],
          rooms: [{ id: 'r', travelerIds: ['a'] }],
          notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } },
      }), true);
      pipeline.bindRecipient(owner, chat);
      pipeline.acceptMessage(first);
      // Advance parse, publication and evaluation, then stop before the delivery lane claims.
      for (let pass = 0; pass < 8 && !pipeline.health().queue.deliveryPending; pass++) await tick();
      pipeline.acceptMessage(second);
      state = snapshot();
      queued(state);
      assert.deepEqual(parses, ['1']);
      assert.deepEqual(sends, []);
      console.log('stage: one pending parse and one pending delivery; no sends');
    } else {
      const before = snapshot();
      const pendingJob = queued(before);
      const pendingDelivery = before.delivery[0].id;
      for (let pass = 0; pass < 8; pass++) await tick();
      state = snapshot();
      assert.equal(state.jobs.find(job => job.id === pendingJob)?.state, 'done');
      assert.equal(state.jobs.find(job => job.id === pendingJob)?.attempts, 1);
      assert.ok(state.jobs.every(job => job.state === 'done'));
      assert.equal(state.delivery.length, 1);
      const [delivery] = state.delivery;
      assert.equal(delivery.id, pendingDelivery);
      assert.equal(delivery.state, 'receipt');
      assert.equal(delivery.attempts, 1);
      assert.equal(JSON.parse(delivery.outcome).messageId, receiptId);

      pipeline.acceptMessage(first);
      pipeline.acceptMessage(second);
      for (let pass = 0; pass < 8; pass++) await tick();
      assert.deepEqual(snapshot(), state);
      assert.deepEqual(parses, ['2']);
      assert.deepEqual(sends, [{ chat, links: first.links }]);
      await healthcheck(0);
      console.log('resume: pending parse completed, queued delivery recorded one receipt, replay made no extra calls');
    }
    console.log(`${phase}: ${process.platform}/${process.arch}, SQLite ${state.sqlite}, integrity_check ok, foreign_key_check clean, readiness passed`);
  } finally {
    ops.setRunning(false);
    try {
      assert.equal(await pipeline.stop(), true);
    } finally {
      try { storage.close(); } finally { await closeSocket?.(); }
    }
  }
  assert.throws(() => storage.health(), /database connection is not open/i);
  assert.equal(existsSync(socket), false);
  await healthcheck(1);
  console.log(`${phase}: database and readiness socket closed`);
}

main(process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
