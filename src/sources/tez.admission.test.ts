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
