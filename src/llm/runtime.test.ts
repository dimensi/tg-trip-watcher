import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import Database from 'better-sqlite3';
import { runStructuredLlm } from '../domain/llm';
import { createOpenRouterStructuredLlm, recoverOpenRouterLedgerAfterDrain } from './index';
import type { OpenRouterStructuredLlmOptions, OpenRouterTransport } from './index';

const A = { caller: 'A', useCase: 'parse-offer' } as const;
const F = { caller: 'F', useCase: 'interpret-search-profile' } as const;
const schema = z.strictObject({ count: z.number().int().positive() });
const inputMax = 2048;
const outputMax = 64;
const ceiling = 0.002176;
const goodReply = {
  status: 200,
  body: {
    choices: [{ finish_reason: 'stop', message: { content: '{"count":1}' } }],
    usage: { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108, cost: 0.0001 },
  },
};

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'structured-llm-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let time = Date.parse('2026-12-14T12:00:00Z');
  let elapsed = 0;
  const options = {
    dbPath: join(directory, 'budget.sqlite'),
    model: 'sample/model',
    apiKey: 'fake-key',
    limits: {
      maxInputTokens: 4096, maxOutputTokens: 256, maxRequestUsd: 0.02,
      maxDailyUsd: 0.05, maxMonthlyUsd: 0.1, inputUsdPerMillion: 1, outputUsdPerMillion: 2,
    },
  };
  const transport: OpenRouterTransport = async () => goodReply;
  const route = {
    model: options.model, provider: 'sample/region', version: 'test-v1',
    billing: 'openrouter-credits' as const,
    contextWindowTokens: 4096, maxTotalOutputTokens: 256,
    inputUsdPerMillion: 1, outputUsdPerMillion: 2,
    verified: () => true, verifyEndpointSelection: () => true, supportsSchema: () => true, approvePublicInput: () => true, approvePublicSchema: () => true,
    boundInputTokens: (body: string) => Buffer.byteLength(body) + 256,
  };
  const clients: ReturnType<typeof createOpenRouterStructuredLlm>[] = [];
  t.after(() => clients.forEach(client => client.close()));
  return {
    options,
    setTime: (value: string) => { time = Date.parse(value); },
    setElapsed: (value: number) => { elapsed = value; },
    route,
    create(overrides: Partial<OpenRouterStructuredLlmOptions> = {}) {
      const client = createOpenRouterStructuredLlm({ ...options, transport, route, now: () => time,
        monotonicNow: () => elapsed, ...overrides });
      clients.push(client);
      return {
        ...client,
        request(input: string, purpose: typeof A | typeof F = A, signal = new AbortController().signal, boundSchema: z.ZodType = schema) {
          return { input, purpose, signal, budget: client.issueReservation(purpose, inputMax, outputMax, input, boundSchema) };
        },
      };
    },
  };
}

test('rejects unknown, mismatched, expired, replayed and oversized reservations without egress', async t => {
  const fixture = setup(t);
  let calls = 0;
  const client = fixture.create({ transport: async () => { calls++; return goodReply; } });
  const req = client.request('synthetic offer');
  const expired = client.request('old offer');
  assert.equal((await client.llm.generate({ ...req, purpose: F }, schema)).status, 'terminal-failure');
  assert.equal((await client.llm.generate({ ...req, budget: { ...req.budget, reservationId: 'unknown' } }, schema)).status, 'budget-rejected');
  assert.equal((await client.llm.generate({ ...req, budget: { ...req.budget, maxInputTokens: inputMax + 1 } }, schema)).status, 'budget-rejected');
  assert.equal((await client.llm.generate({ ...req, input: 'я'.repeat(1100) }, schema)).status, 'budget-rejected');
  assert.equal((await client.llm.generate({ ...req, input: 'a'.repeat(1900) }, schema)).status, 'budget-rejected');
  assert.equal((await client.llm.generate(req, z.string())).status, 'budget-rejected');
  assert.equal(calls, 0);
  assert.deepEqual(await runStructuredLlm(client.llm, req, schema), { status: 'success', value: { count: 1 } });
  assert.equal((await client.llm.generate(req, schema)).status, 'budget-rejected');
  fixture.setTime('2026-12-14T12:01:00Z');
  assert.equal((await client.llm.generate(expired, schema)).status, 'budget-rejected');
  assert.equal(calls, 1);
});

test('atomically holds worst-case retry budget across clients and reconciles confirmed attempts', async t => {
  const fixture = setup(t);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const shared = {
    maxAttempts: 2,
    limits: { ...fixture.options.limits, maxDailyUsd: 0.0045 },
    transport: async () => {
      calls++;
      if (calls !== 1) return goodReply;
      await waiting;
      return { status: 503, body: { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 } } };
    },
  };
  const first = fixture.create(shared);
  const second = fixture.create(shared);
  const req = first.request('shared offer');
  const running = first.llm.generate(req, schema);
  assert.equal((await second.llm.generate(second.request(req.input), schema)).status, 'budget-rejected');
  const different = second.request('different offer');
  assert.equal((await second.llm.generate(different, schema)).status, 'budget-rejected');
  assert.equal(calls, 1);
  release();
  assert.equal((await running).status, 'output');
  assert.equal(first.getReservationCostUsd(req.budget.reservationId), 0.0001);
  assert.equal(second.getReservationCostUsd(req.budget.reservationId), undefined);
  assert.equal((await second.llm.generate(different, schema)).status, 'output');
  assert.equal(calls, 3);
});

