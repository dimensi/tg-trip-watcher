import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceRevisionKey, type RawSourceMessage } from '../domain/ingestion';
import { createTravelPipeline, type TravelPipelineDependencies, type TravelPipelineOptions } from './travelPipeline';
import type { DeliveryBatch, DeliveryResponse, EvaluationInput, ParseResponse, TravelStore,
  Work, WorkClaim, WorkDisposition } from './travelPorts';
import { materialOfferKey, projectParse } from './travelProjection';
import { coalesceSchedules, deferQuiet, scheduleNotification } from './travelSchedule';

import { now, iso, raw, parsed } from "./travelTestFixtures";

const authority = {
  verifyCanonicalIdentity: ({ captures }: Parameters<NonNullable<TravelPipelineDependencies['verifyCanonicalIdentity']>>[0]) =>
    captures.every(({ text }) => text === 'Room only. Fixed double rate.'),
  verifyTransportPermalink: (message: RawSourceMessage, url: string) =>
    url === 'https://t.me/source' + message.revision.post.peerId + '/' + message.revision.post.messageId,
};

function current(message: RawSourceMessage, price?: string, resolver: Partial<typeof authority> = authority) {
  const projection = projectParse({ result: parsed(message, price),
    revisions: [message.revision], raw: [message] }, resolver);
  assert.equal(projection.status, 'current');
  assert.equal(projection.offers.length, 1);
  return projection.offers[0];
}

test('material keys ignore decimal padding and provenance, retain genuine price changes', () => {
  const first = current(raw());
  const syndicated = current(raw('2'), '120');
  assert.equal(first.offer.versionId, syndicated.offer.versionId);
  assert.equal(first.strongKey, syndicated.strongKey);
  assert.equal(JSON.parse(first.strongKey!)[6].conditionId.id, 'member-discount');
  assert.equal(first.syndicationKey, syndicated.syndicationKey);
  assert.notDeepEqual(first.offer.contributions[0].candidate.sources, syndicated.offer.contributions[0].candidate.sources);
  assert.notEqual(first.observation?.id, syndicated.observation?.id);
  assert.notEqual(first.offer.versionId, current(raw('1', iso(now + 60_000)), '100.00').offer.versionId);
  assert.notEqual(first.syndicationKey, current({ ...raw('2'), text: 'Room only. Another description.' }).syndicationKey);
  assert.equal(materialOfferKey(first.offer.terms), first.materialKey);
});

test('unresolved strong identity and quote basis cannot merge or deduplicate', () => {
  const message = raw();
  const result = parsed(message);
  result.candidates[0].evidence.propertyId = {
    ...result.candidates[0].evidence.propertyId!, state: 'uncertain', reason: 'ambiguous-property',
  };
  result.candidates[0].terms.quote!.basis = { kind: 'unknown' };
  const projection = projectParse({ result, revisions: [message.revision], raw: [message] }, authority);
  assert.equal(projection.status, 'current');
  assert.equal(projection.offers[0].strongKey, undefined);
  assert.equal(projection.offers[0].syndicationKey, undefined);
});

test('equal labels at different properties need independent canonical resolution', () => {
  const downtown = { ...raw(), text: 'Grand Hotel Downtown' };
  const airport = { ...raw('2'), text: 'Grand Hotel Downtown' };
  const alias = { ...raw('3'), text: 'Grand Downtown Hotel' };
  assert.equal(current(downtown, undefined, {}).strongKey, undefined);
  assert.notEqual(current(downtown, undefined, {}).offer.logicalOfferId, current(airport, undefined, {}).offer.logicalOfferId);
  const trustedProperties = new Map([['1', 'property-1'], ['2', 'airport-property'], ['3', 'property-1']]);
  const resolver: Partial<typeof authority> = {
    verifyCanonicalIdentity({ attribution, captures, proposedStrongKey }) {
      const claimed = JSON.parse(proposedStrongKey)[3].propertyId.id;
      return claimed === attribution.candidate.terms.propertyId
        && captures.every(({ revision }) => trustedProperties.get(revision.post.peerId) === claimed);
    },
  };
  assert.ok(current(downtown, undefined, resolver).strongKey);
  assert.equal(current(airport, undefined, resolver).strongKey, undefined);
  assert.equal(current(downtown, undefined, resolver).offer.logicalOfferId, current(alias, undefined, resolver).offer.logicalOfferId);
});

