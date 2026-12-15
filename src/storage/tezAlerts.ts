import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { compareDecimal } from '../domain/price';
import type { TezQuote } from '../sources/tezQuote';

type IgnoreScope = 'hotel' | 'tour';
interface AlertRow {
  token: string;
  quote: string;
  available: number;
  attempts: number;
}

export function installTezAlerts(db: Database.Database): void {
  db.exec(`
    CREATE TABLE tez_search_quotes (
      scope TEXT NOT NULL, query TEXT NOT NULL, observed INTEGER NOT NULL, quotes TEXT NOT NULL,
      PRIMARY KEY(scope,query)
    );
    CREATE TABLE tez_alerts (
      owner TEXT NOT NULL, token TEXT NOT NULL, scope TEXT NOT NULL, query TEXT NOT NULL,
      tour TEXT NOT NULL, currency TEXT NOT NULL, amount TEXT NOT NULL, quote TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','submitted','rejected')),
      available INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner,token)
    );
    CREATE INDEX tez_alert_price ON tez_alerts(owner,tour,currency,state);
    CREATE UNIQUE INDEX tez_alert_pending ON tez_alerts(owner,scope,query) WHERE state='pending';
    CREATE TABLE tez_ignores (
      owner TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('hotel','tour')), target TEXT NOT NULL, token TEXT NOT NULL,
      PRIMARY KEY(owner,kind,target), FOREIGN KEY(owner,token) REFERENCES tez_alerts(owner,token)
    );
  `);
}

export function tezAlerts(db: Database.Database) {
  return {
    saveQuotes(scope: string, query: string, now: number, quotes: readonly TezQuote[]) {
      db.prepare(`INSERT INTO tez_search_quotes VALUES (?,?,?,?) ON CONFLICT(scope,query)
        DO UPDATE SET observed=excluded.observed,quotes=excluded.quotes`).run(scope, query, now, JSON.stringify(quotes));
    },
    readQuotes(scope: string, query: string, now: number): TezQuote[] | undefined {
      const row = db.prepare('SELECT quotes,observed FROM tez_search_quotes WHERE scope=? AND query=?').get(scope, query) as
        { quotes: string; observed: number } | undefined;
      if (!row) return undefined;

      return row.observed > now - 86_400_000 && row.observed <= now ? JSON.parse(row.quotes) as TezQuote[] : [];
    },
    ignores(owner: string) {
      const rows = db.prepare('SELECT kind,target FROM tez_ignores WHERE owner=?').all(owner) as
        { kind: IgnoreScope; target: string }[];
      const ignored = new Set(rows.map(({ kind, target }) => `${kind}:${target}`));
      return (quote: Pick<TezQuote, 'hotel' | 'tour'>) => ignored.has(`hotel:${quote.hotel}`) || ignored.has(`tour:${quote.tour}`);
    },
    action(owner: string, token: string, scope?: IgnoreScope, undo = false): TezQuote | undefined {
      const alert = db.prepare("SELECT quote FROM tez_alerts WHERE owner=? AND token=? AND state='submitted'")
        .get(owner, token) as Pick<AlertRow, 'quote'> | undefined;
      if (!alert) return;
      const quote = JSON.parse(alert.quote) as TezQuote;
      if (!scope) return quote;
      if (undo) {
        db.prepare('DELETE FROM tez_ignores WHERE owner=? AND kind=? AND target=? AND token=?')
          .run(owner, scope, quote[scope], token);
      } else {
        db.prepare('INSERT INTO tez_ignores VALUES (?,?,?,?) ON CONFLICT(owner,kind,target) DO UPDATE SET token=excluded.token')
          .run(owner, scope, quote[scope], token);
      }
      return quote;
    },
    prepare(owner: string, scope: string, query: string, quote: TezQuote, available: number, now: number,
      minimumPercent = 0): AlertRow | undefined {
      const attempt = db.transaction(() => {
        const prices = db.prepare("SELECT amount FROM tez_alerts WHERE owner=? AND tour=? AND currency=? AND state<>'pending'")
          .pluck().all(owner, quote.tour, quote.price.currency) as string[];
        if (prices.some(price => compareDecimal(quote.price.amount, price) >= 0 ||
          (minimumPercent > 0 && Number(quote.price.amount) > Number(price) * (1 - minimumPercent / 100)))) return;
        const pending = db.prepare("SELECT token,quote,available,attempts FROM tez_alerts WHERE owner=? AND scope=? AND query=? AND state='pending'")
          .get(owner, scope, query) as AlertRow | undefined;
        if (pending) {
          const previous = JSON.parse(pending.quote) as TezQuote;
          if (previous.tour === quote.tour && previous.price.currency === quote.price.currency
            && compareDecimal(previous.price.amount, quote.price.amount) === 0) return pending;
          db.prepare('DELETE FROM tez_alerts WHERE owner=? AND token=?').run(owner, pending.token);
        }
        const row = { token: randomUUID(), quote: JSON.stringify(quote), available, attempts: 0 };
        db.prepare(`INSERT INTO tez_alerts(owner,token,scope,query,tour,currency,amount,quote,state,available)
          VALUES (?,?,?,?,?,?,?,?,'pending',?)`).run(owner, row.token, scope, query, quote.tour, quote.price.currency,
          quote.price.amount, row.quote, row.available);
        return row;
      });
      const alert = attempt.immediate();
      return alert && alert.available <= now ? alert : undefined;
    },
    submit(owner: string, alert: AlertRow, now: number): boolean {
      return db.prepare(`UPDATE tez_alerts SET state='submitted',attempts=attempts+1 WHERE owner=? AND token=? AND state='pending'
        AND NOT EXISTS (SELECT 1 FROM rate_limits WHERE scope IN ('global',?) AND deadline>?)`)
        .run(owner, alert.token, `recipient:${owner}`, now).changes === 1;
    },
    reject(owner: string, alert: AlertRow, retryAt?: number) {
      db.transaction(() => {
        if (retryAt !== undefined) db.prepare(`INSERT INTO rate_limits VALUES ('global',?)
          ON CONFLICT(scope) DO UPDATE SET deadline=max(rate_limits.deadline,excluded.deadline)`).run(retryAt);
        const retry = retryAt !== undefined && alert.attempts < 2;
        db.prepare('UPDATE tez_alerts SET state=?,available=? WHERE owner=? AND token=?')
          .run(retry ? 'pending' : 'rejected', retryAt ?? alert.available, owner, alert.token);
      }).immediate();
    },
  };
}
