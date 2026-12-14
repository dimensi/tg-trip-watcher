import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { runStructuredLlm } from '../domain/llm';
import { createBuiltInCohereRoute, cohereCatalogMaxAgeMs, readCohereRouteConfig } from './cohere';
import type { BuiltInCohereOptions, CohereReservationRequest } from './cohere';

const A = { caller: 'A', useCase: 'parse-offer' } as const;
const F = { caller: 'F', useCase: 'interpret-search-profile' } as const;
const schema = z.strictObject({ result: z.string().nullable() });
const fSchema = z.strictObject({ result: z.string().nullable() });
const aRequest = {
  purpose: A, input: '{"public":"masked offer"}', schema, maxInputTokens: 4096, maxOutputTokens: 1024,
  revision: 'public-fixture',
};
const fRequest = {
  purpose: F, input: '{"cue":"test-code"}', schema: fSchema, maxInputTokens: 512, maxOutputTokens: 384,
};
// Stage 1 exposes the shared purpose type while its implementation fixes the A purpose.
type ARequest = CohereReservationRequest & { revision: string };
type Options = BuiltInCohereOptions<ARequest>;
type FixtureRequest = CohereReservationRequest;

function snapshot(observedAt: number) {
  const endpoint = {
    model_id: 'cohere/command-a-plus', tag: 'cohere/fp8', provider_name: 'Cohere', quantization: 'fp8',
    name: 'Cohere | cohere/command-a-plus-05-2026', service_tier: null, status: 0,
    context_length: 192_000, max_prompt_tokens: 128_000, max_completion_tokens: 64_000,
    pricing: { prompt: '0.0000003', completion: '0.0000015', input_cache_read: '0.00000015', discount: 0 },
    supported_parameters: ['max_tokens', 'structured_outputs', 'reasoning', 'response_format'],
  };
  return {
    observedAt, model: { data: { id: endpoint.model_id, endpoints: [endpoint] } },
    zdr: { data: [{ ...endpoint, pricing: { ...endpoint.pricing }, safety_retention: false }] },
  };
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cohere-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = Date.parse('2026-12-14T12:00Z');
  let elapsed = 1;
  let discoveries = 0;
  const catalog = snapshot(time);
  const sent: Record<string, unknown>[] = [];
  const config = readCohereRouteConfig({
    TRIP_COHERE_A: '1', TRIP_COHERE_F: '1', TRIP_COHERE_ACCOUNT_ATTESTED: '1',
    TRIP_COHERE_DAILY_USD: '0.2', TRIP_COHERE_MONTHLY_USD: '1',
    TRIP_COHERE_DAILY_ATTEMPTS: '4', TRIP_COHERE_MONTHLY_ATTEMPTS: '10',
  });
  const reply = {
    status: 200,
    body: {
      model: 'cohere/command-a-plus', provider: 'Cohere',
      choices: [{ finish_reason: 'stop', message: { content: '{"result":null}' } }],
      // Framed provider input can exceed the local input cap.
      usage: { prompt_tokens: 6000, completion_tokens: 8, total_tokens: 6008, cost: 0.0017 },
    },
  };
  const options: Options = {
    config, apiKey: 'fixture-key', dbPath: join(dir, 'ledger.sqlite'),
    now: () => time, monotonicNow: () => elapsed, acquireCatalog: async () => { discoveries++; return catalog; },
    transport: async request => { sent.push(JSON.parse(request.body) as Record<string, unknown>); return reply; },
    approveA: request => request.revision === 'public-fixture' && request.input === aRequest.input && request.schema === schema,
    F: { schema: fSchema, validateInput: input => input === fRequest.input },
  };
  async function create(overrides?: Partial<Options>) {
    const route = await createBuiltInCohereRoute({ ...options, ...overrides });
    if (route.status === 'ready') t.after(route.close);
    return route;
  }
  async function ready(overrides?: Partial<Options>) {
    const route = await create(overrides);
    assert.ok(route.status === 'ready', JSON.stringify(route));
    return route;
  }
  return { config, catalog, reply, options, create, ready, sent, discoveries: () => discoveries,
    advance: (ms: number) => { time += ms; elapsed += ms; },
    advanceMonotonic: (ms: number) => { elapsed += ms; } };
}

