import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { compareModels, defaultComparisonCorpus, type ComparisonOutput } from './compare';
import { parseCorpusProvenance, runComparisonCli } from './comparisonCli';
import { defaultComparisonBudget, defaultComparisonModels } from './comparisonModels';

const validOutput: ComparisonOutput = {
  tripType: 'package', origin: 'MOSCOW', destination: 'Antalya',
  departureDate: '2027-05-10', nights: 7, currency: 'RUB', amount: '075000.00',
};

function distinctPackages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...defaultComparisonCorpus[0],
    text: defaultComparisonCorpus[0].text + ' Synthetic variant ' + (index + 1) + '.',
  }));
}

test('default comparison is deterministic and offline', async () => {
  const first = await compareModels();
  assert.deepEqual(first, await compareModels());
  assert.equal(first.mode, 'mock');
  assert.equal(first.models.length, defaultComparisonModels.length);
  assert.equal(first.models[0].schemaValidRate, 1);
  assert.deepEqual(first.models[0].cost, { knownUsd: 0, knownRows: 2, unknownRows: 0 });
});

test('each model sees the same sanitized inputs and reports only aggregate metrics', async () => {
  const inputs: string[][] = [];
  const closed: string[] = [];
  const privateTrace = 'private provider response trace';
  let clock = 0;
  const report = await compareModels({
    corpus: [...defaultComparisonCorpus, { ...defaultComparisonCorpus[0], text: 'Additional synthetic package.' }],
    maxRows: 2,
    concurrency: 1,
  }, {
    now: () => clock++,
    createProvider(model, budget) {
      assert.deepEqual(budget, defaultComparisonBudget);
      const modelInputs: string[] = [];
      inputs.push(modelInputs);
      let count = 0;
      return {
        issueReservation(purpose, input, output) {
          assert.deepEqual(purpose, { caller: 'A', useCase: 'parse-offer' });
          assert.equal(input, budget.maxInputTokens);
          assert.equal(output, budget.maxOutputTokens);
          return { reservationId: 'reservation-' + ++count, maxInputTokens: input, maxOutputTokens: output };
        },
        llm: { async generate(request) {
          modelInputs.push(request.input);
          if (request.budget.reservationId === 'reservation-1') return { status: 'output', value: validOutput };
          if (model.id === defaultComparisonModels[0].id) {
            return { status: 'output', value: { secret: privateTrace } };
          }
          return { status: 'terminal-failure', reason: privateTrace };
        } },
        getReservationCostUsd: id => id === 'reservation-1' ? 0.001 : undefined,
        close: () => { closed.push(model.id); },
      };
    },
  });

  assert.deepEqual(inputs[0], inputs[1]);
  assert.equal(inputs[0].length, 2);
  assert.ok(!inputs[0][0].includes('"expected"'));
  assert.deepEqual(closed, defaultComparisonModels.map(model => model.id));
  assert.equal(report.models[0].counts['invalid-output'], 1);
  assert.equal(report.models[1].counts['terminal-failure'], 1);
  for (const model of report.models) {
    assert.equal(model.schemaValidRate, 0.5);
    assert.deepEqual(model.quality, { matchedFields: 7, expectedFields: 13, rate: 7 / 13 });
    assert.deepEqual(model.cost, { knownUsd: 0.001, knownRows: 1, unknownRows: 1 });
    assert.deepEqual(model.latencyMs, { mean: 1, p95: 1 });
  }
  const json = JSON.stringify(report);
  assert.ok(!json.includes(privateTrace));
  assert.ok(!json.includes('reservation-1'));
  assert.ok(!json.includes('Antalya'));
});

test('respects concurrency and skips generation on denied reservations', async () => {
  let issued = 0;
  let active = 0;
  let peak = 0;
  const report = await compareModels({
    corpus: distinctPackages(5),
    models: [defaultComparisonModels[0]],
    concurrency: 2,
  }, {
    createProvider: () => ({
      issueReservation: (_purpose, maxInputTokens, maxOutputTokens) => ++issued === 1
        ? null : { reservationId: String(issued), maxInputTokens, maxOutputTokens },
      llm: { async generate() {
        peak = Math.max(peak, ++active);
        await delay(1);
        active--;
        return { status: 'output', value: validOutput };
      } },
      getReservationCostUsd: () => undefined,
      close: () => undefined,
    }),
  });
  assert.equal(issued, 5);
  assert.equal(peak, 2);
  assert.equal(report.models[0].counts['budget-rejected'], 1);
  assert.deepEqual(report.models[0].cost, { knownUsd: 0, knownRows: 1, unknownRows: 4 });
});

