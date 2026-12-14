import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { SearchIntentSchema } from '../bot/ux';
import { interpretSearch } from '../bot/ux/natural';
import type { StructuredLlm } from '../domain/llm';
import { createTravelProvider, type TravelProviderOptions, type TravelProviderParseModel, type TravelProviderParseRequest } from './provider';

const settings = {
  TRIP_COHERE_A: '1', TRIP_COHERE_F: '1', TRIP_COHERE_ACCOUNT_ATTESTED: '1',
  TRIP_COHERE_DAILY_USD: '1', TRIP_COHERE_MONTHLY_USD: '5',
  TRIP_COHERE_DAILY_ATTEMPTS: '10', TRIP_COHERE_MONTHLY_ATTEMPTS: '50',
};

const aRequest: TravelProviderParseRequest = {
  purpose: { caller: 'A', useCase: 'parse-offer' },
  revision: { post: { source: 'telegram', peerId: '-100123', messageId: '1' }, contentHash: 'a'.repeat(64) },
  callIndex: 0, input: '{"masked":"public offer"}', schema: z.strictObject({ rows: z.array(z.number().int()) }),
  maxInputTokens: 4096, maxOutputTokens: 1024, signal: new AbortController().signal,
};

const fRequest = {
  purpose: { caller: 'F', useCase: 'interpret-search-profile' },
  input: JSON.stringify({
    task: 'Return hard and preferred search criteria from these normalized travel cues. Use hard for unspecified constraints.',
    cues: [], direct: 'hard',
  }),
  schema: SearchIntentSchema, maxInputTokens: 512, maxOutputTokens: 384, signal: new AbortController().signal,
} as const;

function catalog(observedAt: number) {
  const endpoint = {
    model_id: 'cohere/command-a-plus', tag: 'cohere/fp8', provider_name: 'Cohere', quantization: 'fp8',
    name: 'Cohere | cohere/command-a-plus-05-2026', service_tier: null, status: 0,
    context_length: 192_000, max_prompt_tokens: 128_000, max_completion_tokens: 64_000,
    pricing: { prompt: '0.0000003', completion: '0.0000015', input_cache_read: '0.00000015', discount: 0 },
    supported_parameters: ['max_tokens', 'structured_outputs', 'reasoning', 'response_format'],
  };
  return {
    observedAt, model: { data: { id: endpoint.model_id, endpoints: [endpoint] } },
    zdr: { data: [{ ...endpoint, safety_retention: false }] },
  };
}

function reply(content = '{"rows":[]}', cost = 0.0003) {
  return {
    status: 200,
    body: {
      model: 'cohere/command-a-plus', provider: 'Cohere',
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: { prompt_tokens: 1000, completion_tokens: 8, total_tokens: 1008, cost },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'travel-provider-'));
  let elapsed = 0;
  let discoveries = 0;
  let sent = 0;
  const now = () => Date.parse('2026-12-14T12:00Z') + elapsed;
  const runtimes: ReturnType<typeof createTravelProvider>[] = [];
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.close()));
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    create(overrides?: Partial<TravelProviderOptions>) {
      const runtime = createTravelProvider({
        settings, apiKey: 'fake-credit-key', dbPath: join(dir, 'budget.sqlite'),
        now, monotonicNow: () => elapsed,
        approveA: request => request.revision.post.peerId === '-100123'
          && request.input === aRequest.input && request.schema === aRequest.schema,
        ...overrides,
        acquireCatalog: async signal => {
          discoveries++;
          return overrides?.acquireCatalog ? overrides.acquireCatalog(signal) : catalog(now());
        },
        transport: async request => {
          sent++;
          return overrides?.transport ? overrides.transport(request) : reply();
        },
      });
      runtimes.push(runtime);
      const stage1: TravelProviderParseModel = {
        reserve: request => runtime.withStage1(async ({ model }) => model ? model.reserve(request) : null),
        llm: {
          generate: (request, schema) => runtime.withStage1(async ({ model }) =>
            model ? model.llm.generate(request, schema) : { status: 'budget-rejected' }),
        },
      };
      return { ...runtime, stage1 };
    },
    now, discoveries: () => discoveries, sent: () => sent,
    async advance(ms: number) {
      elapsed += ms;
      t.mock.timers.tick(ms);
      await flush();
    },
  };
}