test('exact syndication excludes verified transport permalinks and retains action links', () => {
  const one = raw();
  const two = raw('2');
  assert.notEqual(current(one, undefined, {}).syndicationKey, current(two, undefined, {}).syndicationKey);
  assert.equal(current(one).syndicationKey, current(two).syndicationKey);
  const booking = (message: RawSourceMessage, url: string) => current({ ...message, links: [...message.links, url] });
  assert.notEqual(booking(one, 'https://one.example/booking').syndicationKey,
    booking(two, 'https://other.example/booking').syndicationKey);
  assert.equal(booking(one, 'https://one.example/booking').syndicationKey,
    booking(two, 'https://one.example/booking').syndicationKey);
});

test('exact syndication retains authored targets that also appear as transport permalinks', () => {
  const text = 'EUR 100. Book in this post.';
  const first = { ...raw(), text };
  const second = { ...raw('2'), text };
  const transportOnly = [current(first).syndicationKey, current(second).syndicationKey];
  assert.ok(transportOnly[0]);
  assert.equal(transportOnly[0], transportOnly[1]);

  const authored = [first, second].map((message) => current({
    ...message,
    entities: [{ field: 'text', kind: 'text-url', span: { start: 9, end: text.length }, url: message.links[0] }],
  }).syndicationKey);
  assert.ok(authored[0] && authored[1]);
  assert.notEqual(authored[0], authored[1]);
});

test('delayed edits, equal conflicts, empty parse and nonviable evidence stay distinct', () => {
  const original = raw();
  const edit = raw('1', iso(now + 60_000));
  const result = parsed(original);
  const project = (revisions: RawSourceMessage['revision'][]) =>
    projectParse({ result, revisions, raw: [original, edit] });
  const late = project([edit.revision, original.revision]);
  assert.equal(late.status, 'superseded');
  assert.equal(late.offers[0].observation?.observedAt, original.observedAt);
  assert.deepEqual(project([original.revision, { ...original.revision, contentHash: 'f'.repeat(64) }]),
    { status: 'reconcile', reason: 'conflicting-revisions' });
  delete result.candidates[0].terms.checkInDate;
  delete result.candidates[0].evidence.checkInDate;
  assert.deepEqual(project([original.revision]), { status: 'current', completeness: 'partial', invalidCandidates: 1, offers: [] });
  result.candidates.length = 0;
  assert.deepEqual(project([original.revision]), { status: 'current', completeness: 'success', invalidCandidates: 0, offers: [] });
});

test('album evidence must resolve to captured members and quote time follows priced member', () => {
  const message = { ...raw(), albumId: 'album' };
  const member = { ...message, revision: { ...message.revision, post: { ...message.revision.post, messageId: '2' } },
    observedAt: iso(now + 3_000) };
  const result = parsed(message);
  const candidate = result.candidates[0];
  candidate.sources[0].verifiedAlbumId = 'album';
  candidate.sources.push({ revision: member.revision, links: member.links, verifiedAlbumId: 'album' });
  candidate.quoteEvidence!.original.locators[0].revision = member.revision;
  const run = (raw: RawSourceMessage[]) => projectParse({ result, raw, revisions: [message.revision] });
  const invalid = run([message, { ...member, albumId: 'another' }]);
  assert.equal(invalid.status === 'current' && invalid.completeness, 'partial');
  const valid = run([message, member]);
  assert.equal(valid.status === 'current' && valid.offers[0].observation?.observedAt, member.observedAt);
});