function generation(request: FixtureRequest, reservationId: string, signal = new AbortController().signal) {
  const { purpose, input, maxInputTokens, maxOutputTokens } = request;
  return { purpose, input, signal, budget: { reservationId, maxInputTokens, maxOutputTokens } };
}

test('Cohere discovers nothing until opt-in, attestation, key, limits and trusted hooks exist', async t => {
  const fixture = setup(t);
  for (const [options, reason] of [
    [{ config: {} }, 'opt-in-required'],
    [{ config: { ...fixture.config, A: 'yes' } }, 'invalid-config'],
    [{ config: { ...fixture.config, accountAttested: undefined } }, 'account-attestation-required'],
    [{ apiKey: undefined }, 'missing-key'],
    [{ F: undefined }, 'missing-purpose-policy'],
    [{ config: { ...fixture.config, dailyUsd: undefined } }, 'invalid-config'],
  ] as [Partial<Options>, string][]) {
    assert.deepEqual(await fixture.create(options), { status: 'disabled', reason });
  }
  assert.equal(fixture.discoveries(), 0);
  assert.equal(fixture.sent.length, 0);
});

test('Cohere A and F are separately opted in and reservations are bound to purpose, exact input and schema', async t => {
  const fixture = setup(t);
  const aOnly = await fixture.ready({ config: { ...fixture.config, F: '0' }, F: undefined });
  assert.equal(await aOnly.reserve(fRequest), null);
  const fOnly = await fixture.ready({ config: { ...fixture.config, A: '0' }, approveA: undefined });
  assert.equal(await fOnly.reserve(aRequest), null);
  const route = await fixture.ready();
  for (const request of [
    { ...aRequest, revision: 'private-source' }, { ...aRequest, input: 'unmasked text' },
    { ...fRequest, input: '{"private":"unsafe"}' }, { ...fRequest, schema },
    { ...fRequest, maxInputTokens: 513 }, { ...fRequest, maxOutputTokens: 385 },
    { ...fRequest, maxInputTokens: 1 }, { ...aRequest, maxOutputTokens: 1025 },
  ]) {
    assert.equal(route.preflight(request), false);
    assert.equal(await route.reserve(request), null);
  }
  assert.equal(route.preflight(aRequest), true);
  const a = await route.reserve(aRequest);
  const f = await route.reserve(fRequest);
  assert.ok(a && f);
  const request = generation(aRequest, a);
  assert.equal((await route.llm.generate({ ...request, input: fRequest.input }, schema)).status, 'budget-rejected');
  assert.equal((await route.llm.generate(request, fSchema)).status, 'budget-rejected');
  assert.equal((await route.llm.generate({ ...request, purpose: F }, schema)).status, 'budget-rejected');
  assert.equal((await route.llm.generate({ ...request, budget: { ...request.budget, maxOutputTokens: 384 } }, schema))
    .status, 'budget-rejected');
  assert.equal((await aOnly.llm.generate(request, schema)).status, 'budget-rejected');
  assert.equal(fixture.sent.length, 0);
  assert.deepEqual(await runStructuredLlm(route.llm, request, schema), { status: 'success', value: { result: null } });
  assert.deepEqual(await runStructuredLlm(route.llm, generation(fRequest, f), fSchema), { status: 'success', value: { result: null } });
  assert.equal(route.getReservationDebitUsd(a), 0.0017);
  assert.equal(route.getReservationCostUsd(f), 0.0017);
  for (const [index, body] of fixture.sent.entries()) {
    assert.equal(body.model, 'cohere/command-a-plus');
    assert.equal(body.max_completion_tokens, index === 0 ? 1024 : 384);
    assert.deepEqual(body.reasoning, { enabled: false });
    assert.deepEqual(body.provider, { only: ['cohere/fp8'], require_parameters: true, allow_fallbacks: false,
      data_collection: 'deny', zdr: true, max_price: { prompt: 0.3, completion: 1.5, request: 0, image: 0 } });
    assert.deepEqual(Object.keys(body).sort(),
      ['max_completion_tokens', 'messages', 'model', 'n', 'provider', 'reasoning', 'response_format', 'stream']);
  }
  const again = await route.reserve(fRequest);
  assert.ok(again);
  assert.equal((await route.llm.generate(generation(fRequest, again), fSchema)).status, 'output');
  assert.equal(fixture.sent.length, 3);
});

