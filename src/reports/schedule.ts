import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { createListingReader } from './listingHistory';
import type { ReportFilter } from './projection';

export type Cadence = 'daily' | 'weekly';
const day = 86_400_000;
const hour = 3_600_000;
const leaseMs = 60_000;

export function reportSlot(now: number, cadence: Cadence) {
  // Moscow 09:00 is 06:00 UTC. The local date turns over here for delivery windows.
  const utcDay = Math.floor((now - 6 * hour) / day);
  const weekday = (utcDay + 3) % 7; // 1970-01-01 was Thursday.
  return (utcDay - (cadence === 'weekly' ? weekday : 0)) * day + 6 * hour;
}

interface Claim {
  owner: string;
  recipient: string;
  cadence: Cadence;
  slot: number;
  token: string;
  filter: ReportFilter;
  profileId?: string;
  textOnly: boolean;
}

export type ReportOutcome = { state: 'sent'; messageId: number } | { state: 'ambiguous' | 'failed' } | { state: 'retry'; until: number } | { state: 'photo-rejected' };

export function openReportSchedule(path: string, costs = false) {
  const table = costs ? 'cost_schedules' : 'report_schedules';
  const db = new Database(path, { fileMustExist: true, timeout: 0 });
  try {
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      owner TEXT NOT NULL, cadence TEXT NOT NULL CHECK(cadence IN ('daily','weekly')),
      recipient TEXT NOT NULL, enabled INTEGER NOT NULL, slot INTEGER NOT NULL,
      state TEXT NOT NULL, token TEXT, deadline INTEGER NOT NULL, attempts INTEGER NOT NULL,
      filter TEXT NOT NULL, profile TEXT, message INTEGER,
      PRIMARY KEY(owner,cadence)
    )`);
  } catch (error) {
    db.close();
    throw error;
  }
  const bound = db.prepare('SELECT 1 FROM bindings WHERE owner=? AND recipient=?');
  const ready = db.prepare("SELECT 1 FROM rate_limits WHERE deadline>? AND scope IN ('global',?)");
  const setRate = db.prepare(`INSERT INTO rate_limits VALUES (?,?) ON CONFLICT(scope)
    DO UPDATE SET deadline=max(rate_limits.deadline,excluded.deadline)`);
  const updateSubscription = db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,'idle',NULL,0,0,?,?,NULL)
    ON CONFLICT(owner,cadence) DO UPDATE SET recipient=excluded.recipient,enabled=excluded.enabled,
    slot=max(${table}.slot,excluded.slot),state='idle',token=NULL,deadline=0,attempts=0,
    filter=excluded.filter,profile=excluded.profile,message=NULL
    WHERE ${table}.enabled<>excluded.enabled OR ${table}.recipient<>excluded.recipient`);
  const status = db.prepare(`SELECT cadence FROM ${table} WHERE owner=? AND recipient=? AND enabled=1`);
  const find = db.prepare(`SELECT * FROM ${table} WHERE owner=? AND cadence=?`);
  const advance = db.prepare(`UPDATE ${table} SET slot=?,state='ready',deadline=0,token=NULL,attempts=0,message=NULL WHERE owner=? AND cadence=?`);
  const expire = db.prepare(`UPDATE ${table} SET state='ambiguous',token=NULL WHERE owner=? AND cadence=? AND state='sending' AND deadline<=?`);
  const lease = db.prepare(`UPDATE ${table} SET state=CASE WHEN state IN ('text-ready','leased-text') THEN 'leased-text' ELSE 'leased' END,
      token=?,deadline=?
    WHERE owner=? AND cadence=? AND slot=? AND state IN ('ready','leased','text-ready','leased-text') AND deadline<=? AND attempts<3`);
  const submit = db.prepare(`UPDATE ${table} SET state='sending',deadline=?,attempts=attempts+1
    WHERE owner=? AND recipient=? AND cadence=? AND slot=? AND token=? AND enabled=1 AND state IN ('leased','leased-text') AND deadline>?`);
  const settle = db.prepare(`UPDATE ${table} SET state=?,token=?,deadline=?,message=?,attempts=attempts-?
    WHERE owner=? AND recipient=? AND cadence=? AND slot=? AND token=? AND state='sending'`);
  const abandon = db.prepare(`UPDATE ${table} SET state=CASE WHEN state='leased-text' THEN 'text-ready' ELSE 'ready' END,token=?,deadline=?
    WHERE owner=? AND recipient=? AND cadence=? AND slot=? AND token=? AND state IN ('leased','leased-text')`);
  type Subscription = { enabled: number; recipient: string; slot: number; state: string; attempts: number; deadline: number; filter: ReportFilter; profile: string | null; token: string | null };

  return {
    close: () => db.close(),
    readListingHistory: createListingReader(db),
    subscriptions(owner: string, recipient: string) {
      return new Set((status.all(owner, recipient) as { cadence: Cadence }[]).map(row => row.cadence));
    },
    set: db.transaction((owner: string, recipient: string, cadence: Cadence, enabled: boolean, now: number,
      filter: ReportFilter = 'all', profileId?: string) => {
      if (!bound.get(owner, recipient)) return false;
      updateSubscription.run(owner, cadence, recipient, Number(enabled), reportSlot(now, cadence), filter, profileId ?? null);
      return true;
    }).immediate,
    enableCosts: db.transaction((owner: string, firstMorning: number) => {
      if (costs && bound.get(owner, owner)) updateSubscription.run(owner, 'daily', owner, 1,
        firstMorning - day, 'all', null);
    }).immediate,
    claim: db.transaction((owner: string, recipient: string, cadence: Cadence, now: number): Claim | undefined => {
      if (!bound.get(owner, recipient) || ready.get(now, 'recipient:' + recipient)) return;
      const row = find.get(owner, cadence) as Subscription | undefined;
      if (!row?.enabled || row.recipient !== recipient) return;
      if (row.state === 'sending' && row.deadline > now) return;
      const due = reportSlot(now, cadence);
      if (!costs && now - due >= 6 * hour) return;
      expire.run(owner, cadence, now);
      const settled = ['idle', 'sent', 'failed', 'ambiguous', 'sending'].includes(row.state) || row.attempts >= 3;
      const slot = costs && row.slot < due ? (settled ? row.slot + day : row.slot) : due;
      if (row.slot < slot) advance.run(slot, owner, cadence);
      const textOnly = row.slot === slot && (row.state === 'text-ready' || row.state === 'leased-text');
      const token = row.slot === slot && row.state === 'text-ready' && row.token ? row.token : randomUUID();
      return lease.run(token, now + leaseMs, owner, cadence, slot, now).changes
        ? { owner, recipient, cadence, slot, token, filter: row.filter, profileId: row.profile ?? undefined, textOnly } : undefined;
    }).immediate,
    begin: db.transaction((c: Claim, now: number, globalInterval: number, recipientInterval: number) => {
      const { owner, recipient, cadence, slot, token } = c;
      const due = reportSlot(now, cadence);
      if (!bound.get(owner, recipient) || ready.get(now, 'recipient:' + recipient)
        || (costs ? slot > due : slot !== due || now - slot >= 6 * hour)) return false;
      if (!submit.run(now + leaseMs, owner, recipient, cadence, slot, token, now).changes) return false;
      setRate.run('global', now + globalInterval);
      setRate.run('recipient:' + recipient, now + recipientInterval);
      return true;
    }).immediate,
    abandon(c: Claim, now: number, wait = 1000) {
      abandon.run(c.textOnly ? c.token : null, now + wait, c.owner, c.recipient, c.cadence, c.slot, c.token);
    },
    finish: db.transaction((c: Claim, result: ReportOutcome) => {
      const retry = result.state === 'retry';
      const rejected = result.state === 'photo-rejected';
      if (retry) setRate.run('global', result.until);
      // Only a definitive rejection permits another submission with the same slot and token.
      const textPending = rejected || (retry && c.textOnly);
      settle.run(textPending ? 'text-ready' : retry ? 'ready' : result.state,
        textPending ? c.token : null, retry ? result.until : 0, result.state === 'sent' ? result.messageId : null,
        Number(rejected), c.owner, c.recipient, c.cadence, c.slot, c.token);
    }).immediate,
  };
}

export type ReportSchedule = ReturnType<typeof openReportSchedule>;
