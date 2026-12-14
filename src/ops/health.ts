import { createServer } from 'node:http';
import { chmod } from 'node:fs/promises';
import { resolveOperationsSocketPath } from './socketPath';

export const components = ['source', 'queue', 'db', 'llm', 'parser', 'notifications'] as const;
export type Component = typeof components[number];
export type Status = 'unknown' | 'ok' | 'degraded' | 'unavailable' | 'disabled';
const outcomes = ['success', 'failure', 'retry', 'skipped'] as const;
export type Outcome = typeof outcomes[number];
export type Probe = (signal: AbortSignal) => Status | Promise<Status>;

export function createOperations(
  probes: Partial<Record<Component, Probe>> = {},
  required: readonly Component[] = components,
  probeTimeoutMs = 500,
  effectiveStatus: (component: Component, observed: Status) => Status = (_component, observed) => observed,
  allowDisabled: readonly Component[] = [],
) {
  const statuses = new Map<Component, Status>();
  const counters = new Map<string, number>();
  const pending = new Map<Component, Promise<void>>();
  let running = false;

  function setStatus(component: Component, status: Status) {
    if (components.includes(component) &&
        ['unknown', 'ok', 'degraded', 'unavailable', 'disabled'].includes(status)) {
      statuses.set(component, status);
    }
  }

  function refresh(component: Component) {
    const probe = probes[component];
    if (!probe) return;
    const existing = pending.get(component);
    if (existing) return existing;
    const update = runProbe(component, probe);
    pending.set(component, update);
    return update;
  }

  async function runProbe(component: Component, probe: Probe) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = Promise.resolve().then(() => probe(controller.signal)).then(status => {
      if (!controller.signal.aborted) setStatus(component, status);
    }).catch(() => {
      if (!controller.signal.aborted) setStatus(component, 'unavailable');
    }).finally(() => pending.delete(component));
    try {
      await Promise.race([work, new Promise<void>(resolve => {
        timer = setTimeout(() => {
          setStatus(component, 'unavailable');
          controller.abort();
          resolve();
        }, probeTimeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    setRunning(value: boolean) { running = value; },
    setStatus,
    record(component: Component, outcome: Outcome) {
      if (!components.includes(component) || !outcomes.includes(outcome)) return;
      const key = `${component}:${outcome}`;
      counters.set(key, Math.min(Number.MAX_SAFE_INTEGER, (counters.get(key) ?? 0) + 1));
    },
    live() { return running; },
    async readiness() {
      await Promise.all(components.map(refresh));
      const status = Object.fromEntries(components.map(component => [
        component, effectiveStatus(component, statuses.get(component) ?? 'unknown'),
      ]));
      const ready = running && required.every(component => status[component] === 'ok'
        || (status[component] === 'disabled' && allowDisabled.includes(component)));
      return { ready, status };
    },
    metrics() {
      return components.flatMap(component => outcomes.map(outcome =>
        `trip_watcher_operations_total{component="${component}",outcome="${outcome}"} ${counters.get(`${component}:${outcome}`) ?? 0}`,
      )).join('\n') + '\n';
    },
  };
}

export async function publishOperations(
  configuredPath: string | undefined, operations: ReturnType<typeof createOperations>,
): Promise<() => Promise<void>> {
  const socketPath = resolveOperationsSocketPath(configuredPath);
  const server = createServer(async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    if (request.url === '/metrics') {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(operations.metrics());
      return;
    }
    if (request.url === '/live') {
      response.writeHead(operations.live() ? 200 : 503).end();
      return;
    }
    if (request.url === '/ready') {
      const readiness = await operations.readiness();
      response.writeHead(readiness.ready ? 200 : 503, { 'content-type': 'application/json' })
        .end(JSON.stringify(readiness));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const close = async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  };
  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return close;
}
