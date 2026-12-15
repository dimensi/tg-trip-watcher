import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceRevisionKey, type RawSourceMessage } from '../domain/ingestion';
import { createTravelPipeline, type TravelPipelineDependencies, type TravelPipelineOptions } from './travelPipeline';
import type { DeliveryBatch, DeliveryResponse, EvaluationInput, ParseResponse, TravelStore,
  Work, WorkClaim, WorkDisposition } from './travelPorts';
import { projectParse } from './travelProjection';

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

function batch(attempt = 1, priorUnknownAcceptance = false): DeliveryBatch {
  return { recipient: { chatId: '-10' }, payload: { kind: 'digest', cards: [
    { offer: current(raw()).offer, matches: [], priority: 'digest' },
    { offer: current(raw('2'), '90').offer, matches: [], priority: 'digest' },
  ] }, leases: ['item-1', 'item-2'].map((itemId) => ({
    itemId, token: 'token', expiresAt: iso(now + 120_000), attempt, priorUnknownAcceptance,
  })) };
}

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