function generate(port: StructuredLlm, request: typeof aRequest | typeof fRequest, reservationId: string) {
  const { purpose, input, schema, signal, maxInputTokens, maxOutputTokens } = request;
  return port.generate({ purpose, input, signal, budget: { reservationId, maxInputTokens, maxOutputTokens } }, schema);
}

test('disabled runtime performs local search and never discovers or dispatches', async t => {
  const fixture = setup(t);
  for (const flags of [{}, { ...settings, TRIP_COHERE_A: '0', TRIP_COHERE_F: '0' }]) {
    const runtime = fixture.create({ settings: flags });
    const text = 'только в Турцию';
    await runtime.start();
    assert.equal(await runtime.stage1.reserve(aRequest), null);
    assert.equal(await runtime.bot.reserve(fRequest), null);
    const local = await interpretSearch(text, runtime.bot);
    assert.deepEqual(local.draft.value.profile.hard.destinationIds, ['TR']);
    assert.equal(await runtime.probe(new AbortController().signal), 'disabled');
  }
  await fixture.advance(600_000);
  assert.equal(fixture.discoveries(), 0);
  assert.equal(fixture.sent(), 0);
});

test('stage1 and bot ports authorize independently and preserve F canonical intent ownership', async t => {
  const fixture = setup(t);
  const aOnly = fixture.create({ settings: { ...settings, TRIP_COHERE_F: '0' } });
  await aOnly.start();
  assert.equal(await aOnly.bot.reserve(fRequest), null);
  assert.equal(await aOnly.stage1.reserve({ ...aRequest, input: 'unmasked' }), null);
  assert.equal(await aOnly.stage1.reserve({ ...aRequest, schema: aRequest.schema.clone() }), null);
  assert.equal(await aOnly.stage1.reserve({ ...aRequest, revision: { ...aRequest.revision,
    post: { ...aRequest.revision.post, peerId: '-100999' } } }), null);
  const a = await aOnly.stage1.reserve(aRequest);
  assert.ok(a);
  assert.equal((await generate(aOnly.bot.provider, aRequest, a)).status, 'budget-rejected');
  assert.equal((await generate(aOnly.stage1.llm, aRequest, a)).status, 'output');
  await aOnly.close();

  const fOnly = fixture.create({ approveA: undefined, transport: async () =>
    reply('{"hard":{"maxFlightStops":0},"preferred":{}}') });
  await fOnly.start();
  assert.deepEqual(fOnly.diagnostics(), { A: 'missing-purpose-policy', F: 'ready', refresh: 'idle' });
  assert.equal(await fOnly.probe(new AbortController().signal), 'degraded');
  assert.equal(await fOnly.stage1.reserve(aRequest), null);
  assert.equal(await fOnly.bot.reserve({ ...fRequest, input: fRequest.input + ' ' }), null);
  assert.equal(await fOnly.bot.reserve({ ...fRequest, schema: SearchIntentSchema.clone() }), null);
  const f = await fOnly.bot.reserve(fRequest);
  assert.ok(f);
  assert.equal((await generate(fOnly.stage1.llm, fRequest, f)).status, 'budget-rejected');
  assert.equal((await generate(fOnly.bot.provider, fRequest, f)).status, 'output');
  assert.equal(fixture.discoveries(), 2);
  assert.equal(fixture.sent(), 2);
});