test('validates corpus and limits before creating providers', async () => {
  const deps = { createProvider: () => { throw new Error('provider should not be created'); } };
  await assert.rejects(compareModels({ concurrency: 9 }, deps), /Invalid comparison/);
  await assert.rejects(compareModels({ corpus: [{ text: 'Hotel https://example.org/private', expected: { nights: 1 } }] }, deps),
    /Invalid comparison/);
});

test('comparison preflight admits the exact nano-USD ceiling at fractional text rates', async () => {
  const models = [{ id: 'fixture/exact', inputUsdPerMillion: 2.007, outputUsdPerMillion: 0.50 }];
  const budget = { ...defaultComparisonBudget, maxRequestUsd: 0.008476672 };
  const report = await compareModels({ models, budget });
  assert.equal(report.models[0].counts.success, 2);
  await assert.rejects(compareModels({ models, budget: { ...budget, maxRequestUsd: 0.008476671 } }),
    /exceeds the per-request limit/);
});

test('preflights every model and closes open providers before any reservation on failure', async () => {
  const first = defaultComparisonModels[0];
  let created = 0;
  let closed = 0;
  let issued = 0;
  const deps = {
    createProvider(model: typeof first) {
      created++;
      if (model.id !== first.id) throw new Error('runtime refused second model');
      return {
        issueReservation: () => { issued++; return null; },
        llm: { generate: async () => { throw new Error('unexpected generate'); } },
        getReservationCostUsd: () => undefined,
        close: () => { closed++; },
      };
    },
  };
  await assert.rejects(compareModels({}, deps), /runtime refused/);
  assert.deepEqual({ created, closed, issued }, { created: 2, closed: 1, issued: 0 });
  await assert.rejects(compareModels({ models: [first, { ...first, id: 'vendor/model:nitro' }] }, deps),
    /Invalid comparison/);
  await assert.rejects(compareModels({ models: [first, { ...first, id: 'vendor/big', inputUsdPerMillion: 100 }] }, deps),
    /per-request limit/);
  assert.equal(created, 2);
});

test('rotates row order and rates only the cohort admitted for every model', async () => {
  const successes = [true, true, true, false];
  const calls: string[] = [];
  const report = await compareModels({
    corpus: distinctPackages(2), concurrency: 1,
  }, {
    createProvider: model => ({
      issueReservation(_purpose, maxInputTokens, maxOutputTokens) {
        calls.push(model.id);
        return successes.shift() ? { reservationId: String(calls.length), maxInputTokens, maxOutputTokens } : null;
      },
      llm: { generate: async () => ({ status: 'output', value: validOutput }) },
      getReservationCostUsd: () => 0,
      close: () => undefined,
    }),
  });
  const [first, second] = defaultComparisonModels.map(model => model.id);
  assert.deepEqual(calls, [first, second, second, first]);
  assert.deepEqual(report.cohort, { matchedRows: 1, excludedRows: 1, complete: false });
  assert.deepEqual(report.models.map(model => model.admittedRows), [1, 2]);
  assert.deepEqual(report.models.map(model => model.quality.rate), [1, 1]);
  assert.ok(report.models.every(model => model.latencyMs !== null));
});

test('empty matched cohort has no schema, quality or latency ranking', async () => {
  let remaining = 1;
  const report = await compareModels({ maxRows: 1 }, {
    createProvider: () => ({
      issueReservation: (_purpose, maxInputTokens, maxOutputTokens) => remaining-- > 0
        ? { reservationId: 'accepted', maxInputTokens, maxOutputTokens } : null,
      llm: { generate: async () => ({ status: 'output', value: validOutput }) },
      getReservationCostUsd: () => 0,
      close: () => undefined,
    }),
  });
  assert.deepEqual(report.cohort, { matchedRows: 0, excludedRows: 1, complete: false });
  for (const model of report.models) {
    assert.equal(model.quality.rate, null);
    assert.equal(model.schemaValidRate, null);
    assert.equal(model.latencyMs, null);
  }
});

