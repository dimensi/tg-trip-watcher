import { isAbsolute } from 'node:path';

const defaultSocketPath = '/tmp/tg-trip-watcher/ops.sock';

export function resolveOperationsSocketPath(configured: string | undefined): string {
  const socketPath = configured ?? defaultSocketPath;
  if (!isAbsolute(socketPath) || socketPath === '/' ||
      socketPath !== socketPath.trim() || socketPath.includes('\0')) {
    throw new Error('OPS_SOCKET_PATH must be an absolute Unix socket file path');
  }
  return socketPath;
}
