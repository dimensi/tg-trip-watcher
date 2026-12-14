import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createLogger } from '../logging/logger';
import { getTelegramOwnerUserId } from './env';

const logger = createLogger('json-config');

const configSchema = z.object({
  chatId: z.number().nullable().default(null),
  telegram: z.object({
    channels: z.array(z.string()).default([]),
    sessionPath: z.string().default('./data/telegram.session'),
  }).default({ channels: [], sessionPath: './data/telegram.session' }),
  openRouter: z.object({
    model: z.string().default('openai/gpt-4o-mini'),
    timeoutMs: z.number().default(15000),
    maxRetries: z.number().default(3),
    maxInputChars: z.number().default(4000),
    maxCostUsd: z.number().default(0.03),
  }).default({ model: 'openai/gpt-4o-mini', timeoutMs: 15000, maxRetries: 3, maxInputChars: 4000, maxCostUsd: 0.03 }),
  filters: z.object({
    maxPrice: z.number().optional(),
    departureCities: z.array(z.string()).default([]),
    arrivalCities: z.array(z.string()).default([]),
    minNights: z.number().optional(),
    maxNights: z.number().optional(),
    dateFrom: z.string().optional(),
    dateTo: z.string().optional(),
  }).default({ departureCities: [], arrivalCities: [] }),
});

export type JsonConfig = z.infer<typeof configSchema>;

let configPath: string;

type ConfigListener = (config: JsonConfig) => void;
const listeners = new Set<ConfigListener>();

let current: JsonConfig;

const readConfigFile = (): JsonConfig => {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });

  if (!fs.existsSync(configPath)) {
    const defaults = configSchema.parse({});
    fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2), 'utf8');
    logger.info({ path: configPath }, 'Created default config file');
    return defaults;
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  return configSchema.parse(parsed);
};

const reload = (): void => {
  try {
    const next = readConfigFile();
    current = next;
    for (const listener of listeners) {
      listener(getJsonConfig());
    }
    logger.info('Config reloaded');
  } catch (error) {
    logger.error({ err: error }, 'Failed to reload config, keeping previous values');
  }
};

export const initJsonConfig = (): JsonConfig => {
  configPath = path.resolve(process.env.CONFIG_PATH ?? './data/config.json');
  current = readConfigFile();
  return getJsonConfig();
};

// Preserve the on-disk binding for explicit migration while consumers see only a verified recipient.
export const getStoredChatId = (): number | null => current?.chatId ?? null;

export const getJsonConfig = (): JsonConfig => {
  if (!current || current.chatId === getTelegramOwnerUserId()) return current;
  return { ...current, chatId: null };
};

export const updateJsonConfig = (updater: (draft: JsonConfig) => void): JsonConfig => {
  const clone = structuredClone(current);
  updater(clone);
  const validated = configSchema.parse(clone);
  fs.writeFileSync(configPath, JSON.stringify(validated, null, 2), 'utf8');
  current = validated;
  for (const listener of listeners) {
    listener(getJsonConfig());
  }
  return getJsonConfig();
};

export const onConfigChange = (listener: ConfigListener): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const watchConfigFile = (): (() => void) => {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const watcher = fs.watch(configPath, () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => reload(), 300);
  });
  logger.info({ path: configPath }, 'Watching config file for changes');
  return () => {
    watcher.close();
    if (debounceTimer) clearTimeout(debounceTimer);
  };
};