test('confirmed zero, confirmed positive and unconfirmed cost stay distinct through output validation', async () => {
  let issued = 0;
  const report = await compareModels({
    corpus: distinctPackages(3),
    models: [defaultComparisonModels[0]], concurrency: 1,
  }, {
    createProvider: () => ({
      issueReservation: (_purpose, maxInputTokens, maxOutputTokens) => ({
        reservationId: String(++issued), maxInputTokens, maxOutputTokens,
      }),
      llm: { generate: async request => request.budget.reservationId === '2'
        ? { status: 'output', value: { ...validOutput, nights: '7' } }
        : { status: 'output', value: validOutput } },
      getReservationCostUsd: id => ({ '1': 0, '2': 0.002 })[id as '1' | '2'],
      close: () => undefined,
    }),
  });
  assert.equal(report.models[0].counts['invalid-output'], 1);
  assert.equal(report.models[0].counts['terminal-failure'], 0);
  assert.equal(report.models[0].schemaValidRate, 2 / 3);
  assert.deepEqual(report.models[0].cost, { knownUsd: 0.002, knownRows: 2, unknownRows: 1 });
});

test('reports public fixture provenance and effective adapter settings without fixture text', async () => {
  const corpusProvenance = { id: '7c463afc-9e9c-47e4-a04e-e49cc895b329', version: 2, approval: 'synthetic' } as const;
  const report = await compareModels({
    corpus: defaultComparisonCorpus, corpusProvenance, maxRows: 1, timeoutMs: 25_000,
  }, {
    createProvider(_model, budget, timeoutMs) {
      assert.equal(budget.maxInputTokens, 4096);
      assert.equal(timeoutMs, 25_000);
      return {
        issueReservation: () => null,
        llm: { generate: async () => { throw new Error('unexpected generate'); } },
        getReservationCostUsd: () => undefined,
        close: () => undefined,
      };
    },
  });
  assert.deepEqual(report.provenance.corpus, { source: 'custom', ...corpusProvenance });
  assert.equal(report.provenance.promptVersion, 1);
  assert.equal(report.provenance.schemaVersion, 1);
  assert.equal(report.provenance.timeoutMs, 25_000);
  assert.equal(report.provenance.budget.maxInputTokens, 4096);
  assert.ok(!JSON.stringify(report).includes('Antalya'));
});

test('custom live corpus requires operator attestation and public versioned identity', () => {
  const id = '7c463afc-9e9c-47e4-a04e-e49cc895b329';
  assert.throws(() => parseCorpusProvenance(true, true), /requires explicit approval/);
  assert.throws(() => parseCorpusProvenance(true, true, id, '1', 'anything'), /requires explicit approval/);
  assert.throws(() => parseCorpusProvenance(true, true, undefined, '1', 'synthetic'), /requires explicit approval/);
  assert.throws(() => parseCorpusProvenance(false, true, id, '1', 'synthetic'), /requires explicit approval/);
  assert.equal(parseCorpusProvenance(false, true), undefined);
  assert.equal(parseCorpusProvenance(true, false), undefined);
  assert.deepEqual(parseCorpusProvenance(true, true, id, '1', 'reviewed-redacted'), {
    id, version: 1, approval: 'reviewed-redacted',
  });
});

test('cooperatively aborted provider calls keep unconfirmed cost unknown', async () => {
  const report = await compareModels({ models: [defaultComparisonModels[0]], maxRows: 1, timeoutMs: 1 }, {
    createProvider: () => ({
      issueReservation: (_purpose, maxInputTokens, maxOutputTokens) => ({
        reservationId: 'unconfirmed', maxInputTokens, maxOutputTokens,
      }),
      llm: { async generate({ signal }) {
        await delay(200, undefined, { signal });
        return { status: 'output', value: validOutput };
      } },
      getReservationCostUsd: () => undefined,
      close: () => undefined,
    }),
  });
  assert.equal(report.models[0].counts.aborted, 1);
  assert.deepEqual(report.models[0].cost, { knownUsd: 0, knownRows: 0, unknownRows: 1 });
});