test('A omits the model before startup, with disabled settings, and after catalog expiry', async t => {
  const fixture = setup(t);
  const disabled = fixture.create({ settings: {} });
  let reads = 0;
  const blocked = deferred<ReturnType<typeof catalog>>();
  const runtime = fixture.create({ acquireCatalog: async () => ++reads === 1 ? catalog(fixture.now()) : blocked.promise });
  const parse = async (options: { model?: TravelProviderParseModel }) => {
    assert.equal(Object.hasOwn(options, 'model'), false);
    return 'local-success';
  };
  await disabled.start();
  assert.equal(await disabled.withStage1(parse), 'local-success');
  assert.equal(await runtime.withStage1(parse), 'local-success');
  await runtime.start();
  await fixture.advance(300_000);
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(await runtime.withStage1(parse), 'local-success');
  await runtime.close();
  assert.equal(await runtime.withStage1(parse), 'local-success');
  assert.equal(fixture.sent(), 0);
});

test('A reruns local-only when its owner loses availability before reserve or dispatch', async t => {
  const fixture = setup(t);
  for (const point of ['reserve', 'dispatch']) {
    const runtime = fixture.create();
    await runtime.start();
    const passes: boolean[] = [];
    const result = await runtime.withStage1(async ({ model }) => {
      passes.push(!!model);
      if (!model) return 'local-success';
      if (point === 'reserve') {
        await runtime.close();
        assert.equal(await model.reserve(aRequest), null);
      } else {
        const ticket = await model.reserve(aRequest);
        assert.ok(ticket);
        const generation = generate(model.llm, aRequest, ticket);
        await runtime.close();
        assert.equal((await generation).status, 'budget-rejected');
      }
      return 'model-budget-rejected';
    });
    assert.deepEqual(passes, [true, false]);
    assert.equal(result, 'local-success');
  }
  assert.equal(fixture.sent(), 0);
});

test('A reruns locally when G detects expiry inside reserve', async t => {
  const fixture = setup(t);
  let elapsed = 0;
  const runtime = fixture.create({
    monotonicNow: () => elapsed,
    approveA: () => {
      elapsed = 300_000;
      return true;
    },
  });
  await runtime.start();
  const passes: boolean[] = [];
  const result = await runtime.withStage1(async ({ model }) => {
    passes.push(!!model);
    if (!model) return 'local-success';
    assert.equal(await model.reserve(aRequest), null);
    return 'model-budget-rejected';
  });
  assert.deepEqual(passes, [true, false]);
  assert.equal(result, 'local-success');
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(fixture.sent(), 0);
});

test('A reruns locally when G detects expiry inside generate before dispatch', async t => {
  const fixture = setup(t);
  let freshReads = Infinity;
  const runtime = fixture.create({ monotonicNow: () => freshReads-- > 0 ? 0 : 300_000 });
  await runtime.start();
  const passes: boolean[] = [];
  const result = await runtime.withStage1(async ({ model }) => {
    passes.push(!!model);
    if (!model) return 'local-success';
    const ticket = await model.reserve(aRequest);
    assert.ok(ticket);
    // The two owner checks pass. G's subsequent freshness check crosses expiry.
    freshReads = 2;
    assert.equal((await generate(model.llm, aRequest, ticket)).status, 'budget-rejected');
    return 'model-budget-rejected';
  });
  assert.deepEqual(passes, [true, false]);
  assert.equal(result, 'local-success');
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(fixture.sent(), 0);
});

test('A keeps a completed model result when catalog freshness expires during transport', async t => {
  const fixture = setup(t);
  let elapsed = 0;
  const runtime = fixture.create({
    monotonicNow: () => elapsed,
    transport: async () => {
      elapsed = 300_000;
      return reply();
    },
  });
  await runtime.start();
  const result = await runtime.withStage1(async ({ model }) => {
    assert.ok(model, 'a completed result must not replay the parse locally');
    const ticket = await model.reserve(aRequest);
    assert.ok(ticket);
    return generate(model.llm, aRequest, ticket);
  });
  assert.equal(result.status, 'output');
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(fixture.sent(), 1);
});

