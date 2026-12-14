import { z } from 'zod';
import { scaleDecimal } from './openRouter';

export const ComparisonModelsSchema = z.array(z.strictObject({
  id: z.string().max(150).regex(/^[\w.-]+\/[\w.-]+(?::free)?$/)
    .refine(id => !/^openrouter\//i.test(id)),
  inputUsdPerMillion: z.number().nonnegative().max(10_000),
  outputUsdPerMillion: z.number().nonnegative().max(10_000),
})).min(1).max(8).refine(models => new Set(models.map(model => model.id)).size === models.length);

export type ComparisonModel = z.infer<typeof ComparisonModelsSchema>[number];

// Standard text rates from the public catalog. Override with current rates before a live run.
// https://openrouter.ai/openai/gpt-4o-mini
// https://openrouter.ai/google/gemini-3.1-flash-lite
export const defaultComparisonModels: readonly ComparisonModel[] = [
  { id: 'openai/gpt-4o-mini', inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 },
  { id: 'google/gemini-3.1-flash-lite', inputUsdPerMillion: 0.25, outputUsdPerMillion: 1.5 },
];

export const ComparisonBudgetSchema = z.strictObject({
  maxInputTokens: z.int().min(1).max(16_384),
  maxOutputTokens: z.int().min(1).max(4_096),
  maxRequestUsd: z.number().positive().max(100),
  maxDailyUsd: z.number().positive().max(100),
  maxMonthlyUsd: z.number().positive().max(100),
}).refine(budget => budget.maxRequestUsd <= budget.maxDailyUsd && budget.maxDailyUsd <= budget.maxMonthlyUsd);

export type ComparisonBudget = z.infer<typeof ComparisonBudgetSchema>;

export const defaultComparisonBudget: ComparisonBudget = {
  // The adapter includes serialized request framing and the output schema in this cap.
  maxInputTokens: 4096,
  maxOutputTokens: 512,
  maxRequestUsd: 0.01,
  maxDailyUsd: 0.25,
  maxMonthlyUsd: 1,
};

export const defaultComparisonTimeoutMs = 30_000;

// The runtime rounds token rates up and the request limit down in nano-USD.
export function fitsComparisonRequest(model: ComparisonModel, budget: ComparisonBudget): boolean {
  const perToken = (perMillion: number) => scaleDecimal(perMillion, 3, true);
  const ceiling = budget.maxInputTokens * perToken(model.inputUsdPerMillion) +
    budget.maxOutputTokens * perToken(model.outputUsdPerMillion);
  return ceiling <= scaleDecimal(budget.maxRequestUsd, 9, false);
}
