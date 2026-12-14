import Database from 'better-sqlite3';
import { randomBytes, randomUUID } from 'node:crypto';
import type { StructuredLlmRequest } from '../domain/llm';

type Budget = StructuredLlmRequest['budget'];
type Purpose = StructuredLlmRequest['purpose'];
type PeriodLimit = { cost: number; attempts: number };
type Admission = { generation: string; day: string; month: string; charged: number; attempts: number; deadline: number };
const retentionMs = 32 * 24 * 60 * 60 * 1000;
const fenceMs = 15 * 60_000;

type Parameter = string | number | null;
interface Statement {
  get(...parameters: Parameter[]): unknown;
  run(...parameters: Parameter[]): { changes: number | bigint };
}

interface Connection {
  prepare(sql: string): Statement;
  exec(sql: string): unknown;
  close(): void;
}

function connect(path: string): Connection {
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    // The pinned better-sqlite3 release can abort during statement GC on Node 24.
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    return new sqlite.DatabaseSync(path);
  }
  const db = new Database(path);
  return {
    prepare: sql => db.prepare<Parameter[]>(sql),
    exec: sql => db.exec(sql),
    close: () => db.close(),
  };
}

function transaction<T>(db: Connection, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function state(db: Connection, key: string): string | undefined {
  return (db.prepare('SELECT value FROM llm_state WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

/**
 * Stop and verify all prior transport writers (including detached callbacks and older binaries)
 * before calling. Keep them stopped through recovery and restart with fresh current-version handles.
 * For upgrades, after the drain open and close the current runtime on the same ledger with the
 * existing budget configuration. Recovery replaces pending upgrade quarantine with a 15-minute
 * global fence. For current-version orphans the fence applies only to their canonical operations.
 * UTC totals and any billing halt survive. Never start an older binary on this ledger or resume
 * a stale copy. Use a stable UTC clock during reconciliation because a forward step can shorten
 * both this fence and the existing fence for settled ambiguity.
 */
export function recoverOpenRouterLedgerAfterDrain(options: {
  dbPath: string;
  allWritersStopped: true;
  now?: () => number;
}): { recovered: number; reconcileUntil: number } {
  if (options.allWritersStopped !== true) throw new Error('LLM recovery requires a verified transport drain');
  const db = connect(options.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    db.exec('PRAGMA synchronous = FULL');
    return transaction(db, () => {
      if (!state(db, 'writer-generation')) throw new Error('Initialize the current LLM ledger before recovery');
      const now = (options.now ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0 || now > 253402297199999
        || now < Number(state(db, 'wall-time') ?? 0)) throw new Error('Invalid LLM recovery clock');
      const reconcileUntil = now + fenceMs;
      const legacy = state(db, 'upgrade-quarantine') === 'pending';
      const recovered = db.prepare(`
        UPDATE llm_reservation SET state = 'ambiguous', confirmed = NULL,
        fence_until = ?, expires = ? WHERE state = 'active'
      `).run(reconcileUntil, reconcileUntil);
      if (legacy) {
        // Legacy digests cannot be converted back to canonical operation identities.
        db.exec("UPDATE llm_reservation SET digest = NULL");
        db.prepare("UPDATE llm_state SET value = ? WHERE key = 'upgrade-quarantine'").run(String(reconcileUntil));
      }
      db.exec("DELETE FROM llm_reservation WHERE state = 'issued'");
      const set = db.prepare('INSERT OR REPLACE INTO llm_state VALUES (?, ?)');
      set.run('writer-generation', randomUUID());
      set.run('wall-time', String(now));
      return { recovered: Number(recovered.changes), reconcileUntil };
    });
  } finally {
    db.close();
  }
}

export class Ledger {
  private readonly db: Connection;
  private readonly statements = new Map<string, Statement>();
  readonly digestKey: Buffer;
  private readonly generation: string;

  constructor(path: string, daily: PeriodLimit, monthly: PeriodLimit) {
    this.db = connect(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 1000');
      const mode = this.db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
      if (mode.journal_mode !== 'wal') throw new Error('LLM ledger requires a WAL file');
      this.db.exec('PRAGMA synchronous = FULL');
      this.generation = transaction(this.db, () => {
        const existing = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'llm_reservation'").get();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS llm_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS llm_period (
            period TEXT PRIMARY KEY, cost INTEGER NOT NULL, attempts INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS llm_reservation (
            id TEXT PRIMARY KEY, purpose TEXT NOT NULL, policy TEXT NOT NULL,
            input INTEGER NOT NULL, output INTEGER NOT NULL, expires INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'issued', digest TEXT UNIQUE, cost INTEGER
          );
        `);
        const fields = this.db.prepare("SELECT name FROM pragma_table_info('llm_reservation') WHERE name = 'confirmed'").get();
        if (!fields) {
          this.db.exec('ALTER TABLE llm_reservation ADD COLUMN confirmed INTEGER');
          this.db.exec('ALTER TABLE llm_reservation ADD COLUMN fence_until INTEGER');
        }
        let generation = state(this.db, 'writer-generation');
        if (!generation) {
          generation = randomUUID();
          this.statement("INSERT INTO llm_state VALUES ('writer-generation', ?)").run(generation);
          if (existing) this.db.exec("INSERT INTO llm_state VALUES ('upgrade-quarantine', 'pending')");
        }
        const policy = JSON.stringify([daily.cost, daily.attempts, monthly.cost, monthly.attempts]);
        this.statement("INSERT OR IGNORE INTO llm_state VALUES ('budget-policy', ?)").run(policy);
        const configured = this.statement("SELECT value FROM llm_state WHERE key = 'budget-policy'").get() as { value: string };
        if (configured.value !== policy) throw new Error('LLM shared ledger budget policy mismatch');
        return generation;
      });
      this.statement("INSERT OR IGNORE INTO llm_state VALUES ('digest', ?)").run(randomBytes(32).toString('hex'));
      const key = this.statement("SELECT value FROM llm_state WHERE key = 'digest'").get() as { value: string };
      this.digestKey = Buffer.from(key.value, 'hex');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private statement(sql: string): Statement {
    const prepared = this.statements.get(sql) ?? this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  issue(purpose: Purpose, input: number, output: number, policy: string, now: number, ttl: number): Budget {
    return transaction(this.db, () => {
      if (!this.currentGeneration()) throw new Error('LLM ledger writer generation changed');
      if (!this.advanceClock(now)) throw new Error('LLM ledger clock moved backward');
      this.statement("DELETE FROM llm_reservation WHERE state <> 'active' AND expires <= ? AND (fence_until IS NULL OR fence_until <= ?)").run(now, now);
      const rows = this.statement('SELECT COUNT(*) AS count FROM llm_reservation').get() as { count: number };
      if (rows.count >= 10_000) throw new Error('LLM reservation capacity reached');
      const reservationId = randomUUID();
      this.statement('INSERT INTO llm_reservation (id, purpose, policy, input, output, expires) VALUES (?, ?, ?, ?, ?, ?)')
        .run(reservationId, purpose.caller, policy, input, output, now + ttl);
      return { reservationId, maxInputTokens: input, maxOutputTokens: output };
    });
  }

  admit(purpose: Purpose, budget: Budget, policy: string, now: number, digest: string | null,
    charged: number, attempts: number, daily: PeriodLimit, monthly: PeriodLimit): Admission | 'duplicate' | undefined {
    return transaction(this.db, () => {
      if (!this.currentGeneration() || !this.advanceClock(now)) return undefined;
      const quarantine = state(this.db, 'upgrade-quarantine');
      if (quarantine !== undefined && !(now >= Number(quarantine))) return undefined;
      const exists = this.statement(`
        SELECT expires FROM llm_reservation WHERE id = ? AND purpose = ? AND policy = ? AND input = ?
        AND output = ? AND expires > ? AND state = 'issued'
      `).get(budget.reservationId, purpose.caller, policy, budget.maxInputTokens, budget.maxOutputTokens, now) as { expires: number } | undefined;
      if (!exists) return undefined;
      const day = new Date(now).toISOString().slice(0, 10);
      const month = day.slice(0, 7);
      const lastDay = this.statement("SELECT value FROM llm_state WHERE key = 'day'").get() as { value: string } | undefined;
      if (lastDay && day < lastDay.value) return undefined;
      if (attempts && this.statement("SELECT 1 FROM llm_state WHERE key = 'halt'").get()) return undefined;
      if (digest !== null) {
        this.statement("UPDATE llm_reservation SET digest = NULL WHERE digest = ? AND state <> 'active' AND fence_until <= ?").run(digest, now);
        if (this.statement('SELECT 1 FROM llm_reservation WHERE digest = ?').get(digest)) return 'duplicate';
      }
      for (const [period, limit] of [[day, daily], [month, monthly]] as const) {
        const used = this.statement('SELECT cost, attempts FROM llm_period WHERE period = ?').get(period) as PeriodLimit | undefined;
        if (attempts && ((used?.cost ?? 0) + charged > limit.cost || (used?.attempts ?? 0) + attempts > limit.attempts)) return undefined;
      }
      this.statement("INSERT OR REPLACE INTO llm_state VALUES ('day', ?)").run(day);
      // Keep original UTC totals available for reconciliation even after a long transport outage.
      for (const period of [day, month]) {
        this.statement(`
          INSERT INTO llm_period VALUES (?, ?, ?)
          ON CONFLICT(period) DO UPDATE SET cost = cost + excluded.cost, attempts = attempts + excluded.attempts
        `).run(period, charged, attempts);
      }
      this.statement("UPDATE llm_reservation SET state = 'active', digest = ?, fence_until = ?, expires = ? WHERE id = ?")
        .run(digest, now + fenceMs, now + retentionMs, budget.reservationId);
      return { generation: this.generation, day, month, charged, attempts, deadline: exists.expires };
    });
  }

  private currentGeneration(expected = this.generation): boolean {
    return expected === this.generation && expected === state(this.db, 'writer-generation');
  }

  private advanceClock(now: number): boolean {
    const prior = this.statement("SELECT value FROM llm_state WHERE key = 'wall-time'").get() as { value: string } | undefined;
    if (prior && Number(prior.value) > now) return false;
    this.statement("INSERT OR REPLACE INTO llm_state VALUES ('wall-time', ?)").run(String(now));
    return true;
  }

  settle(id: string, admission: Admission, cost: number, attempted: number, confirmed: number | null,
    halt: boolean, detached: boolean, now: number): void {
    transaction(this.db, () => {
      if (!this.currentGeneration(admission.generation)) throw new Error('LLM ledger writer generation changed');
      const settled = this.statement(`
        UPDATE llm_reservation SET state = CASE WHEN ? THEN 'active' WHEN ? AND digest IS NOT NULL THEN 'ambiguous' ELSE 'done' END,
        digest = CASE WHEN ? THEN digest ELSE NULL END,
        cost = ?, confirmed = ?, fence_until = ?, expires = ? WHERE id = ? AND state = 'active'
      `).run(Number(detached), Number(confirmed === null), Number(confirmed === null), cost, confirmed,
        now + fenceMs, now + retentionMs, id);
      if (Number(settled.changes) !== 1) throw new Error('LLM admission lost');
      for (const period of [admission.day, admission.month]) {
        this.statement('UPDATE llm_period SET cost = cost + ?, attempts = attempts + ? WHERE period = ?')
          .run(cost - admission.charged, attempted - admission.attempts, period);
      }
      if (halt) this.statement("INSERT OR IGNORE INTO llm_state VALUES ('halt', 'provider-limit')").run();
    });
  }

  finishDetached(id: string, admission: Admission, extraDebit: number, halt: boolean, now: number): void {
    transaction(this.db, () => {
      if (!this.currentGeneration(admission.generation)) throw new Error('LLM ledger writer generation changed');
      const settled = this.statement(`
        UPDATE llm_reservation SET state = 'ambiguous', cost = cost + ?, fence_until = ?, expires = ?
        WHERE id = ? AND state = 'active' AND cost IS NOT NULL
      `).run(extraDebit, now + fenceMs, now + retentionMs, id);
      if (Number(settled.changes) !== 1) throw new Error('LLM detached admission lost');
      for (const period of [admission.day, admission.month]) {
        this.statement('UPDATE llm_period SET cost = cost + ? WHERE period = ?').run(extraDebit, period);
      }
      if (halt) this.statement("INSERT OR IGNORE INTO llm_state VALUES ('halt', 'provider-limit')").run();
    });
  }

  cost(id: string, policy: string, confirmed: boolean): number | undefined {
    const sql = confirmed ? 'SELECT confirmed AS cost' : 'SELECT cost';
    const row = this.statement(`${sql} FROM llm_reservation WHERE id = ? AND policy = ?`).get(id, policy) as { cost: number | null } | undefined;
    return row?.cost ?? undefined;
  }

  halted(): boolean {
    return !this.currentGeneration() || Boolean(this.statement("SELECT 1 FROM llm_state WHERE key = 'halt'").get());
  }

  close(): void {
    this.db.close();
  }
}
