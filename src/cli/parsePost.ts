import dotenv from 'dotenv';
import path from 'node:path';

type ParsedCli = { configPath?: string; textArg?: string; structured: boolean; postedAt?: string };

const parseArgv = (argv: string[]): ParsedCli => {
  const rest: string[] = [];
  let configPath: string | undefined;
  let postedAt: string | undefined;
  let structured = false;
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--structured') {
      structured = true;
      continue;
    }
    if (a === '--posted-at') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('Missing value for --posted-at');
      postedAt = next;
      i += 1;
      continue;
    }
    if (a === '--config') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing value for --config');
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (a.startsWith('--')) {
      throw new Error(`Unknown option: ${a}`);
    }
    rest.push(a);
  }
  if (rest.length > 1) {
    throw new Error('Expected at most one text argument');
  }
  if (structured && (!postedAt || configPath)) {
    throw new Error('--structured requires --posted-at and uses no --config');
  }
  if (!structured && postedAt) throw new Error('--posted-at requires --structured');
  return { configPath, textArg: rest[0], structured, postedAt };
};

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
};

async function main(): Promise<void> {
  let parsed: ParsedCli;
  try {
    parsed = parseArgv(process.argv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  }

  if (!parsed.structured) {
    dotenv.config();
    if (parsed.configPath) process.env.CONFIG_PATH = path.resolve(parsed.configPath);
    const { initJsonConfig } = await import('../config/jsonConfig');
    initJsonConfig();
  }

  let text: string;
  if (parsed.textArg !== undefined) {
    text = parsed.textArg;
  } else {
    if (process.stdin.isTTY) {
      process.stderr.write(
        'Reading post text from stdin. Paste or pipe content, then end input (Ctrl+D on Unix, Ctrl+Z then Enter on Windows). Or pass the text as the first argument.\n'
      );
    }
    text = await readStdin();
  }
  if (!text.trim()) {
    process.stderr.write('No input text (provide one argument or stdin)\n');
    process.exit(1);
  }

  try {
    if (parsed.structured && parsed.postedAt) {
      const { parseStage1, stage1TextMessage } = await import('../parser/stage1');
      const result = await parseStage1(stage1TextMessage(text, parsed.postedAt));
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return;
    }
    const { parseTourWithTrace } = await import('../parser/index');
    const trace = await parseTourWithTrace(text.trim());
    process.stdout.write(`${JSON.stringify(trace, null, 2)}\n`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`${msg}\n`);
    process.exit(2);
  }
}

void main().catch((e) => {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`${msg}\n`);
  process.exit(2);
});
