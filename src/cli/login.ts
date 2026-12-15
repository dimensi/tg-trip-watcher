import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { envConfig, initJsonConfig, loadRuntimeEnv } from '../config';
import { buildTelegramClientParams } from '../telegram/mtProxy';
import { destroyTelegramClient, writePrivateSession } from '../telegram/session';

interface LoginClient {
  start(readCode: () => Promise<string>, readPassword: () => Promise<string>): Promise<void>;
  isAuthorized(): Promise<boolean>;
  save(): string;
  destroy(): Promise<void>;
}

export interface LocalLoginOptions {
  interactive: boolean;
  sessionPath: string;
  createClient(): LoginClient;
  readSecret(prompt: string): Promise<string>;
}

export const runLocalLogin = async (options: LocalLoginOptions): Promise<void> => {
  if (!options.interactive) throw new Error('Login requires an interactive terminal');
  const client = options.createClient();
  try {
    await client.start(
      async () => (await options.readSecret('Telegram code: ')).trim(),
      async () => options.readSecret('Telegram 2FA password: '),
    );
    if (!(await client.isAuthorized())) throw new Error('Telegram login did not authorize the session');
    writePrivateSession(options.sessionPath, client.save());
  } finally {
    await destroyTelegramClient(client);
  }
};

const readSecret = async (prompt: string): Promise<string> => {
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
  const abort = new AbortController();
  reader.once('SIGINT', () => abort.abort());
  reader.once('close', () => abort.abort());
  try {
    process.stderr.write(prompt);
    return await reader.question('', { signal: abort.signal });
  } finally {
    reader.close();
    sink.end();
    process.stderr.write('\n');
  }
};

const main = async (): Promise<void> => {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.argv.length !== 2) {
    process.stderr.write('Run login locally in an interactive terminal without arguments.\n');
    process.exitCode = 1;
    return;
  }
  loadRuntimeEnv();
  const phone = process.env.TELEGRAM_PHONE_NUMBER;
  if (!phone?.trim()) {
    process.stderr.write('Set TELEGRAM_PHONE_NUMBER for local login.\n');
    process.exitCode = 1;
    return;
  }
  const { TelegramClient } = await import('telegram');
  const { Logger, LogLevel } = await import('telegram/extensions/Logger');
  const { StringSession } = await import('telegram/sessions');
  const { telegram } = initJsonConfig();
  await runLocalLogin({
    interactive: true,
    sessionPath: telegram.sessionPath,
    readSecret,
    createClient: () => {
      const session = new StringSession('');
      const client = new TelegramClient(session, envConfig.telegramApiId, envConfig.telegramApiHash, {
        ...buildTelegramClientParams(process.env.MT_PROXY),
        baseLogger: new Logger(LogLevel.NONE),
      });
      return {
        start: async (phoneCode, password) => client.start({
          phoneNumber: async () => phone,
          phoneCode,
          password,
          firstAndLastNames: async () => { throw new Error('Login requires an existing account'); },
          onError: async () => true,
        }),
        isAuthorized: () => client.isUserAuthorized(),
        save: () => session.save(),
        destroy: () => client.destroy(),
      };
    },
  });
  process.stderr.write('Telegram session saved.\n');
};

if (require.main === module) {
  void main().catch(() => {
    process.stderr.write('Telegram login failed. Check local credentials and session file permissions.\n');
    process.exitCode = 1;
  });
}
