import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { coherePin } from '../llm/cohere';
import { stage1TextMessage, STAGE1_PARSER_VERSION } from '../parser/stage1';
import { createStage1HostPorts } from './parsing';
import { createTravelProvider, type TravelProviderParseModel, type TravelProviderParseRequest } from './provider';

const date = '2026-12-14T09:30:00.000Z';
const offer = 'Тур: Египет; вылет 15.01.2027; 40000 ₽ за двоих';
const unresolved = stage1TextMessage('Вводная. ' + offer, date);
const negative = stage1TextMessage('Пример: Тур: Египет; 40000 ₽', date);
const local = stage1TextMessage('Отель: Пхукет; заезд 15.01.2027; выезд 20.01.2027; 120 EUR за номер', date);
const retry = { status: 'retry', reason: 'provider' };

function reservations(reserve: TravelProviderParseModel['reserve']): TravelProviderParseModel {
  return { reserve, llm: { async generate() { assert.fail('Unexpected generate'); } } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('managed eligibility respects diagnostics, call-local model loss and raw capture authorization', async () => {
  const signal = new AbortController().signal;
  const ports = createStage1HostPorts(undefined, raw => {
    assert.notEqual(raw, unresolved);
    assert.notEqual(raw.revision.post, unresolved.revision.post);
    raw.revision.post.peerId = '999';
    return true;
  });
  const { stage1 } = ports;
  assert.equal(stage1.version, STAGE1_PARSER_VERSION);
  assert.equal(ports.probe, undefined);
  await ports.start();
  await ports.close();
  const localOnly = await ports.parsing.parser.parse(unresolved, { signal });
  assert.equal(localOnly.status, 'result');
  assert.deepEqual(await stage1.parse(unresolved, { signal }), localOnly);
  for (const modelState of ['opt-in-required', 'invalid-config', 'missing-key',
    'account-attestation-required', 'missing-purpose-policy'] as const) {
    assert.deepEqual(await stage1.parse(unresolved, { signal, modelState }), localOnly);
  }
  assert.deepEqual(await stage1.parse(unresolved, { signal, modelPreviouslyAvailable: true }), retry);
  assert.deepEqual(await stage1.parse(unresolved, {
    signal, modelState: 'opt-in-required', modelPreviouslyAvailable: true,
  }), retry);
  assert.deepEqual(await stage1.parse(unresolved, { signal, modelState: 'catalog-stale' }), retry);
  assert.deepEqual(await stage1.parse(unresolved, { signal, model: reservations(async () => '') }),
    { status: 'retry', reason: 'parser-degraded' });
  assert.deepEqual(await stage1.parse(negative, { signal, modelState: 'catalog-unavailable' }),
    await stage1.parse(negative, { signal }));
  const mixed = stage1TextMessage(local.text + '\n\n' + unresolved.text, date);
  const partial = await stage1.parse(mixed, { signal, modelState: 'closed' });
  assert.equal(partial.status, 'result');
  assert.equal(partial.result.status, 'partial');
  assert.equal(partial.result.candidates.length, 1);
  assert.ok(partial.result.issues.some(issue => issue.startsWith('stage1-provider-unavailable@')));

  for (const authorize of [undefined, () => false, () => { throw new Error('policy'); }]) {
    const denied = createStage1HostPorts(undefined, authorize).stage1;
    const model = reservations(async () => assert.fail('Untrusted source reached reserve'));
    assert.deepEqual(await denied.parse(unresolved, { signal, model, modelState: 'catalog-stale' }), localOnly);
    assert.equal(denied.approveA({} as TravelProviderParseRequest), false);
  }
});

test('managed and standalone policy see the validated private capture instead of rereading the caller', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stage1-capture-'));
  const privateCapture = stage1TextMessage(unresolved.text + '; внутренний черновик', date);
  const publicCapture = structuredClone(unresolved);
  publicCapture.revision.post.peerId = '42';
  const policyViews: (typeof privateCapture)[] = [];
  const authorize = (capture: Readonly<typeof privateCapture>) => {
    policyViews.push(capture);
    return capture.revision.post.peerId === '42' && capture.text === publicCapture.text;
  };
  const standalone = createStage1HostPorts({
    settings: { TRIP_COHERE_A: '1', TRIP_COHERE_ACCOUNT_ATTESTED: '1' },
    apiKey: 'fixture-only',
    dbPath: join(dir, 'ledger.sqlite'),
    async acquireCatalog() { assert.fail('Unexpected catalog discovery'); },
    async transport() { assert.fail('Unexpected generation'); },
  }, authorize);
  t.after(async () => { await standalone.close(); rmSync(dir, { recursive: true, force: true }); });

  const signal = new AbortController().signal;
  const { stage1, parsing } = createStage1HostPorts(undefined, authorize);
  const expected = await parsing.parser.parse(privateCapture, { signal });
  const checks = [
    (capture: typeof privateCapture) => stage1.parse(capture, { signal, model: reservations(async () =>
      assert.fail('Private capture reached reserve')) }),
    (capture: typeof privateCapture) => standalone.parsing.parser.parse(capture, { signal }),
  ];
  for (const parse of checks) {
    let revisionReads = 0;
    let bodyReads = 0;
    const capture = {
      ...privateCapture,
      get revision() { return ++revisionReads === 1 ? privateCapture.revision : publicCapture.revision; },
      get text() { return ++bodyReads === 1 ? privateCapture.text : publicCapture.text; },
    };
    assert.deepEqual(await parse(capture), expected);
    assert.equal(revisionReads, 1);
    assert.equal(bodyReads, 1);
  }
  assert.deepEqual(policyViews, [privateCapture, privateCapture]);
  assert.ok(policyViews.every(view => view.revision.post !== privateCapture.revision.post));
});

test('managed approvals match the exact masked reservation and stay inside its async operation', async () => {
  let nestedProbe: (() => void) | undefined;
  const { stage1 } = createStage1HostPorts(undefined, () => {
    nestedProbe?.();
    return true;
  });
  const signal = new AbortController().signal;
  const hidden = 'https://book.example/private-target';
  const first = stage1TextMessage(unresolved.text + '; ' + hidden, date);
  const second = stage1TextMessage(unresolved.text!.replace('40000', '41000'), date);
  const firstRequest = deferred<TravelProviderParseRequest>();
  const secondRequest = deferred<TravelProviderParseRequest>();
  const release = deferred<void>();
  let lateApproval!: () => boolean;
  const delayed = deferred<void>();
  let late!: Promise<void>;

  const firstParse = stage1.parse(first, { signal, model: reservations(async request => {
    firstRequest.resolve(request);
    const crossed = await secondRequest.promise;
    await release.promise;
    assert.equal(stage1.approveA(crossed), false);
    assert.equal(stage1.approveA({ ...request, input: crossed.input }), false);
    assert.equal(stage1.approveA({ ...request, revision: crossed.revision }), false);
    let nestedApproval: boolean | undefined;
    nestedProbe = () => { nestedApproval = stage1.approveA(request); };
    await stage1.parse(negative, { signal });
    nestedProbe = undefined;
    assert.equal(nestedApproval, false);
    for (const variant of [
      { ...request, signal: new AbortController().signal },
      { ...request, signal: undefined },
      { ...request, callIndex: request.callIndex + 1 },
      { ...request, maxInputTokens: request.maxInputTokens - 1 },
      { ...request, maxOutputTokens: request.maxOutputTokens - 1 },
      { ...request, purpose: { caller: 'F', useCase: 'parse-offer' } },
      { ...request, purpose: { ...request.purpose, useCase: 'unknown' } },
      { ...request, schema: z.strictObject({ offers: z.array(z.strictObject({ start: z.number(), end: z.number() })) }) },
      { ...request, revision: { ...request.revision, editedAt: date } },
      { ...request, revision: { ...request.revision, editSequence: '2', sequenceDomain: 'fixture' } },
      { ...request, input: request.input + ' ' },
    ]) assert.equal(stage1.approveA(variant as TravelProviderParseRequest), false);
    let reentered = false;
    assert.equal(stage1.approveA({ ...request, get input() {
      reentered = true;
      stage1.approveA(request);
      return request.input;
    } }), false);
    assert.equal(reentered, false);
    assert.equal(request.input.includes(hidden), false);
    assert.match(JSON.parse(request.input).source.text, /40000/);
    const original = structuredClone(request.revision);
    request.revision.post.peerId = '999';
    assert.equal(stage1.approveA(request), false);
    assert.equal(stage1.approveA({ ...request, revision: original }), true);
    lateApproval = () => stage1.approveA({ ...request, revision: original });
    assert.equal(lateApproval(), false);
    await Promise.resolve();
    assert.equal(lateApproval(), false);
    late = delayed.promise.then(() => { assert.equal(lateApproval(), false); });
    return null;
  }) });
  const secondParse = stage1.parse(second, { signal, model: reservations(async request => {
    secondRequest.resolve(request);
    const crossed = await firstRequest.promise;
    await release.promise;
    assert.equal(stage1.approveA(crossed), false);
    assert.equal(stage1.approveA(request), true);
    assert.equal(stage1.approveA(request), false);
    return null;
  }) });
  assert.equal(stage1.approveA(await firstRequest.promise), false);
  assert.equal(stage1.approveA(await secondRequest.promise), false);
  release.resolve();
  assert.deepEqual(await Promise.all([firstParse, secondParse]),
    [{ status: 'budget-rejected' }, { status: 'budget-rejected' }]);
  assert.equal(lateApproval(), false);
  delayed.resolve();
  await late;
});

test('abort and reservation callback failure close the managed approval scope', async () => {
  const { stage1 } = createStage1HostPorts(undefined, () => true);
  const controller = new AbortController();
  const { signal } = controller;
  let approvalAfterAbort: boolean | undefined;
  const model = reservations(async request => {
    controller.abort(new DOMException('Fixture timeout', 'TimeoutError'));
    approvalAfterAbort = stage1.approveA(request);
    return null;
  });
  const timeout = { status: 'retry', reason: 'timeout' };
  assert.deepEqual(await stage1.parse(unresolved, { signal, model }), timeout);
  assert.equal(approvalAfterAbort, false);
  assert.deepEqual(await stage1.parse(unresolved, { signal, model: reservations(async () =>
    assert.fail('Aborted attempt reached reserve')) }), timeout);

  const finish = deferred<void>();
  let afterError!: Promise<void>;
  assert.deepEqual(await stage1.parse(unresolved, {
    signal: new AbortController().signal,
    model: reservations(async request => {
      afterError = finish.promise.then(() => { assert.equal(stage1.approveA(request), false); });
      throw new Error('Fixture reserve error');
    }),
  }), retry);
  assert.ok(afterError);
  finish.resolve();
  await afterError;
});

test('one host-managed G2 provider reserves and generates through the external seam', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stage1-managed-'));
  let discoveries = 0;
  let approved = 0;
  let approvalsChecked = 0;
  let reservedInput: string | undefined;
  let generated = 0;
  const { stage1 } = createStage1HostPorts(undefined, raw =>
    raw.revision.contentHash === unresolved.revision.contentHash);
  const endpoint = {
    model_id: coherePin.model, tag: coherePin.provider, provider_name: 'Cohere', quantization: 'fp8',
    name: 'Cohere | cohere/command-a-plus-05-2026', service_tier: null, status: 0,
    context_length: 192_000, max_prompt_tokens: 128_000, max_completion_tokens: 64_000,
    pricing: { prompt: '0.0000003', completion: '0.0000015', input_cache_read: '0.00000015', discount: 0 },
    supported_parameters: ['max_tokens', 'structured_outputs', 'reasoning', 'response_format'],
  };
  const provider = createTravelProvider({
    settings: {
      TRIP_COHERE_A: '1', TRIP_COHERE_ACCOUNT_ATTESTED: '1',
      TRIP_COHERE_DAILY_USD: '1', TRIP_COHERE_MONTHLY_USD: '2',
      TRIP_COHERE_DAILY_ATTEMPTS: '1', TRIP_COHERE_MONTHLY_ATTEMPTS: '20',
    },
    apiKey: 'fixture-only',
    dbPath: join(dir, 'ledger.sqlite'),
    now: () => Date.parse(date),
    approveA(request) {
      approvalsChecked++;
      const allowed = stage1.approveA(request);
      if (allowed) {
        approved++;
        reservedInput = request.input;
      }
      return allowed;
    },
    async acquireCatalog() {
      discoveries++;
      return { observedAt: Date.parse(date), model: { data: { id: coherePin.model, endpoints: [endpoint] } },
        zdr: { data: [{ ...endpoint, safety_retention: false }] } };
    },
    async transport(request) {
      generated++;
      const wire = JSON.parse(request.body);
      const input: unknown = wire.messages.find((entry: { role: string }) => entry.role === 'user').content;
      assert.ok(typeof input === 'string');
      assert.equal(input, reservedInput);
      const { source } = JSON.parse(input);
      const start = source.text.indexOf(offer);
      assert.ok(start >= 0);
      return { status: 200, body: { model: coherePin.model, provider: 'Cohere',
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ offers: [{ start, end: start + offer.length }] }) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, cost: 0.000375 } } };
    },
  });
  t.after(async () => { await provider.close(); rmSync(dir, { recursive: true, force: true }); });
  await provider.start();
  assert.equal(provider.diagnostics().A, 'ready');
  const run = () => {
    const signal = new AbortController().signal;
    let modelPreviouslyAvailable = false;
    return provider.withStage1(({ model }) => {
      modelPreviouslyAvailable ||= model !== undefined;
      return stage1.parse(unresolved, { signal, model, modelState: provider.diagnostics().A, modelPreviouslyAvailable });
    });
  };
  const parsed = await run();
  assert.equal(parsed.status, 'result');
  assert.equal(parsed.result.status, 'success');
  assert.equal(parsed.result.candidates[0].terms.destinationId, 'EG');
  assert.equal(approvalsChecked, 1);
  assert.deepEqual(await run(), { status: 'budget-rejected' });
  assert.equal(discoveries, 1);
  assert.equal(approvalsChecked, 2);
  assert.equal(approved, 2);
  assert.equal(generated, 1);
});
