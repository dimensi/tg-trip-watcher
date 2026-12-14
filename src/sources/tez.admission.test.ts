import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTezSource, type TezQuery } from './index';

const query: TezQuery = {
  cityId: 345, countryId: 1104, accommodationId: 2, currency: 8390,
  after: '2027-01-01', before: '2027-01-20', nightsMin: 7, nightsMax: 15,
  priceMin: 0, priceMax: 500_000, hotelClassId: 2569, rAndBId: 2424,
};

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { release, waiting };
}

test('TEZ aborts a stalled shared gate and a late resolution cannot dispatch or retry', async () => {
  const { waiting, release } = gate();
  let attempts = 0;
  let signal: AbortSignal | undefined;
  let fetches = 0;
  const client = createTezSource({
    enabled: true, timeoutMs: 15,
    admitRequest: async (pending) => {
      attempts++;
      signal = pending;
      await waiting;
    },
    fetch: async () => {
      fetches++;
      return Response.json({ success: true, data: [] });
    },
  });
  await assert.rejects(client.search(query), /Source admission timed out/);
  assert.equal(signal?.aborted, true);
  assert.equal(attempts, 1);
  release();
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(fetches, 0);
});

test('TEZ waits for shared admission and caps local dispatches even across a wall-clock jump', async (t) => {
  const wallTime = Date.parse('2026-12-14T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: wallTime });
  const { waiting, release } = gate();
  let calls = 0;
  let admitted = 0;
  const makeSource = () => createTezSource({
    enabled: true,
    admitRequest: async () => {
      await waiting;
      admitted++;
    },
    fetch: async () => {
      calls++;
      assert.ok(calls <= admitted);
      return Response.json({ success: true, data: [] });
    },
  });
  const clients = [makeSource(), makeSource()];
  const done = Promise.allSettled(Array.from({ length: 51 }, (_, index) => clients[index % 2].search(query)));
  await new Promise<void>((complete) => setImmediate(complete));
  assert.equal(calls, 0);
  release();
  const results = await done;
  assert.equal(calls, 50);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 50);
  const failed = results.find(({ status }) => status === 'rejected');
  assert.ok(failed?.status === 'rejected');
  assert.match(String(failed.reason), /TEZ request budget exhausted/);
  t.mock.timers.setTime(wallTime + 60_001);
  await assert.rejects(clients[0].search(query), /TEZ request budget exhausted/);
  assert.equal(calls, 50);
});