test('Cohere uses required nullable fields on the wire and the exact original F schema locally', async t => {
  const fixture = setup(t);
  const original = z.strictObject({ tier: z.strictObject({
    candidates: z.array(z.string()).max(2).optional(),
    nights: z.number().int().positive().optional(),
  }) });
  const request = { ...fRequest, schema: original };
  const projected: unknown[] = [];
  let content = '{"tier":{"candidates":["fixture"],"nights":null}}';
  const route = await fixture.ready({
    F: { schema: original, validateInput: input => input === fRequest.input },
    transport: async call => {
      projected.push(JSON.parse(call.body).response_format.json_schema.schema);
      return { ...fixture.reply, body: { ...fixture.reply.body,
        choices: [{ finish_reason: 'stop', message: { content } }] } };
    },
  });
  const id = await route.reserve(request);
  assert.ok(id);
  assert.deepEqual(await runStructuredLlm(route.llm, generation(request, id), original),
    { status: 'success', value: { tier: { candidates: ['fixture'] } } });
  assert.deepEqual(projected, [{
    type: 'object', additionalProperties: false, required: ['tier'],
    properties: { tier: {
      type: 'object', additionalProperties: false, required: ['candidates', 'nights'],
      properties: {
        candidates: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        nights: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      },
    } },
  }]);
  content = '{"tier":{"candidates":["a","b","c"],"nights":null}}';
  const next = await route.reserve(request);
  assert.ok(next);
  assert.equal((await runStructuredLlm(route.llm, generation(request, next), original)).status, 'invalid-output');
});

test('Cohere rejects inherited and accessor-backed operations without reading getters', async t => {
  const fixture = setup(t);
  let getters = 0;
  let approvals = 0;
  const route = await fixture.ready({
    approveA: () => { approvals++; return true; },
    F: { schema: fSchema, validateInput: () => { approvals++; return true; } },
  });
  const getter = () => { getters++; return fRequest.input; };
  const fInput = Object.defineProperty({ ...fRequest }, 'input', { get: getter });
  const aRevision = Object.defineProperty({ ...aRequest }, 'revision', { get: getter });
  const aNested = { ...aRequest, revision: { post: Object.defineProperty({}, 'peerId', { get: getter }) } };
  const inherited = Object.assign(Object.create({ purpose: A }), { ...aRequest });
  delete inherited.purpose;
  for (const request of [fInput, aRevision, aNested, inherited]) {
    assert.equal(route.preflight(request), false);
    assert.equal(await route.reserve(request), null);
  }
  assert.deepEqual([getters, approvals, fixture.sent.length], [0, 0, 0]);
});

test('Cohere generation rejects accessor and proxy ticket swaps before cancellation, accounting or dispatch', async t => {
  const fixture = setup(t);
  const route = await fixture.ready();
  const controller = new AbortController();
  const cancelled = await route.reserve({ ...aRequest, signal: controller.signal });
  const live = await route.reserve(aRequest);
  assert.ok(cancelled && live);
  controller.abort();
  const request = generation(aRequest, cancelled);
  let reads = 0;
  const changingBudget = Object.defineProperty({ ...request.budget }, 'reservationId', {
    get: () => ++reads === 1 ? live : cancelled,
  });
  const proxy = new Proxy(request.purpose, { get: () => { reads++; return A.caller; } });
  const rootAccessor = Object.defineProperty({ ...request }, 'signal', {
    get: () => { reads++; return request.signal; },
  });
  for (const malformed of [{ ...request, budget: changingBudget }, { ...request, purpose: proxy }, rootAccessor]) {
    assert.equal((await route.llm.generate(malformed, schema)).status, 'budget-rejected');
  }
  assert.equal((await route.llm.generate(request, schema)).status, 'terminal-failure');
  assert.equal(fixture.sent.length, 0);
  assert.equal(reads, 0);
  assert.equal(route.getReservationDebitUsd(cancelled), undefined);
  assert.equal(route.getReservationDebitUsd(live), undefined);
  assert.equal((await route.llm.generate(generation(aRequest, live), schema)).status, 'output');
  assert.equal(route.getReservationDebitUsd(live), 0.0017);
  assert.equal(route.getReservationDebitUsd(cancelled), undefined);
});