test('attempt caps reset across UTC periods and blocked calls never reach transport', async t => {
  const fixture = setup(t);
  const client = fixture.create({ maxDailyAttempts: 1, maxMonthlyAttempts: 2 });
  const run = () => client.llm.generate(client.request('offer'), schema);
  assert.equal((await run()).status, 'output');
  assert.equal((await run()).status, 'budget-rejected');
  fixture.setTime('2026-12-15T00:00:00Z');
  assert.equal((await run()).status, 'output');
  fixture.setTime('2026-12-16T00:00:00Z');
  assert.equal((await run()).status, 'budget-rejected');
  fixture.setTime('2027-01-01T00:00:00Z');
  assert.equal((await run()).status, 'output');
  fixture.setTime('2026-12-31T23:59:59Z');
  assert.throws(run, /clock moved backward/);
});

test('monthly dollars cap new admissions and a retry cannot spill into the next UTC day', async t => {
  const fixture = setup(t);
  fixture.setTime('2026-12-14T23:59:59Z');
  let calls = 0;
  const client = fixture.create({
    maxAttempts: 2,
    limits: { ...fixture.options.limits, maxMonthlyUsd: 0.0044 },
    transport: async () => {
      if (++calls > 1) return goodReply;
      fixture.setTime('2026-12-15T00:00:00Z');
      return { status: 503, body: { usage: goodReply.body.usage } };
    },
  });
  const req = client.request('near midnight');
  assert.equal((await client.llm.generate(req, schema)).status, 'terminal-failure');
  assert.equal(client.getReservationCostUsd(req.budget.reservationId), 0.0001);
  assert.equal((await client.llm.generate(client.request('next day'), schema)).status, 'budget-rejected');
  assert.equal(calls, 1);
  fixture.setTime('2027-01-01T00:00:00Z');
  assert.equal((await client.llm.generate(client.request('next month'), schema)).status, 'output');
  assert.equal(calls, 2);
});

test('missing or inconsistent usage preserves the attempt ceiling and never triggers a retry', async t => {
  const fixture = setup(t);
  let calls = 0;
  const client = fixture.create({
    maxAttempts: 2,
    transport: async () => ({ status: 503, body: ++calls === 1 ? {}
      : { usage: { ...goodReply.body.usage, total_tokens: 1 } } }),
  });
  for (const input of ['missing', 'inconsistent']) {
    const req = client.request(input);
    assert.equal((await client.llm.generate(req, schema)).status, 'terminal-failure');
    assert.equal(client.getReservationCostUsd(req.budget.reservationId), undefined);
    assert.equal(client.getReservationDebitUsd(req.budget.reservationId), ceiling);
    assert.equal((await client.llm.generate(client.request(input), schema)).status,
      'budget-rejected');
  }
  assert.equal(calls, 2);
});

test('provider overage is accounted and halts further paid admission after restart', async t => {
  const fixture = setup(t);
  const client = fixture.create({
    transport: async () => ({ ...goodReply, body: { ...goodReply.body, usage: { ...goodReply.body.usage, cost: 0.003 } } }),
  });
  const req = client.request('overage');
  assert.equal((await client.llm.generate(req, schema)).status, 'terminal-failure');
  assert.equal(client.getReservationCostUsd(req.budget.reservationId), undefined);
  assert.equal(client.getReservationDebitUsd(req.budget.reservationId), 0.003);
  client.close();
  const restarted = fixture.create();
  assert.equal((await restarted.llm.generate(restarted.request('new offer'), schema)).status, 'budget-rejected');
});

test('final tokenizer cannot dispatch after UTC rollover or either ticket deadline', async t => {
  const scenarios = [
    { name: 'UTC rollover', start: '2026-12-31T23:59:59.990Z', wall: '2027-01-01T00:00:00Z', elapsed: 0 },
    { name: 'wall deadline', start: '2026-12-14T12:00:00.000Z', wall: '2026-12-14T12:00:00.051Z', elapsed: 0 },
    { name: 'monotonic deadline', start: '2026-12-14T12:00:00.000Z', wall: '2026-12-14T12:00:00.000Z', elapsed: 51 },
  ];
  for (const scenario of scenarios) {
    const fixture = setup(t);
    fixture.setTime(scenario.start);
    let approvals = 0;
    let calls = 0;
    const client = fixture.create({
      reservationTtlMs: 50, maxDailyAttempts: 1, maxMonthlyAttempts: 1,
      route: { ...fixture.route, boundInputTokens: body => {
        if (++approvals === 3) {
          fixture.setTime(scenario.wall);
          fixture.setElapsed(scenario.elapsed);
        }
        return fixture.route.boundInputTokens(body);
      } },
      transport: async () => { calls++; return goodReply; },
    });
    const req = client.request('same offer');
    assert.equal((await client.llm.generate(req, schema)).status, 'budget-rejected', scenario.name);
    assert.equal(calls, 0, scenario.name);
    assert.equal(client.getReservationDebitUsd(req.budget.reservationId), 0);
    const day = scenario.start.slice(0, 10);
    assert.deepEqual(periodTotals(fixture.options.dbPath, day, day.slice(0, 7)), [
      { cost: 0, attempts: 0 }, { cost: 0, attempts: 0 },
    ]);
    assert.equal((await client.llm.generate(client.request(req.input), schema)).status, 'output');
    assert.equal(calls, 1);
  }
});

