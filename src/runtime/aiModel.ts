// Standard API rates, in nano USD per token. Keep estimates in the ledger at
// the rate charged when the call was made, even after changing models.
const rates = {
  'gpt-6-luna': { input: 100, cached: 10, output: 500 },
  'gpt-4o-mini': { input: 150, cached: 75, output: 600 },
};
export let aiModel: keyof typeof rates = 'gpt-6-luna';
export let aiReasoning: { reasoning_effort?: 'none' } = { reasoning_effort: 'none' };
export function configureAiModel(name = process.env.TRIP_OPENAI_MODEL || 'gpt-6-luna') {
  if (name !== 'gpt-6-luna' && name !== 'gpt-4o-mini') throw new Error('Unsupported TRIP_OPENAI_MODEL');
  aiModel = name;
  aiReasoning = name === 'gpt-6-luna' ? { reasoning_effort: 'none' } : {};
}
export function aiReserve(input: number, output: number, cached = 0) {
  const rate = rates[aiModel];
  return (input - cached) * rate.input + cached * rate.cached + output * rate.output;
}