test('duplicate normalized text cannot skew a cohort between equally accurate fast and slow models', async () => {
  let factories = 0;
  let transportCalls = 0;
  let runtimeDenials = 0;
  const deps = {
    createProvider(model: (typeof defaultComparisonModels)[number]) {
      factories++;
      const activeInputs = new Set<string>();
      const slow = model.id === defaultComparisonModels[1].id;
      return {
        issueReservation: (_purpose: unknown, maxInputTokens: number, maxOutputTokens: number) => ({
          reservationId: 'synthetic-reservation', maxInputTokens, maxOutputTokens,
        }),
        llm: { async generate({ input }: { input: string }) {
          if (activeInputs.has(input)) {
            runtimeDenials++;
            return { status: 'terminal-failure', reason: 'Duplicate request' } as const;
          }
          activeInputs.add(input);
          transportCalls++;
          try {
            if (slow) await delay(10);
            return { status: 'output', value: validOutput } as const;
          } finally {
            activeInputs.delete(input);
          }
        } },
        getReservationCostUsd: () => 0,
        close: () => undefined,
      };
    },
  };
  const text = defaultComparisonCorpus[0].text + ' Hôtel package.';
  const row = { ...defaultComparisonCorpus[0], text };
  for (const duplicate of [text, ' ' + text.normalize('NFD') + ' ']) {
    await assert.rejects(compareModels({
      corpus: [row, { text: duplicate, expected: { nights: 7 } }],
      concurrency: 2,
    }, deps), /duplicate normalized offer text/);
  }
  assert.equal(factories, 0);
  assert.equal(transportCalls, 0);

  const report = await compareModels({ corpus: distinctPackages(2), concurrency: 2 }, deps);
  assert.equal(transportCalls, 4);
  assert.equal(runtimeDenials, 0);
  assert.deepEqual(report.cohort, { matchedRows: 2, excludedRows: 0, complete: true });
  for (const model of report.models) {
    assert.equal(model.admittedRows, 2);
    assert.equal(model.quality.rate, 1);
  }
});