test('final policy abort releases only the unused reserve, without leaving a duplicate fence', async t => {
  for (const priorAttempts of [0, 1]) {
    const fixture = setup(t);
    const abort = new AbortController();
    let approvals = 0;
    let calls = 0;
    const client = fixture.create({
      maxAttempts: 2,
      route: { ...fixture.route, boundInputTokens: body => {
        if (++approvals === 3 + priorAttempts) abort.abort();
        return fixture.route.boundInputTokens(body);
      } },
      transport: async () => {
        calls++;
        return calls <= priorAttempts ? { ...goodReply, status: 503 } : goodReply;
      },
    });
    const req = client.request('same offer', A, abort.signal);
    assert.equal((await client.llm.generate(req, schema)).status, priorAttempts ? 'terminal-failure' : 'budget-rejected');
    assert.equal(calls, priorAttempts);
    assert.equal(client.getReservationCostUsd(req.budget.reservationId), priorAttempts * 0.0001);
    assert.deepEqual(periodTotals(fixture.options.dbPath, '2026-12-14', '2026-12'), [
      { cost: priorAttempts * 100000, attempts: priorAttempts }, { cost: priorAttempts * 100000, attempts: priorAttempts },
    ]);
    assert.equal((await client.llm.generate(client.request(req.input), schema)).status, 'output');
    assert.equal(calls, priorAttempts + 1);
  }
});