test('DST digest gap advances, fold uses one window and urgent stays quiet', () => {
  const policy = { timeZone: 'America/New_York', mode: { kind: 'digest' as const, localTime: '02:30' } };
  const none = { status: 'incomparable' } as const;
  assert.equal(iso(scheduleNotification(policy, none, Date.parse('2026-03-08T05:00:00Z'))!.availableAt), '2026-03-08T07:00:00.000Z');
  const fold = { ...policy, mode: { kind: 'digest' as const, localTime: '01:30' } };
  assert.equal(iso(scheduleNotification(fold, none, Date.parse('2026-11-01T04:00:00Z'))!.availableAt), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(scheduleNotification(fold, none, Date.parse('2026-11-01T06:15:00Z'))!.availableAt), '2026-11-02T06:30:00.000Z');
  const quiet = { ...policy, quietHours: { start: '22:00', end: '07:00' }, priceDrops: { minimumPercent: 20.005 } };
  const urgent = scheduleNotification(quiet, { status: 'detected', percent: '20.00' }, Date.parse('2026-03-08T06:00:00Z'))!;
  assert.deepEqual(urgent, { priority: 'urgent', availableAt: Date.parse('2026-03-08T11:00:00Z') });
  const digest = scheduleNotification(quiet, { status: 'below-threshold', percent: '20.00' }, Date.parse('2026-03-08T06:00:00Z'))!;
  assert.equal(digest.priority, 'digest');
  assert.equal(digest.availableAt, urgent.availableAt);
  assert.equal(coalesceSchedules([digest, urgent]), urgent);
  assert.equal(scheduleNotification({ ...quiet, mode: { kind: 'off' } }, { status: 'detected', percent: '50.00' }, now), undefined);
  assert.equal(deferQuiet(Date.parse('2026-03-08T04:00:00Z'), [quiet]), Date.parse('2026-03-08T11:00:00Z'));
});

function fixture(parse: (message: RawSourceMessage, signal: AbortSignal) => Promise<ParseResponse>,
  send: (input: Parameters<import('./travelPorts').DeliveryTransport['send']>[0]) => Promise<DeliveryResponse> =
    async () => ({ status: 'receipt', messageId: '1', receivedAt: iso(now) }), options?: TravelPipelineOptions) {
  let time = now;
  const admissions = new Set<string>();
  const rawEntries = new Map<string, RawSourceMessage>();
  const pending: WorkClaim[] = [];
  const settled: WorkDisposition[] = [];
  const deliveryClaims: DeliveryBatch[] = [];
  const deliveries: Parameters<TravelStore['settleDelivery']>[] = [];
  const evals: EvaluationInput[] = [];
  const metrics: string[] = [];
  const track = (work: Work): WorkClaim => ({
    ...work, id: String(pending.length), token: 'token', attempt: 1, expiresAt: time + 120_000,
  });
  const queueEvaluations = (message: RawSourceMessage, profileIds: string[]) => {
    for (const profileId of profileIds) pending.push(track({ kind: 'evaluate', snapshotFence: 'snapshot', input: {
      ownerId: 'owner', profileId, profileRevision: 1, profileGeneration: 1, offer: current(message).offer,
      profile: { kind: 'native', profile: { id: profileId, hard: {}, preferred: {},
        travelers: [{ id: 'a', role: 'adult', age: { kind: 'age', years: 30, asOf: '2026-01-01' } }],
        rooms: [{ id: 'r', travelerIds: ['a'] }], notifications: { timeZone: 'UTC', mode: { kind: 'instant' } } } },
      observations: [], previous: [],
    } }));
  };
  const store: TravelStore = {
    admit(message, version, _time, structured) {
      const revision = sourceRevisionKey(message.revision);
      rawEntries.set(revision, message);
      if (admissions.has(revision + version)) return;
      admissions.add(revision + version);
      if (structured) pending.push(track({ kind: 'project', snapshotFence: 'snapshot', raw: [message],
        revisions: [message.revision], result: structured }));
      else pending.push(track({ kind: 'parse', message, parserVersion: version }));
    },
    rawObservations: (revision) => rawEntries.has(revision) ? [rawEntries.get(revision)!] : [],
    claimWork(input) {
      const index = pending.findIndex((work) => work.kind === input.kind
        && (work.kind !== 'parse' || ('parserVersion' in input && work.parserVersion === input.parserVersion)));
      return index < 0 ? undefined : pending.splice(index, 1)[0];
    },
    settleWork(claim, result) {
      if (claim.expiresAt <= time) return false;
      settled.push(result);
      if (claim.kind === 'parse' && result.status === 'parsed') pending.push(track({ kind: 'project',
        snapshotFence: 'snapshot', raw: [claim.message], revisions: [claim.message.revision], result: result.result }));
      return true;
    },
    resumeBudget: () => 0,
    claimDelivery: () => deliveryClaims.shift(),
    settleDelivery(...args) {
      if (args[0].leases.some(({ expiresAt }) => Date.parse(expiresAt) <= time)) return false;
      deliveries.push(args);
      return true;
    },
    listOffers: () => ({ offers: [] }), getOffer: () => undefined, priceHistory: () => ({ observations: [] }),
    setPreference: () => true, listProfiles: () => [], bindRecipient: () => undefined,
    changeProfile: () => true,
    health: () => ({ parsePending: pending.length, parseRetrying: 0, parseExhausted: 0, parseEmpty: 0, budgetParked: 0, quarantined: 0,
      partial: 0, projectionPartial: 0, reconciliation: 0, deliveryPending: deliveryClaims.length, deliveryUnbound: 0,
      deliveryDead: 0, unknownAcceptance: 0 }),
  };
  const deps: TravelPipelineDependencies = { store, parser: { version: 'fixture-1', parse: (message, { signal }) => parse(message, signal) },
    intelligence: { evaluate(input) {
      evals.push(input);
      return { match: { matchId: input.profileId, profileId: input.profileId, versionId: input.offer.versionId,
        status: 'eligible', reasons: [], estimate: { status: 'unknown', explanation: 'fixture' } },
      score: { status: 'sparse', observationIds: [], explanation: 'fixture' }, drop: { status: 'incomparable' } };
    } }, delivery: { send }, authorizeStructured: ({ post }) => post.peerId === '2',
    clock: () => time, jitter: () => 0.5, metrics: { count: (_kind, label) => { metrics.push(label); }, duration() {} } };
  const create = () => createTravelPipeline(deps, { maxAttempts: 2, ...options });
  const pipeline = create();
  pipeline.start();
  return { pipeline, pending, settled, deliveryClaims, deliveries, evals, queueEvaluations, create, metrics,
    advance: (elapsed: number) => { time += elapsed; } };
}