test('Cohere preserves genuine issued cancellation after its public state is shadowed', async t => {
  const fixture = setup(t);
  const route = await fixture.ready();
  const controller = new AbortController();
  const id = await route.reserve({ ...aRequest, signal: controller.signal });
  assert.ok(id);
  controller.abort();
  assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'terminal-failure');
  Object.defineProperty(controller.signal, 'aborted', { value: false });
  Object.defineProperty(controller.signal, 'reason', { get() { throw new Error('Read caller-owned reason'); } });
  assert.equal(await route.reserve({ ...aRequest, signal: controller.signal }), null);
  assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'terminal-failure');
  assert.equal(route.getReservationDebitUsd(id), undefined);
  assert.equal(fixture.sent.length, 0);
});

test('Cohere rejects a ticket aborted before generation even when source dispatch is suppressed', async t => {
  const fixture = setup(t);
  const route = await fixture.ready();
  const controller = new AbortController();
  const id = await route.reserve({ ...aRequest, signal: controller.signal });
  assert.ok(id);
  Object.defineProperty(controller.signal, 'dispatchEvent', { value: () => true });
  controller.abort();
  Object.defineProperty(controller.signal, 'aborted', { value: false });
  assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'terminal-failure');
  assert.equal(route.getReservationDebitUsd(id), undefined);
  assert.equal(fixture.sent.length, 0);
});

test('Cohere aborts in flight despite suppressed source dispatch and reconciles late usage on the issued ticket', async t => {
  const fixture = setup(t);
  const controller = new AbortController();
  const stopPropagation = (event: Event) => event.stopImmediatePropagation();
  controller.signal.addEventListener('abort', stopPropagation, { once: true });
  let calls = 0;
  let sentSignal: AbortSignal | undefined;
  let finish!: (reply: typeof fixture.reply) => void;
  const route = await fixture.ready({ transport: call => {
    calls++;
    sentSignal = call.signal;
    return new Promise(resolve => { finish = resolve; });
  } });
  const id = await route.reserve({ ...aRequest, signal: controller.signal });
  assert.ok(id);
  let shadowReads = 0;
  for (const key of ['aborted', 'reason', 'addEventListener', 'removeEventListener']) {
    Object.defineProperty(controller.signal, key, {
      get() { shadowReads++; return undefined; },
    });
  }
  Object.defineProperty(controller.signal, 'dispatchEvent', { value: () => true });
  const pending = route.llm.generate(generation(aRequest, id), schema);
  assert.equal(calls, 1);
  controller.abort();
  assert.equal(sentSignal?.aborted, true);
  assert.equal((await pending).status, 'terminal-failure');
  assert.equal(route.getReservationDebitUsd(id), 0.039936);
  finish({ ...fixture.reply, body: { ...fixture.reply.body,
    usage: { prompt_tokens: 150_000, completion_tokens: 1024, total_tokens: 151_024, cost: 0.05 },
  } });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(route.getReservationDebitUsd(id), 0.05);
  assert.equal(route.getRoutingStatus(), 'billing-halted');
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [stopPropagation]);
  assert.equal(shadowReads, 0);
  assert.equal(calls, 1);
});

