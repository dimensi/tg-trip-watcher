import Database from 'better-sqlite3';
import type { ChatCompletion } from 'openai/resources/chat/completions';

const day = 86_400_000;
const moscow = 3 * 3_600_000;
const dayStart = (now: number) => Math.floor((now + moscow) / day) * day - moscow;
const date = (now: number) => new Date(now + moscow).toISOString().slice(0, 10);
type Outcome = 'ok' | 'invalid' | 'failed';
type Totals = { requests: number; unknown: number; failed: number; invalid: number; input: number;
  cached: number; output: number; nanos: number };

export function openOpenAiCosts(path: string, clock = Date.now) {
  const db = new Database(path, { timeout: 1000 });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS openai_tracking (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS openai_attempts (id INTEGER PRIMARY KEY, started INTEGER NOT NULL,
        outcome TEXT NOT NULL, input INTEGER, cached INTEGER, output INTEGER, nanos INTEGER);
      CREATE INDEX IF NOT EXISTS openai_attempts_started ON openai_attempts(started);`);
    db.prepare('INSERT OR IGNORE INTO openai_tracking VALUES (1,?)').run(clock());
  } catch (error) {
    db.close();
    throw error;
  }
  const started = db.prepare('SELECT started FROM openai_tracking WHERE id=1').pluck().get() as number;
  const begin = db.prepare("INSERT INTO openai_attempts(started,outcome) VALUES (?,'pending')");
  const finish = db.prepare("UPDATE openai_attempts SET outcome=?,input=?,cached=?,output=?,nanos=? WHERE id=? AND outcome='pending'");
  const aggregate = db.prepare(`SELECT count(*) requests, count(*)-count(nanos) unknown, count(CASE WHEN outcome='failed' THEN 1 END) failed,
    count(CASE WHEN outcome='invalid' THEN 1 END) invalid, coalesce(sum(input),0) input, coalesce(sum(cached),0) cached,
    coalesce(sum(output),0) output, coalesce(sum(nanos),0) nanos FROM openai_attempts WHERE started>=? AND started<?`);
  function section(label: string, from: number, to: number) {
    if (to <= started) return label + ' — учёт ещё не вёлся.';
    const t = aggregate.get(from, to) as Totals;
    const coverage = from < started ? ' · неполный период с ' + date(started) : '';
    const cost = t.requests > 0 && t.requests === t.unknown ? 'оценка недоступна' : `≈ $${(t.nanos / 1e9).toFixed(6)}`;
    return `${label}${coverage} — ${cost}; запросов ${t.requests}; токены: вход ${t.input} (кэш ${t.cached}), выход ${t.output}.\n`
      + `Ошибок ${t.failed}, некорректных ответов ${t.invalid}, без данных об использовании ${t.unknown}.`;
  }
  const heading = 'OpenAI GPT-4o mini · оценка расходов в USD по данным API. Другие провайдеры не включены.';
  return {
    firstMorning: dayStart(started) + day + 9 * 3_600_000,
    begin: () => begin.run(clock()).lastInsertRowid,
    finish(id: number | bigint, outcome: Outcome, usage?: ChatCompletion['usage']) {
      const input = usage?.prompt_tokens, output = usage?.completion_tokens, cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
      if (input === undefined || output === undefined || ![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) {
        finish.run(outcome, null, null, null, null, id);
        return;
      }
      // USD per million tokens: input 0.15, cached input 0.075, output 0.60.
      finish.run(outcome, input, cached, output, (input - cached) * 150 + cached * 75 + output * 600, id);
    },
    summary(now = clock()) {
      const today = dayStart(now);
      const local = new Date(now + moscow);
      const month = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - moscow;
      return [heading, section('Сегодня (МСК)', today, now + 1), section('Вчера (МСК)', today - day, today),
        section('Месяц (МСК)', month, now + 1)].join('\n\n');
    },
    daily(slot: number) {
      const end = dayStart(slot);
      return heading + '\n\n' + section(date(end - day) + ' (МСК)', end - day, end);
    },
    close: () => db.close(),
  };
}
export type OpenAiCosts = ReturnType<typeof openOpenAiCosts>;
