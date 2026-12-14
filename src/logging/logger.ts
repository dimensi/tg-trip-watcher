import pino from 'pino';

// Only these scalar counters and flags are emitted. Payloads, errors, and arbitrary
// messages may contain credentials, session data or private Telegram content.
const numericFields = [
  'attempt', 'maxAttempts', 'delayMs', 'seconds', 'offerIndex', 'confidence',
  'prompt_tokens', 'completion_tokens', 'total_tokens',
] as const;
const booleanFields = ['matched', 'retryable'] as const;
const modules = new Set([
  'bot', 'bot-commands', 'db', 'json-config', 'llm-parser', 'onboarding',
  'telegram-notifier', 'telegram-watcher', 'tour-service',
]);

const metadata = (value: Record<string, unknown>): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const key of numericFields) {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field === 'number' && Number.isFinite(field)) result[key] = field;
  }
  for (const key of booleanFields) {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field === 'boolean') result[key] = field;
  }
  return result;
};

const events = new Set([
  'Auto-connect failed', 'Bot handler error', 'Bot polling started', 'Config reloaded',
  'Created default config file', 'Database migration complete', 'Fatal startup error',
  'Failed to process Telegram message event', 'Failed to process message as tour',
  'Failed to send Telegram notification', 'Failed to start watcher from saved session',
  'Flood wait detected', 'OpenRouter usage', 'Starting Telegram watcher',
  'Telegram connect failed', 'Tour notification sent', 'Tour saved',
  'Unauthorized update ignored', 'Watcher error', 'Watcher started',
]);

export const rootLogger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  hooks: {
    logMethod(args, method) {
      const [first, second] = args;
      const record = first && typeof first === 'object' ? metadata(first as Record<string, unknown>) : {};
      const usage = first && typeof first === 'object' ? Object.getOwnPropertyDescriptor(first, 'usage')?.value : undefined;
      if (usage && typeof usage === 'object') record.usage = metadata(usage);
      const event = typeof first === 'string' ? first : second;
      method.call(this, record, typeof event === 'string' && events.has(event) ? event : 'Runtime event');
    },
  },
});

const children = new Map<string, pino.Logger>();

export const createLogger = (module: string): pino.Logger => {
  const name = modules.has(module) ? module : 'runtime';
  const existing = children.get(name);
  if (existing) return existing;
  const child = rootLogger.child({ module: name });
  children.set(name, child);
  return child;
};

export const configureRuntimeLogLevel = (): void => {
  const level = process.env.LOG_LEVEL;
  if (!level) return;
  rootLogger.level = level;
  for (const child of children.values()) child.level = level;
};