test('Cohere detaches issued listeners on cancellation, expiry, consumption and close', async t => {
  const fixture = setup(t);
  const route = await fixture.ready();
  const count = (signal: EventTarget) => getEventListeners(signal, 'abort').length;
  const enrolled: EventTarget[] = [];
  const nativeAdd = EventTarget.prototype.addEventListener;
  t.mock.method(EventTarget.prototype, 'addEventListener', function (this: EventTarget,
    ...args: Parameters<EventTarget['addEventListener']>) {
    if (args[0] === 'abort') enrolled.push(this);
    return nativeAdd.apply(this, args);
  });
  async function enroll(controller: AbortController) {
    const offset = enrolled.length;
    const id = await route.reserve({ ...aRequest, signal: controller.signal });
    assert.equal(enrolled.length, offset + 1);
    const dependent = enrolled[offset];
    assert.ok(id && dependent);
    assert.notEqual(dependent, controller.signal);
    assert.equal(count(controller.signal), 0);
    assert.equal(count(dependent), 1);
    return { id, dependent };
  }
  const preCancelled = new AbortController();
  preCancelled.abort();
  assert.equal(await route.reserve({ ...aRequest, signal: preCancelled.signal }), null);
  assert.equal(count(preCancelled.signal), 0);

  const cancelled = new AbortController();
  const cancelledBinding = await enroll(cancelled);
  cancelled.abort();
  assert.equal(count(cancelledBinding.dependent), 0);

  const consumed = new AbortController();
  const generationController = new AbortController();
  const { id, dependent } = await enroll(consumed);
  assert.equal((await route.llm.generate(generation(aRequest, id, generationController.signal), schema)).status, 'output');
  assert.equal(count(dependent), 0);
  assert.equal(count(generationController.signal), 0);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expired = new AbortController();
  const expiredBinding = await enroll(expired);
  t.mock.timers.tick(60_000);
  assert.equal(count(expiredBinding.dependent), 0);

  const closed = new AbortController();
  const closedBinding = await enroll(closed);
  Object.defineProperty(closed.signal, 'removeEventListener', {
    get() { throw new Error('Read caller-owned removeEventListener'); },
  });
  route.close();
  assert.equal(count(closedBinding.dependent), 0);
  assert.equal(fixture.sent.length, 1);
});

test('Cohere uses the captured generation purpose, bounds and ticket throughout policy, dispatch and settlement', async t => {
  const fixture = setup(t);
  let mutate: (() => void) | undefined;
  let onSend: (() => void) | undefined;
  const metrics: string[] = [];
  const route = await fixture.ready({
    now: () => {
      const callback = mutate;
      mutate = undefined;
      callback?.();
      return fixture.options.now!();
    },
    transport: request => {
      onSend?.();
      return fixture.options.transport!(request);
    },
    onMetric: metric => { metrics.push(metric.caller); },
  });
  const active = await route.reserve(aRequest);
  const other = await route.reserve(aRequest);
  assert.ok(active && other);
  const request = { ...aRequest, ...generation(aRequest, active) };
  request.purpose = { ...A };
  mutate = () => {
    Object.assign(request.purpose, F);
    Object.assign(request.budget, { reservationId: other, maxInputTokens: 1, maxOutputTokens: 1 });
  };
  onSend = () => { request.budget.reservationId = 'changed-at-send'; };
  assert.equal((await route.llm.generate(request, schema)).status, 'output');
  assert.equal(request.budget.reservationId, 'changed-at-send');
  assert.equal(fixture.sent[0].max_completion_tokens, aRequest.maxOutputTokens);
  assert.deepEqual(metrics, ['A']);
  assert.equal(route.getReservationDebitUsd(active), 0.0017);
  assert.equal(route.getReservationDebitUsd(other), undefined);

  const mismatched = generation(aRequest, other);
  mismatched.budget.maxOutputTokens = 1;
  mutate = () => { mismatched.budget.maxOutputTokens = aRequest.maxOutputTokens; };
  assert.equal((await route.llm.generate(mismatched, schema)).status, 'budget-rejected');
  assert.equal(mismatched.budget.maxOutputTokens, aRequest.maxOutputTokens);
  assert.equal(route.getReservationDebitUsd(other), undefined);
  assert.equal(fixture.sent.length, 1);
});

test('Cohere F checks exact schema identity before running another schema serializer', async t => {
  const fixture = setup(t);
  const route = await fixture.ready();
  const foreign = z.strictObject({ result: z.string().nullable() });
  let serializations = 0;
  Object.defineProperty(foreign._zod, 'toJSONSchema', {
    value: () => { serializations++; throw new Error('Unexpected serializer'); },
  });
  const request = { ...fRequest, schema: foreign };
  assert.equal(route.preflight(request), false);
  assert.equal(await route.reserve(request), null);
  assert.equal(serializations, 0);
  assert.equal(fixture.sent.length, 0);
});

