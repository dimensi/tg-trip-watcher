import type { DeliveryOutcome } from '../domain';
import { telegramNoPreview } from '../security/telegram';
import type { TelegramMessage } from './presentation';

export type TelegramSendRequest = TelegramMessage & typeof telegramNoPreview & {
  readonly chat_id: string;
  readonly parse_mode: 'HTML';
};

export type TelegramSendMethod = (request: TelegramSendRequest, signal: AbortSignal) => Promise<{
  /** HTTP status when known, even if the response body could not be decoded. */
  readonly httpStatus?: number;
  readonly body: unknown;
}>;

export type TelegramRateScope = 'global' | 'recipient';

export type TelegramDeliveryResponse =
  | Extract<DeliveryOutcome, { status: 'receipt' }>
  | { status: 'retry'; reason: 'rate-limit' | 'network' | 'server' | 'timeout';
      retryAfterMs?: number; rateScope?: TelegramRateScope; acceptance: 'rejected' | 'unknown' }
  | { status: 'terminal'; reason: 'blocked' | 'invalid-request' | 'unauthorized';
      acceptance: 'rejected' | 'unknown' };

type DeliveryOptions = {
  readonly now?: () => Date;
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function messageId(value: unknown): string | undefined {
  if (positiveInteger(value)) return String(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  return undefined;
}

export function canonicalTelegramChatId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) return String(value);
  if (typeof value === 'string' && /^-?[1-9]\d*$/.test(value)) return value;
  return undefined;
}

export async function sendTelegramOnce(
  chatId: string, message: TelegramMessage, send: TelegramSendMethod,
  signal: AbortSignal, now: () => Date, rateScope: TelegramRateScope = 'global',
): Promise<TelegramDeliveryResponse> {
  if (!canonicalTelegramChatId(chatId)) {
    return { status: 'terminal', reason: 'invalid-request', acceptance: 'rejected' };
  }
  if (signal.aborted) return { status: 'retry', reason: 'timeout', acceptance: 'rejected' };

  let response: Awaited<ReturnType<TelegramSendMethod>>;
  try {
    response = await send({ ...message, chat_id: chatId, parse_mode: 'HTML', ...telegramNoPreview }, signal);
  } catch {
    return { status: 'retry', reason: signal.aborted ? 'timeout' : 'network', acceptance: 'unknown' };
  }

  const http = response?.httpStatus;
  const body = object(response?.body);
  const code = body?.ok === false && positiveInteger(body.error_code) ? body.error_code : undefined;
  const retryAfter = object(body?.parameters)?.retry_after;
  const delay = positiveInteger(retryAfter) ? Math.min(Number.MAX_SAFE_INTEGER, retryAfter * 1000) : undefined;
  const retryDelay = delay === undefined ? {} : { retryAfterMs: delay };
  if (http === 429 || (code === 429 && (http === undefined || http < 500) && http !== 408)) {
    return { status: 'retry', reason: 'rate-limit', acceptance: 'rejected', rateScope, ...retryDelay };
  }
  if (http === 408 || code === 408) {
    return { status: 'retry', reason: 'timeout', acceptance: 'unknown', ...retryDelay };
  }
  if ((http !== undefined && http >= 500) || (code !== undefined && code >= 500)) {
    return { status: 'retry', reason: 'server', acceptance: 'unknown', ...retryDelay };
  }
  const rejection = http !== undefined && http >= 400 && http < 500 ? http : code;
  if (rejection !== undefined && rejection >= 400 && rejection < 500) {
    const reason = rejection === 401 ? 'unauthorized' : rejection === 403 ? 'blocked' : 'invalid-request';
    return { status: 'terminal', reason, acceptance: 'rejected' };
  }
  if (body?.ok === true && (http === undefined || (http >= 200 && http < 300))) {
    const result = object(body.result);
    const id = messageId(result?.message_id);
    const responseChat = canonicalTelegramChatId(object(result?.chat)?.id);
    if (id && responseChat === chatId) return { status: 'receipt', messageId: id, receivedAt: now().toISOString() };
  }
  return { status: 'retry', reason: 'server', acceptance: 'unknown' };
}

/** Standalone send with an absolute retry time. The caller owns recipient authorization and persistence. */
export async function deliverTelegramMessage(
  chatId: string | number | null | undefined,
  message: TelegramMessage,
  send: TelegramSendMethod,
  { now = () => new Date(), retryDelayMs = 30_000, signal = AbortSignal.timeout(15_000) }: DeliveryOptions = {},
): Promise<DeliveryOutcome> {
  const canonicalId = canonicalTelegramChatId(chatId);
  if (!canonicalId) {
    const reason = chatId === undefined || chatId === null || chatId === '' ? 'telegram-chat-missing' : 'telegram-chat-invalid';
    return { status: 'terminal', reason, acceptance: 'rejected' };
  }

  const result = await sendTelegramOnce(canonicalId, message, send, signal, now);
  if (result.status === 'receipt') return result;
  if (result.status === 'terminal') {
    return { status: 'terminal', reason: 'telegram-request-rejected', acceptance: result.acceptance };
  }
  const reasons = {
    'rate-limit': 'telegram-rate-limited', network: 'telegram-transport-failed',
    timeout: 'telegram-upstream-failed', server: 'telegram-server-or-receipt-unavailable',
  };
  const delay = Math.max(positiveInteger(retryDelayMs) ? retryDelayMs : 30_000, result.retryAfterMs ?? 0);
  const lastSupportedTime = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
  const availableAt = new Date(Math.min(lastSupportedTime, now().getTime() + delay)).toISOString();
  return { status: 'retry', reason: reasons[result.reason], acceptance: result.acceptance, availableAt };
}
