import assert from 'node:assert/strict';
import test from 'node:test';
import { createTelegramClaimTransport,
  type TelegramClaimRequest, type TelegramClaimTransportOptions } from './claimTransport';
import { maxTelegramClaimCards } from './presentation';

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
