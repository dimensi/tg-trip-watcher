import assert from 'node:assert/strict';
import test from 'node:test';
import { createTelegramClaimTransport, installTelegramClaimTransport,
  type TelegramClaimPipelineOptions, type TelegramClaimRequest, type TelegramClaimTransportOptions } from './claimTransport';
import { maxTelegramClaimCards } from './presentation';
import { TelegramNotifier } from './telegramNotifier';

const cards = Array.from({ length: maxTelegramClaimCards + 1 }, (_, n) => ({
  offer: { logicalOfferId: `offer-${n}`, versionId: `version-${n}`, terms: { tripType: 'hotel' as const },
    evidence: {}, contributions: [] },
  priority: 'digest' as const,
  matches: [],
}));
function claim(count = maxTelegramClaimCards, signal = new AbortController().signal): TelegramClaimRequest {
  return { recipient: { chatId: '222' }, payload: { kind: 'digest', cards: cards.slice(0, count) }, signal, timeoutMs: 5000 };
}
function dependencies(overrides: Partial<TelegramClaimTransportOptions> = {}): TelegramClaimTransportOptions {
  return {
    authorizeRecipient: ({ chatId }) => chatId === '222',
    hydrateCard: ({ offer }) => ({ title: offer.versionId, matches: [] }),
    send: async () => ({ body: { ok: true, result: { message_id: 42, chat: { id: 222 } } } }),
    now: () => new Date('2026-12-14T12:00:00Z'),
    ...overrides,
  };
}

function makeTransport(overrides: Partial<TelegramClaimTransportOptions> = {}) {
  return createTelegramClaimTransport(dependencies(overrides), { maxDigestCards: maxTelegramClaimCards });
}

test('host installation passes the transport cap to C instead of inheriting its ten-card default', async () => {
  const install = (delivery: ReturnType<typeof makeTransport>, pipeline: TelegramClaimPipelineOptions) => ({
    pipeline,
    start: () => delivery.send(claim(pipeline.maxDigestCards)),
    send: delivery.send,
  });
  const defaultHost = installTelegramClaimTransport(dependencies(), { globalIntervalMs: 50 }, install);
  assert.deepEqual(defaultHost.pipeline, { globalIntervalMs: 50, maxDigestCards: maxTelegramClaimCards });
  assert.equal((await defaultHost.start()).status, 'receipt');

  const smallerHost = installTelegramClaimTransport(dependencies(), { maxDigestCards: 2 }, install);
  assert.equal(smallerHost.pipeline.maxDigestCards, 2);
  assert.equal((await smallerHost.start()).status, 'receipt');
  assert.deepEqual(await smallerHost.send(claim(3)), {
    status: 'terminal', reason: 'invalid-request', acceptance: 'rejected',
  });
});

test('missing effective cap and invalid overrides fail before the host can start', () => {
  const mustNotInstall = () => assert.fail('host installation must not run');
  assert.throws(() => createTelegramClaimTransport(dependencies(), {} as TelegramClaimPipelineOptions), /maxDigestCards/);
  for (const maxDigestCards of [10, maxTelegramClaimCards + 1, 0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => installTelegramClaimTransport(dependencies(), { maxDigestCards }, mustNotInstall), /maxDigestCards/);
  }
});

test('C sends one message containing the complete durable claim', async () => {
  let sends = 0;
  const builderIds: string[] = [];
  const transport = makeTransport({
    keyboardForRecipient: ({ chatId }) => ({ versionId }) => {
      assert.equal(chatId, '222');
      builderIds.push(versionId);
      return { details: versionId };
    },
    send: async request => {
      sends++;
      assert.equal(request.chat_id, '222');
      assert.equal(request.link_preview_options.is_disabled, true);
      for (const { offer } of cards.slice(0, maxTelegramClaimCards)) assert.ok(request.text.includes(offer.versionId));
      assert.ok(!request.text.includes(cards.at(-1)!.offer.versionId));
      return { body: { ok: true, result: { message_id: 42, chat: { id: 222 } } } };
    },
  });
  assert.deepEqual(await transport.send(claim()), {
    status: 'receipt', messageId: '42', receivedAt: '2026-12-14T12:00:00.000Z',
  });
  assert.equal(sends, 1);
  assert.deepEqual(builderIds, cards.slice(0, maxTelegramClaimCards).map(({ offer }) => offer.versionId));
});