test('A preserves a genuine ledger denial from an available model', async t => {
  const fixture = setup(t);
  const runtime = fixture.create({ settings: { ...settings, TRIP_COHERE_DAILY_ATTEMPTS: '1' },
    transport: async () => reply('{"hard":{"maxFlightStops":0},"preferred":{}}') });
  await runtime.start();
  const f = await runtime.bot.reserve(fRequest);
  assert.ok(f);
  assert.equal((await generate(runtime.bot.provider, fRequest, f)).status, 'output');
  const result = await runtime.withStage1(async ({ model }) => {
    assert.ok(model);
    const ticket = await model.reserve(aRequest);
    assert.ok(ticket);
    return generate(model.llm, aRequest, ticket);
  });
  assert.equal(result.status, 'budget-rejected');
  assert.equal(fixture.sent(), 1);
});

test('caller guards forward the same ordinary snapshot and ignore accessors and proxies', async t => {
  const fixture = setup(t);
  const runtime = fixture.create();
  await runtime.start();
  await runtime.withStage1(async ({ model }) => {
    assert.ok(model);
    const ticket = await model.reserve(aRequest);
    assert.ok(ticket);
    const generation = {
      purpose: fRequest.purpose as typeof aRequest.purpose, input: fRequest.input, signal: fRequest.signal,
      budget: { reservationId: ticket, maxInputTokens: fRequest.maxInputTokens as number,
        maxOutputTokens: fRequest.maxOutputTokens as number },
    };
    const pending = runtime.bot.provider.generate(generation, aRequest.schema);
    Object.assign(generation, { purpose: aRequest.purpose, input: aRequest.input,
      budget: { reservationId: ticket, maxInputTokens: aRequest.maxInputTokens, maxOutputTokens: aRequest.maxOutputTokens } });
    assert.equal((await pending).status, 'budget-rejected');
    let reads = 0;
    assert.equal(await runtime.bot.reserve({ ...fRequest, get purpose() { reads++; return fRequest.purpose; } }), null);
    const proxy = new Proxy(generation, { get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver); } });
    assert.equal((await model.llm.generate(proxy, aRequest.schema)).status, 'budget-rejected');
    assert.equal(reads, 0);
    assert.equal((await generate(model.llm, aRequest, ticket)).status, 'output');
  });
  assert.equal(fixture.sent(), 1);
});

test('scheduled discovery starts before expiry and cannot serve expired evidence while blocked or after rejection', async t => {
  const fixture = setup(t);
  const blocked = deferred<ReturnType<typeof catalog>>();
  let attempts = 0;
  const runtime = fixture.create({ acquireCatalog: async () => ++attempts === 2 ? blocked.promise : catalog(fixture.now()) });
  await Promise.all([runtime.start(), runtime.start()]);
  await fixture.advance(269_999);
  assert.equal(fixture.discoveries(), 1);
  await fixture.advance(1);
  assert.equal(fixture.discoveries(), 2);
  assert.equal(runtime.diagnostics().refresh, 'pending');
  const a = await runtime.stage1.reserve(aRequest);
  assert.ok(a);
  await fixture.advance(30_000);
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  assert.equal((await generate(runtime.stage1.llm, aRequest, a)).status, 'budget-rejected');
  blocked.reject(new Error('synthetic private failure'));
  await flush();
  assert.deepEqual(runtime.diagnostics(), { A: 'catalog-unavailable', F: 'catalog-unavailable', refresh: 'idle' });
  await fixture.advance(9_999);
  assert.equal(fixture.discoveries(), 2);
  await fixture.advance(1);
  assert.equal(fixture.discoveries(), 3);
  assert.equal(runtime.diagnostics().A, 'ready');
  assert.ok(await runtime.stage1.reserve(aRequest));
  assert.equal(fixture.sent(), 0);
});

