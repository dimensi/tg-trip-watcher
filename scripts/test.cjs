const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

function discover(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return discover(path);
    return entry.isFile() && entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.live.test.ts') ? [path] : [];
  });
}

const tests = discover('src').sort();
if (!tests.includes(join('src', 'index.test.ts'))) throw new Error('Missing src/index.test.ts');

// Pass only OS/toolchain settings. Runtime credentials, dotenv and paid flags stay out.
const env = Object.fromEntries(['PATH', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP']
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
const scratch = mkdtempSync(join(tmpdir(), 'trip-test-'));
try {
  const result = spawnSync(process.execPath, [
    '--require', './scripts/offline-test.cjs', '--import', 'tsx', '--test', ...tests,
  ], {
    env: {
      ...env,
      TZ: 'UTC',
      LOG_LEVEL: 'silent',
      CONFIG_PATH: join(scratch, 'config.json'),
      SQLITE_PATH: join(scratch, 'test.db'),
      TELEGRAM_API_ID: '1',
      TELEGRAM_API_HASH: 'offline-test-api-hash',
      BOT_TOKEN: '1:offline-test-bot-token',
      OPENROUTER_API_KEY: 'offline-test-adapter-key',
    },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
