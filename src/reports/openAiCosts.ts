import Database from 'better-sqlite3';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { aiModel, aiReserve } from '../runtime/aiModel';
import type { ParseTrace } from '../services/travelPorts';

const day = 86_400_000;
const moscow = 3 * 3_600_000;
const dayStart = (now: number) => Math.floor((now + moscow) / day) * day - moscow;
const date = (now: number) => new Date(now + moscow).toISOString().slice(0, 10);
type Outcome = 'ok' | 'invalid' | 'failed';
type Totals = { requests: number; unknown: number; failed: number; invalid: number; input: number;
  cached: number; output: number; nanos: number };
type Kind = 'dialogue' | 'keywords' | 'relevance' | 'post' | 'hotel';
export type WholePostRejection = 'row-shape' | 'line-range' | 'struck-offer' | 'no-grounded-core' | 'duplicate' | 'candidate-schema';
export type WholePostDecodeIssue = 'incomplete' | 'refused' | 'invalid-json' | 'invalid-envelope' | 'decoder-error';
export type WholePostDiagnostic = { issue: WholePostDecodeIssue } | {
  accepted: number; rejected: number; lostFields: number; reasons: Partial<Record<WholePostRejection, number>>;
};
// One Responses web_search invocation per hotel lookup, in addition to token usage.
const webSearchNanos = 10_000_000;
export class AiBudgetExceeded extends Error {
  constructor() { super('OpenAI daily budget exhausted'); }
}

