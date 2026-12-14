import { z } from 'zod';
import { addAbortListener } from 'node:events';
import { id, positiveCount } from './common';

const caller = z.discriminatedUnion('caller', [
  z.strictObject({ caller: z.literal('A'), useCase: z.literal('parse-offer') }),
  z.strictObject({ caller: z.literal('F'), useCase: z.literal('interpret-search-profile') }),
]);
const budget = z.strictObject({
  reservationId: id,
  maxInputTokens: positiveCount,
  maxOutputTokens: positiveCount,
});
export interface StructuredLlmRequest {
  purpose: z.infer<typeof caller>;
  budget: z.infer<typeof budget>;
  input: string;
  signal: AbortSignal;
}

export type StructuredLlmResponse =
  | { status: 'output'; value: unknown }
  | { status: 'budget-rejected' }
  | { status: 'retryable-failure' | 'terminal-failure'; reason: string };

export interface StructuredLlm {
  generate(request: StructuredLlmRequest, schema: z.ZodType): Promise<StructuredLlmResponse>;
}

export type StructuredLlmResult<T> =
  | { status: 'success'; value: T }
  | Exclude<StructuredLlmResponse, { status: 'output' }>
  | { status: 'invalid-output'; issues: readonly z.core.$ZodIssue[] }
  | { status: 'aborted' };

export async function abortable<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  const cancellation = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(new Error('LLM operation cancelled')));
  });
  try {
    const run = async () => action();
    return await Promise.race([cancellation, run()]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function runStructuredLlm<T>(
  llm: StructuredLlm, request: StructuredLlmRequest, schema: z.ZodType<T>,
): Promise<StructuredLlmResult<T>> {
  if (request.signal.aborted) return { status: 'aborted' };
  if (!budget.safeParse(request.budget).success) return { status: 'budget-rejected' };
  if (!caller.safeParse(request.purpose).success) return { status: 'terminal-failure', reason: 'Invalid LLM purpose' };

  try {
    const response = await llm.generate(request, schema);
    if (request.signal.aborted) return { status: 'aborted' };
    if (response.status !== 'output') return response;
    const parsed = await abortable(request.signal, () => schema.safeParseAsync(response.value));
    if (request.signal.aborted) return { status: 'aborted' };
    return parsed.success ? { status: 'success', value: parsed.data } : { status: 'invalid-output', issues: parsed.error.issues };
  } catch {
    if (request.signal.aborted) return { status: 'aborted' };
    return { status: 'retryable-failure', reason: 'Structured LLM call failed' };
  }
}
