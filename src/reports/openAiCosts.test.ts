import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openOpenAiCosts } from './openAiCosts';
import { wholePostParser, WHOLE_POST_VERSION } from '../runtime/wholePost';
import { raw } from '../services/travelTestFixtures';

test('OpenAI accounting persists known usage, errors and in-flight attempts across Moscow midnight', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'openai-costs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'usage.sqlite');
  let now = Date.parse('2026-12-31T20:59:00Z');
  let costs = openOpenAiCosts(path, () => now);
  const parser = wholePostParser({ version: 'local', async parse() { throw new Error('Unexpected fallback'); } },
    () => true, async () => ({
      id: 'fixture', created: 0, model: 'gpt-4o-mini', object: 'chat.completion',
      usage: { prompt_tokens: 2000, completion_tokens: 500, total_tokens: 2500, prompt_tokens_details: { cached_tokens: 1000 } },
      choices: [], // Invalid response with confirmed token usage.
    }), costs);
  assert.equal(parser.version, WHOLE_POST_VERSION);
  await parser.parse(raw(), { signal: new AbortController().signal });
  costs.finish(costs.begin(), 'failed');
  costs.begin(); // A process exit leaves this attempt visible as unknown.
  costs.close();
  now = Date.parse('2026-12-31T21:00:00Z');
  costs = openOpenAiCosts(path, () => now);
  t.after(() => costs.close());
  assert.equal(costs.firstMorning, Date.parse('2027-01-01T06:00:00Z'));
  assert.match(costs.summary(), /Вчера.*\$0\.000525; запросов 3; токены: вход 2000 \(кэш 1000\), выход 500/u);
  assert.match(costs.summary(), /Ошибок 1, некорректных ответов 1, без данных об использовании 2/u);
  assert.match(costs.daily(costs.firstMorning), /2026-12-31 \(МСК\).*неполный период/u);
  assert.match(costs.daily(costs.firstMorning + 86_400_000), /2027-01-01 \(МСК\).*\$0\.000000; запросов 0/u);
});
