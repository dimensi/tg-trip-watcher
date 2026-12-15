import { writeSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { extname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { parseArgs, types } from 'node:util';
import { compareModels, ComparisonOutputSchema, CustomCorpusProvenanceSchema, type ComparisonOptions, type ComparisonProvider } from './compare';
import {
  ComparisonBudgetSchema, ComparisonModelsSchema, type ComparisonBudget, type ComparisonModel,
} from './comparisonModels';

const help = `Usage: tsx src/llm/comparisonCli.ts [options]

Default and --dry-run use a deterministic all-null mock and a synthetic corpus.
--corpus PATH       JSON array of up to 100 distinct single-offer rows {text, expected}.
                    Include only offer facts. Remove contact details, URLs,
                    private identifiers and traveler data. expected is a
                    partial object with tripType (flight, hotel, package), origin,
                    destination, departureDate (YYYY-MM-DD), nights (integer),
                    currency (ISO code), amount (decimal string), or null per field.
--corpus-id UUID    Stable public fixture UUID for repeat runs.
--corpus-version N  Increment when rows or annotations change.
--corpus-approval VALUE
                    Required for custom live files with UUID and version.
                    Use synthetic for invented fixtures or reviewed-redacted
                    after the invoking operator reviews the file for public
                    offer facts and removes all private data.
--models PATH       JSON array of {id,inputUsdPerMillion,outputUsdPerMillion}.
                    Use plain model IDs or :free. Defaults are in comparisonModels.ts.
--budget PATH       JSON object with maxInputTokens, maxOutputTokens,
                    maxRequestUsd, maxDailyUsd and maxMonthlyUsd.
--max-rows N        Use the first N rows (1–100).
--concurrency N     Concurrent rows across all models (1–8, default 2).
--timeout-ms N      Per-call cooperative timeout (1–120000, default 30000).
--live              Requires --models, --budget, --ledger, --route-registry,
                    and a dedicated OPENROUTER_COMPARISON_API_KEY.
--route-registry /absolute/local/verified-routes.mjs
                    Trusted local executable module with named
                    getVerifiedOpenRouterRoute(model). Supply verified endpoint,
                    account, privacy, pricing, schema and token policies for
                    every selected model. The synchronous route getter must
                    provide coversProviderSelector(selector), attesting that all
                    eligible endpoints for that exact selector are covered.
                    Supply synchronous route callbacks, including
                    approvePublicSchema(schema), and attest OpenRouter credits
                    billing. Load only for an approved live run.
--ledger PATH       Persistent comparison SQLite ledger shared by all models.

Quality, schema rate and latency use rows admitted for every model.
Admitted failures count as zero field matches. Empty cohorts report null rates.
Cost and outcomes cover the entire selected corpus.
Input token limits must also cover adapter request framing and schema.
`;

async function readJson(path: string): Promise<unknown> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1_048_576) throw new Error('Invalid comparison file');
    const buffer = Buffer.alloc(1_048_577);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error('Comparison file changed');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead)) as unknown;
  } finally {
    await file.close();
  }
}

// Keep the standalone comparison buildable before the sibling runtime is merged.
const nativePromiseThen = Promise.prototype.then;

function drainNativeRejection(value: unknown): void {
  if (!types.isPromise(value)) return;
  try {
    void nativePromiseThen.call(value, undefined, () => undefined);
  } catch {
    // An incompatible Promise subclass still fails closed at the call site.
  }
}

function synchronousApproval(check: () => unknown): boolean {
  try {
    const value = check();
    drainNativeRejection(value);
    return value === true;
  } catch {
    return false;
  }
}

const callback = <Args extends unknown[]>() => z.custom<(...args: Args) => unknown>(value => {
  if (typeof value === 'function') return true;
  drainNativeRejection(value);
  return false;
});
type JsonSchema = z.core.JSONSchema.JSONSchema;

const routeSchema = z.object({
  model: z.string(),
  provider: z.string().min(1),
  version: z.string().regex(/^[\w.-]{1,64}$/),
  contextWindowTokens: z.int().min(1).max(1_100_000),
  maxTotalOutputTokens: z.int().min(1).max(100_000),
  billing: z.literal('openrouter-credits'),
  inputUsdPerMillion: z.number().nonnegative(),
  outputUsdPerMillion: z.number().nonnegative(),
  coversProviderSelector: callback<[string]>(),
  verified: callback<[]>(),
  boundInputTokens: callback<[string]>(),
  supportsSchema: callback<[JsonSchema]>(),
  approvePublicSchema: callback<[JsonSchema]>(),
  approvePublicInput: callback<[string]>(),
});