test('an unsuccessful combined read fences fresh evidence and drains dispatched work', async t => {
  const fixture = setup(t);
  let attempts = 0;
  const transport = deferred<ReturnType<typeof reply>>();
  const runtime = fixture.create({ transport: () => transport.promise, acquireCatalog: async () => {
    attempts++;
    if (attempts === 2) throw new Error('synthetic unavailable catalog');
    const snapshot = catalog(fixture.now());
    return attempts === 3 ? { ...snapshot, zdr: { data: [] } } : snapshot;
  } });
  await runtime.start();
  await fixture.advance(260_000);
  const ticket = await runtime.stage1.reserve(aRequest);
  assert.ok(ticket);
  const active = generate(runtime.stage1.llm, aRequest, ticket);
  await flush();
  await fixture.advance(10_000);
  assert.equal(runtime.diagnostics().A, 'catalog-unavailable');
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  transport.resolve(reply());
  assert.equal((await active).status, 'output');
  await fixture.advance(10_000);
  assert.equal(runtime.diagnostics().A, 'catalog-ineligible');
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  assert.equal(fixture.sent(), 1);
});

test('short-lived affirmative evidence cannot accelerate automatic discovery', async t => {
  const fixture = setup(t);
  const runtime = fixture.create({ acquireCatalog: async () => catalog(fixture.now() - 299_998) });
  await runtime.start();
  assert.equal(runtime.diagnostics().A, 'ready');
  await fixture.advance(9_999);
  assert.equal(runtime.diagnostics().A, 'catalog-stale');
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  assert.equal(fixture.discoveries(), 1);
  await fixture.advance(1);
  assert.equal(fixture.discoveries(), 2);
  await fixture.advance(9_999);
  assert.equal(fixture.discoveries(), 2);
  await fixture.advance(1);
  assert.equal(fixture.discoveries(), 3);
});

test('malformed opt-in is distinct from a disabled route and stays offline', async t => {
  const fixture = setup(t);
  const runtime = fixture.create({ settings: { ...settings, TRIP_COHERE_A: 'yes', TRIP_COHERE_F: '0' } });
  await runtime.start();
  assert.equal(runtime.diagnostics().A, 'invalid-config');
  assert.equal(await runtime.probe(new AbortController().signal), 'unavailable');
  assert.equal(fixture.discoveries(), 0);
});

test('a late catalog response with expired evidence cannot replace the route', async t => {
  const fixture = setup(t);
  const original = catalog(fixture.now());
  const delayed = deferred<ReturnType<typeof catalog>>();
  let attempts = 0;
  const runtime = fixture.create({ acquireCatalog: async () => ++attempts === 1 ? original : delayed.promise });
  await runtime.start();
  await fixture.advance(270_000);
  await fixture.advance(30_001);
  delayed.resolve(original);
  await flush();
  assert.deepEqual(runtime.diagnostics(), { A: 'catalog-stale', F: 'catalog-stale', refresh: 'idle' });
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  assert.equal(await runtime.bot.reserve(fRequest), null);
  assert.equal(fixture.discoveries(), 2);
  assert.equal(fixture.sent(), 0);
});

