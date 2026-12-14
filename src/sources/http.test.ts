import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceHttp } from './http';

const url = new URL('https://example.invalid/public');
const blockEventLoop = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);

test('an elapsed admission deadline prevents dispatch before a delayed timer can fire', async () => {
  let dispatches = 0;
  let signal: AbortSignal | undefined;
  const client = sourceHttp({ timeoutMs: 8, fetch: async () => {
    dispatches++;
    return Response.json({ ok: true });
  } });
  await assert.rejects(client.get(url, (response) => response.json(), async (pending) => {
    signal = pending;
    await Promise.resolve();
    blockEventLoop();
  }), /Source admission timed out/);
  assert.equal(dispatches, 0);
  assert.equal(signal?.aborted, true);
});

test('elapsed deadlines reject response headers and bodies that settle ahead of a delayed timer', async () => {
  for (const delay of ['headers', 'body']) {
    let cancelled = 0;
    let reads = 0;
    const response = new Response(new ReadableStream({ cancel: () => { cancelled++; } }));
    const client = sourceHttp({ timeoutMs: 8, attempts: 1, fetch: async () => {
      if (delay === 'headers') blockEventLoop();
      return response;
    } });
    await assert.rejects(client.get(url, async () => {
      reads++;
      blockEventLoop();
      return { ok: true };
    }), /Source request timed out/);
    assert.equal(reads, delay === 'body' ? 1 : 0);
    assert.equal(cancelled, 1);
  }
});

test('retryable and terminal error responses release bodies without waiting for stalled cancellation', async () => {
  const signals: AbortSignal[] = [];
  const responses: Response[] = [];
  let cancelled = 0;
  const client = sourceHttp({ timeoutMs: 1000, attempts: 2, sleep: async () => {}, fetch: async (_url, init) => {
    assert.ok(init?.signal);
    assert.equal(cancelled, signals.length);
    assert.equal(init.signal.aborted, false);
    signals.push(init.signal);
    const response = new Response(new ReadableStream({ cancel: () => {
      cancelled++;
      return new Promise(() => {});
    } }), { status: responses.length === 0 ? 503 : 401 });
    responses.push(response);
    return response;
  } });
  await assert.rejects(client.get(url, (response) => response.json()), /^Error: Source HTTP 401$/);
  assert.equal(cancelled, 2);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.ok(responses.every((response) => response.bodyUsed));
});

test('an ignored transport abort still discards any response that arrives late', async () => {
  let resolveResponse!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolveResponse = resolve; });
  let cancelled = false;
  const client = sourceHttp({ timeoutMs: 8, attempts: 1, fetch: async () => pending });
  await assert.rejects(client.get(url, (response) => response.json()), /Source request timed out/);
  resolveResponse(new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), { status: 503 }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
});
