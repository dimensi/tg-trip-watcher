import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers';
import type { RawSourceMessage } from '../domain';
import type { ApprovedTelegramPostLookup } from './sourcesManual';
import { publicPostPolicy, readProductionSources } from './productionSources';

test('source settings opt in strictly and require bounded public TEZ filters', () => {
  assert.deepEqual(readProductionSources({}), { cbr: undefined, intervalMs: 900_000 });
  assert.throws(() => readProductionSources({ TRIP_TEZ: 'true' }), /0 or 1/);
  assert.throws(() => readProductionSources({ TRIP_TEZ: '1' }), /TRIP_TEZ_PRICE_MAX/);
  assert.deepEqual(readProductionSources({
    TRIP_TEZ: '1', TRIP_TEZ_PRICE_MAX: '80000', TRIP_TEZ_HOTEL_CLASS_ID: '2', TRIP_TEZ_MEAL_ID: '3',
    TRIP_CBR: '1', TRIP_CBR_MAX_AGE_DAYS: '2',
  }), {
    intervalMs: 900_000, cbr: { maxAgeDays: 2 }, tez: { enabled: true, maxSearches: 4, filters: {
      currency: 8390, priceMin: 0, priceMax: 80000, hotelClassId: 2, rAndBId: 3,
      hotelClassBetter: true, rAndBBetter: true,
    } },
  });
});

test('public parser authority is scoped to the exact revision and live mapped username', () => {
  const revision = { post: { source: 'telegram.mtproto', peerId: '-100123', messageId: '42' }, contentHash: 'a'.repeat(64) };
  const message: RawSourceMessage = { revision, links: ['https://t.me/c/123/42'], entities: [], text: 'fixture',
    postedAt: '2026-12-14T10:00:00Z', observedAt: '2026-12-14T10:00:00Z' };
  let channelId = 123;
  let authorized = true;
  const lookup: ApprovedTelegramPostLookup = target => {
    assert.deepEqual(target, { kind: 'username', value: 'approved_trips' });
    return {
      peer: new Api.InputPeerChannel({ channelId: returnBigInt(channelId), accessHash: returnBigInt(1) }),
      client: { floodSleepThreshold: 0, async invoke() { assert.fail('Policy must never issue RPCs'); } },
      authorized: () => authorized,
    };
  };
  const policy = publicPostPolicy(JSON.stringify([{ username: 'approved_trips', revision }]), lookup);
  assert.equal(policy.authorizeCapture(message), true);
  assert.equal(policy.authorizeCapture({ ...message, links: ['https://t.me/c/123/43'] }), false);
  assert.equal(policy.approveRevision({ ...revision, contentHash: 'b'.repeat(64) }), false);
  assert.equal(policy.approveRevision({ ...revision, editedAt: '2026-12-14T10:00:00Z' }), false);
  channelId = 124;
  assert.equal(policy.authorizeCapture(message), false);
  channelId = 123;
  authorized = false;
  assert.equal(policy.approveRevision(revision), false);
  assert.equal(publicPostPolicy(undefined, lookup).authorizeCapture(message), false);
});