test('structured namespaces publish across restart without consuming the text job', async () => {
  let parses = 0;
  const f = fixture(async (message) => { parses++; return { status: 'result', result: parsed(message) }; });
  f.pipeline.acceptMessage(raw());
  f.pipeline.acceptMessage(raw());
  const mapped = { ...raw('2'), structuredFacts: { rate: 120 } };
  assert.throws(() => f.pipeline.acceptStructured(mapped, parsed(mapped)), /Structured admission rejected/);
  f.pipeline.acceptStructured(mapped, { ...parsed(mapped), parserVersion: 'structured:fixture-1' });
  assert.equal(await f.pipeline.stop(), true);
  const restarted = f.create();
  restarted.start();
  await restarted.tick();
  assert.equal(parses, 1);
  assert.deepEqual(f.settled.map(({ status }) => status).sort(), ['parsed', 'projected']);
  await restarted.tick();
  assert.equal(f.settled.filter(({ status }) => status === 'projected').length, 2);
  f.queueEvaluations(raw(), ['profile-1', 'profile-2']);
  await restarted.tick();
  await restarted.tick();
  assert.equal(parses, 1);
  assert.equal(f.evals.length, 2);
  assert.deepEqual(f.settled.slice(-2).map((result) => result.status === 'evaluated' && result.intent?.priority),
    ['instant', 'instant']);
});

test('structured admission cannot consume an already leased text namespace', async () => {
  const message = { ...raw('2'), structuredFacts: { rate: 120 } };
  let finish!: (response: ParseResponse) => void;
  const f = fixture(async () => new Promise((resolve) => { finish = resolve; }));
  f.pipeline.acceptMessage(message);
  const tick = f.pipeline.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.throws(() => f.pipeline.acceptStructured(message, parsed(message)), /Structured admission rejected/);
  finish({ status: 'result', result: parsed(message) });
  await tick;
  assert.equal(f.settled[0].status, 'parsed');
});

test('quota delays, budget parks, invalid evidence quarantines and retries exhaust', async () => {
  const responses: ParseResponse[] = [{ status: 'retry', reason: 'quota', retryAfterMs: 15_000 },
    { status: 'budget-rejected' }, { status: 'retry', reason: 'provider' }];
  const f = fixture(async () => responses.shift()!);
  for (const peer of ['1', '2', '3']) f.pipeline.acceptMessage(raw(peer));
  f.pending[2] = { ...f.pending[2], attempt: 2 };
  for (let i = 0; i < 3; i++) await f.pipeline.tick();
  assert.deepEqual(f.settled, [
    { status: 'retry', reason: 'quota', availableAt: now + 15_000 },
    { status: 'parked', reason: 'budget' },
    { status: 'dead', reason: 'provider' },
  ]);
  const invalid = fixture(async (message) => {
    const result = parsed(message);
    result.candidates[0].sources[0].links.push('https://invented.example/path');
    return { status: 'result', result };
  });
  invalid.pipeline.acceptMessage(raw());
  await invalid.pipeline.tick();
  assert.deepEqual(invalid.settled, [{ status: 'dead', reason: 'invalid-output' }]);
});

