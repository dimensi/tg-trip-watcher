import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { RawSourceMessage, SearchProfile } from '../domain';
import { openSQLiteTravelRuntime } from '../services/sqliteTravelRuntime';
import type { DeliveryPayload, Evaluation, EvaluationInput, ReadyParse } from '../services/travelPorts';
import { iso, now } from '../services/travelTestFixtures';
import { createMatchingRuntime, type MatchingDependencies } from './matching';

export const geo: MatchingDependencies['geo'] = {
  resolve(id) {
    if (id === 'thailand') return { kind: 'country', iso2: 'TH' };
    if (id === 'phuket') return { kind: 'city', id };
    if (id === 'dublin' || id === 'madrid') return { kind: 'metro', id };
    return undefined;
  },
  contains(area, place) {
    return (area.kind === 'country' && area.iso2 === 'TH' && place.kind === 'city' && place.id === 'phuket')
      || (area.kind === 'metro' && place.kind === 'airport'
        && ((area.id === 'dublin' && place.iata === 'DUB') || (area.id === 'madrid' && place.iata === 'MAD')));
  },
};

export function profile(id: string, adults = 2): SearchProfile {
  const travelers: SearchProfile['travelers'] = Array.from({ length: adults + 1 }, (_, i) => ({
    id: `guest-${i}`, role: i < adults ? 'adult' : 'child',
    age: { kind: 'dob', dateOfBirth: i < adults ? '1990-01-01' : '2017-02-01' },
  }));
  return {
    id, travelers, hard: { destinationIds: ['thailand'] }, preferred: {},
    rooms: [{ id: 'family', travelerIds: travelers.map(({ id }) => id) }],
    notifications: { timeZone: 'UTC', mode: { kind: 'instant' }, priceDrops: { minimumPercent: 20 } },
  };
}

export function fixture(t: TestContext, parser: (message: RawSourceMessage) => ReadyParse, deps: Partial<MatchingDependencies> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'matching-runtime-'));
  const path = join(dir, 'runtime.sqlite');
  let time = now;
  let parses = 0;
  const evaluations: { input: EvaluationInput; result: Evaluation }[] = [];
  const sends: DeliveryPayload[] = [];
  const matching = createMatchingRuntime({ geo, ...deps, clock: () => time });
  const open = () => {
    const runtime = openSQLiteTravelRuntime(path, {
      ...matching, clock: () => time, verifyCanonicalIdentity: () => true,
      verifyTransportPermalink: (message, url) => message.links.includes(url),
      parser: { version: 'fixture-1', async parse(message) { parses++; return { status: 'result', result: parser(message) }; } },
      intelligence: { assess: matching.intelligence.assess, evaluate(input) {
        const result = matching.intelligence.evaluate(input);
        evaluations.push({ input, result });
        return result;
      } },
      delivery: { async send({ payload }) {
        sends.push(payload);
        return { status: 'receipt', messageId: String(sends.length), receivedAt: iso(time) };
      } },
    }, { globalIntervalMs: 1, recipientIntervalMs: 1 });
    runtime.pipeline.start();
    return runtime;
  };
  let runtime = open();
  async function close() { await runtime.pipeline.stop(); runtime.storage.close(); }
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get runtime() { return runtime; }, get parses() { return parses; }, evaluations, sends, open, path,
    time: () => time, advance: (ms: number) => { time += ms; },
    async reopen() { await close(); runtime = open(); },
    async flush(ticks = 40) { for (let i = 0; i < ticks; i++) { await runtime.pipeline.tick(); time++; } },
    add(value: SearchProfile, expectedRevision: number | null = null) {
      return runtime.pipeline.changeProfile('owner', { kind: 'upsert', profile: value, expectedRevision });
    },
  };
}