function verifiedRoute(value: unknown) {
  drainNativeRejection(value);
  if (value !== null && typeof value === 'object' && 'then' in value) {
    throw new Error('Route registry getter must return a synchronous route');
  }
  const { coversProviderSelector, verified, boundInputTokens, supportsSchema,
    approvePublicSchema, approvePublicInput, ...metadata } = routeSchema.parse(value);
  return {
    ...metadata,
    verified: () => synchronousApproval(verified),
    verifyEndpointSelection(selector: string, model: string): boolean {
      return selector === metadata.provider && model === metadata.model &&
        synchronousApproval(() => coversProviderSelector(selector));
    },
    boundInputTokens(request: string) {
      try {
        const bound = boundInputTokens(request);
        drainNativeRejection(bound);
        return typeof bound === 'number' && Number.isSafeInteger(bound) && bound > 0 ? bound : undefined;
      } catch {
        return undefined;
      }
    },
    supportsSchema: (schema: JsonSchema) => synchronousApproval(() => supportsSchema(structuredClone(schema))),
    approvePublicSchema: (schema: JsonSchema) => synchronousApproval(() => approvePublicSchema(structuredClone(schema))),
    approvePublicInput: (input: string) => synchronousApproval(() => approvePublicInput(input)),
  };
}
type VerifiedRoute = ReturnType<typeof verifiedRoute>;

// TypeScript's CommonJS emit rewrites import() to require(). Keep the registry
// loader native so local ESM, including top-level await, works in both builds.
const importRegistry = new Function('url', 'return import(url)') as (url: string) => Promise<{
  getVerifiedOpenRouterRoute?: (model: string) => unknown;
}>;

async function loadRoutes(path: string, models: readonly ComparisonModel[], budget: ComparisonBudget) {
  if (!(await stat(path)).isFile()) throw new Error('Invalid route registry');
  const { getVerifiedOpenRouterRoute } = await importRegistry(pathToFileURL(path).href);
  if (typeof getVerifiedOpenRouterRoute !== 'function') throw new Error('Invalid route registry export');
  const schema = z.toJSONSchema(ComparisonOutputSchema, { io: 'input' });
  const routes = new Map<string, VerifiedRoute>();
  for (const model of models) {
    const route = verifiedRoute(getVerifiedOpenRouterRoute(model.id));
    if (route.model !== model.id || route.inputUsdPerMillion !== model.inputUsdPerMillion ||
      route.outputUsdPerMillion !== model.outputUsdPerMillion || route.maxTotalOutputTokens < budget.maxOutputTokens ||
      route.contextWindowTokens <= budget.maxOutputTokens || route.verified() !== true ||
      !route.verifyEndpointSelection(route.provider, model.id) ||
      route.supportsSchema(schema) !== true || route.approvePublicSchema(schema) !== true) {
      throw new Error('A selected model lacks a compatible verified route');
    }
    routes.set(model.id, route);
  }
  return routes;
}

type CreateOpenRouterStructuredLlm = (options: {
  apiKey: string;
  dbPath: string;
  model: string;
  timeoutMs: number;
  route: VerifiedRoute;
  limits: ComparisonBudget & Pick<ComparisonModel, 'inputUsdPerMillion' | 'outputUsdPerMillion'>;
}) => ComparisonProvider;

const corpusApprovalError = 'A custom live corpus requires explicit approval, a public UUID and a version';

export function parseCorpusProvenance(
  hasCorpus: boolean, live: boolean, id?: string, version?: string, approval?: string,
): ComparisonOptions['corpusProvenance'] {
  const hasProvenance = id !== undefined || version !== undefined || approval !== undefined;
  if ((!hasCorpus && hasProvenance) || (live && hasCorpus && !approval)) throw new Error(corpusApprovalError);
  if (!hasProvenance) return undefined;
  const provenance = CustomCorpusProvenanceSchema.safeParse({ id, version: Number(version), approval });
  if (!provenance.success) throw new Error(corpusApprovalError);
  return provenance.data;
}

async function loadAdapter(): Promise<CreateOpenRouterStructuredLlm> {
  const adapterEntry = './index';
  const { createOpenRouterStructuredLlm } = await import(adapterEntry) as {
    createOpenRouterStructuredLlm: CreateOpenRouterStructuredLlm;
  };
  if (typeof createOpenRouterStructuredLlm !== 'function') throw new Error('OpenRouter comparison adapter unavailable');
  return createOpenRouterStructuredLlm;
}