test('cooperative provider timeout persists a typed retry', async () => {
  const f = fixture(async (_message, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
  }), undefined, { parseTimeoutMs: 5 });
  f.pipeline.acceptMessage(raw());
  await f.pipeline.tick();
  assert.deepEqual(f.settled, [{ status: 'retry', reason: 'timeout', availableAt: now + 1000 }]);
});

test('malformed provider envelopes quarantine or retry with fixed labels', async () => {
  const unknowns: unknown[] = [null, { status: 'unknown' }, { status: 'retry', reason: 'secret-shaped-fixture' }];
  const f = fixture(async () => unknowns.shift() as ParseResponse);
  for (const peer of ['1', '2', '3']) f.pipeline.acceptMessage(raw(peer));
  for (let i = 0; i < 3; i++) await f.pipeline.tick();
  assert.deepEqual(f.settled, Array.from({ length: 3 }, () => ({ status: 'dead', reason: 'invalid-output' })));
  assert.deepEqual(f.metrics, ['invalid-output', 'invalid-output', 'invalid-output']);

  const malformed: unknown[] = [null, { status: 'unknown' },
    { status: 'retry', reason: 'secret-shaped-fixture', acceptance: 'rejected' },
    { status: 'receipt', messageId: 'oops', receivedAt: iso(now) }];
  const delivery = fixture(async () => { throw new Error('unused'); }, async () => malformed.shift() as DeliveryResponse);
  for (let i = 0; i < 4; i++) {
    delivery.deliveryClaims.push(batch());
    await delivery.pipeline.tick();
  }
  assert.deepEqual(delivery.deliveries.map(([, outcome]) => outcome),
    Array.from({ length: 4 }, () => ({ status: 'retry', reason: 'invalid-response',
      acceptance: 'unknown', availableAt: iso(now + 1000) })));
  assert.deepEqual(delivery.metrics, ['retry', 'retry', 'retry', 'retry']);
});

function batch(attempt = 1, priorUnknownAcceptance = false): DeliveryBatch {
  return { recipient: { chatId: '-10' }, payload: { kind: 'digest', cards: [
    { offer: current(raw()).offer, matches: [], priority: 'digest' },
    { offer: current(raw('2'), '90').offer, matches: [], priority: 'digest' },
  ] }, leases: ['item-1', 'item-2'].map((itemId) => ({
    itemId, token: 'token', expiresAt: iso(now + 120_000), attempt, priorUnknownAcceptance,
  })) };
}

test('one immutable digest settlement preserves rate retry deadline and prior ambiguity', async () => {
  let sent = 0;
  const f = fixture(async () => { throw new Error('unused'); }, async ({ recipient, payload }) => {
    assert.equal(recipient.chatId, '-10');
    assert.equal(payload.cards.length, 2);
    assert.ok(Object.isFrozen(payload.cards[0].offer.terms));
    sent++;
    return sent === 1 ? { status: 'retry', reason: 'rate-limit', retryAfterMs: 30_000, acceptance: 'rejected' }
      : { status: 'terminal', reason: 'blocked', acceptance: 'rejected' };
  });
  f.deliveryClaims.push(batch());
  await f.pipeline.tick();
  assert.equal(f.deliveries[0][0].leases.length, 2);
  assert.deepEqual(f.deliveries[0][1], { status: 'retry', availableAt: iso(now + 30_000), reason: 'rate-limit', acceptance: 'rejected' });
  assert.deepEqual(f.deliveries[0][3], { scope: 'global', until: now + 30_000 });
  f.advance(30_000);
  f.deliveryClaims.push(batch(2, true));
  await f.pipeline.tick();
  assert.deepEqual(f.deliveries[1][1], { status: 'terminal', reason: 'blocked', acceptance: 'rejected' });
  assert.ok(f.deliveries[1][0].leases.every(({ priorUnknownAcceptance }) => priorUnknownAcceptance));
});