test('Cohere authorizes one frozen provenance and operation snapshot despite callback mutations', async t => {
  const fixture = setup(t);
  const signal = new AbortController().signal;
  const request = { ...aRequest, purpose: { ...A }, revision: { post: { peerId: 'public-fixture' } }, signal };
  const route = await createBuiltInCohereRoute<typeof request>({
    ...fixture.options,
    approveA: operation => {
      request.input = 'unapproved replacement';
      request.revision.post.peerId = 'private-fixture';
      request.maxOutputTokens = 1;
      return Object.isFrozen(operation) && Object.isFrozen(operation.purpose) && Object.isFrozen(operation.revision.post)
        && operation.revision.post.peerId === 'public-fixture' && operation.schema === schema && operation.signal === signal;
    },
  });
  assert.ok(route.status === 'ready');
  t.after(route.close);
  const id = await route.reserve(request);
  assert.ok(id);
  assert.equal((await route.llm.generate(generation(request, id), schema)).status, 'budget-rejected');
  assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'output');
  assert.equal(fixture.sent.length, 1);
});

test('Cohere denies a reservation if its serialized schema changes during approval', async t => {
  const fixture = setup(t);
  const localSchema = z.strictObject({ result: z.string().nullable() });
  const route = await fixture.ready({
    approveA: operation => {
      z.globalRegistry.add(operation.schema, { description: 'mutated during authorization' });
      return true;
    },
  });
  t.after(() => z.globalRegistry.remove(localSchema));
  assert.equal(await route.reserve({ ...aRequest, schema: localSchema }), null);
  assert.equal(fixture.sent.length, 0);
});

test('Cohere strips local annotations, decodes array item nulls and rejects unsupported projections', async t => {
  const fixture = setup(t);
  const original = z.strictObject({
    rows: z.array(z.strictObject({ code: z.string().min(1).optional() })).max(2),
  }).describe('private description');
  const route = await fixture.ready({
    approveA: () => true,
    transport: async call => {
      assert.doesNotMatch(call.body, /private description|minLength|maxItems|allOf|\$schema/u);
      fixture.sent.push({});
      return { ...fixture.reply, body: { ...fixture.reply.body,
        choices: [{ finish_reason: 'stop', message: { content: '{"rows":[{"code":null}]}' } }] } };
    },
  });
  const unsupported = [
    z.strictObject({ data: z.intersection(z.string().min(2), z.string().max(4)) }),
    z.strictObject({ data: z.union([z.string(), z.number().int()]) }),
    z.strictObject({ data: z.string().regex(/^[a-z]+$/u) }),
  ];
  for (const localSchema of unsupported) assert.equal(await route.reserve({ ...aRequest, schema: localSchema }), null);
  const request = { ...aRequest, schema: original };
  const id = await route.reserve(request);
  assert.ok(id);
  assert.deepEqual(await runStructuredLlm(route.llm, generation(request, id), original),
    { status: 'success', value: { rows: [{}] } });
  assert.equal(fixture.sent.length, 1);
});

test('Cohere settles exact decimal prices and halts on a true one-nano excess', async t => {
  const fixture = setup(t);
  let cost = 0.0001221;
  const route = await fixture.ready({
    transport: async () => ({ ...fixture.reply, body: { ...fixture.reply.body,
      usage: { prompt_tokens: 307, completion_tokens: 20, total_tokens: 327, cost },
    } }),
  });
  const exact = await route.reserve(aRequest);
  assert.ok(exact);
  assert.equal((await route.llm.generate(generation(aRequest, exact), schema)).status, 'output');
  assert.equal(route.getReservationDebitUsd(exact), 0.0001221);
  assert.equal(route.getRoutingStatus(), 'ready');
  cost = 1e-9;
  const discounted = await route.reserve(aRequest);
  assert.ok(discounted);
  assert.equal((await route.llm.generate(generation(aRequest, discounted), schema)).status, 'output');
  assert.equal(route.getReservationDebitUsd(discounted), 1e-9);
  cost = 0.000122101;
  const excess = await route.reserve(aRequest);
  assert.ok(excess);
  assert.equal((await route.llm.generate(generation(aRequest, excess), schema)).status, 'terminal-failure');
  assert.equal(route.getRoutingStatus(), 'billing-halted');
});