test('live CLI loads a trusted local registry after preflight and pins every factory before dispatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comparison-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, 'models.json');
  const budgetPath = join(dir, 'budget.json');
  const corpusPath = join(dir, 'corpus.json');
  const markerPath = join(dir, 'executed');
  const registryPath = join(dir, 'routes.mjs');
  const invalidPath = join(dir, 'missing-route.mjs');
  const models = [
    { id: 'fixture/a', inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    { id: 'fixture/b', inputUsdPerMillion: 2, outputUsdPerMillion: 3 },
  ];
  const limits = { ...defaultComparisonBudget, maxRequestUsd: 0.02 };
  await Promise.all([
    writeFile(modelsPath, JSON.stringify(models)),
    writeFile(budgetPath, JSON.stringify(limits)),
    writeFile(corpusPath, JSON.stringify(defaultComparisonCorpus)),
    writeFile(registryPath, `
      import { writeFile } from 'node:fs/promises';
      await writeFile(${JSON.stringify(markerPath)}, '');
      export function getVerifiedOpenRouterRoute(model) {
        const i = ${JSON.stringify(models)}.findIndex(entry => entry.id === model);
        return {
          model, provider: 'fixture/endpoint-' + i, version: 'fixture-v1', billing: 'openrouter-credits',
          contextWindowTokens: 8192, maxTotalOutputTokens: 512,
          inputUsdPerMillion: i + 1, outputUsdPerMillion: i + 2,
          verified: () => true, boundInputTokens: () => 1024,
          coversProviderSelector: selector => selector === 'fixture/endpoint-' + i,
          approvePublicSchema: schema => schema.type === 'object',
          supportsSchema: schema => schema.type === 'object',
          approvePublicInput: input => input.includes('travel offer'),
        };
      }
    `),
    writeFile(invalidPath, `
      import { getVerifiedOpenRouterRoute as getRoute } from './routes.mjs';
      export const getVerifiedOpenRouterRoute = model => model === 'fixture/a' ? getRoute(model) : undefined;
    `),
  ]);

  let keyReads = 0;
  let factories = 0;
  let calls = 0;
  let reservations = 0;
  let closed = 0;
  let preflightCalls = 0;
  let admissionsDenied = false;
  const deps: NonNullable<Parameters<typeof runComparisonCli>[1]> = {
    getApiKey() { keyReads++; return 'offline-fixture-key'; },
    async loadAdapter() {
      return ({ model, route, limits, timeoutMs }) => {
        const index = factories++ % models.length;
        assert.equal(route.model, model);
        assert.equal(route.provider, 'fixture/endpoint-' + index);
        assert.equal(route.verifyEndpointSelection(route.provider, model), true);
        assert.equal(route.verifyEndpointSelection('fixture/another-endpoint', model), false);
        assert.equal(route.verifyEndpointSelection(route.provider, 'fixture/another-model'), false);
        assert.equal(route.inputUsdPerMillion, limits.inputUsdPerMillion);
        assert.equal(timeoutMs, 25_000);
        return {
          preflight(purpose, input, maxInputTokens, maxOutputTokens, schema) {
            preflightCalls++;
            assert.equal(purpose.caller, 'A');
            assert.equal(maxInputTokens, limits.maxInputTokens);
            assert.equal(maxOutputTokens, limits.maxOutputTokens);
            assert.ok(schema);
            return route.verified() && route.verifyEndpointSelection(route.provider, model) && route.approvePublicInput(input) &&
              route.approvePublicSchema({ type: 'object' }) && route.boundInputTokens(input) !== undefined;
          },
          issueReservation(_purpose, maxInputTokens, maxOutputTokens, input, schema) {
            reservations++;
            assert.equal(preflightCalls, 4);
            assert.ok(schema);
            assert.equal(route.approvePublicInput(input ?? ''), true);
            return { reservationId: 'fixture', maxInputTokens, maxOutputTokens };
          },
          llm: { generate: async () => {
            if (admissionsDenied && index === 1) return { status: 'budget-rejected' };
            calls++;
            return { status: 'output', value: validOutput };
          } },
          getReservationCostUsd: () => 0,
          close: () => { closed++; },
        };
      };
    },
  };
  const live = ['--live', '--models', modelsPath, '--budget', budgetPath, '--ledger', join(dir, 'budget.sqlite')];
  const args = [...live, '--route-registry', registryPath, '--timeout-ms', '25000'];
  await runComparisonCli(['--route-registry', registryPath, '--dry-run'], deps);
  await assert.rejects(runComparisonCli(live, deps), /absolute local/);
  await assert.rejects(runComparisonCli([...live, '--route-registry', 'routes.mjs'], deps), /absolute local/);
  await assert.rejects(runComparisonCli([...args, '--corpus', corpusPath], deps), /explicit approval/);
  await assert.rejects(runComparisonCli([...args, '--concurrency', '9'], deps), /Invalid comparison/);
  await assert.rejects(runComparisonCli(args, { ...deps, getApiKey: () => undefined }), /Missing comparison key/);
  await assert.rejects(access(markerPath), { code: 'ENOENT' });
  assert.equal(keyReads, 0);

  await assert.rejects(runComparisonCli([...live, '--route-registry', invalidPath], deps));
  assert.equal(factories, 0);
  assert.equal(calls, 0);

  const output = await runComparisonCli(args, deps);
  assert.equal(factories, 2);
  assert.equal(calls, 4);
  assert.equal(reservations, 4);
  assert.equal(closed, 2);
  assert.equal(JSON.parse(output).mode, 'live');
  assert.equal(JSON.parse(output).cohort.matchedRows, 2);
  for (const privateValue of [dir, 'offline-fixture-key', 'fixture/endpoint-0']) {
    assert.ok(!output.includes(privateValue));
  }

  const thenMarkerPath = join(dir, 'custom-then-executed');
  const markThen = 'writeFileSync(' + JSON.stringify(thenMarkerPath) + ', "unexpected then")';
  const badRoutes = [
    "verified: () => 1",
    "coversProviderSelector: () => Promise.reject(new Error('private rejection'))",
    "approvePublicSchema: async () => false",
    "approvePublicInput: async () => { throw new Error('ordinary async rejection'); }",
    "approvePublicInput: () => ({ async then() { " + markThen + "; throw new Error('async then marker'); } })",
    "approvePublicInput: () => ({ get then() { " + markThen + "; throw new Error('then getter marker'); } })",
    "approvePublicInput: () => { const promise = Promise.reject(new Error('native rejection')); " +
      "Object.defineProperty(promise, 'then', { get() { " + markThen + "; throw new Error('native then getter marker'); } }); return promise; }",
    "approvePublicInput: input => !input.includes('Kazan') || Promise.reject(new Error('private rejection'))",
    "boundInputTokens: input => input.includes('Kazan') ? { then(_resolve, reject) { reject(new Error('private rejection')); } } : 1024",
  ];
  for (const [index, override] of badRoutes.entries()) {
    const path = join(dir, 'bad-route-' + index + '.mjs');
    await writeFile(path, `
      import { writeFileSync } from 'node:fs';
      import { getVerifiedOpenRouterRoute as getRoute } from './routes.mjs';
      export const getVerifiedOpenRouterRoute = model =>
        model === 'fixture/b' ? { ...getRoute(model), ${override} } : getRoute(model);
    `);
    const beforeFactories: number = factories;
    const beforeClosed: number = closed;
    await assert.rejects(runComparisonCli([...live, '--route-registry', path, '--timeout-ms', '25000'], deps));
    assert.equal(factories - beforeFactories, closed - beforeClosed);
    assert.equal(reservations, 4);
    assert.equal(calls, 4);
    await assert.rejects(access(thenMarkerPath), { code: 'ENOENT' });
  }

  const asyncGetter = join(dir, 'async-getter.mjs');
  await writeFile(asyncGetter, "export const getVerifiedOpenRouterRoute = async () => { throw new Error('private rejection'); };");
  await assert.rejects(runComparisonCli([...live, '--route-registry', asyncGetter], deps));
  assert.equal(reservations, 4);

  admissionsDenied = true;
  preflightCalls = 0;
  const denied = JSON.parse(await runComparisonCli(args, deps));
  assert.equal(denied.models[1].counts['budget-rejected'], 2);
  assert.equal(denied.models[1].admittedRows, 0);
  assert.deepEqual(denied.cohort, { matchedRows: 0, excludedRows: 2, complete: false });
});