export function openOpenAiCosts(path: string, clock = Date.now) {
  const db = new Database(path, { timeout: 1000 });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS openai_tracking (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS openai_attempts (id INTEGER PRIMARY KEY, started INTEGER NOT NULL,
        outcome TEXT NOT NULL, input INTEGER, cached INTEGER, output INTEGER, nanos INTEGER);
      CREATE INDEX IF NOT EXISTS openai_attempts_started ON openai_attempts(started);`);
    db.transaction(() => {
      const columns = new Set((db.pragma('table_info(openai_attempts)') as { name: string }[]).map(c => c.name));
      for (const [name, definition] of [
        ['kind', "TEXT NOT NULL DEFAULT 'post'"], ['model', "TEXT NOT NULL DEFAULT 'gpt-4o-mini'"],
        ['reserve', 'INTEGER NOT NULL DEFAULT 0'], ['input_rate', 'INTEGER NOT NULL DEFAULT 150'],
        ['cached_rate', 'INTEGER NOT NULL DEFAULT 75'], ['output_rate', 'INTEGER NOT NULL DEFAULT 600'],
        ['post_job', 'TEXT'], ['post_try', 'INTEGER'], ['post_build', 'TEXT'], ['post_detail', 'TEXT'],
      ]) if (!columns.has(name)) db.exec(`ALTER TABLE openai_attempts ADD COLUMN ${name} ${definition}`);
    }).immediate();
    db.prepare('INSERT OR IGNORE INTO openai_tracking VALUES (1,?)').run(clock());
  } catch (error) {
    db.close();
    throw error;
  }
  const started = db.prepare('SELECT started FROM openai_tracking WHERE id=1').pluck().get() as number;
  const configured = process.env.TRIP_OPENAI_DAILY_USD ?? '0.50';
  const dollars = Number(configured);
  if (!configured.trim() || !Number.isFinite(dollars) || dollars < 0 || !Number.isSafeInteger(Math.round(dollars * 1e9))) {
    db.close();
    throw new Error('Invalid TRIP_OPENAI_DAILY_USD');
  }
  const limit = Math.round(dollars * 1e9);
  const release = process.env.TRIP_BUILD_REVISION ?? '';
  const build = /^[a-f0-9]{40}$/u.test(release) ? release : null;
  const insert = db.prepare(`INSERT INTO openai_attempts
    (started,outcome,kind,model,reserve,input_rate,cached_rate,output_rate,post_job,post_try,post_build)
    VALUES (?,'pending',?,?,?,?,?,?,?,?,?)`);
  const spent = db.prepare('SELECT coalesce(sum(coalesce(nanos,reserve)),0) FROM openai_attempts WHERE started>=? AND started<?').pluck();
  const hotelAttempts = db.prepare("SELECT count(*) FROM openai_attempts WHERE kind='hotel' AND started>=? AND started<?").pluck();
  const begin = db.transaction((kind: Kind, reserve: number, trace?: ParseTrace) => {
    const now = clock(), start = dayStart(now);
    if (kind === 'hotel') {
      if (Number(hotelAttempts.get(start, start + day)) >= 5) throw new AiBudgetExceeded();
      reserve += webSearchNanos;
    }
    if ((spent.get(start, start + day) as number) + reserve > limit) throw new AiBudgetExceeded();
    return insert.run(now, kind, aiModel, reserve, aiReserve(1, 0), aiReserve(1, 0, 1), aiReserve(0, 1),
      kind === 'post' ? trace?.id ?? null : null, kind === 'post' ? trace?.attempt ?? null : null,
      kind === 'post' ? build : null).lastInsertRowid;
  });
  const finish = db.prepare("UPDATE openai_attempts SET outcome=?,input=?,cached=?,output=?,nanos=?,post_detail=? WHERE id=? AND outcome='pending'");
  const rates = db.prepare('SELECT kind, input_rate, cached_rate, output_rate FROM openai_attempts WHERE id=?');
  const aggregate = db.prepare(`SELECT count(*) requests, count(*)-count(nanos) unknown, count(CASE WHEN outcome='failed' THEN 1 END) failed,
    count(CASE WHEN outcome='invalid' THEN 1 END) invalid, coalesce(sum(input),0) input, coalesce(sum(cached),0) cached,
    coalesce(sum(output),0) output, coalesce(sum(nanos),0) nanos FROM openai_attempts WHERE started>=? AND started<?`);
  const breakdown = db.prepare(`SELECT kind, model, count(*) requests, count(*)-count(nanos) unknown,
    coalesce(sum(nanos),0) nanos FROM openai_attempts WHERE started>=? AND started<? GROUP BY kind,model ORDER BY kind,model`);
  function section(label: string, from: number, to: number) {
    if (to <= started) return label + ' — учёт ещё не вёлся.';
    const t = aggregate.get(from, to) as Totals;
    const coverage = from < started ? ' · неполный период с ' + date(started) : '';
    const cost = t.requests > 0 && t.requests === t.unknown ? 'оценка недоступна' : `≈ $${(t.nanos / 1e9).toFixed(6)}`;
    const groups = breakdown.all(from, to) as { kind: string; model: string; requests: number; unknown: number; nanos: number }[];
    return `${label}${coverage} — ${cost}; запросов ${t.requests}; токены: вход ${t.input} (кэш ${t.cached}), выход ${t.output}.\n`
      + `Ошибок ${t.failed}, некорректных ответов ${t.invalid}, без данных об использовании ${t.unknown}.`
      + groups.map(g => `\n${g.kind} · ${g.model}: ${g.requests} запросов, ${g.requests === g.unknown
        ? 'оценка недоступна' : `≈ $${(g.nanos / 1e9).toFixed(6)}`}, без данных ${g.unknown}.`).join('');
  }
  const heading = 'OpenAI · оценка расходов в USD по данным API. Другие провайдеры не включены.';
  return {
    firstMorning: dayStart(started) + day + 9 * 3_600_000,
    begin(kind: Kind = 'post', reserveNanos = aiReserve(16_000, 2000), trace?: ParseTrace) {
      if (!Number.isSafeInteger(reserveNanos) || reserveNanos < 0) throw new Error('Invalid OpenAI reservation');
      return begin.immediate(kind, reserveNanos, trace);
    },
    finish(id: number | bigint, outcome: Outcome, usage?: ChatCompletion['usage'], diagnostic?: WholePostDiagnostic) {
      const input = usage?.prompt_tokens, output = usage?.completion_tokens, cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const detail = diagnostic ? JSON.stringify(diagnostic) : null;
      if (input === undefined || output === undefined || ![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) {
        finish.run(outcome, null, null, null, null, detail, id);
        return;
      }
      const rate = rates.get(id) as { kind: Kind; input_rate: number; cached_rate: number; output_rate: number } | undefined;
      if (!rate) return;
      finish.run(outcome, input, cached, output,
        (input - cached) * rate.input_rate + cached * rate.cached_rate + output * rate.output_rate
          + (rate.kind === 'hotel' ? webSearchNanos : 0), detail, id);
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