for (const signal of ['missing model', 'priority tier', 'server tools', 'selected endpoint drift'] as const) {
  test(`Cohere halts on ${signal} reported by a successful completion`, async t => {
    const fixture = setup(t);
    const body = { ...fixture.reply.body };
    const drift = {
      'missing model': { model: undefined },
      'priority tier': { service_tier: 'priority' },
      'server tools': { usage: { ...body.usage, server_tool_use_details: { tool_calls_executed: 1 } } },
      'selected endpoint drift': { openrouter_metadata: { requested: body.model, attempt: 1,
        endpoints: { available: [{ model: body.model, provider: 'Cohere', tag: 'cohere/other', selected: true }] } } },
    };
    const route = await fixture.ready({ transport: async () => ({ status: 200, body: { ...body, ...drift[signal] } }) });
    const id = await route.reserve(aRequest);
    assert.ok(id);
    assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'terminal-failure');
    assert.equal(route.getRoutingStatus(), 'billing-halted');
  });
}

test('Cohere accepts default tier and zero server-tool counts and keeps a normal API error model-optional', async t => {
  const fixture = setup(t);
  let success = true;
  const route = await fixture.ready({ transport: async () => success ? {
    status: 200, body: { ...fixture.reply.body, service_tier: 'default',
      usage: { ...fixture.reply.body.usage, server_tool_use_details: { tool_calls_executed: 0, tool_calls_requested: 0 } } },
  } : { status: 400, body: { error: { message: 'synthetic rejection' } } } });
  const id = await route.reserve(aRequest);
  assert.ok(id);
  assert.equal((await route.llm.generate(generation(aRequest, id), schema)).status, 'output');
  success = false;
  const failed = await route.reserve(aRequest);
  assert.ok(failed);
  assert.equal((await route.llm.generate(generation(aRequest, failed), schema)).status, 'terminal-failure');
  assert.equal(route.getReservationDebitUsd(failed), 0.039936);
  assert.equal(route.getRoutingStatus(), 'ready');
});

test('Cohere holds the full billable ceiling atomically and ambiguous attempts keep the hold', async t => {
  const fixture = setup(t);
  const route = await fixture.ready({
    config: { ...fixture.config, dailyUsd: '0.039936' },
    transport: async () => {
      fixture.sent.push({});
      return { status: 503, body: {} };
    },
  });
  const a = await route.reserve(aRequest);
  const f = await route.reserve(fRequest);
  assert.ok(a && f);
  await route.llm.generate(generation(aRequest, a), schema);
  assert.equal(route.getReservationDebitUsd(a), 0.039936);
  assert.equal(route.getReservationCostUsd(a), undefined);
  assert.equal((await route.llm.generate(generation(fRequest, f), fSchema)).status, 'budget-rejected');
  assert.equal(fixture.sent.length, 1);
});

test('Cohere does not retry even when the first error has confirmed zero billing', async t => {
  const fixture = setup(t);
  let attempts = 0;
  const route = await fixture.ready({ transport: async () => {
    attempts++;
    return { status: 429, body: { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 } } };
  } });
  const f = await route.reserve(fRequest);
  assert.ok(f);
  assert.equal((await route.llm.generate(generation(fRequest, f), fSchema)).status, 'retryable-failure');
  assert.equal(attempts, 1);
  assert.equal(route.getReservationDebitUsd(f), 0);
});