test('standalone CLI redacts fatal rejections and bounds provider cleanup under strict mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comparison-fatal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const models = join(dir, 'models.json');
  const budget = join(dir, 'budget.json');
  const registry = join(dir, 'routes.mjs');
  const adapter = join(dir, 'index.js');
  const openedAndClosed = join(dir, 'adapter-closed');
  const reservationMarker = join(dir, 'reserved');
  const transportMarker = join(dir, 'transport');
  const tracePath = join(dir, 'lifecycle');
  const cli = join(dir, 'comparisonCli.js');
  const source = await readFile(require.resolve('./comparisonCli'), 'utf8');
  const { outputText } = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  });
  await Promise.all([
    writeFile(cli, outputText),
    symlink(dirname(dirname(require.resolve('zod/package.json'))), join(dir, 'node_modules'), 'dir'),
    writeFile(join(dir, 'compare.js'), 'module.exports = require(' + JSON.stringify(require.resolve('./compare')) + ');'),
    writeFile(join(dir, 'comparisonModels.js'),
      'module.exports = require(' + JSON.stringify(require.resolve('./comparisonModels')) + ');'),
    writeFile(models, JSON.stringify(defaultComparisonModels)),
    writeFile(budget, JSON.stringify(defaultComparisonBudget)),
    writeFile(registry, `
      export function getVerifiedOpenRouterRoute(model) {
        return {
          model, provider: 'fixture/endpoint', version: 'fixture-v1', billing: 'openrouter-credits',
          contextWindowTokens: 8192, maxTotalOutputTokens: 512,
          inputUsdPerMillion: model.startsWith('openai/') ? 0.15 : 0.25,
          outputUsdPerMillion: model.startsWith('openai/') ? 0.6 : 1.5,
          coversProviderSelector: () => true, verified: () => true,
          supportsSchema: () => true, approvePublicSchema: () => true, boundInputTokens: () => 1024,
          approvePublicInput(input) {
            if (process.env.COMPARISON_FIXTURE_MODE && input !== 'fixture-fatal-recheck') return true;
            const promise = Promise.reject(new Error('synthetic-rejection-marker'));
            Object.defineProperty(promise, 'constructor', {
              configurable: false,
              get() { throw new Error('synthetic-constructor-marker'); },
            });
            return promise;
          },
        };
      }
    `),
    writeFile(adapter, `
      const { appendFileSync, writeFileSync } = require('node:fs');
      const trace = event => appendFileSync(${JSON.stringify(tracePath)}, event + '\\n');
      const mode = process.env.COMPARISON_FIXTURE_MODE;
      if (mode) process.once('exit', () => trace('exit-ms:' + performance.now()));
      exports.createOpenRouterStructuredLlm = ({ route, model }) => {
        const name = model.startsWith('openai/') ? 'first' : 'second';
        const reservation = { reservationId: 'fixture', maxInputTokens: 4096, maxOutputTokens: 512 };
        return {
          preflight: (_purpose, input) => route.approvePublicInput(input),
          async issueReservation() {
            writeFileSync(${JSON.stringify(reservationMarker)}, '');
            trace('reserve:' + name);
            trace('authorize:' + name);
            if (name === 'second') {
              await new Promise(resolve => setImmediate(resolve));
              trace('fatal-recheck');
              route.approvePublicInput('fixture-fatal-recheck');
              await new Promise(resolve => setTimeout(resolve, 30));
              trace('reservation-returned');
            }
            return reservation;
          },
          llm: { generate({ signal }) {
            writeFileSync(${JSON.stringify(transportMarker)}, '');
            trace('transport:' + name);
            return new Promise(resolve => {
              signal.addEventListener('abort', () => {
                trace('abort:' + name);
                trace('abort-ms:' + performance.now());
                if (mode === 'cooperative') {
                  trace('settle:' + name);
                  resolve({ status: 'output', value: {} });
                }
              }, { once: true });
            });
          } },
          getReservationCostUsd: () => 0,
          close: () => {
            trace('close:' + name);
            writeFileSync(${JSON.stringify(openedAndClosed)}, '');
          },
        };
      };
    `),
  ]);

  const runChild = (mode?: string) => spawnSync(process.execPath, [
    '--unhandled-rejections=strict', '--require', require.resolve('tsx/cjs'), cli,
    '--live', '--models', models, '--budget', budget, '--ledger', join(dir, 'ledger.sqlite'),
    '--route-registry', registry,
  ], {
    encoding: 'utf8', env: {
      OPENROUTER_COMPARISON_API_KEY: 'synthetic-credential',
      ...(mode ? { COMPARISON_FIXTURE_MODE: mode } : {}),
    }, timeout: 3_000,
  });
  const result = runChild();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Comparison failed. Check --help, input files, and the live adapter and key configuration.\n');
  await access(openedAndClosed);
  await Promise.all([
    assert.rejects(access(reservationMarker), { code: 'ENOENT' }),
    assert.rejects(access(transportMarker), { code: 'ENOENT' }),
  ]);

  for (const mode of ['cooperative', 'stubborn']) {
    await writeFile(tracePath, '');
    const late = runChild(mode);
    assert.ifError(late.error);
    assert.equal(late.status, 1);
    assert.equal(late.stdout, '');
    assert.equal(late.stderr, result.stderr);
    const trace = (await readFile(tracePath, 'utf8')).trim().split('\n');
    assert.deepEqual(trace.filter(event => event.startsWith('reserve:')), ['reserve:first', 'reserve:second']);
    assert.deepEqual(trace.filter(event => event.startsWith('authorize:')), ['authorize:first', 'authorize:second']);
    assert.deepEqual(trace.filter(event => event.startsWith('transport:')), ['transport:first']);
    assert.ok(trace.indexOf('transport:first') < trace.indexOf('fatal-recheck'));
    assert.ok(trace.includes('abort:first'));
    assert.ok(trace.includes('reservation-returned'));
    assert.deepEqual(trace.filter(event => event.startsWith('close:')).sort(), ['close:first', 'close:second']);
    assert.equal(trace.includes('settle:first'), mode === 'cooperative');
    if (mode === 'stubborn') {
      const millis = (label: string) => Number(trace.find(event => event.startsWith(label))?.slice(label.length));
      assert.ok(millis('exit-ms:') - millis('abort-ms:') >= 225);
    }
  }

  const imported = spawnSync(process.execPath, [
    '--unhandled-rejections=strict', '--require', require.resolve('tsx/cjs'), '--eval',
    'const events = ["uncaughtException", "unhandledRejection"];' +
      'const before = events.map(name => process.listenerCount(name));' +
      'require(' + JSON.stringify(cli) + ');' +
      'if (events.some((name, index) => process.listenerCount(name) !== before[index])) process.exit(2);',
  ], { encoding: 'utf8', env: {}, timeout: 10_000 });
  assert.ifError(imported.error);
  assert.equal(imported.status, 0);
  assert.equal(imported.stderr, '');
});
