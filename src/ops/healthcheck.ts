import { get, type RequestOptions } from 'node:http';
import { readMiniAppConfig } from '../runtime/miniAppConfig';
import { resolveOperationsSocketPath } from './socketPath';

function check(options: RequestOptions): Promise<boolean> {
  return new Promise(resolve => {
    const request = get({ ...options, agent: false, signal: AbortSignal.timeout(2_000) }, response => {
      response.once('error', () => resolve(false));
      response.once('end', () => resolve(response.complete && response.statusCode === 200));
      response.resume();
    });
    request.once('error', () => resolve(false));
  });
}

async function main() {
  process.exitCode = 1;
  const miniApp = readMiniAppConfig(process.env);
  const socketPath = resolveOperationsSocketPath(process.env.OPS_SOCKET_PATH);

  if (!await check({ socketPath, path: miniApp ? '/live' : '/ready' })) return;
  if (miniApp && !await check({ hostname: '127.0.0.1', port: miniApp.port, path: '/' })) return;

  process.exitCode = 0;
}

void main();
