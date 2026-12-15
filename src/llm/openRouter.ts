import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';

const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
export const usdScale = 1_000_000_000;

/** Scale the decimal represented by a JSON number without binary multiplication error. */
export function scaleDecimal(value: number, decimalPlaces: number, roundUp: boolean): number {
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const [integer, fraction = ''] = mantissa.split('.');
  const digits = BigInt(integer + fraction);
  const shift = decimalPlaces + Number(exponent) - fraction.length;
  if (shift >= 0) return Number(digits * 10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  const rounded = roundUp && digits % divisor !== 0n ? 1n : 0n;
  return Number(digits / divisor + rounded);
}

export type OpenRouterTransport = (request: {
  url: string; body: string; apiKey: string; signal: AbortSignal; maxResponseBytes: number;
}) => Promise<{ status: number; body: unknown }>;

export const httpsTransport: OpenRouterTransport = async ({ body, apiKey, signal, maxResponseBytes }) => {
  // One HTTPS request on a fresh connection, with no redirects, pooling or SDK retries.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const pending = request(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      signal,
      agent: false,
    }, resolve);
    pending.on('error', reject);
    pending.end(body);
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes) throw new Error('LLM response exceeds byte limit');
    chunks.push(chunk);
  }
  return { status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
};

export function complete(transport: OpenRouterTransport, apiKey: string, body: string,
  signal: AbortSignal, maxResponseBytes: number) {
  return transport({ url: endpoint, body, apiKey, signal, maxResponseBytes });
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function reconcile(body: unknown, success: boolean, inputMax: number, outputMax: number,
  ceiling: number, tokenCost: (input: number, output: number) => number) {
  const envelope = record(body);
  const usage = record(envelope?.usage);
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const reported = usage?.cost;
  const promptDetails = record(usage?.prompt_tokens_details);
  const completionDetails = record(usage?.completion_tokens_details);
  const cacheWrite = promptDetails?.cache_write_tokens;
  const reasoning = completionDetails?.reasoning_tokens;
  const extraModalities = [promptDetails?.audio_tokens, promptDetails?.video_tokens,
    completionDetails?.audio_tokens, completionDetails?.image_tokens];
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const tokensValid = count(input) && count(output) && input <= inputMax && output <= outputMax;
  const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? scaleDecimal(Math.min(value, 1_000_000), 9, true) : undefined;
  const reportedCost = money(reported);
  const details = record(usage?.cost_details);
  const upstreamTotals = [details?.upstream_inference_cost, usage?.upstream_inference_cost, envelope?.upstream_inference_cost];
  const upstreamParts = [details?.upstream_inference_prompt_cost, details?.upstream_inference_completions_cost];
  const upstreamBreakdown = upstreamParts.reduce<number>((total, value) => total + (money(value) ?? 0), 0);
  const upstreamAggregate = Math.max(...upstreamTotals.map(value => money(value) ?? 0));
  const upstreamCost = Math.max(upstreamAggregate, upstreamBreakdown);
  const byok = [envelope?.is_byok, usage?.is_byok, details?.is_byok].some(marker => marker !== undefined && marker !== false);
  const malformedBilling = (reported !== undefined && reportedCost === undefined)
    || (usage?.cost_details != null && !details)
    || [...upstreamTotals, ...upstreamParts].some(value => value != null && money(value) === undefined);
  // Itemized credit-billing costs are informational and must fit inside the reported charge.
  // A positive upstream aggregate is outside this endpoint's credit-only accounting contract.
  const upstreamMismatch = upstreamAggregate > 0
    || (upstreamBreakdown > 0 && (reportedCost === undefined || upstreamBreakdown > reportedCost + 1));
  const inconsistentTokens = [input, output, usage?.total_tokens].some(value => value !== undefined && !count(value))
    || (tokensValid && ((usage?.total_tokens !== undefined && usage.total_tokens !== input + output)
      || (success && (input === 0 || output === 0))));
  const breach = (count(input) && input > inputMax) || (count(output) && output > outputMax)
    || byok || malformedBilling || upstreamMismatch || inconsistentTokens
    || (cacheWrite !== undefined && cacheWrite !== 0)
    || extraModalities.some(tokens => tokens !== undefined && tokens !== 0)
    || (reasoning !== undefined && (!count(reasoning) || !count(output) || reasoning > output))
    || (reportedCost !== undefined && (reportedCost > ceiling
      || (tokensValid && reportedCost > tokenCost(input, output))));
  const confirmed = !breach && tokensValid && (!success || (input > 0 && output > 0)) && reportedCost !== undefined
    && usage?.total_tokens === input + output && reportedCost <= tokenCost(input, output);
  const uncertainBillingMode = byok || malformedBilling || upstreamMismatch;
  const conservativeCost = (reportedCost ?? 0) + (uncertainBillingMode ? upstreamCost : 0);
  return {
    cost: confirmed ? reportedCost : Math.max(ceiling, conservativeCost, upstreamCost),
    confirmed,
    breach,
  };
}

export function outputText(body: unknown): string | undefined {
  const choices = record(body)?.choices;
  if (!Array.isArray(choices) || choices.length !== 1) return undefined;
  const choice = record(choices[0]);
  const message = record(choice?.message);
  if (choice?.finish_reason !== 'stop' || message?.refusal || message?.tool_calls) return undefined;
  return typeof message?.content === 'string' ? message.content : undefined;
}
