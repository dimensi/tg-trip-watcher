import { get } from 'node:http';
import { resolveOperationsSocketPath } from './socketPath';

process.exitCode = 1;
const request = get({
  socketPath: resolveOperationsSocketPath(process.env.OPS_SOCKET_PATH),
  path: '/ready',
}, response => {
  response.on('error', () => { process.exitCode = 1; });
  response.once('end', () => {
    if (response.complete && response.statusCode === 200) process.exitCode = 0;
  });
  response.resume();
});
request.setTimeout(2_000, () => request.destroy());
request.on('error', () => { process.exitCode = 1; });