test('a receipt is fenced at settlement and a missing chat is never sent', async () => {
  let sent = 0;
  const f = fixture(async () => { throw new Error('unused'); }, async () => {
    sent++;
    if (sent === 2) f.advance(120_000);
    return { status: 'receipt', messageId: '777', receivedAt: iso(now) };
  });
  const missing = { ...batch(), recipient: { chatId: '' } };
  f.deliveryClaims.push(missing, batch(), batch());
  for (let i = 0; i < 3; i++) await f.pipeline.tick();
  assert.equal(sent, 2);
  assert.deepEqual(f.deliveries.map(([, outcome]) => outcome.status), ['terminal', 'receipt']);
});

test('the service does not apply a shared attempt cap to a mixed digest', async () => {
  let sent = 0;
  const f = fixture(async () => { throw new Error('unused'); }, async () => {
    sent++;
    return { status: 'retry', reason: 'network', acceptance: 'unknown' };
  });
  const digest = batch();
  f.deliveryClaims.push({ ...digest, leases: digest.leases.map((lease, index) =>
    ({ ...lease, attempt: index ? 1 : 3 })) });
  await f.pipeline.tick();
  assert.equal(sent, 1);
  assert.equal(f.deliveries[0][1].status, 'retry');
  assert.deepEqual(f.deliveries[0][0].leases.map(({ attempt }) => attempt), [3, 1]);
});

test('ignored aborts settle deadlines, retain provider slots and let other lanes advance', async () => {
  let parseSignal: AbortSignal | undefined;
  let deliverySignal: AbortSignal | undefined;
  let finishParse!: (response: ParseResponse) => void;
  let finishDelivery!: (response: DeliveryResponse) => void;
  const f = fixture(async (_message, signal) => {
    parseSignal = signal;
    return new Promise((resolve) => { finishParse = resolve; });
  }, async ({ signal }) => {
    deliverySignal = signal;
    return new Promise((resolve) => { finishDelivery = resolve; });
  }, { parseTimeoutMs: 5, deliveryTimeoutMs: 5 });
  f.pipeline.acceptMessage(raw());
  f.pipeline.acceptMessage(raw('2'));
  f.deliveryClaims.push(batch(), batch());
  await f.pipeline.tick();
  assert.ok(parseSignal?.aborted && deliverySignal?.aborted);
  assert.deepEqual(f.pipeline.health().detachedCalls, { parse: 1, delivery: 1 });
  assert.deepEqual(f.settled, [{ status: 'retry', reason: 'timeout', availableAt: now + 1000 }]);
  assert.deepEqual(f.deliveries[0][1], { status: 'retry', reason: 'timeout', acceptance: 'unknown',
    availableAt: iso(now + 1000) });
  f.queueEvaluations(raw(), ['profile-1']);
  await f.pipeline.tick();
  assert.equal(f.evals.length, 1);
  assert.equal(f.pending.length, 1);
  assert.equal(f.deliveryClaims.length, 1);
  assert.equal(await f.pipeline.drain(0), true);
  finishParse({ status: 'result', result: parsed(raw()) });
  finishDelivery({ status: 'receipt', messageId: '1', receivedAt: iso(now) });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.pipeline.health().providerCalls, { parse: 0, delivery: 0 });
  assert.equal(f.settled.length, 2);
  assert.equal(f.deliveries.length, 1);
});

test('concurrent ticks share capacity and bounded stop aborts without settling a late parse', async () => {
  let started = 0;
  let signal: AbortSignal | undefined;
  let finish: ((response: ParseResponse) => void) | undefined;
  const f = fixture(async (_message, abort) => {
    started++;
    signal = abort;
    return new Promise<ParseResponse>((resolve) => { finish = resolve; });
  });
  f.pipeline.acceptMessage(raw());
  f.pipeline.acceptMessage(raw('2'));
  const running = f.pipeline.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await f.pipeline.tick();
  assert.equal(started, 1);
  assert.equal(await f.pipeline.stop(0), false);
  assert.equal(signal?.aborted, true);
  assert.throws(() => f.pipeline.acceptMessage(raw('3')), /not accepting/);
  finish?.({ status: 'result', result: parsed(raw()) });
  await running;
  assert.deepEqual(f.settled, []);
  assert.equal(f.pending.length, 1);
  assert.equal(await f.pipeline.drain(), true);
});
