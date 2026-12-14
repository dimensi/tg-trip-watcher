import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryOutcomeSchema } from '../domain';
import { deliverTelegramMessage, type TelegramSendMethod } from './transport';

const options = { now: () => new Date('2026-12-14T12:00:00Z'), retryDelayMs: 5000 };
const chatId = '-1009007199254740993';
const message = { text: '<b>Предложение</b>', reply_markup: { inline_keyboard: [[{ text: 'Открыть', url: 'https://example.org/' }]] } };
const call = (body: unknown, httpStatus?: number) =>
  deliverTelegramMessage('-1009007199254740993', message, async () => ({ httpStatus, body }), options);

test('the transport returns a receipt only after a positive Telegram message ID', async () => {
  let calls = 0;
  const receipt = await deliverTelegramMessage('-1009007199254740993', message, async request => {
    calls++;
    assert.deepEqual(request, {
      ...message, chat_id: '-1009007199254740993', parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    });
    return { httpStatus: 200, body: { ok: true, result: { message_id: 42, chat: { id: chatId } } } };
  }, options);
  assert.equal(calls, 1);
  assert.deepEqual(DeliveryOutcomeSchema.parse(receipt), {
    status: 'receipt', messageId: '42', receivedAt: '2026-12-14T12:00:00.000Z',
  });
  for (const id of [undefined, '001', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await call({ ok: true, result: { message_id: id, chat: { id: chatId } } }, 200), {
      status: 'retry', reason: 'telegram-server-or-receipt-unavailable', acceptance: 'unknown',
      availableAt: '2026-12-14T12:00:05.000Z',
    });
  }
});

test('missing, mismatched and unsafe numeric response chats cannot acknowledge a delivery', async () => {
  for (const chat of [undefined, {}, { id: '111' }, { id: Number(chatId) }, { id: '0' }]) {
    const result = await call({ ok: true, result: { message_id: 42, chat } }, 200);
    assert.equal(result.status, 'retry');
    assert.ok('acceptance' in result && result.acceptance === 'unknown');
  }
});

test('missing and invalid chat IDs are rejected before sending', async () => {
  let calls = 0;
  const send: TelegramSendMethod = async () => {
    calls++;
    return { body: undefined };
  };
  assert.deepEqual(await deliverTelegramMessage(null, message, send, options), {
    status: 'terminal', reason: 'telegram-chat-missing', acceptance: 'rejected',
  });
  assert.deepEqual(await deliverTelegramMessage('@private', message, send, options), {
    status: 'terminal', reason: 'telegram-chat-invalid', acceptance: 'rejected',
  });
  assert.equal(calls, 0);
});

test('rejections and rate limits do not retain Telegram response data', async () => {
  for (const status of [400, 401, 403]) {
    assert.deepEqual(await call({ ok: false, error_code: status, description: 'SECRET' }), {
      status: 'terminal', reason: 'telegram-request-rejected', acceptance: 'rejected',
    });
  }
  assert.deepEqual(await call({ ok: false, error_code: 429, parameters: { retry_after: 73 } }, 429), {
    status: 'retry', reason: 'telegram-rate-limited', acceptance: 'rejected',
    availableAt: '2026-12-14T12:01:13.000Z',
  });
  assert.deepEqual(await call(undefined, 429), {
    status: 'retry', reason: 'telegram-rate-limited', acceptance: 'rejected',
    availableAt: '2026-12-14T12:00:05.000Z',
  });
});

test('server failures, missing responses, and thrown errors have ambiguous acceptance', async () => {
  for (const status of [408, 502, 503]) {
    assert.deepEqual(await call({ ok: true, result: { message_id: 999 } }, status), {
      status: 'retry', reason: status === 408 ? 'telegram-upstream-failed' : 'telegram-server-or-receipt-unavailable',
      acceptance: 'unknown',
      availableAt: '2026-12-14T12:00:05.000Z',
    });
  }
  assert.deepEqual(await deliverTelegramMessage('123', message, async () => {
    throw new Error('token and private request body');
  }, options), {
    status: 'retry', reason: 'telegram-transport-failed', acceptance: 'unknown',
    availableAt: '2026-12-14T12:00:05.000Z',
  });
});