test('oversized, duplicate, empty, and incorrectly hydrated claims never send a prefix', async () => {
  let sends = 0;
  const transport = makeTransport({ send: async () => { sends++; return { body: null }; } });
  const request = claim();
  const invalid = {
    status: 'terminal', reason: 'invalid-request', acceptance: 'rejected',
  };
  for (const input of [claim(0), claim(maxTelegramClaimCards + 1),
    { ...request, payload: { ...request.payload, cards: [cards[0], cards[0]] } },
    { ...request, payload: { kind: 'single' as const, cards: cards.slice(0, 2) } },
    { ...request, payload: { ...request.payload, cards: [{
      ...cards[0], matches: [{ matchId: 'match', profileId: 'profile', versionId: cards[0].offer.versionId, links: [] }],
    }] } },
  ]) assert.deepEqual(await transport.send(input), invalid);
  assert.equal(sends, 0);
});

test('C preserves Telegram retry delay and scope and classifies terminal rejections', async () => {
  const rateLimit = { httpStatus: 429, body: { ok: false, parameters: { retry_after: 73 }, description: 'secret' } };
  for (const rateScope of [undefined, 'recipient'] as const) {
    assert.deepEqual(await makeTransport({ rateScope, send: async () => rateLimit }).send(claim()), {
      status: 'retry', reason: 'rate-limit', acceptance: 'rejected', rateScope: rateScope ?? 'global', retryAfterMs: 73_000,
    });
  }
  for (const [httpStatus, reason] of [[400, 'invalid-request'], [401, 'unauthorized'], [403, 'blocked']] as const) {
    assert.deepEqual(await makeTransport({ send: async () => ({ httpStatus, body: null }) }).send(claim()), {
      status: 'terminal', reason, acceptance: 'rejected',
    });
  }
  assert.deepEqual(await makeTransport({ send: async () => { throw Error('private request'); } }).send(claim()), {
    status: 'retry', reason: 'network', acceptance: 'unknown',
  });
});

test('C rechecks the captured authorization and propagates cancellation', async () => {
  let currentChat = '222';
  let sends = 0;
  const changed = makeTransport({
    authorizeRecipient: ({ chatId }) => chatId === currentChat,
    hydrateCard: async () => { currentChat = '333'; return { matches: [] }; },
    send: async () => { sends++; return { body: null }; },
  });
  assert.deepEqual(await changed.send(claim()), { status: 'terminal', reason: 'unauthorized', acceptance: 'rejected' });
  assert.equal(sends, 0);
  const controller = new AbortController();
  const active = makeTransport({
    send: async (_request, signal) => {
      assert.equal(signal.aborted, false);
      controller.abort();
      assert.equal(signal.aborted, true);
      throw new Error('private');
    },
  });
  assert.deepEqual(await active.send(claim(1, controller.signal)), { status: 'retry', reason: 'timeout', acceptance: 'unknown' });
  assert.deepEqual(await active.send(claim(1, controller.signal)), { status: 'retry', reason: 'timeout', acceptance: 'rejected' });
  assert.deepEqual(await changed.send({ ...claim(), recipient: { chatId: '' } }), {
    status: 'terminal', reason: 'invalid-request', acceptance: 'rejected',
  });
});

test('unbound legacy sendTour resolves so the caller can continue the post', async () => {
  let sends = 0;
  const notifier = new TelegramNotifier(async () => { sends++; return { body: null }; });
  const tour = { destination: 'Пхукет', departureCities: ['Москва'], dateStart: '2026-12-20', confidence: 0.85 };
  await notifier.sendTour(tour);
  await notifier.sendTour(tour);
  assert.equal(sends, 0);
});