test('caller abort and a transport that ignores its timeout retain the conservative debit', async t => {
  const fixture = setup(t);
  const transport: OpenRouterTransport = async () => new Promise(() => undefined);
  const client = fixture.create({ maxAttempts: 2, timeoutMs: 20, transport });
  const abort = new AbortController();
  const req = client.request('cancelled', A, abort.signal);
  const running = runStructuredLlm(client.llm, req, schema);
  abort.abort();
  assert.equal((await running).status, 'aborted');
  assert.equal(client.getReservationCostUsd(req.budget.reservationId), undefined);
  assert.equal(client.getReservationDebitUsd(req.budget.reservationId), ceiling);
  const timeout = client.request('timeout');
  // The transport has no referenced handles. Keep the test alive through AbortSignal's unref'ed timer.
  const keepAlive = setTimeout(() => undefined, 200);
  try {
    assert.equal((await client.llm.generate(timeout, schema)).status, 'terminal-failure');
    assert.equal(client.getReservationCostUsd(timeout.budget.reservationId), undefined);
    assert.equal(client.getReservationDebitUsd(timeout.budget.reservationId), ceiling);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('a process exit preserves the UTC debit and requires a drain to recover the orphan fence', async t => {
  const fixture = setup(t);
  const options = { ...fixture.options, maxAttempts: 2, limits: { ...fixture.options.limits, maxDailyUsd: 0.0046 } };
  const child = spawnSync(process.execPath, ['-r', 'tsx/cjs', '-e', `
    const { createOpenRouterStructuredLlm } = require('./src/llm');
    const { z } = require('zod');
    const client = createOpenRouterStructuredLlm({
      ...JSON.parse(process.argv[1]), now: () => Date.parse('2026-12-14T12:00:00Z'),
      route: {
        model: 'sample/model', provider: 'sample/region', version: 'test-v1', billing: 'openrouter-credits',
        contextWindowTokens: 4096, maxTotalOutputTokens: 256, inputUsdPerMillion: 1, outputUsdPerMillion: 2,
        verified: () => true, verifyEndpointSelection: () => true, supportsSchema: () => true, approvePublicInput: () => true, approvePublicSchema: () => true,
        boundInputTokens: body => Buffer.byteLength(body) + 256,
      },
      transport: async () => process.exit(73),
    });
    const purpose = { caller: 'A', useCase: 'parse-offer' };
    const schema = z.strictObject({ count: z.number().int().positive() });
    const budget = client.issueReservation(purpose, 2048, 64, 'crashed', schema);
    client.llm.generate({ purpose, budget, input: 'crashed', signal: new AbortController().signal }, schema);
  `, JSON.stringify(options)], { timeout: 5000, encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  const restarted = fixture.create(options);
  assert.equal((await restarted.llm.generate(restarted.request('crashed'), schema)).status, 'budget-rejected');
  assert.equal((await restarted.llm.generate(restarted.request('new'), schema)).status, 'budget-rejected');
  fixture.setTime('2027-01-17T12:00:00Z');
  assert.equal((await restarted.llm.generate(restarted.request('crashed'), schema)).status, 'budget-rejected');
  assert.equal((await restarted.llm.generate(restarted.request('unrelated'), schema)).status, 'output');

  const staleRequest = restarted.request('stale reservation');
  const recovery = recoverOpenRouterLedgerAfterDrain({
    dbPath: options.dbPath, allWritersStopped: true, now: () => Date.parse('2027-01-17T12:00:00Z'),
  });
  assert.equal(recovery.recovered, 1);
  assert.equal((await restarted.llm.generate(staleRequest, schema)).status, 'budget-rejected');
  assert.throws(() => restarted.request('stale handle'), /writer generation changed/);
  restarted.close();

  const peer = fixture.create(options);
  assert.equal((await peer.llm.generate(peer.request('crashed'), schema)).status, 'budget-rejected');
  assert.equal((await peer.llm.generate(peer.request('other operation'), schema)).status, 'output');
  fixture.setTime('2027-01-17T12:15:01Z');
  assert.equal((await peer.llm.generate(peer.request('crashed'), schema)).status, 'output');
  assert.deepEqual(periodTotals(options.dbPath, '2026-12-14', '2026-12'), [
    { cost: 4352000, attempts: 2 }, { cost: 4352000, attempts: 2 },
  ]);
});

test('opts A into bounded validated TTL caching and keeps F local', async t => {
  const fixture = setup(t);
  let calls = 0;
  const metrics: unknown[] = [];
  const client = fixture.create({
    onMetric: metric => metrics.push(metric),
    cache: { version: 'v1', ttlMs: 1000, maxEntries: 1, allow: () => true },
    transport: async ({ url, body, apiKey, signal }) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(apiKey, 'fake-key');
      assert.equal(signal.aborted, false);
      const request = JSON.parse(body);
      assert.deepEqual(request.provider, {
        only: ['sample/region'],
        require_parameters: true, allow_fallbacks: false, data_collection: 'deny', zdr: true,
        max_price: { prompt: 1, completion: 2, request: 0, image: 0 },
      });
      assert.equal(request.max_completion_tokens, outputMax);
      calls++;
      return goodReply;
    },
  });
  const run = (input: string, purpose: typeof A | typeof F = A, outputSchema = schema) =>
    client.llm.generate(client.request(input, purpose, undefined, outputSchema), outputSchema);
  assert.equal((await run('public')).status, 'output');
  assert.equal((await run('public')).status, 'output');
  assert.equal(calls, 1);
  assert.equal((await run('public', A, schema.refine(() => false))).status, 'output');
  assert.equal((await run('public', A, schema.refine(() => false))).status, 'output');
  assert.equal((await run('private-profile', F)).status, 'terminal-failure');
  assert.equal((await run('private-profile', F)).status, 'terminal-failure');
  assert.equal(calls, 3);
  fixture.setTime('2026-12-14T12:00:01Z');
  fixture.setElapsed(1000);
  assert.equal((await run('public')).status, 'output');
  assert.equal(calls, 4);
  assert.doesNotMatch(JSON.stringify(metrics), /private-profile|fake-key|public/);
});

test('private F calls never reach transport or persist private content', async t => {
  const fixture = setup(t);
  let calls = 0;
  const first = fixture.create({
    transport: async () => {
      calls++;
      return goodReply;
    },
  });
  const request = first.request('synthetic private DOB 1980-06-15', F);
  assert.equal((await first.llm.generate(request, schema)).status, 'terminal-failure');
  assert.equal(calls, 0);
  first.close();
  const bytes = readFileSync(fixture.options.dbPath);
  for (const content of [request.input, '1980-06-15', 'fake-key', '{"count":1}']) {
    assert.equal(bytes.includes(content), false);
  }
});

test('requires a verified route, native token bounds, public approval and strict schema before egress', async t => {
  const fixture = setup(t);
  let calls = 0;
  const transport: OpenRouterTransport = async () => { calls++; return goodReply; };
  for (const route of [undefined, { ...fixture.route, verified: () => false },
    { ...fixture.route, boundInputTokens: () => undefined },
    { ...fixture.route, boundInputTokens: () => inputMax + 1 },
    { ...fixture.route, contextWindowTokens: 100 },
    { ...fixture.route, maxTotalOutputTokens: outputMax - 1 },
    { ...fixture.route, approvePublicInput: () => false },
    { ...fixture.route, supportsSchema: () => false }]) {
    const client = fixture.create({ transport, route });
    assert.notEqual((await client.llm.generate(client.request('synthetic'), schema)).status, 'output');
  }
  const client = fixture.create({ transport });
  const optional = z.strictObject({
    count: z.number().optional(),
  });
  assert.equal((await client.llm.generate(client.request('synthetic', A, undefined, optional), optional)).status, 'budget-rejected');
  assert.throws(() => fixture.create({ model: 'openrouter/pareto-code', route: undefined }));
  assert.throws(() => fixture.create({ route: { ...fixture.route, inputUsdPerMillion: 2 } }));
  assert.equal(calls, 0);
});

test('runtime ownership and optional input binding prevent substitution, with a single shared budget policy', async t => {
  const fixture = setup(t);
  let calls = 0;
  const transport: OpenRouterTransport = async () => { calls++; return goodReply; };
  const first = fixture.create({ transport });
  const peer = fixture.create({ transport });
  const otherKey = fixture.create({ transport, apiKey: 'another-fake-key' });
  const budget = first.issueReservation(A, inputMax, outputMax, 'original', schema);
  const request = { purpose: A, budget, input: 'original', signal: new AbortController().signal };
  assert.equal((await peer.llm.generate(request, schema)).status, 'budget-rejected');
  assert.equal((await otherKey.llm.generate(request, schema)).status, 'budget-rejected');
  assert.equal((await first.llm.generate({ ...request, input: 'substituted' }, schema)).status, 'budget-rejected');
  assert.throws(() => fixture.create({ limits: { ...fixture.options.limits, maxDailyUsd: 0 } }), /policy mismatch/);
  assert.equal(calls, 0);
  assert.equal((await first.llm.generate(request, schema)).status, 'output');
});

test('canonical per-operation fences expire without releasing ambiguous period debits', async t => {
  const fixture = setup(t);
  const otherSchema = z.strictObject({ count: z.number().int().positive(), tag: z.string() });
  const reordered = z.strictObject({ tag: z.string(), count: z.number().int().positive() });
  const limits = { ...fixture.options.limits, maxDailyUsd: ceiling * 2 + 0.000001 };
  let calls = 0;
  const shared = { limits, transport: async () => { calls++; return { status: 404, body: {} }; } };
  const first = fixture.create(shared);
  const peer = fixture.create(shared);
  assert.equal((await first.llm.generate(first.request('same offer', A, undefined, otherSchema), otherSchema)).status, 'terminal-failure');
  assert.equal((await peer.llm.generate(peer.request('same offer', A, undefined, reordered), reordered)).status, 'budget-rejected');
  assert.equal(calls, 1);
  fixture.setTime('2026-12-14T12:15:00Z');
  assert.equal((await peer.llm.generate(peer.request('same offer', A, undefined, reordered), reordered)).status, 'terminal-failure');
  assert.equal(calls, 2);
  assert.equal((await peer.llm.generate(peer.request('different offer', A, undefined, reordered), reordered)).status, 'budget-rejected');
});

test('validates cache policy and schema on replay and never revives an observed expired entry', async t => {
  const fixture = setup(t);
  let calls = 0;
  let schemaAllows = true;
  let policyAllows = true;
  const conditional = schema.refine(() => schemaAllows);
  const client = fixture.create({
    transport: async () => { calls++; return goodReply; },
    cache: { version: 'v1', ttlMs: 10, allow: () => policyAllows },
  });
  const run = () => runStructuredLlm(client.llm, client.request('test', A, undefined, conditional), conditional);
  assert.equal((await run()).status, 'success');
  assert.equal((await run()).status, 'success');
  assert.equal(calls, 1);
  policyAllows = false;
  assert.equal((await run()).status, 'success');
  schemaAllows = false;
  policyAllows = true;
  assert.equal((await run()).status, 'invalid-output');
  assert.equal(calls, 3);
  schemaAllows = true;
  policyAllows = false;
  fixture.setElapsed(11);
  assert.equal((await run()).status, 'success');
  fixture.setElapsed(0);
  policyAllows = true;
  assert.equal((await run()).status, 'success');
  assert.equal(calls, 5);
});

test('distinguishes measured zero, missing usage, invalid schema and malformed JSON', async t => {
  const fixture = setup(t);
  const client = fixture.create({
    transport: async ({ body }) => {
      const { messages } = JSON.parse(body);
      const input = messages[1].content;
      return {
        status: 200,
        body: {
          choices: [{ finish_reason: 'stop', message: { content: input === 'malformed' ? '{' : '{"count":0}' } }],
          usage: input === 'unknown' ? undefined : { ...goodReply.body.usage, cost: 0 },
        },
      };
    },
  });
  for (const [input, status, cost] of [
    ['invalid', 'invalid-output', 0], ['malformed', 'terminal-failure', 0], ['unknown', 'invalid-output', undefined],
  ] as const) {
    const req = client.request(input);
    assert.equal((await runStructuredLlm(client.llm, req, schema)).status, status);
    assert.equal(client.getReservationCostUsd(req.budget.reservationId), cost);
    assert.equal(client.getReservationDebitUsd(req.budget.reservationId), cost ?? ceiling);
  }
});

test('halts on unexpected cache-write usage and stops retries at the ticket deadline', async t => {
  const fixture = setup(t);
  let calls = 0;
  const client = fixture.create({ maxAttempts: 2, reservationTtlMs: 50, transport: async () => {
    calls++;
    if (calls === 1) {
      fixture.setTime('2026-12-14T12:00:00.050Z');
      return { status: 503, body: { usage: goodReply.body.usage } };
    }
    return { ...goodReply, body: { ...goodReply.body,
      usage: { ...goodReply.body.usage, prompt_tokens_details: { cache_write_tokens: 1 } } } };
  } });
  const expired = client.request('deadline');
  assert.equal((await client.llm.generate(expired, schema)).status, 'terminal-failure');
  assert.equal(client.getReservationCostUsd(expired.budget.reservationId), 0.0001);
  const overage = client.request('unexpected cache price');
  assert.equal((await client.llm.generate(overage, schema)).status, 'terminal-failure');
  assert.equal(client.getReservationCostUsd(overage.budget.reservationId), undefined);
  assert.equal(client.getReservationDebitUsd(overage.budget.reservationId), ceiling);
  assert.equal((await client.llm.generate(client.request('after halt'), schema)).status, 'budget-rejected');
  assert.equal(calls, 2);
});

test('BYOK, upstream aggregates and contradictory billing retain the debit and halt the shared ledger', async t => {
  const cases = [
    { is_byok: true, cost: 0, cost_details: { upstream_inference_cost: 0.0015 } },
    { is_byok: false, cost: 0, cost_details: { upstream_inference_cost: 0.0015 } },
    { is_byok: false, cost: -1 },
    { cost: 0, cost_details: { upstream_inference_prompt_cost: 0.0015 } },
  ];
  for (const markers of cases) {
    const fixture = setup(t);
    let calls = 0;
    const client = fixture.create({ transport: async () => {
      calls++;
      return { ...goodReply, body: { ...goodReply.body, usage: { ...goodReply.body.usage, ...markers } } };
    } });
    const req = client.request('billing marker');
    assert.equal((await client.llm.generate(req, schema)).status, 'terminal-failure');
    assert.equal(client.getReservationCostUsd(req.budget.reservationId), undefined);
    assert.equal(client.getReservationDebitUsd(req.budget.reservationId), ceiling);
    const peer = fixture.create();
    assert.equal((await peer.llm.generate(peer.request('independent offer'), schema)).status, 'budget-rejected');
    assert.equal(calls, 1);
  }
});

test('contradictory credit billing books the combined upper amount in both UTC periods', async t => {
  const fixture = setup(t);
  const client = fixture.create({ transport: async () => ({
    ...goodReply,
    body: { ...goodReply.body, usage: { ...goodReply.body.usage, is_byok: false,
      cost_details: { upstream_inference_cost: 0.003 } } },
  }) });
  const req = client.request('contradictory credit bill');
  assert.equal((await client.llm.generate(req, schema)).status, 'terminal-failure');
  assert.equal(client.getReservationCostUsd(req.budget.reservationId), undefined);
  assert.equal(client.getReservationDebitUsd(req.budget.reservationId), 0.0031);
  assert.deepEqual(periodTotals(fixture.options.dbPath, '2026-12-14', '2026-12'), [
    { cost: 3100000, attempts: 1 }, { cost: 3100000, attempts: 1 },
  ]);
  const peer = fixture.create();
  assert.equal((await peer.llm.generate(peer.request('after halt'), schema)).status, 'budget-rejected');
});

test('unsupported JSON schema fails preflight and generation without throwing at issuance', async t => {
  const fixture = setup(t);
  const unsupported = z.strictObject({ date: z.date() });
  let calls = 0;
  const client = fixture.create({ transport: async () => { calls++; return goodReply; } });
  assert.equal(client.preflight(A, 'date', inputMax, outputMax, unsupported), false);
  assert.equal((await client.llm.generate(client.request('date', A, undefined, unsupported), unsupported)).status, 'budget-rejected');
  assert.equal(calls, 0);
});

test('credit itemization is counted once and a late contradictory bill keeps the ledger halted', async t => {
  const fixture = setup(t);
  let finish!: (reply: Awaited<ReturnType<OpenRouterTransport>>) => void;
  const delayed = new Promise<Awaited<ReturnType<OpenRouterTransport>>>(resolve => { finish = resolve; });
  const client = fixture.create({ transport: async ({ body }) => {
    if (body.includes('delayed offer')) return delayed;
    return { ...goodReply, body: { ...goodReply.body, usage: { ...goodReply.body.usage, is_byok: false,
      cost_details: { upstream_inference_prompt_cost: 0.00009, upstream_inference_completions_cost: 0.00001 } } } };
  } });
  const ordinary = client.request('credit offer');
  assert.equal((await client.llm.generate(ordinary, schema)).status, 'output');
  assert.equal(client.getReservationCostUsd(ordinary.budget.reservationId), 0.0001);
  const abort = new AbortController();
  const req = client.request('delayed offer', A, abort.signal);
  const pending = client.llm.generate(req, schema);
  abort.abort();
  assert.equal((await pending).status, 'terminal-failure');
  client.close();
  finish({ ...goodReply, body: { ...goodReply.body, usage: { ...goodReply.body.usage, is_byok: false,
    cost_details: { upstream_inference_cost: 0.003 } } } });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(periodTotals(fixture.options.dbPath, '2026-12-14', '2026-12'), [
    { cost: 3200000, attempts: 2 }, { cost: 3200000, attempts: 2 },
  ]);
  const peer = fixture.create();
  assert.equal((await peer.llm.generate(peer.request('new offer'), schema)).status, 'budget-rejected');
});

function openFixtureLedger(path: string) {
  return Number(process.versions.node.split('.')[0]) >= 24
    ? new (process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(path)
    : new Database(path);
}

function periodTotals(path: string, day: string, month: string) {
  const db = openFixtureLedger(path);
  try {
    const total = db.prepare('SELECT cost, attempts FROM llm_period WHERE period = ?');
    return [day, month].map(period => ({ ...(total.get(period) as { cost: number; attempts: number }) }));
  } finally {
    db.close();
  }
}

test('quarantines V1 identities across schema reordering and retains cumulative UTC spend through upgrade', async t => {
  const fixture = setup(t);
  const original = z.strictObject({ count: z.number(), label: z.string() });
  const reordered = z.strictObject({ label: z.string(), count: z.number() });
  const key = Buffer.alloc(32, 1);
  const digest = createHmac('sha256', key).update(JSON.stringify([
    'openrouter-structured-v1', 'A', 'parse-offer', fixture.options.model,
    ['legacy offer', z.toJSONSchema(original, { io: 'input' })],
  ])).digest('hex');
  const db = openFixtureLedger(fixture.options.dbPath);
  db.exec(`
    CREATE TABLE llm_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE llm_period (period TEXT PRIMARY KEY, cost INTEGER NOT NULL, attempts INTEGER NOT NULL);
    CREATE TABLE llm_reservation (
      id TEXT PRIMARY KEY, purpose TEXT NOT NULL, policy TEXT NOT NULL, input INTEGER NOT NULL,
      output INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'issued', digest TEXT UNIQUE, cost INTEGER
    );
    INSERT INTO llm_period VALUES ('2026-12-14', 2176000, 1), ('2026-12', 2176000, 1);
  `);
  db.prepare("INSERT INTO llm_state VALUES ('digest', ?)").run(key.toString('hex'));
  db.prepare("INSERT INTO llm_reservation VALUES ('old', 'A', 'old-policy', 2048, 64, ?, 'ambiguous', ?, 2176000)")
    .run(Date.parse('2026-12-14T12:00:00Z') + 32 * 24 * 60 * 60_000, digest);
  db.close();
  let calls = 0;
  const transport = async () => { calls++; return goodReply; };
  const client = fixture.create({ transport });
  assert.equal((await client.llm.generate(client.request('legacy offer', A, undefined, reordered), reordered)).status, 'budget-rejected');
  assert.equal((await client.llm.generate(client.request('unrelated offer'), schema)).status, 'budget-rejected');
  fixture.setTime('2026-12-14T12:16:00Z');
  assert.equal((await client.llm.generate(client.request('unrelated offer'), schema)).status, 'budget-rejected');
  client.close();

  const recovery = recoverOpenRouterLedgerAfterDrain({
    dbPath: fixture.options.dbPath, allWritersStopped: true, now: () => Date.parse('2026-12-14T12:16:00Z'),
  });
  assert.equal(recovery.recovered, 0);
  const peer = fixture.create({ transport });
  assert.equal((await peer.llm.generate(peer.request('legacy offer', A, undefined, reordered), reordered)).status, 'budget-rejected');
  assert.equal(calls, 0);
  fixture.setTime('2026-12-14T12:31:01Z');
  assert.equal((await peer.llm.generate(peer.request('unrelated offer'), schema)).status, 'output');
  assert.equal(calls, 1);
  assert.deepEqual(periodTotals(fixture.options.dbPath, '2026-12-14', '2026-12'), [
    { cost: 2276000, attempts: 2 }, { cost: 2276000, attempts: 2 },
  ]);
});

test('a forward wall step cannot evict a live or detached transport fence', async t => {
  const fixture = setup(t);
  const abort = new AbortController();
  let done!: (value: typeof goodReply) => void;
  const response = new Promise<typeof goodReply>(resolve => { done = resolve; });
  let calls = 0;
  const first = fixture.create({ transport: () => { calls++; return response; } });
  const peer = fixture.create({ transport: async () => { calls++; return goodReply; } });
  const req = first.request('pending operation', A, abort.signal);
  const pending = first.llm.generate(req, schema);
  fixture.setTime('2026-12-14T12:16:00Z');
  assert.equal((await peer.llm.generate(peer.request(req.input), schema)).status, 'budget-rejected');
  abort.abort();
  assert.equal((await pending).status, 'terminal-failure');
  fixture.setTime('2026-12-14T12:32:00Z');
  assert.equal((await peer.llm.generate(peer.request(req.input), schema)).status, 'budget-rejected');
  assert.equal(calls, 1);
  done(goodReply);
  await new Promise<void>(resolve => setImmediate(resolve));
  fixture.setTime('2026-12-14T12:48:00Z');
  assert.equal((await peer.llm.generate(peer.request(req.input), schema)).status, 'output');
  assert.equal(first.getReservationDebitUsd(req.budget.reservationId), ceiling);
  assert.equal(calls, 2);
});

test('requires both bindings and explicit public approval for the exact outgoing schema', async t => {
  const fixture = setup(t);
  const privateSchema = schema.describe('fictional private schema description');
  let allowSchema = true;
  let calls = 0;
  const client = fixture.create({
    route: { ...fixture.route, approvePublicSchema: candidate => allowSchema && candidate.description === undefined },
    transport: async () => { calls++; return goodReply; },
  });
  const req = client.request('public');
  const run = (budget: typeof req.budget, outputSchema: z.ZodType = schema) =>
    client.llm.generate({ ...req, budget }, outputSchema);
  assert.equal((await run(client.issueReservation(A, inputMax, outputMax))).status, 'budget-rejected');
  assert.equal((await run(client.issueReservation(A, inputMax, outputMax, req.input))).status, 'budget-rejected');
  assert.equal((await run(req.budget, z.strictObject({ count: z.number().int().positive() }))).status, 'budget-rejected');
  assert.equal((await run(client.issueReservation(A, inputMax, outputMax, req.input, privateSchema), privateSchema)).status, 'budget-rejected');
  allowSchema = false;
  assert.equal((await run(req.budget)).status, 'budget-rejected');
  assert.equal(calls, 0);
  allowSchema = true;
  assert.equal((await run(req.budget)).status, 'output');
  assert.equal(calls, 1);
});

test('public preflight uses the transport body and native bound without issuing or spending', async t => {
  const fixture = setup(t);
  const bodies: string[] = [];
  const client = fixture.create({
    route: { ...fixture.route,
      verifyEndpointSelection: (selector, model) => selector === 'sample/region' && model === 'sample/model',
      boundInputTokens: body => { bodies.push(body); return body.includes('no native bound') ? undefined : inputMax; } },
    transport: async ({ body }) => {
      assert.equal(body, bodies[0]);
      return goodReply;
    },
  });
  assert.equal(client.preflight(A, 'offer', inputMax, outputMax, schema), true);
  assert.equal(client.preflight(A, 'no native bound', inputMax, outputMax, schema), false);
  assert.equal(client.preflight(A, 'offer', inputMax - 1, outputMax, schema), false);
  assert.equal(client.preflight(F, 'private', inputMax, outputMax, schema), false);
  assert.equal((await client.llm.generate(client.request('offer'), schema)).status, 'output');
  const broad = fixture.create({
    route: { ...fixture.route, provider: 'sample', verifyEndpointSelection: () => false },
  });
  assert.equal(broad.preflight(A, 'offer', inputMax, outputMax, schema), false);
  assert.equal((await broad.llm.generate(broad.request('offer'), schema)).status, 'budget-rejected');
});

test('non-boolean policy results and rejected thenables fail closed before transport and on retry', async t => {
  const fixture = setup(t);
  const rejecting = (() => Promise.reject(new Error('synthetic rejection'))) as unknown as () => boolean;
  const promising = (() => Promise.resolve(true)) as unknown as () => boolean;
  let calls = 0;
  const transport: OpenRouterTransport = async () => { calls++; return goodReply; };
  for (const route of [
    { ...fixture.route, approvePublicInput: rejecting },
    { ...fixture.route, approvePublicSchema: promising },
    { ...fixture.route, verifyEndpointSelection: rejecting },
    { ...fixture.route, verified: promising },
    { ...fixture.route, supportsSchema: rejecting },
    { ...fixture.route, boundInputTokens: rejecting as unknown as () => number },
  ]) {
    const client = fixture.create({ route, transport });
    assert.equal(client.preflight(A, 'offer', inputMax, outputMax, schema), false);
    assert.equal((await client.llm.generate(client.request('offer'), schema)).status, 'budget-rejected');
  }
  let policy = () => true;
  const retry = fixture.create({
    maxAttempts: 2,
    route: { ...fixture.route, approvePublicInput: () => policy() },
    transport: async () => {
      calls++;
      policy = rejecting;
      return { status: 503, body: { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 } } };
    },
  });
  assert.equal((await retry.llm.generate(retry.request('offer'), schema)).status, 'terminal-failure');
  assert.equal(calls, 1);
});

test('async cache approval cannot insert or replay a cache entry', async t => {
  const fixture = setup(t);
  const rejecting = (() => Promise.reject(new Error('synthetic cache rejection'))) as unknown as () => boolean;
  let allow = () => true;
  let calls = 0;
  const client = fixture.create({
    cache: { ttlMs: 1000, version: 'v1', allow: () => allow() },
    transport: async () => { calls++; return goodReply; },
  });
  for (const callback of [allow, rejecting, rejecting]) {
    allow = callback;
    assert.equal((await client.llm.generate(client.request('offer'), schema)).status, 'output');
  }
  assert.equal(calls, 3);
});

test('policy denials never inspect custom then properties and drain native rejections intrinsically', async t => {
  const fixture = setup(t);
  let accesses = 0;
  let calls = 0;
  let policy: () => unknown = () => undefined;
  const client = fixture.create({
    route: { ...fixture.route, approvePublicInput: () => policy() as boolean },
    transport: async () => { calls++; return goodReply; },
  });
  const getter = () => {
    accesses++;
    throw new Error('synthetic then getter');
  };
  for (const callback of [
    () => ({ get then() { return getter(); } }),
    () => ({ async then() { accesses++; throw new Error('synthetic async then'); } }),
    () => Object.defineProperty(Promise.reject(new Error('synthetic native rejection')), 'then', { get: getter }),
  ]) {
    policy = callback;
    assert.equal(client.preflight(A, 'offer', inputMax, outputMax, schema), false);
    assert.equal((await client.llm.generate(client.request('offer'), schema)).status, 'budget-rejected');
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accesses, 0);
  assert.equal(calls, 0);
});

test('host strict rejection handling remains fatal after an invalid promise species fails preflight closed', t => {
  const fixture = setup(t);
  const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-r', 'tsx/cjs', '-e', `
    const assert = require('node:assert/strict');
    const { z } = require('zod');
    const { createOpenRouterStructuredLlm } = require('./src/llm');
    class BadSpecies extends Promise {
      static get [Symbol.species]() { throw new Error('synthetic species exception'); }
    }
    const purpose = { caller: 'A', useCase: 'parse-offer' };
    const schema = z.strictObject({ count: z.number() });
    const client = createOpenRouterStructuredLlm({
      ...JSON.parse(process.argv[1]),
      route: {
        model: 'sample/model', provider: 'sample/region', version: 'test-v1', billing: 'openrouter-credits',
        contextWindowTokens: 4096, maxTotalOutputTokens: 256, inputUsdPerMillion: 1, outputUsdPerMillion: 2,
        verified: () => BadSpecies.reject(new Error('synthetic unhandled policy rejection')),
        verifyEndpointSelection: () => true, supportsSchema: () => true, approvePublicInput: () => true,
        approvePublicSchema: () => true, boundInputTokens: () => 1024,
      },
      transport: async () => process.exit(73),
    });
    (async () => {
      assert.equal(client.preflight(purpose, 'offer', 2048, 64, schema), false);
      const budget = client.issueReservation(purpose, 2048, 64, 'offer', schema);
      const result = await client.llm.generate({ purpose, budget, input: 'offer', signal: new AbortController().signal }, schema);
      assert.equal(result.status, 'budget-rejected');
      process.stdout.write('rejected before transport');
      client.close();
    })();
  `, JSON.stringify(fixture.options)], { timeout: 5000, encoding: 'utf8' });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /rejected before transport/);
  assert.match(child.stderr, /synthetic unhandled policy rejection/);
  assert.deepEqual(periodTotals(fixture.options.dbPath, '2026-12-14', '2026-12'), [{}, {}]);
});