export async function runComparisonCli(args: string[], dependencies = {
  getApiKey: () => process.env.OPENROUTER_COMPARISON_API_KEY,
  loadAdapter,
}, signal?: AbortSignal): Promise<string> {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' },
    'dry-run': { type: 'boolean' },
    live: { type: 'boolean' },
    corpus: { type: 'string' },
    'corpus-id': { type: 'string' },
    'corpus-version': { type: 'string' },
    'corpus-approval': { type: 'string' },
    models: { type: 'string' },
    budget: { type: 'string' },
    ledger: { type: 'string' },
    'route-registry': { type: 'string' },
    'max-rows': { type: 'string' },
    concurrency: { type: 'string' },
    'timeout-ms': { type: 'string' },
  } });
  if (values.help) return help;
  const registryPath = values['route-registry'];
  const ledger = values.ledger;
  if (values.live && (values['dry-run'] || !values.models || !values.budget || !ledger ||
    ledger === ':memory:' || ledger.startsWith('file:') ||
    !registryPath || !isAbsolute(registryPath) || extname(registryPath) !== '.mjs')) {
    throw new Error('Live comparison requires models, budget, a persistent ledger and an absolute local .mjs route registry');
  }

  const corpusProvenance = parseCorpusProvenance(
    !!values.corpus, !!values.live, values['corpus-id'], values['corpus-version'], values['corpus-approval'],
  );
  const options: ComparisonOptions = {
    corpusProvenance,
    corpus: values.corpus ? await readJson(values.corpus) as ComparisonOptions['corpus'] : undefined,
    models: values.models ? ComparisonModelsSchema.parse(await readJson(values.models)) : undefined,
    budget: values.budget ? ComparisonBudgetSchema.parse(await readJson(values.budget)) : undefined,
    maxRows: values['max-rows'] === undefined ? undefined : Number(values['max-rows']),
    concurrency: values.concurrency === undefined ? undefined : Number(values.concurrency),
    timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
  };

  if (!values.live || !registryPath || !ledger) return JSON.stringify(await compareModels(options), null, 2) + '\n';

  let routes: Map<string, VerifiedRoute>;
  let createOpenRouterStructuredLlm: CreateOpenRouterStructuredLlm;
  let apiKey: string;
  const dbPath = resolve(ledger);
  const report = await compareModels(options, {
    signal,
    async prepare(models, budget) {
      signal?.throwIfAborted();
      apiKey = dependencies.getApiKey()?.trim() ?? '';
      if (!apiKey) throw new Error('Missing comparison key');
      createOpenRouterStructuredLlm = await dependencies.loadAdapter();
      signal?.throwIfAborted();
      routes = await loadRoutes(registryPath, models, budget);
    },
    createProvider({ id, inputUsdPerMillion, outputUsdPerMillion }, budget, timeoutMs) {
      const route = routes.get(id);
      if (!route) throw new Error('Missing verified route for comparison model');
      const provider = createOpenRouterStructuredLlm({
        apiKey, dbPath, model: id, timeoutMs, route, limits: { ...budget, inputUsdPerMillion, outputUsdPerMillion },
      });
      if (typeof provider.preflight !== 'function') {
        provider.close();
        throw new Error('OpenRouter comparison adapter lacks request preflight');
      }
      return provider;
    },
  });
  return JSON.stringify({ ...report, mode: 'live', provenance: {
    ...report.provenance, routing: 'registry-attested coverage of every endpoint eligible for each provider selector',
  } }, null, 2) + '\n';
}

if (require.main === module) {
  const genericFailure = 'Comparison failed. Check --help, input files, and the live adapter and key configuration.';
  let reported = false;
  function reportFailure(message: string): void {
    if (reported) return;
    reported = true;
    writeSync(2, message + '\n');
  }

  const controller = new AbortController();
  const completion = Promise.resolve().then(() => runComparisonCli(process.argv.slice(2), undefined, controller.signal))
    .then(output => {
      if (!controller.signal.aborted) process.stdout.write(output);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error && error.message === corpusApprovalError ? corpusApprovalError : genericFailure;
      reportFailure(message);
      process.exitCode = 1;
    });

  // A hostile Promise can defeat rejection draining. Abort and close providers
  // before exiting, but bound the wait for a transport that ignores cancellation.
  const fatal = () => {
    if (controller.signal.aborted) return;
    process.exitCode = 1;
    const exit = () => process.exit(1);
    setTimeout(exit, 250);
    try {
      reportFailure(genericFailure);
    } finally {
      controller.abort();
      void completion.then(exit, exit);
    }
  };
  process.on('uncaughtException', fatal);
  // Strict mode emits this event after a handled uncaught rejection.
  process.on('unhandledRejection', fatal);
}