test('Cohere rejects endpoint drift and requires exact ZDR eligibility', async t => {
  const fixture = setup(t);
  type Catalog = ReturnType<typeof snapshot>;
  const changes: ((catalog: Catalog) => void)[] = [
    c => { c.zdr.data[0].safety_retention = true; },
    c => { Reflect.deleteProperty(c.zdr.data[0], 'safety_retention'); },
    c => { c.zdr.data[0].tag = 'cohere'; },
    c => { c.model.data.endpoints[0].name = 'Cohere | newer version'; },
    c => { c.model.data.endpoints[0].pricing.prompt = '0.0000004'; },
    c => { Object.assign(c.zdr.data[0].pricing, { input_cache_write: '0.00001' }); },
    c => { c.model.data.endpoints[0].supported_parameters.pop(); },
    c => { c.model.data.endpoints[0].context_length = 191_000; },
    c => { c.zdr.data[0].max_prompt_tokens = 192_000; },
    c => { c.model.data.endpoints.push({ ...c.model.data.endpoints[0], tag: 'cohere/fp8/private' }); },
  ];
  for (const change of changes) {
    const catalog = structuredClone(fixture.catalog);
    change(catalog);
    assert.deepEqual(await fixture.create({ acquireCatalog: async () => catalog }),
      { status: 'disabled', reason: 'catalog-ineligible' });
  }
  assert.equal(fixture.sent.length, 0);
});

test('Cohere fails closed on missing or stale catalogs and on acquisition or reservation cancellation', async t => {
  const fixture = setup(t);
  assert.deepEqual(await fixture.create({ acquireCatalog: async () => { throw new Error('unavailable'); } }),
    { status: 'disabled', reason: 'catalog-unavailable' });
  const aborted = new AbortController();
  const acquisition = fixture.create({ signal: aborted.signal, acquireCatalog: () => new Promise(() => undefined) });
  aborted.abort();
  assert.deepEqual(await acquisition, { status: 'disabled', reason: 'aborted' });
  const route = await fixture.ready();
  const controller = new AbortController();
  const f = await route.reserve({ ...fRequest, signal: controller.signal });
  assert.ok(f);
  controller.abort();
  assert.equal((await route.llm.generate(generation(fRequest, f), fSchema)).status, 'terminal-failure');
  assert.equal(await route.reserve({ ...fRequest, signal: controller.signal }), null);
  const a = await route.reserve(aRequest);
  assert.ok(a);
  fixture.advanceMonotonic(cohereCatalogMaxAgeMs);
  assert.equal(route.getRoutingStatus(), 'catalog-stale');
  assert.equal((await route.llm.generate(generation(aRequest, a), schema)).status, 'budget-rejected');
  fixture.advance(cohereCatalogMaxAgeMs);
  assert.deepEqual(await fixture.create(), { status: 'disabled', reason: 'catalog-stale' });
  route.close();
  assert.equal(route.getRoutingStatus(), 'closed');
  assert.equal(fixture.sent.length, 0);
});

for (const drift of ['version', 'usage'] as const) {
  test(`Cohere halts on unexpected ${drift} and preserves the F hold`, async t => {
    const fixture = setup(t);
    const route = await fixture.ready({ transport: async () => ({
      status: 200,
      body: { ...fixture.reply.body, ...(drift === 'version' ? { model_version: 'other' }
        : { usage: { ...fixture.reply.body.usage, completion_tokens: 385 } }) },
    }) });
    const f = await route.reserve(fRequest);
    assert.ok(f);
    assert.equal((await route.llm.generate(generation(fRequest, f), fSchema)).status, 'terminal-failure');
    assert.equal(route.getReservationDebitUsd(f), 0.038976);
    assert.equal(route.getRoutingStatus(), 'billing-halted');
    assert.equal(await route.reserve(aRequest), null);
    assert.deepEqual(await fixture.create(), { status: 'disabled', reason: 'billing-halted' });
  });
}

test('domain validation aborts promptly and drains a late refinement rejection', async () => {
  const controller = new AbortController();
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let reject!: (error: Error) => void;
  const pending = new Promise<boolean>((_, fail) => { reject = fail; });
  const refinement = z.string().refine(async () => {
    start();
    return pending;
  });
  const adapter = { generate: async () => ({ status: 'output' as const, value: 'fixture' }) };
  const result = runStructuredLlm(adapter, generation(aRequest, 'fixture', controller.signal), refinement);
  await started;
  controller.abort();
  assert.deepEqual(await result, { status: 'aborted' });
  reject(new Error('late refinement failure'));
  await new Promise<void>(resolve => setImmediate(resolve));
  const invalid = await runStructuredLlm(adapter, generation(aRequest, 'fixture'), z.number());
  assert.equal(invalid.status, 'invalid-output');
});
