import { record } from './openRouter';

export const coherePin = Object.freeze({
  model: 'cohere/command-a-plus',
  provider: 'cohere/fp8',
  version: 'command-a-plus-05-2026',
  billableInputTokens: 128_000,
  contextWindowTokens: 192_000,
  inputUsdPerMillion: 0.30,
  outputUsdPerMillion: 1.50,
});

export const cohereCatalogMaxAgeMs = 5 * 60_000;

export interface CohereCatalogSnapshot {
  model: unknown;
  zdr: unknown;
  /** Earliest effective observation time of the two documents, in UTC epoch milliseconds. */
  observedAt: number;
}

export type AcquireCohereCatalog = (signal: AbortSignal) => Promise<CohereCatalogSnapshot>;

const base = 'https://openrouter.ai/api/v1';

async function publicDocument(url: string, signal: AbortSignal, now: () => number) {
  const startedAt = now();
  const response = await fetch(url, { signal, redirect: 'error', headers: { 'Cache-Control': 'no-cache' } });
  if (!response.ok || !response.body) throw new Error('Public OpenRouter catalog unavailable');
  const age = Number(response.headers.get('age') ?? 0);
  const date = response.headers.get('date');
  const observedAt = Number.isSafeInteger(age) && age >= 0
    ? Math.min(startedAt - age * 1000, date === null ? startedAt : Date.parse(date))
    : NaN;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8_000_000) throw new Error('Public OpenRouter catalog exceeds byte limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, observedAt };
}

export async function acquirePublicCohereCatalog(signal: AbortSignal, now = Date.now): Promise<CohereCatalogSnapshot> {
  const [model, zdr] = await Promise.all([
    publicDocument(`${base}/models/${coherePin.model}/endpoints`, signal, now),
    publicDocument(`${base}/endpoints/zdr`, signal, now),
  ]);
  return { model: model.value, zdr: zdr.value, observedAt: Math.min(model.observedAt, zdr.observedAt) };
}

function singlePinnedEndpoint(rows: unknown, modelScoped: boolean) {
  if (!Array.isArray(rows)) return undefined;
  const matches = rows.map(record).filter(row => typeof row?.tag === 'string'
    && row.tag.startsWith(coherePin.provider) && (modelScoped || row.model_id === coherePin.model));
  return matches.length === 1 && matches[0]?.tag === coherePin.provider ? matches[0] : undefined;
}

function expectedVersion(value: unknown): boolean {
  return value === undefined || value === coherePin.version || value === `cohere/${coherePin.version}`;
}

function eligible(row: Record<string, unknown> | undefined): boolean {
  if (!row) return false;
  const price = record(row.pricing);
  const parameters = row.supported_parameters;
  return row.model_id === coherePin.model && row.provider_name === 'Cohere'
    && row.name === `Cohere | cohere/${coherePin.version}`
    && expectedVersion(row.version) && expectedVersion(row.model_version)
    && row.status === 0 && row.quantization === 'fp8' && row.service_tier === null
    && (row.safety_retention === undefined || row.safety_retention === false)
    && row.context_length === coherePin.contextWindowTokens
    && row.max_prompt_tokens === coherePin.billableInputTokens && row.max_completion_tokens === 64_000
    && Array.isArray(parameters)
    && ['structured_outputs', 'response_format', 'max_tokens', 'reasoning'].every(value => parameters.includes(value))
    && !!price && price.prompt === '0.0000003' && price.completion === '0.0000015'
    && (price.input_cache_read === undefined || price.input_cache_read === '0.00000015')
    && (price.discount === undefined || price.discount === 0)
    && Object.keys(price).every(key => ['prompt', 'completion', 'input_cache_read', 'discount'].includes(key));
}

export function cohereCatalogEligible(snapshot: CohereCatalogSnapshot): boolean {
  const model = record(record(snapshot.model)?.data);
  if (model?.id !== coherePin.model || !expectedVersion(model.version) || !expectedVersion(model.model_version)) return false;
  const endpoint = singlePinnedEndpoint(model.endpoints, true);
  const zdr = singlePinnedEndpoint(record(snapshot.zdr)?.data, false);
  return eligible(endpoint) && eligible(zdr) && zdr?.safety_retention === false;
}

function replyModelMatches(value: unknown): boolean {
  return value === coherePin.model || value === `cohere/${coherePin.version}`;
}

function replyRouteMatches(reply: Record<string, unknown> | undefined): boolean {
  if (reply?.openrouter_metadata == null) return true;
  const metadata = record(reply.openrouter_metadata);
  if (!metadata || (metadata.requested !== undefined && metadata.requested !== coherePin.model)
    || (metadata.attempt !== undefined && metadata.attempt !== 1)
    || (metadata.is_byok !== undefined && metadata.is_byok !== false)) return false;
  if (metadata.endpoints === undefined) return true;
  const available = record(metadata.endpoints)?.available;
  if (!Array.isArray(available)) return false;
  // Unselected entries are candidate inventory, not evidence of where the call ran.
  const selected = available.map(record).filter(row => row?.selected === true);
  return selected.length <= 1 && selected.every(row => row?.provider === 'Cohere' && replyModelMatches(row.model)
    && (row.tag === undefined || row.tag === coherePin.provider) && (row.provider_tag === undefined || row.provider_tag === coherePin.provider)
    && expectedVersion(row.version) && expectedVersion(row.model_version)
    && (row.service_tier == null || row.service_tier === 'default'));
}

export function cohereReplyMatches(body: unknown, success: boolean): boolean {
  const reply = record(body);
  const usage = record(reply?.usage);
  const reasoning = record(usage?.completion_tokens_details)?.reasoning_tokens;
  const tools = usage?.server_tool_use_details;
  const toolCounts = record(tools);
  const noTools = tools == null || (toolCounts !== undefined && Object.values(toolCounts).every(count => count === 0));
  return (reply?.model == null ? !success : replyModelMatches(reply.model))
    && (reply?.provider === undefined || reply.provider === 'Cohere')
    && (reply?.provider_tag === undefined || reply.provider_tag === coherePin.provider)
    && expectedVersion(reply?.version) && expectedVersion(reply?.model_version)
    && (reply?.service_tier == null || reply.service_tier === 'default')
    && noTools && replyRouteMatches(reply)
    && (reasoning === undefined || reasoning === 0);
}
