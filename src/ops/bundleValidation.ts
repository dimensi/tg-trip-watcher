import { open, readFile } from 'node:fs/promises';
import { StringSession } from 'telegram/sessions';
import { z } from 'zod';

// Offline equivalent of src/config/jsonConfig.ts. Defaults make these fields optional.
const configShape = z.object({
  chatId: z.number().nullable().optional(),
  telegram: z.object({
    channels: z.array(z.string()),
    sessionPath: z.string(),
  }).partial().optional(),
  openRouter: z.object({
    model: z.string(),
    timeoutMs: z.number(),
    maxRetries: z.number(),
    maxInputChars: z.number(),
    maxCostUsd: z.number(),
  }).partial().optional(),
  filters: z.object({
    maxPrice: z.number(),
    departureCities: z.array(z.string()),
    arrivalCities: z.array(z.string()),
    minNights: z.number(),
    maxNights: z.number(),
    dateFrom: z.string(),
    dateTo: z.string(),
  }).partial().optional(),
});

export async function validateBundleFiles(config: string, session: string): Promise<void> {
  configShape.parse(JSON.parse(await readFile(config, 'utf8')));
  const file = await open(session, 'r');
  const bytes = Buffer.alloc(4097);
  let size: number;
  try {
    ({ size } = await file.stat());
    if (size > 4096) throw new Error('Invalid private Telegram session file');
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== size) throw new Error('Invalid private Telegram session file');
  } finally {
    await file.close();
  }
  const value = bytes.subarray(0, size).toString('utf8').trim();
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    throw new Error('Invalid private Telegram session file');
  }
  const decoded = new StringSession(value);
  await decoded.load();
  if (!decoded.dcId || !decoded.serverAddress || !decoded.port ||
      decoded.authKey?.getKey()?.length !== 256) {
    throw new Error('Incomplete Telegram session');
  }
}