test('rotation drains active work, fences old reservations and shares remaining attempts', async t => {
  const fixture = setup(t);
  const pending = deferred<ReturnType<typeof reply>>();
  let signal: AbortSignal | undefined;
  const runtime = fixture.create({
    settings: { ...settings, TRIP_COHERE_DAILY_ATTEMPTS: '1' },
    transport: request => { signal = request.signal; return pending.promise; },
  });
  await runtime.start();
  await fixture.advance(260_000);
  const [active, unconsumed] = await Promise.all([runtime.stage1.reserve(aRequest), runtime.bot.reserve(fRequest)]);
  assert.ok(active && unconsumed);
  const running = generate(runtime.stage1.llm, aRequest, active);
  await flush();
  assert.equal(fixture.sent(), 1);
  await fixture.advance(10_000);
  assert.equal(fixture.discoveries(), 2);
  assert.equal(signal?.aborted, false);
  assert.equal((await generate(runtime.bot.provider, fRequest, unconsumed)).status, 'budget-rejected');
  const fresh = await runtime.bot.reserve(fRequest);
  assert.ok(fresh);
  assert.equal((await generate(runtime.bot.provider, fRequest, fresh)).status, 'budget-rejected');
  pending.resolve(reply());
  assert.equal((await running).status, 'output');
  assert.equal((await generate(runtime.stage1.llm, aRequest, active)).status, 'budget-rejected');
  assert.equal(fixture.sent(), 1);
});

test('rotation keeps unknown usage and a detached late breach halts the replacement ledger', async t => {
  const fixture = setup(t);
  const pending = deferred<ReturnType<typeof reply>>();
  const runtime = fixture.create({
    settings: { ...settings, TRIP_COHERE_DAILY_USD: '0.039936' },
    transport: () => pending.promise,
  });
  await runtime.start();
  await fixture.advance(260_000);
  const abort = new AbortController();
  const request = { ...aRequest, signal: abort.signal };
  const a = await runtime.stage1.reserve(request);
  assert.ok(a);
  const running = generate(runtime.stage1.llm, request, a);
  await flush();
  abort.abort();
  assert.equal((await running).status, 'terminal-failure');
  await fixture.advance(10_000);
  assert.equal(runtime.diagnostics().A, 'ready');
  const f = await runtime.bot.reserve(fRequest);
  assert.ok(f);
  assert.equal((await generate(runtime.bot.provider, fRequest, f)).status, 'budget-rejected');
  pending.resolve(reply('{"rows":[]}', 0.05));
  await flush();
  assert.equal(runtime.diagnostics().F, 'billing-halted');
  assert.equal(await runtime.bot.reserve(fRequest), null);
  await fixture.advance(270_000);
  assert.equal(runtime.diagnostics().A, 'billing-halted');
  assert.equal(fixture.discoveries(), 3);
  assert.equal(fixture.sent(), 1);
});

test('shutdown aborts blocked refresh and active transport and fences retained ports', async t => {
  const fixture = setup(t);
  const catalogWait = deferred<ReturnType<typeof catalog>>();
  const transportWait = deferred<ReturnType<typeof reply>>();
  let catalogSignal: AbortSignal | undefined;
  let providerSignal: AbortSignal | undefined;
  let attempts = 0;
  const runtime = fixture.create({
    acquireCatalog: signal => {
      if (++attempts === 1) return Promise.resolve(catalog(fixture.now()));
      catalogSignal = signal;
      return catalogWait.promise;
    },
    transport: request => {
      providerSignal = request.signal;
      return transportWait.promise;
    },
  });
  await runtime.start();
  await fixture.advance(270_000);
  const a = await runtime.stage1.reserve(aRequest);
  assert.ok(a);
  const running = generate(runtime.stage1.llm, aRequest, a);
  await flush();
  assert.equal(catalogSignal?.aborted, false);
  assert.equal(providerSignal?.aborted, false);
  const closing = runtime.close();
  assert.equal(runtime.close(), closing);
  assert.equal(await runtime.stage1.reserve(aRequest), null);
  await closing;
  assert.equal(catalogSignal?.aborted, true);
  assert.equal(providerSignal?.aborted, true);
  assert.equal((await running).status, 'terminal-failure');
  catalogWait.resolve(catalog(fixture.now()));
  transportWait.resolve(reply());
  await fixture.advance(600_000);
  assert.deepEqual(runtime.diagnostics(), { A: 'closed', F: 'closed', refresh: 'idle' });
  assert.equal(fixture.discoveries(), 2);
  assert.equal(fixture.sent(), 1);
});
