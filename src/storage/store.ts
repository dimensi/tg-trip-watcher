import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  AttributedCandidateSchema, DealScoreSchema, DeliveryOutcomeSchema, FxProvenanceSchema, HistoryCommitSchema,
  OfferMatchSchema, OfferVersionSchema, ParseResultSchema, PriceObservationSchema, RawSourceMessageSchema,
  SearchProfileSchema, candidateOfferKey, keywordLocalVersion, orderSourceRevisions, resolvesEvidenceLocator, sourceRevisionKey,
  type CandidateRef, type EvidenceLocator, type AttributedCandidate, type DealScore, type OfferMatch, type DeliveryLease, type DeliveryOutcome, type HistoryCommit, type OfferVersion,
  type SearchProfile, type FxProvenance, type ParseResult, type PriceObservation, type RawSourceMessage, type SourcePostId,
} from '../domain';
import { id, instant, link } from '../domain/common';
import { safeUserFacingUrl } from '../security/telegram';
import { channelLocator } from '../telegram/channelLocator';
import { distinctPostRevisions, telegramSource } from '../telegram/revisionIdentity';
import type {
  ClaimJobOptions, DeliveryBatchOptions, DeliveryClaim, DeliveryMatchRef, DeliveryPriority, Evaluation, EvaluationWork, HistoryLease, JobClaim, JobFence, JobKind, JobPayloads,
  OwnerMutation, OwnerOfferCard, OwnerOfferDetails, OwnerOfferPage, OwnerOfferQuery, OfferSelection,
  ParseWork, ProfileData, ProjectionDisposition, Publication, PublishedOffer,
  ScopedRateLimit, StorageOptions, StoredOwnerSource, StoredProfile, UnsubmittedDelivery,
  CommittedObservationFacts, ComparisonLimitation,
} from './contracts';
import { familyCandidateDigest, indicativePricingPolicyKey, key, materialOfferKey, stableJson, validateStrongKey } from './identity';
import { openStorage } from './schema';
import { priceCaptureKey } from './observationCapture';
import { tezQuote } from '../sources/tezQuote';
import { tezAlerts } from './tezAlerts';

const iso = (time: number) => new Date(time).toISOString();
const timestamp = (value: string) => Date.parse(instant.parse(value));
const decode = <T>(value: string): T => JSON.parse(value) as T;
const postKey = ({ source, peerId, messageId }: SourcePostId) => JSON.stringify([source, peerId, messageId]);
const recipientId = z.string().regex(/^-?[1-9]\d*$/);
const structuredNamespace = /^structured:[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
function textParserVersion(value: string): string {
  if (id.parse(value).startsWith('structured:') || value.startsWith('legacy-storage:')) throw new Error('Reserved structured parser namespace');
  return value;
}
const validLease = z.number().int().positive().max(86_400_000);
const limitRows = (limit: number) => z.number().int().min(1).max(250).parse(limit);
const economicObservation = 'NOT EXISTS (SELECT 1 FROM observation_duplicates d WHERE d.observation=o.id)';
const rubRateSignature = (rate: FxProvenance | null) => rate && [rate.source, rate.effectiveDate, rate.nominal,
  rate.rate.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')];
const pendingDelivery = `d.state='pending' AND d.retired=0 AND d.binding_provenance='established'
  AND d.attempts<? AND d.recipient IS NOT NULL`;
const budgetFxJob = "kind='evaluate' AND json_extract(payload,'$.budgetFx') IS NOT NULL";
const currentBudgetFxJob = `EXISTS (
  SELECT 1 FROM profiles p JOIN versions v ON v.id=json_extract(jobs.payload,'$.versionId')
    AND v.generation=json_extract(jobs.payload,'$.versionGeneration')
  WHERE p.owner=json_extract(jobs.payload,'$.ownerId') AND p.id=json_extract(jobs.payload,'$.profileId')
    AND p.revision=json_extract(jobs.payload,'$.profileRevision')
    AND json_extract(p.data,'$.kind')='native' AND json_extract(p.data,'$.preferences.enabled') IS NOT 0
    AND (json_extract(p.data,'$.profile.hard.totalBudget.currency')='RUB'
      OR json_extract(p.data,'$.profile.preferred.totalBudget.currency')='RUB')
    AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)
    AND NOT EXISTS (SELECT 1 FROM preferences f WHERE f.owner=p.owner AND f.logical=v.logical AND f.dismissed=1)
)`;
const profilePreferences = z.strictObject({
  name: z.string().trim().min(1).max(128), enabled: z.boolean(), instantExceptionalDeals: z.boolean(),
});
const offerSelection = z.strictObject({ versionId: id, generation: z.number().int().nonnegative() });

interface JobRow {
  id: string;
  kind: JobKind;
  payload: string;
  attempts: number;
  charged: number;
}
interface HistoryRow {
  cursor: string | null;
  complete: number;
  token: string | null;
  expires: number | null;
}
interface DeliveryRow {
  id: string;
  owner: string;
  recipient: string | null;
  version: string;
  cohort: string | null;
  attempts: number;
  run_after: number;
  unknown_acceptance: number;
  batch: string | null;
  binding_provenance: 'established' | 'uncertain' | 'unbound';
}

// Expected gaps on scoped TEZ observations do not signal a failing parser or queue.
const indicativeTez = `r.parser='structured:tez-tour-v2'
  AND json_extract(i.message,'$.revision.post.source')='tez-tour'
  AND ((json_type(i.message,'$.structuredFacts."request.familyScope"')='text'
    AND json_type(i.message,'$.structuredFacts."party.childBandsChecked"')='true')
    OR json_type(i.message,'$.structuredFacts."request.indicativeScope"')='text')
  AND json_array_length(r.result,'$.candidates')=1
  AND json_extract(r.result,'$.status')='partial'
  AND json_extract(r.result,'$.candidates[0].terms.departureDate') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM json_each(r.result,'$.issues') issue WHERE issue.value NOT IN (
      'availability-unconfirmed','separate-regular-flight-selection','flight-selection-scope-unverified',
      'hotel-reports-unavailable','hotel-reports-on-request','multi-stay-total','stay-count-unverified')
  )`;

type ReadyDelivery = DeliveryRow & { priority: number; window: number | null; ready_at: number };
type DeliveryMatchRow = { match: string; links: string; owner: string; profile: string; revision: number;
  generation: number; data: string; ready: number };

export class TravelStore {
  public readonly tez: ReturnType<typeof tezAlerts>;
  private readonly db: Database.Database;
  private readonly clock: () => number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly authorizeBudgetRefresh: NonNullable<StorageOptions['authorizeBudgetRefresh']>;
  private readonly rubBudgetRate: StorageOptions['rubBudgetRate'];

  public constructor(path: string, options: StorageOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.leaseMs = validLease.parse(options.leaseMs ?? 60_000);
    this.maxAttempts = z.number().int().positive().max(100).parse(options.maxAttempts ?? 8);
    this.authorizeBudgetRefresh = options.authorizeBudgetRefresh ?? (() => false);
    this.rubBudgetRate = options.rubBudgetRate;
    this.db = openStorage(path, options.busyTimeoutMs);
    this.tez = tezAlerts(this.db);
    this.db.function('budget_fx_ready', (payload: string, now: number) =>
      Number(Boolean(this.budgetFxContext(decode<EvaluationWork>(payload), now))));
    this.db.function('family_candidate_digest', { deterministic: true }, (candidate: string) =>
      familyCandidateDigest(decode<AttributedCandidate>(candidate)));
    this.db.function('delivery_clock', () => this.clock());
    this.db.function('family_review_ready', (validUntil: string | null, reviewId: string | null,
      peerId: string | null, now: number | null) => Number(validUntil === null
      || (Date.parse(validUntil) > (now ?? this.clock()) && reviewId !== null && peerId !== null
        && options.familyReviewCurrent?.(reviewId, peerId) === true)));
    this.db.function('delivery_fx_ready', (match: string, now: number) => {
      const { estimate } = decode<OfferMatch>(match);
      const asOf = iso(now);
      return Number(!('components' in estimate) || estimate.components.every(({ fx }) =>
        fx?.source !== 'cbr-xml-daily' || fx.quoteCurrency !== 'RUB' ||
        stableJson(rubRateSignature(fx)) === stableJson(rubRateSignature(this.rubBudgetRate?.(fx.baseCurrency, asOf) ?? null))));
    });
    this.db.function('source_revision_key', { deterministic: true }, (revision: string) =>
      sourceRevisionKey(decode<RawSourceMessage['revision']>(revision)));
    this.db.function('earlier_source_revision', { deterministic: true }, (before: string, after: string) => {
      const prior = decode<RawSourceMessage>(before);
      const current = decode<RawSourceMessage>(after);
      if (postKey(prior.revision.post) !== postKey(current.revision.post)) {
        return Number(timestamp(prior.revision.editedAt ?? prior.postedAt) < timestamp(current.revision.editedAt ?? current.postedAt));
      }
      const order = orderSourceRevisions([prior.revision, current.revision]);
      return Number(order.status === 'ordered' && order.revisions.length === 2 && order.revisions[0] === prior.revision);
    });
  }

  public close(): void { this.db.close(); }

  /** Pricing evidence changes invalidate the current result through the normal version fence. */
  public activateFamilyPricing(policy: string): void {
    this.write(now => {
      const previous = this.get<{ policy: string }>('SELECT policy FROM runtime_family_pricing WHERE singleton=1')?.policy;
      if (previous === policy) return;
      const policyShape = z.record(z.string().regex(/^[a-f0-9]{64}$/), z.string().regex(/^[a-f0-9]{64}$/));
      const next = policyShape.parse(decode(policy));
      // v1 stored a single global hash. Reevaluate priced variants once when replacing that policy.
      const legacy = previous !== undefined && !previous.startsWith('{');
      const prior = legacy || !previous ? {} : policyShape.parse(decode(previous));
      const affected = [...new Set([...Object.keys(prior), ...Object.keys(next)])].filter(key => prior[key] !== next[key]);
      this.run(`INSERT INTO runtime_family_pricing VALUES (1,?)
        ON CONFLICT(singleton) DO UPDATE SET policy=excluded.policy`, policy);
      const indicativeChanged = affected.includes(indicativePricingPolicyKey);
      const rows = this.all<{ version: string }>(`SELECT DISTINCT a.version FROM appearances a WHERE a.active=1
        AND json_type(a.offer,'$.terms.quote')='object' AND (?=1 OR EXISTS (
          SELECT 1 FROM json_each(a.offer,'$.contributions') c WHERE
            (?=1 AND json_extract(c.value,'$.ref.revision.post.source')='telegram.mtproto'
              AND (json_extract(c.value,'$.ref.parserVersion') GLOB 'stage1-text-*'
                OR json_extract(c.value,'$.ref.parserVersion') GLOB 'openai-whole-post-v*'))
            OR family_candidate_digest(c.value) IN (SELECT value FROM json_each(?))))`,
      Number(legacy), Number(indicativeChanged), JSON.stringify(affected));
      this.refreshVersions(rows.map(({ version }) => version), now);
    });
  }

  /** Deploy a text version explicitly. Other versions keep their committed audit history. */
  public activateTextParser(parserVersion: string): void {
    const parser = textParserVersion(parserVersion);
    this.write((now) => {
      const unfinished = this.all<{ revision: string; state: string; reason: string | null; ready: number }>(`
        WITH queues AS (
          SELECT json_extract(payload,'$.revisionKey') AS revision,id,state,reason,
            CASE WHEN state='leased' THEN max(run_after,expires) ELSE run_after END AS ready,
            CASE WHEN state='obsolete' THEN 2
              WHEN NOT EXISTS (SELECT 1 FROM runtime_text_parser)
                OR json_extract(payload,'$.parserVersion') IS (SELECT parser FROM runtime_text_parser) THEN 0
              ELSE 1 END AS authority
          FROM jobs WHERE kind='parse' AND state IN ('pending','parked','leased','obsolete')
            AND substr(json_extract(payload,'$.parserVersion'),1,15)<>'legacy-storage:'
            AND substr(json_extract(payload,'$.parserVersion'),1,11)<>'structured:'
        ), ranked AS (
          SELECT *,row_number() OVER (PARTITION BY revision ORDER BY authority,
            (state='parked' OR (state='obsolete' AND reason='budget')) DESC,ready DESC,id) AS choice
          FROM queues
        )
        SELECT i.key AS revision,
          CASE WHEN q.state='parked' OR (q.state='obsolete' AND q.reason='budget') THEN 'parked' ELSE 'pending' END AS state,
          q.reason,coalesce(q.ready,?) AS ready
        FROM inbox i LEFT JOIN ranked q ON q.revision=i.key AND q.choice=1
        WHERE (q.authority=0 OR NOT EXISTS (SELECT 1 FROM parse_results r WHERE r.revision=i.key))
          AND NOT EXISTS (SELECT 1 FROM parse_results r WHERE r.revision=i.key AND (r.parser=? OR r.parser GLOB 'structured:*'))`,
      now, parser);
      this.run(`INSERT INTO runtime_text_parser VALUES (1,?)
        ON CONFLICT(singleton) DO UPDATE SET parser=excluded.parser`, parser);
      this.run(`UPDATE jobs SET state='obsolete' WHERE kind='parse' AND state IN ('pending','parked')
        AND json_extract(payload,'$.parserVersion')<>?`, parser);
      for (const { revision, state, reason, ready } of unfinished) {
        const payload = { revisionKey: revision, parserVersion: parser };
        this.run(`INSERT INTO jobs(id,kind,payload,state,reason,run_after,created) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET state=excluded.state,reason=excluded.reason,run_after=excluded.run_after,
            token=NULL,expires=NULL
          WHERE jobs.state='obsolete' OR (jobs.state='leased' AND jobs.expires<=?)`,
          key('parse', payload), 'parse', stableJson(payload), state, reason,
          Math.max(now, ready), now, now);
      }
      // Revisit legacy ties under the same ordering policy used by intake and
      // projection. Never reset genuine same-second edits or source cursors.
      for (const { post } of this.all<{ post: string }>(`SELECT post FROM post_heads
        WHERE conflict='conflicting-revisions' AND json_extract(post,'$[0]')=?`, telegramSource)) {
        const order = orderSourceRevisions(this.postRevisions(post));
        if (order.status !== 'ordered' || !order.revisions.length) continue;
        const head = sourceRevisionKey(order.revisions.at(-1)!);
        this.run('UPDATE post_heads SET revision=?,conflict=NULL WHERE post=?', head, post);
        this.restorePost(post, head, parser, now);
      }
    });
  }

  private postRevisions(post: string) {
    const rows = this.all<{ message: string }>('SELECT message FROM inbox WHERE post=? ORDER BY key', post);
    return distinctPostRevisions(rows.map(({ message }) => decode<RawSourceMessage>(message)));
  }

  private restorePost(post: string, revisionKey: string, parser: string, now: number): void {
    this.run(`UPDATE projection_results SET status='superseded' WHERE status='reconcile'
      AND reason='conflicting-revisions' AND revision IN (SELECT key FROM inbox WHERE post=?)`, post);
    const cached = [parser, keywordLocalVersion(parser)].find(version => this.getParseResult(revisionKey, version));
    if (!cached) {
      this.enqueue('parse', { revisionKey, parserVersion: parser }, now);
      return;
    }
    // Replay only the derived projection, not a paid parse. The original
    // messages, observations, committed parses and delivery receipts stay put.
    const job = key('publish', { revisionKey, parserVersion: cached });
    if (this.run(`UPDATE jobs SET state='pending',charged=0,run_after=?,reason=NULL
      WHERE id=? AND state='done'`, now, job)) {
      this.run('DELETE FROM projections WHERE revision=? AND parser=?', revisionKey, cached);
      this.run('DELETE FROM projection_results WHERE revision=? AND parser=?', revisionKey, cached);
    }
  }

  private activeTextParser(): string | undefined {
    return this.get<{ parser: string }>('SELECT parser FROM runtime_text_parser WHERE singleton=1')?.parser;
  }

  public replayKeywordSkipped(relevant: (message: RawSourceMessage) => boolean): number {
    return this.write((now) => {
      const parser = this.activeTextParser();
      if (!parser) return 0;
      const rows = this.all<{ key: string; message: string }>(`
        SELECT i.key,i.message FROM parse_results r
        JOIN inbox i ON i.key=r.revision JOIN post_heads h ON h.revision=i.key AND h.conflict IS NULL
        WHERE r.parser=? AND i.created>=?
          AND NOT EXISTS (SELECT 1 FROM parse_results p WHERE p.revision=i.key AND (p.parser=? OR p.parser GLOB 'structured:*'))
        ORDER BY i.created DESC,i.key LIMIT 100`, keywordLocalVersion(parser), now - 30 * 86_400_000, parser);
      let queued = 0;
      for (const row of rows) {
        if (!relevant(decode<RawSourceMessage>(row.message))) continue;
        queued += this.run(`UPDATE jobs SET state='pending',run_after=? WHERE id=? AND state='done' AND charged<?`,
          now, key('parse', { revisionKey: row.key, parserVersion: parser }), this.maxAttempts);
        if (queued === 12) break;
      }
      return queued;
    });
  }

  private structuredAuthority(revision: string): string | undefined {
    return this.get<{ parser: string }>(`SELECT parser FROM parse_results WHERE revision=?
      AND parser GLOB 'structured:*' ORDER BY commit_order LIMIT 1`, revision)?.parser;
  }

  private write<T>(operation: (now: number) => T): T {
    return this.db.transaction(() => operation(this.clock())).immediate();
  }

  private get<T>(sql: string, ...args: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private all<T>(sql: string, ...args: unknown[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  private run(sql: string, ...args: unknown[]): number {
    return this.db.prepare(sql).run(...args).changes;
  }

  private enqueue<K extends JobKind>(kind: K, payload: JobPayloads[K], now: number): void {
    this.run('INSERT OR IGNORE INTO jobs(id,kind,payload,run_after,created) VALUES (?,?,?,?,?)',
      key(kind, payload), kind, stableJson(payload), now, now);
  }

  private capture(message: RawSourceMessage, now: number): string {
    const revision = sourceRevisionKey(message.revision);
    const post = postKey(message.revision.post);
    const json = stableJson(message);
    const inserted = this.run('INSERT OR IGNORE INTO inbox VALUES (?,?,?,?)', revision, post, json, now);
    this.run('INSERT OR IGNORE INTO raw_observations VALUES (?,?,?)', revision, timestamp(message.observedAt), json);
    if (inserted) {
      const order = orderSourceRevisions(this.postRevisions(post));
      const head = order.status === 'ordered' ? sourceRevisionKey(order.revisions[order.revisions.length - 1]) : null;
      if (head && this.getRevisionHead(message.revision.post)?.conflict === 'conflicting-revisions') {
        const parser = this.activeTextParser();
        if (parser) this.restorePost(post, head, parser, now);
      }
      this.run(`INSERT INTO post_heads VALUES (?,?,?) ON CONFLICT(post) DO UPDATE
        SET revision=excluded.revision,conflict=excluded.conflict`, post, head,
        order.status === 'requires-reconciliation' ? order.reason : null);
      const changed = this.all<{ version: string }>(`UPDATE appearances SET active=0 WHERE active=1 AND EXISTS (
        SELECT 1 FROM appearance_sources s WHERE s.revision=appearances.revision
          AND s.version=appearances.version AND s.offer=appearances.offer AND s.post=? AND s.source_revision IS NOT ?
      ) RETURNING version`, post, head);
      this.refreshVersions(changed.map(({ version }) => version), now);
    }
    return revision;
  }

  private admit(message: RawSourceMessage, parserVersion: string, now: number): string {
    const revisionKey = this.capture(message, now);
    const active = this.activeTextParser() ?? parserVersion;
    if (!this.structuredAuthority(revisionKey) && !this.getParseResult(revisionKey, active)) {
      this.enqueue('parse', { revisionKey, parserVersion: active }, now);
    }
    return revisionKey;
  }

  public ingest(message: RawSourceMessage, parserVersion: string): string {
    const valid = RawSourceMessageSchema.parse(message);
    return this.write((now) => this.admit(valid, textParserVersion(parserVersion), now));
  }

  public ingestStructured(message: RawSourceMessage, result: ParseResult): string {
    const valid = RawSourceMessageSchema.parse(message);
    if (!structuredNamespace.test(result.parserVersion)) throw new Error('Reserved structured parser namespace required');
    if (!valid.structuredFacts || !Object.keys(valid.structuredFacts).length) throw new Error('Structured facts required');
    return this.write((now) => {
      const revisionKey = this.capture(valid, now);
      if (result.status === 'retryable-failure') throw new Error('Structured ingestion requires a completed result');
      const first = !this.structuredAuthority(revisionKey);
      this.persistParse({ revisionKey, parserVersion: result.parserVersion }, result, now);
      if (first) {
        this.run(`UPDATE jobs SET state='obsolete' WHERE kind='parse' AND state IN ('pending','parked')
          AND json_extract(payload,'$.revisionKey')=?`, revisionKey);
        const retired = this.all<{ version: string }>(`UPDATE appearances SET active=0
          WHERE revision=? AND active=1 RETURNING version`, revisionKey);
        this.refreshVersions(retired.map(({ version }) => version), now);
      }
      return revisionKey;
    });
  }

  public getMessage(revisionKey: string): RawSourceMessage | undefined {
    const row = this.get<{ message: string }>('SELECT message FROM inbox WHERE key=?', revisionKey);
    return row && decode(row.message);
  }

  public listRawObservations(revisionKey: string, recentLimit?: number): RawSourceMessage[] {
    return (recentLimit === undefined
      ? this.all<{ message: string }>('SELECT message FROM raw_observations WHERE revision=? ORDER BY observed,message', revisionKey)
      : this.all<{ message: string }>('SELECT message FROM raw_observations WHERE revision=? ORDER BY observed DESC,message LIMIT ?',
        revisionKey, limitRows(recentLimit)))
      .map(({ message }) => decode(message));
  }

  public getRevisionHead(post: SourcePostId): { revision: string | null; conflict: string | null } | undefined {
    return this.get('SELECT revision,conflict FROM post_heads WHERE post=?', postKey(post));
  }

  public beginHistory(streamId: string, reopen = false): HistoryLease | null {
    id.parse(streamId);
    return this.write((now) => {
      this.run('INSERT OR IGNORE INTO history VALUES (?,NULL,0,NULL,NULL)', streamId);
      const row = this.get<HistoryRow>('SELECT * FROM history WHERE stream=?', streamId)!;
      if (row.complete && !reopen) return { streamId, cursor: row.cursor, complete: true, fenceToken: null, expiresAt: null };
      if (row.expires !== null && row.expires > now) return null;
      const fenceToken = randomUUID();
      const expires = now + this.leaseMs;
      this.run('UPDATE history SET complete=0,token=?,expires=? WHERE stream=?', fenceToken, expires, streamId);
      return { streamId, cursor: row.cursor, complete: false, fenceToken, expiresAt: iso(expires) };
    });
  }

  public commitHistory(input: HistoryCommit, parserVersion: string): boolean {
    const { streamId, expectedCursor, fenceToken, page } = HistoryCommitSchema.parse(input);
    textParserVersion(parserVersion);
    return this.write((now) => {
      const changed = this.run(`UPDATE history SET cursor=?,complete=?,token=?,expires=?
        WHERE stream=? AND cursor IS ? AND token=? AND complete=0 AND expires>?`,
      page.nextCursor ?? expectedCursor, Number(page.complete), page.complete ? null : fenceToken,
      page.complete ? null : now + this.leaseMs, streamId, expectedCursor, fenceToken, now);
      if (!changed) return false;
      for (const message of page.messages) this.admit(message, parserVersion, now);
      return true;
    });
  }

  public releaseHistory(streamId: string, fenceToken: string): boolean {
    return this.write((now) => Boolean(this.run('UPDATE history SET token=NULL,expires=NULL WHERE stream=? AND token=? AND expires>?',
      streamId, fenceToken, now)));
  }

  public hasLiveHistoryFence(streamId: string, fenceToken: string): boolean {
    return Boolean(this.get('SELECT 1 FROM history WHERE stream=? AND token=? AND expires>?',
      streamId, fenceToken, this.clock()));
  }

  public claimJob<K extends JobKind>(kind: K, options: ClaimJobOptions = {}): JobClaim<K> | null {
    const leaseMs = validLease.parse(options.leaseMs ?? this.leaseMs);
    const parser = options.parserVersion === undefined ? null : id.parse(options.parserVersion);
    return this.write((now) => {
      if (kind === 'evaluate') {
        // Retire stale scopes even when no rate is available. Bound updates per claim transaction.
        this.run(`UPDATE jobs SET state='obsolete',reason=NULL,token=NULL,expires=NULL
          WHERE id IN (SELECT id FROM jobs WHERE ${budgetFxJob}
            AND state IN ('pending','leased','degraded') AND NOT ${currentBudgetFxJob}
            ORDER BY run_after,id LIMIT 64)`);
      }
      this.run(`UPDATE jobs SET state='degraded',reason=coalesce(reason,'lease-expired'),token=NULL,expires=NULL
        WHERE kind=? AND charged>=? AND (state='pending' OR (state='leased' AND expires<=?))
        AND (NOT (${budgetFxJob}) OR budget_fx_ready(payload,?)=1)`, kind, this.maxAttempts, now, now);
      const row = this.get<JobRow>(`SELECT id,kind,payload,attempts,charged FROM jobs WHERE kind=? AND charged<?
        AND ((state='pending' AND run_after<=?) OR (state='leased' AND expires<=?))
        AND (kind='evaluate' OR substr(json_extract(payload,'$.parserVersion'),1,15)<>'legacy-storage:')
        AND (NOT (${budgetFxJob}) OR (${currentBudgetFxJob} AND budget_fx_ready(payload,?)=1))
        AND (? IS NULL OR kind<>'parse' OR json_extract(payload,'$.parserVersion')=?)
        AND (kind<>'parse' OR (
          substr(json_extract(payload,'$.parserVersion'),1,11)<>'structured:'
          AND NOT EXISTS (SELECT 1 FROM runtime_text_parser t WHERE t.parser<>json_extract(jobs.payload,'$.parserVersion'))
          AND NOT EXISTS (SELECT 1 FROM parse_results r WHERE r.revision=json_extract(jobs.payload,'$.revisionKey')
            AND r.parser GLOB 'structured:*')
        ))
        ORDER BY run_after,id LIMIT 1`, kind, this.maxAttempts, now, now, now, parser, parser);
      if (!row) return null;
      const token = randomUUID();
      const expires = now + leaseMs;
      this.run("UPDATE jobs SET state='leased',attempts=attempts+1,charged=charged+1,token=?,expires=? WHERE id=?", token, expires, row.id);
      return { id: row.id, kind, token, expiresAt: iso(expires), attempts: row.attempts + 1, chargedAttempt: row.charged + 1,
        payload: decode<JobPayloads[K]>(row.payload) } as JobClaim<K>;
    });
  }

  private leased(claim: JobFence, now: number, kind?: JobKind): JobRow | undefined {
    return this.get(`SELECT id,kind,payload,attempts,charged FROM jobs WHERE id=? AND token=?
      AND state='leased' AND expires>? AND (? IS NULL OR kind=?)
      AND (kind='evaluate' OR substr(json_extract(payload,'$.parserVersion'),1,15)<>'legacy-storage:')
      AND (kind<>'parse' OR substr(json_extract(payload,'$.parserVersion'),1,11)<>'structured:')`, claim.id, claim.token, now, kind ?? null, kind ?? null);
  }

  private finishJob(job: JobRow, state = 'done'): void {
    this.run('UPDATE jobs SET state=?,token=NULL,expires=NULL WHERE id=?', state, job.id);
  }

  private deferJob(job: JobRow, reason: string, runAfter: number): void {
    const retired = this.retiredTextJob(job);
    this.run('UPDATE jobs SET state=?,reason=?,run_after=?,token=NULL,expires=NULL WHERE id=?',
      retired ? 'obsolete' : job.charged >= this.maxAttempts ? 'degraded' : 'pending', reason, runAfter, job.id);
  }

  private retiredTextJob(job: JobRow): boolean {
    if (job.kind !== 'parse') return false;
    const work = decode<ParseWork>(job.payload);
    const active = this.activeTextParser();
    return (active !== undefined && active !== work.parserVersion) || Boolean(this.structuredAuthority(work.revisionKey));
  }

  public parkJob(claim: JobFence): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now);
      return Boolean(job && (job.kind === 'parse' || job.kind === 'evaluate') && this.run(`UPDATE jobs SET state=?,reason='budget',charged=charged-1,
        token=NULL,expires=NULL WHERE id=?`, this.retiredTextJob(job) ? 'obsolete' : 'parked', job.id));
    });
  }

  public resumeBudget(): number {
    return this.write((now) => this.run("UPDATE jobs SET state='pending',run_after=? WHERE state='parked'", now));
  }

  public failJob(claim: JobFence, reason: string): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now);
      return Boolean(job && this.run(`UPDATE jobs SET state=?,reason=?,token=NULL,expires=NULL
        WHERE id=?`, this.retiredTextJob(job) ? 'obsolete' : 'degraded', id.parse(reason), job.id));
    });
  }

  public retryJob(claim: JobFence, reason: string, runAfter: string): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now);
      if (!job) return false;
      this.deferJob(job, id.parse(reason), Math.max(now, timestamp(runAfter)));
      return true;
    });
  }

  public getParseResult(revisionKey: string, parserVersion: string): ParseResult | undefined {
    const row = this.get<{ result: string }>('SELECT result FROM parse_results WHERE revision=? AND parser=?', revisionKey, parserVersion);
    return row && decode(row.result);
  }

  public getLegacyParseResult(revisionKey: string, originalParser: string): {
    storageParser: string; reason: string; result: ParseResult;
  } | undefined {
    const row = this.get<{ parser: string; reason: string; result: string }>(`
      SELECT r.parser,l.reason,r.result FROM legacy_parse_identities l JOIN parse_results r
        ON r.revision=l.revision AND r.parser=l.storage_parser
      WHERE l.revision=? AND l.original_parser=?`, revisionKey, originalParser);
    if (!row) return undefined;
    return { storageParser: row.parser, reason: row.reason,
      result: { ...decode<ParseResult>(row.result), parserVersion: originalParser } };
  }

  /** Lookup uses storageRef. The original source remains the input for economic identity. */
  public resolveObservationCandidate(observationId: string): { source: AttributedCandidate; storageRef: CandidateRef } | undefined {
    return this.db.transaction(() => {
      const row = this.get<{ data: string }>('SELECT data FROM observations WHERE id=?', id.parse(observationId));
      return row && this.resolvePublishedCandidate(decode<PriceObservation>(row.data).source);
    })();
  }

  /** Resolve an exact stored variant without changing its serialized contribution or anchorless identity. */
  public resolveVariantCandidate(variant: OfferVersion, index: number): { source: AttributedCandidate; storageRef: CandidateRef } | undefined {
    if (!Number.isSafeInteger(index) || index < 0) return undefined;
    return this.db.transaction(() => {
      const row = this.get<{ offer: string }>('SELECT offer FROM appearances WHERE version=? AND offer=? LIMIT 1',
        variant.versionId, stableJson(variant));
      const source = row && decode<OfferVersion>(row.offer).contributions[index];
      return source && this.resolvePublishedCandidate(source);
    })();
  }

  private resolvePublishedCandidate(source: AttributedCandidate): { source: AttributedCandidate; storageRef: CandidateRef } | undefined {
    const { revision, parserVersion, candidateIndex } = source.ref;
    const revisionKey = sourceRevisionKey(revision);
    const matches = (result: ParseResult | undefined) => result && result.status !== 'retryable-failure'
      && stableJson(result.candidates[candidateIndex]) === stableJson(source.candidate);
    const legacy = this.getLegacyParseResult(revisionKey, parserVersion);
    // Look at the committed evidence, not the serialized ref alone. When both commits contain
    // identical evidence, the archived commit still proves the persisted occurrence.
    if (legacy && matches(legacy.result)) {
      return { source, storageRef: { ...source.ref, parserVersion: legacy.storageParser } };
    }
    if (matches(this.getParseResult(revisionKey, parserVersion))) return { source, storageRef: source.ref };
    return undefined;
  }

  private locators(value: Pick<OfferVersion, 'evidence' | 'quoteEvidence'>): EvidenceLocator[] {
    const { supplements, ...quoteEvidence } = value.quoteEvidence ?? {};
    const fields = [...Object.values(value.evidence), ...Object.values(quoteEvidence),
      ...(supplements ?? []).flatMap(({ amount, status, basis, period }) => [amount, status, basis, period])];
    return fields.flatMap((field) => field?.locators ?? []);
  }

  private validateCandidate({ candidate }: AttributedCandidate): void {
    const messages = new Map(candidate.sources.map(({ revision, verifiedAlbumId }) => {
      const revisionKey = sourceRevisionKey(revision);
      const captures = this.listRawObservations(revisionKey).filter((message) =>
        verifiedAlbumId === undefined || message.albumId === verifiedAlbumId);
      if (!captures.length) throw new Error('Missing candidate revision or verified album');
      return [revisionKey, captures];
    }));
    for (const source of candidate.sources) {
      const captures = messages.get(sourceRevisionKey(source.revision))!;
      for (const url of source.links) {
        if (!captures.some((message) => message.links.includes(url) || message.entities.some((entity) => entity.url === url))) {
          throw new Error('Candidate link missing from captured revision');
        }
      }
    }
    for (const locator of this.locators(candidate)) {
      if (!messages.get(sourceRevisionKey(locator.revision))?.some((message) => resolvesEvidenceLocator(locator, message))) {
        throw new Error('Evidence missing from captured revision');
      }
    }
  }

  private persistParse(work: ParseWork, input: ParseResult, now: number): void {
    const result = ParseResultSchema.parse(input);
    if (result.status === 'retryable-failure' || sourceRevisionKey(result.revision) !== work.revisionKey
      || result.parserVersion !== work.parserVersion) throw new Error('Parse result does not match work identity');
    const previous = this.getParseResult(work.revisionKey, work.parserVersion);
    if (previous) {
      if (stableJson(previous) !== stableJson(result)) throw new Error('Parse result is immutable');
      return;
    }
    result.candidates.forEach((candidate, candidateIndex) => this.validateCandidate({
      ref: { revision: result.revision, parserVersion: result.parserVersion, candidateIndex }, candidate,
    }));
    this.run(`INSERT INTO parse_results(revision,parser,result,commit_order)
      SELECT ?,?,?,coalesce(max(commit_order),0)+1 FROM parse_results`,
    work.revisionKey, work.parserVersion, stableJson(result));
    this.enqueue('publish', work, now);
  }

  public finishParse(claim: JobFence, input: ParseResult): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now, 'parse');
      if (!job) return false;
      const work = decode<ParseWork>(job.payload);
      const result = ParseResultSchema.parse(input);
      const local = result.parserVersion === keywordLocalVersion(work.parserVersion);
      if (sourceRevisionKey(result.revision) !== work.revisionKey || (!local && result.parserVersion !== work.parserVersion)) {
        throw new Error('Parse result does not match work identity');
      }
      if (result.status === 'retryable-failure') {
        this.deferJob(job, result.reason, now + Math.min(3_600_000, 1000 * 2 ** (job.charged - 1)));
      } else {
        if (!local || !this.getParseResult(work.revisionKey, result.parserVersion)) {
          this.persistParse({ ...work, parserVersion: result.parserVersion }, result, now);
        }
        this.finishJob(job);
      }
      return true;
    });
  }

  public getProjectionSnapshot(revisionKey: string, parserVersion: string): {
    result: ParseResult; raw: RawSourceMessage[]; revisions: RawSourceMessage['revision'][]; fence: string;
  } | undefined {
    return this.db.transaction(() => {
      const result = this.getParseResult(revisionKey, parserVersion);
      if (!result || result.status === 'retryable-failure') return undefined;
      const post = postKey(result.revision.post);
      const others = result.candidates.flatMap(({ sources }) => sources.map(({ revision }) => postKey(revision.post)));
      const posts = [...new Set([post, ...others])].sort();
      const current = posts.map((post) => this.get('SELECT * FROM post_heads WHERE post=?', post));
      const revisions = this.postRevisions(post);
      const raw = [...new Set([revisionKey, ...result.candidates.flatMap(({ sources }) =>
        sources.map(({ revision }) => sourceRevisionKey(revision)))])].sort().flatMap((revision) => this.listRawObservations(revision));
      return { result, raw, revisions, fence: key(current, raw) };
    })();
  }

  private committedCandidate(contribution: AttributedCandidate): AttributedCandidate {
    const valid = AttributedCandidateSchema.parse(contribution);
    const { revision, parserVersion, candidateIndex } = valid.ref;
    const result = this.getParseResult(sourceRevisionKey(revision), parserVersion);
    const candidate = result && result.status !== 'retryable-failure' && result.candidates[candidateIndex];
    if (!candidate || stableJson(candidate) !== stableJson(valid.candidate)) {
      throw new Error('Publication requires a committed candidate');
    }
    return valid;
  }

  private putPublication(publication: Publication, work: ParseWork, post: string, active: boolean, now: number):
  { affected: string[]; current?: { version: string; candidates: number[] } } {
    const offer = OfferVersionSchema.parse(publication.offer);
    const contributions = offer.contributions.map((candidate) => this.committedCandidate(candidate));
    const committedLocators = new Set(contributions.flatMap(({ candidate }) => this.locators(candidate)).map(stableJson));
    if (this.locators(offer).some((locator) => !committedLocators.has(stableJson(locator)))) {
      throw new Error('Normalized evidence is not attributed to a committed contribution');
    }
    if (!contributions.some(({ ref }) => sourceRevisionKey(ref.revision) === work.revisionKey
      && ref.parserVersion === work.parserVersion)) throw new Error('Publication does not include its parse result');
    active &&= contributions.every(({ candidate }) => candidate.sources.every(({ revision }) =>
      this.getRevisionHead(revision.post)?.revision === sourceRevisionKey(revision)));
    const anchored = contributions.every(({ candidate }) => candidate.identity !== undefined);
    const sourceAliases = [...new Set(contributions.map(candidateOfferKey))].sort();
    if (!anchored && publication.strongKey !== undefined) throw new Error('Anchorless offer cannot have a strong alias');
    const strongAlias = publication.strongKey === undefined ? undefined
      : key('strong', validateStrongKey(publication.strongKey, offer));
    const material = materialOfferKey(offer.terms);
    const aliases = sourceAliases.map((alias) => key('source', alias));
    if (strongAlias) aliases.push(strongAlias);
    const owners = new Set(aliases.flatMap((alias) => {
      const row = this.get<{ logical: string }>('SELECT logical FROM aliases WHERE key=?', alias);
      return row ? [row.logical] : [];
    }));
    // A bridge between previously independent families needs explicit reconciliation.
    if (owners.size > 1 || (sourceAliases.length > 1 && !strongAlias)) throw new Error('Ambiguous logical offer ownership');
    const logical = owners.values().next().value ?? (strongAlias ? key('logical', strongAlias) : sourceAliases[0]);
    this.run('INSERT OR IGNORE INTO logical_offers VALUES (?)', logical);
    for (const alias of aliases) this.run('INSERT OR IGNORE INTO aliases VALUES (?,?)', alias, logical);
    const version = key('version', logical, material);
    const normalized = OfferVersionSchema.parse({ ...offer, logicalOfferId: logical, versionId: version });
    const json = stableJson(normalized);
    this.run('INSERT OR IGNORE INTO versions(id,logical,material,offer,created) VALUES (?,?,?,?,?)', version, logical, material, json, now);
    // Stable representative for historical reads, with every attributed variant stored separately.
    this.run('UPDATE versions SET offer=? WHERE id=? AND offer>?', json, version, json);
    const cohort = publication.syndicationKey === undefined ? null
      : key('syndication', id.parse(publication.syndicationKey), material);
    this.run(`INSERT INTO appearances VALUES (?,?,?,?,?,?) ON CONFLICT(revision,version,offer)
      DO UPDATE SET active=max(appearances.active,excluded.active),
      cohort=CASE WHEN excluded.active=1 THEN excluded.cohort ELSE appearances.cohort END`, post, work.revisionKey, version, json, cohort, Number(active));
    for (const { candidate } of contributions) {
      for (const { revision } of candidate.sources) {
        this.run('INSERT OR IGNORE INTO appearance_sources VALUES (?,?,?,?,?)',
          work.revisionKey, version, json, postKey(revision.post), sourceRevisionKey(revision));
      }
    }
    const affected = active ? [version] : [];
    let newPrice = false;
    for (const value of publication.observations ?? []) newPrice = this.putObservation(value, offer, version) || newPrice;
    if (newPrice) affected.push(...this.all<{ id: string }>(`SELECT v.id FROM versions v WHERE v.logical=?
      AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)`, logical).map(({ id }) => id));
    return { affected, current: active ? { version, candidates: contributions.filter(({ ref }) =>
      sourceRevisionKey(ref.revision) === work.revisionKey && ref.parserVersion === work.parserVersion)
      .map(({ ref }) => ref.candidateIndex) } : undefined };
  }

  private putObservation(input: PriceObservation, offer: OfferVersion, version: string): boolean {
    const observation = PriceObservationSchema.parse(input);
    if (observation.versionId !== offer.versionId || !offer.contributions.some((value) =>
      stableJson(value) === stableJson(observation.source))) throw new Error('Price observation is not a contribution');
    const at = timestamp(observation.observedAt);
    const captureKey = priceCaptureKey(this.db, version, observation.source, at);
    if (!captureKey) throw new Error('Price observation timestamp is outside the verified album captures');

    // Version 2 observations retain their original IDs because persisted scores refer to them.
    let canonical = this.get<{ id: string }>('SELECT id FROM observations WHERE capture_key=?', captureKey);
    if (!canonical) {
      canonical = this.all<{ id: string; data: string }>(
        `SELECT id,data FROM observations o WHERE version=? AND observed=? AND capture_key IS NULL
          AND ${economicObservation} ORDER BY id`, version, at)
        .find(({ data }) => priceCaptureKey(this.db, version, decode<PriceObservation>(data).source, at) === captureKey);
      if (canonical) this.run('UPDATE observations SET capture_key=? WHERE id=?', captureKey, canonical.id);
    }
    if (!canonical) {
      const json = stableJson({ ...observation, id: captureKey, versionId: version, observedAt: iso(at) });
      this.run('INSERT INTO observations(id,version,observed,data,capture_key) VALUES (?,?,?,?,?)',
        captureKey, version, at, json, captureKey);
      canonical = { id: captureKey };
    }
    return Boolean(this.run('INSERT OR IGNORE INTO observation_associations VALUES (?,?)', canonical.id, stableJson(observation.source)));
  }

  public finishPublish(claim: JobFence, publications: readonly Publication[], snapshotFence?: string,
    disposition?: ProjectionDisposition): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now, 'publish');
      if (!job) return false;
      const work = decode<ParseWork>(job.payload);
      if (snapshotFence !== undefined && this.getProjectionSnapshot(work.revisionKey, work.parserVersion)?.fence !== snapshotFence) {
        this.run("UPDATE jobs SET state='pending',run_after=?,token=NULL,expires=NULL,charged=charged-1 WHERE id=?", now, job.id);
        return false;
      }
      const result = this.getParseResult(work.revisionKey, work.parserVersion);
      if (!result || result.status === 'retryable-failure') throw new Error('Missing committed parse result');
      const post = postKey(result.revision.post);
      const head = this.getRevisionHead(result.revision.post);
      const commit = this.get<{ commit_order: number }>('SELECT commit_order FROM parse_results WHERE revision=? AND parser=?',
        work.revisionKey, work.parserVersion)!;
      const projection = this.get<{ result_order: number; parser: string }>(
        'SELECT result_order,parser FROM projections WHERE revision=?', work.revisionKey);
      const structured = this.structuredAuthority(work.revisionKey);
      const text = this.activeTextParser();
      // Already-paid results may still be awaiting projection across a release.
      const pendingPrevious = (!projection || projection.result_order < commit.commit_order)
        && (text === 'openai-whole-post-v3' && work.parserVersion === 'openai-whole-post-v2'
          || text === 'openai-whole-post-v4' && ['openai-whole-post-v2', 'openai-whole-post-v3'].includes(work.parserVersion))
        && !this.getParseResult(work.revisionKey, text) && !this.getParseResult(work.revisionKey, keywordLocalVersion(text));
      const eligible = structured ? structured === work.parserVersion : !text || text === work.parserVersion
        || pendingPrevious || work.parserVersion === keywordLocalVersion(text) && !this.getParseResult(work.revisionKey, text);
      const replace = !projection || (structured || text
        ? projection.parser !== work.parserVersion : projection.result_order < commit.commit_order);
      const activeHead = head?.revision === work.revisionKey && eligible && replace;
      const outcome = head?.conflict ? { status: 'reconcile', reason: head.conflict }
        : !activeHead ? { status: 'superseded' }
          : (disposition === undefined || disposition.status === 'success')
            && (result.status === 'partial' || (result.candidates.length > 0 && !publications.length))
            ? { status: 'partial' }
            : disposition ?? { status: 'success' };
      const active = activeHead && (outcome.status === 'success' || outcome.status === 'partial');
      if ((outcome.status === 'terminal' || outcome.status === 'reconcile') && publications.length) {
        throw new Error('Terminal or conflicting projection cannot publish offers');
      }
      const affected: string[] = [];
      if (active) {
        affected.push(...this.all<{ version: string }>(
          'UPDATE appearances SET active=0 WHERE post=? AND active=1 RETURNING version', post).map(({ version }) => version));
        this.run(`INSERT INTO projections(revision,parser,result_order) VALUES (?,?,?) ON CONFLICT(revision)
          DO UPDATE SET parser=excluded.parser,result_order=excluded.result_order`, work.revisionKey, work.parserVersion, commit.commit_order);
      }
      const variants = new Map<string, string | undefined>();
      const represented = new Set<number>();
      const offered = new Set<string>();
      const ordered = publications.map((publication) => ({ publication, variant: stableJson(publication.offer) }))
        .sort((a, b) => Number(Boolean(b.publication.strongKey)) - Number(Boolean(a.publication.strongKey))
          || (a.variant < b.variant ? -1 : a.variant > b.variant ? 1 : 0));
      for (const { publication, variant } of ordered) {
        if (variants.has(variant) && variants.get(variant) !== publication.syndicationKey) {
          throw new Error('Contradictory syndication groups for the same publication variant');
        }
        variants.set(variant, publication.syndicationKey);
        const projected = this.putPublication(publication, work, post, active, now);
        affected.push(...projected.affected);
        if (projected.current) {
          offered.add(projected.current.version);
          for (const candidate of projected.current.candidates) represented.add(candidate);
        }
      }
      this.refreshVersions(affected, now);
      const unrepresented = active ? result.candidates.length - represented.size : 0;
      const status = outcome.status === 'success' && unrepresented > 0 ? 'partial' : outcome.status;
      this.run('INSERT INTO projection_results VALUES (?,?,?,?,?,?)', work.revisionKey, work.parserVersion, status,
        'reason' in outcome ? outcome.reason : null, offered.size, unrepresented);
      this.finishJob(job);
      return true;
    });
  }

  private activeVersion(versionId: string): boolean {
    return Boolean(this.get('SELECT 1 FROM appearances WHERE version=? AND active=1 LIMIT 1', versionId));
  }

  public getOffer(versionId: string): PublishedOffer | undefined {
    return this.db.transaction(() => this.readOffer(versionId, false))();
  }

  private readOffer(versionId: string, active: boolean, includeObservations = true): PublishedOffer | undefined {
    const variants = this.all<{ offer: string }>(`SELECT DISTINCT offer FROM appearances
      WHERE version=? AND (?=0 OR active=1) ORDER BY offer`, versionId, Number(active))
      .map(({ offer }) => decode<OfferVersion>(offer));
    if (!variants.length) return undefined;
    const observations = !includeObservations ? []
      : this.all<{ data: string }>(`SELECT data FROM observations o WHERE version=? AND ${economicObservation} ORDER BY observed,id`,
        versionId).map(({ data }) => decode<PriceObservation>(data));
    return { offer: variants[0], variants, observations };
  }

  public getCurrentOffer(versionId: string): PublishedOffer | undefined {
    return this.db.transaction(() => this.readOffer(versionId, true))();
  }

  public resolveSourceAlias(sourceKey: string): string | undefined {
    return this.get<{ logical: string }>('SELECT logical FROM aliases WHERE key=?', key('source', sourceKey))?.logical;
  }

  public listPriceHistory(logicalOfferId: string, limit = 50): PriceObservation[] {
    return this.all<{ data: string }>(`SELECT o.data FROM versions v JOIN observations o ON o.version=v.id
      WHERE v.logical=? AND ${economicObservation} ORDER BY o.observed DESC,o.id LIMIT ?`, logicalOfferId, limitRows(limit))
      .map(({ data }) => decode(data));
  }

  public listPublished(limit = 50): PublishedOffer[] {
    return this.db.transaction(() => this.all<{ id: string }>(`SELECT v.id FROM versions v
      WHERE EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)
      ORDER BY v.created DESC,v.id LIMIT ?`, limitRows(limit)).map(({ id }) => this.readOffer(id, true)!))();
  }

  public listOfferHistory(logicalOfferId: string, limit = 50): PublishedOffer[] {
    return this.db.transaction(() => this.all<{ id: string }>(`SELECT id FROM versions WHERE logical=?
      ORDER BY created DESC,id LIMIT ?`, logicalOfferId, limitRows(limit)).map(({ id }) => this.readOffer(id, false)!))();
  }

  public getEvaluationSnapshot(work: EvaluationWork): {
    profile: StoredProfile; current: PublishedOffer; previous: PriceObservation[]; fence: string;
    historyTruncated: boolean; historyReference?: PriceObservation; observationFacts: CommittedObservationFacts[];
    historyContext: PriceObservation[]; sourceHeads: RawSourceMessage[]; comparisonLimitations: ComparisonLimitation[];
  } | undefined {
    return this.db.transaction(() => {
      const profile = this.getProfile(work.ownerId, work.profileId);
      const current = this.readOffer(work.versionId, true, false);
      if (!current || profile?.revision !== work.profileRevision
        || this.versionGeneration(work.versionId) !== work.versionGeneration) return undefined;
      current.observations = this.activeObservations(work.versionId, 251);
      const activeTruncated = current.observations.length > 250;
      if (activeTruncated) current.observations.shift();
      const historyReference = current.observations.at(-1);
      const activeById = new Map(current.observations.map((entry) => [entry.id, entry]));
      const previous = historyReference ? this.asOfObservations(current.offer.logicalOfferId, historyReference) : [];
      const context = historyReference ? this.all<{ data: string }>(`
        SELECT o.data FROM observations o JOIN versions v ON v.id=o.version
        WHERE v.logical=? AND o.observed<=? AND ${economicObservation} ORDER BY o.observed DESC,o.id LIMIT 251`,
      current.offer.logicalOfferId, timestamp(historyReference.observedAt)).map(({ data }) => decode<PriceObservation>(data)) : [];
      const historyTruncated = activeTruncated || previous.length > 250 || context.length > 250;
      const historyContext = context.slice(0, 250).map((entry) => activeById.get(entry.id) ?? entry);
      const candidates = previous.slice(0, 250).map((entry) => activeById.get(entry.id) ?? entry);
      const considered = [...new Map([...historyContext, ...candidates, ...current.observations].map((entry) => [entry.id, entry])).values()];
      const observationFacts = considered
        .flatMap((entry) => {
          const facts = this.observationFacts(entry);
          return facts ? [facts] : [];
        });
      const comparisonLimitations: ComparisonLimitation[] = [];
      if (!historyReference) comparisonLimitations.push('missing-reference');
      if (historyTruncated) comparisonLimitations.push('truncated-history');
      const at = new Map<string, Set<string>>();
      for (const entry of considered) {
        const versions = at.get(entry.observedAt) ?? new Set<string>();
        versions.add(entry.versionId);
        at.set(entry.observedAt, versions);
      }
      if ([...at.values()].some((versions) => versions.size > 1)) comparisonLimitations.push('conflicting-captures');
      if (observationFacts.length !== considered.length) comparisonLimitations.push('unverified-captures');
      const posts = new Map(considered.flatMap(({ source }) => source.candidate.sources.map(({ revision }) =>
        [postKey(revision.post), revision.post] as const)));
      const sourceHeads: RawSourceMessage[] = [];
      let unresolved = false;
      for (const post of posts.values()) {
        const head = this.getRevisionHead(post);
        const raw = head?.revision ? this.getMessage(head.revision) : undefined;
        if (raw) sourceHeads.push(raw);
        else unresolved = true;
      }
      if (unresolved) comparisonLimitations.push('unresolved-source-order');
      return { profile, current, previous: candidates, historyReference, historyTruncated, observationFacts,
        historyContext, sourceHeads, comparisonLimitations,
        fence: key(profile, current, candidates, historyTruncated, observationFacts, historyContext, sourceHeads, comparisonLimitations) };
    })();
  }

  private activeObservations(versionId: string, limit = -1): PriceObservation[] {
    return this.all<{ data: string }>(`SELECT json_set(o.data,'$.source',json(link.source)) AS data
      FROM observations o JOIN observation_associations link ON link.observation=o.id
      WHERE o.version=? AND ${economicObservation} AND link.source=(SELECT min(r.source) FROM observation_associations r
        WHERE r.observation=o.id AND EXISTS (SELECT 1 FROM appearances a,json_each(a.offer,'$.contributions') c
          WHERE a.version=o.version AND a.active=1 AND c.value=r.source))
      ORDER BY o.observed DESC,o.id DESC LIMIT ?`, versionId, limit)
      .map(({ data }) => decode<PriceObservation>(data)).reverse();
  }

  private asOfObservations(logical: string, reference: PriceObservation): PriceObservation[] {
    const primary = this.getMessage(sourceRevisionKey(reference.source.ref.revision));
    const quote = reference.source.candidate.terms.quote;
    if (!primary || !quote || quote.original.kind !== 'exact') return [];
    return this.all<{ data: string }>(`
      SELECT o.data FROM observations o JOIN versions v ON v.id=o.version
      JOIN inbox i ON i.key=source_revision_key(json_extract(o.data,'$.source.ref.revision'))
      WHERE v.logical=? AND o.observed<? AND ${economicObservation}
        AND json_extract(o.data,'$.source.candidate.terms.quote.original.amount.currency')=?
        AND json_extract(o.data,'$.source.candidate.terms.quote.basis.kind')=?
        AND json_extract(o.data,'$.source.candidate.terms.quote.period')=?
        AND json_extract(o.data,'$.source.candidate.terms.quote.flightDirection')=?
        AND earlier_source_revision(i.message,?)=1
      ORDER BY o.observed DESC,o.id LIMIT 251`, logical, timestamp(reference.observedAt), quote.original.amount.currency,
    quote.basis.kind, quote.period, quote.flightDirection, stableJson(primary))
      .map(({ data }) => decode<PriceObservation>(data));
  }

  private observationFacts(observation: PriceObservation): CommittedObservationFacts | undefined {
    const { ref, candidate } = observation.source;
    const variant = this.get<{ offer: string; active: number }>(`SELECT a.offer,a.active FROM appearances a
      WHERE a.version=? AND EXISTS (SELECT 1 FROM json_each(a.offer,'$.contributions') c WHERE c.value=?)
      ORDER BY a.active DESC,a.offer LIMIT 1`, observation.versionId, stableJson(observation.source));
    if (!variant) return undefined;
    const version = decode<OfferVersion>(variant.offer);
    const index = version.contributions.findIndex((source) => stableJson(source) === stableJson(observation.source));
    const original = this.resolveObservationCandidate(observation.id);
    const historical = original && stableJson(original.source) === stableJson(observation.source)
      ? original : this.resolveVariantCandidate(version, index);
    const revisionKey = sourceRevisionKey(ref.revision);
    const selectedParser = variant.active
      && this.get<{ parser: string }>('SELECT parser FROM projections WHERE revision=?', revisionKey)?.parser;
    const selected = selectedParser === ref.parserVersion ? this.getParseResult(revisionKey, ref.parserVersion) : undefined;
    const activeRef = selected && selected.status !== 'retryable-failure'
      && stableJson(selected.candidates[ref.candidateIndex]) === stableJson(candidate) ? ref : undefined;
    const storageRef = activeRef ?? historical?.storageRef;
    if (!storageRef) return undefined;
    const stored = this.getParseResult(revisionKey, storageRef.parserVersion);
    if (!stored || stored.status === 'retryable-failure') return undefined;
    // Storage aliases are lookup-only. The evaluator receives the immutable evidence identity.
    const parse = { ...stored, parserVersion: ref.parserVersion };
    const revisions: RawSourceMessage[] = [];
    for (const { revision, verifiedAlbumId } of candidate.sources) {
      const captures = this.all<{ message: string; observed: number }>(`SELECT message,observed FROM raw_observations
        WHERE revision=? AND observed<=? AND (? IS NULL OR json_extract(message,'$.albumId')=?)
        ORDER BY observed DESC,message LIMIT 2`, sourceRevisionKey(revision), timestamp(observation.observedAt),
      verifiedAlbumId ?? null, verifiedAlbumId ?? null);
      if (!captures[0] || captures[0].observed === captures[1]?.observed) return undefined;
      revisions.push(decode<RawSourceMessage>(captures[0].message));
    }
    return { observation, parse, version, revisions, storageRef, active: Boolean(variant.active) };
  }

  public discardObsoleteEvaluation(claim: JobClaim<'evaluate'>): void {
    this.write((now) => {
      const job = this.leased(claim, now, 'evaluate');
      if (!job) return;
      const work = decode<EvaluationWork>(job.payload);
      if (this.getProfile(work.ownerId, work.profileId)?.revision !== work.profileRevision
        || !this.activeVersion(work.versionId) || this.versionGeneration(work.versionId) !== work.versionGeneration) {
        this.finishJob(job, 'obsolete');
      }
    });
  }

  private versionGeneration(versionId: string): number | undefined {
    return this.get<{ generation: number }>('SELECT generation FROM versions WHERE id=?', versionId)?.generation;
  }

  private refreshVersions(versions: string[], now: number): void {
    for (const versionId of new Set(versions)) {
      this.run('DELETE FROM delivery_quiet WHERE item IN (SELECT id FROM delivery WHERE version=?)', versionId);
      const { generation: versionGeneration } = this.get<{ generation: number }>(
        'UPDATE versions SET generation=generation+1 WHERE id=? RETURNING generation', versionId)!;
      this.refreshDeliveryCohort(versionId);
      if (!this.activeVersion(versionId)) continue;
      for (const row of this.all<{ owner: string; id: string; revision: number }>(
        "SELECT owner,id,revision FROM profiles WHERE data IS NOT NULL AND json_extract(data,'$.preferences.enabled') IS NOT 0")) {
        this.enqueue('evaluate', {
          ownerId: row.owner, profileId: row.id, profileRevision: row.revision, versionId, versionGeneration,
        }, now);
      }
    }
  }

  private evaluateProfile({ ownerId, profileId, revision }: StoredProfile, now: number): void {
    for (const { id: versionId, generation: versionGeneration } of this.all<{ id: string; generation: number }>(
      'SELECT id,generation FROM versions v WHERE EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)')) {
      this.enqueue('evaluate', { ownerId, profileId, profileRevision: revision, versionId, versionGeneration }, now);
    }
  }

  /** Reopen the evaluation for this exact profile/offer generation, without publishing new evidence. */
  public refreshRubBudgets(ownerId: string, rates: Readonly<Record<string, FxProvenance | null>>): number {
    id.parse(ownerId);
    const signatures = new Map(Object.entries(rates).map(([currency, value]) => {
      if (!/^[A-Z]{3}$/.test(currency) || currency === 'RUB') throw new Error('Invalid RUB rate base');
      const rate = value === null ? null : FxProvenanceSchema.parse(value);
      if (rate && (rate.baseCurrency !== currency || rate.quoteCurrency !== 'RUB')) throw new Error('Invalid RUB rate pair');
      return [currency, rubRateSignature(rate)] as const;
    }));
    if (!signatures.size) return 0;
    return this.write((now) => {
      if (!this.authorizeBudgetRefresh(ownerId)) return 0;
      const rows = this.all<Omit<EvaluationWork, 'ownerId'> & { currencies: string; match: string }>(`
        SELECT m.profile AS profileId,m.revision AS profileRevision,m.version AS versionId,
          m.generation AS versionGeneration,m.match,json_group_array(DISTINCT quote.atom) AS currencies
        FROM matches m JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
        JOIN versions v ON v.id=m.version AND v.generation=m.generation
        JOIN appearances a ON a.version=m.version AND a.active=1
        JOIN json_tree(a.offer,'$.terms.quote') quote ON quote.key='currency'
        WHERE m.owner=? AND json_extract(p.data,'$.kind')='native'
          AND json_extract(p.data,'$.preferences.enabled') IS NOT 0
          AND (json_extract(p.data,'$.profile.hard.totalBudget.currency')='RUB'
            OR json_extract(p.data,'$.profile.preferred.totalBudget.currency')='RUB')
          AND quote.atom IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM preferences f WHERE f.owner=m.owner AND f.logical=v.logical AND f.dismissed=1)
        GROUP BY m.profile,m.revision,m.version,m.generation`, ownerId, JSON.stringify([...signatures.keys()]));
      let queued = 0;
      for (const { currencies, match, ...row } of rows) {
        const work = { ownerId, ...row };
        const target = decode<string[]>(currencies).sort().map(code => [code, signatures.get(code) ?? null] as const);
        const budgetFx = key('rub-budget-fx', target);
        const jobId = key('evaluate', work);
        const prior = this.get<{ state: string; budgetFx: string | null }>(
          "SELECT state,json_extract(payload,'$.budgetFx') AS budgetFx FROM jobs WHERE id=?", jobId);
        if (!prior?.budgetFx && (!prior || prior.state === 'done')) {
          const { estimate } = decode<OfferMatch>(match);
          const rates = 'components' in estimate ? estimate.components.flatMap(({ fx }) => fx?.quoteCurrency === 'RUB' ? [fx] : []) : [];
          if (target.every(([code, signature]) => {
            const used = rates.filter(rate => rate.baseCurrency === code);
            return used.length ? used.every(rate => stableJson(rubRateSignature(rate)) === stableJson(signature))
              : signature === null;
          })) continue;
        }
        this.enqueue('evaluate', work, now);
        // Older payloads recorded only a hash, so they need a new claimable rate fence.
        queued += this.run(`UPDATE jobs SET payload=?,state='pending',run_after=?,charged=0,
          reason=NULL,token=NULL,expires=NULL WHERE id=?
          AND (json_extract(payload,'$.budgetFx') IS NOT ? OR json_extract(payload,'$.budgetFxPairs') IS NULL OR state='obsolete')`,
        stableJson({ ...work, budgetFx, budgetFxPairs: target }), now, jobId, budgetFx);
      }
      return queued;
    });
  }

  public budgetFxContext(work: EvaluationWork, now = this.clock()) {
    if (!work.budgetFxPairs?.length || !this.rubBudgetRate || !this.authorizeBudgetRefresh(work.ownerId)) return undefined;
    const asOf = iso(now);
    const rates: Record<string, FxProvenance | null> = {};
    for (const [code, expected] of work.budgetFxPairs) {
      const rate = this.rubBudgetRate(code, asOf) ?? null;
      if (stableJson(rubRateSignature(rate)) !== stableJson(expected)) return undefined;
      rates[code] = rate;
    }
    return { asOf, rates };
  }

  public releaseBudgetFxEvaluation(claim: JobFence): void {
    this.write(now => this.releaseBudgetFx(claim, now));
  }

  private releaseBudgetFx(claim: JobFence, now: number): void {
    this.run(`UPDATE jobs SET state='pending',run_after=?,token=NULL,expires=NULL,charged=charged-1
      WHERE id=? AND token=? AND state='leased' AND kind='evaluate' AND expires>?
        AND json_extract(payload,'$.budgetFx') IS NOT NULL`, now, claim.id, claim.token, now);
  }

  public getProfile(ownerId: string, profileId: string): StoredProfile | undefined {
    id.parse(ownerId);
    const row = this.get<{ revision: number; data: string }>(
      'SELECT revision,data FROM profiles WHERE owner=? AND id=? AND data IS NOT NULL', ownerId, profileId);
    return row && { ownerId, profileId, revision: row.revision, data: decode(row.data) };
  }

  public listProfiles(ownerId: string): StoredProfile[] {
    return this.all<{ id: string; revision: number; data: string }>(
      'SELECT id,revision,data FROM profiles WHERE owner=? AND data IS NOT NULL ORDER BY id', id.parse(ownerId))
      .map((row) => ({ ownerId, profileId: row.id, revision: row.revision, data: decode(row.data) }));
  }

  private putProfile(ownerId: string, profileId: string, expected: number | null, data: ProfileData, now: number): StoredProfile | null {
    id.parse(ownerId);
    id.parse(profileId);
    const previous = this.get<{ revision: number; data: string | null }>(
      'SELECT revision,data FROM profiles WHERE owner=? AND id=?', ownerId, profileId);
    if ((previous?.data == null ? null : previous.revision) !== expected) return null;
    const prior = previous?.data && decode<ProfileData>(previous.data);
    if (prior && data.profile.tezFamilyConsent === true) {
      const children = (profile: SearchProfile) => stableJson(profile.travelers
        .filter(({ role }) => role === 'child').sort((a, b) => a.id.localeCompare(b.id)));
      if (children(prior.profile) !== children(data.profile)) {
        data = { ...data, profile: { ...data.profile, tezFamilyConsent: false } };
      }
    }
    const revision = (previous?.revision ?? 0) + 1;
    this.run(`INSERT INTO profiles VALUES (?,?,?,?) ON CONFLICT(owner,id)
      DO UPDATE SET revision=excluded.revision,data=excluded.data`, ownerId, profileId, revision, stableJson(data));
    const profile = { ownerId, profileId, revision, data };
    this.bumpProfileGeneration(ownerId);
    if (data.preferences?.enabled !== false) this.evaluateProfile(profile, now);
    return profile;
  }

  public saveProfile(ownerId: string, expectedRevision: number | null, data: ProfileData): StoredProfile | null {
    const profile = SearchProfileSchema.parse(data.profile);
    const preferences = data.preferences && profilePreferences.parse(data.preferences);
    return this.write((now) => {
      const existing = this.getProfile(ownerId, profile.id)?.data;
      const metadata = preferences ?? existing?.preferences;
      return this.putProfile(ownerId, profile.id, expectedRevision, {
        kind: 'native', profile, ...(metadata ? { preferences: metadata } : {}),
      }, now);
    });
  }

  /** A replay returns the original result, even after later changes or reopening the database. */
  public applyOwnerMutation(ownerId: string, requestId: string, change: OwnerMutation,
    configuredChannels: readonly string[] = []): 'applied' | 'conflict' | 'rejected' {
    id.parse(ownerId);
    z.string().min(1).max(128).parse(requestId);
    const fingerprint = key(change);
    return this.write((now) => {
      const prior = this.get<{ fingerprint: string; status: 'applied' | 'conflict' }>(
        'SELECT fingerprint,status FROM owner_requests WHERE owner=? AND request=?', ownerId, requestId);
      if (prior) return prior.fingerprint === fingerprint ? prior.status : 'rejected';
      let applied: boolean;
      if (change.kind === 'save-profile') {
        const profile = SearchProfileSchema.parse(change.profile);
        const preferences = profilePreferences.parse(change.preferences);
        applied = Boolean(this.putProfile(ownerId, profile.id, change.expectedRevision, { kind: 'native', profile, preferences }, now));
      } else if (change.kind === 'delete-profile') {
        applied = this.deleteProfile(ownerId, change.profileId, change.expectedRevision);
      } else if (change.kind === 'offer-disposition') {
        const selected = offerSelection.parse(change.selection);
        const version = this.get<{ logical: string }>('SELECT logical FROM versions WHERE id=? AND generation=?',
          selected.versionId, selected.generation);
        const removing = change.disposition === 'unfavorite' || change.disposition === 'restore';
        const retained = version && removing && this.get(`SELECT 1 FROM preferences WHERE owner=? AND logical=?
          AND ${change.disposition === 'restore' ? 'dismissed' : 'favorite'}=1`, ownerId, version.logical);
        applied = Boolean(version && (retained || this.ownerCanAccess(ownerId, version.logical, change.profileId, true, true, selected.versionId, true))
          && this.writePreference(ownerId, version.logical, change.disposition === 'favorite' ? { favorite: true }
            : change.disposition === 'unfavorite' ? { favorite: false } : { dismissed: change.disposition === 'dismiss' }));
      } else if (change.kind === 'manual-import') {
        const kind = z.enum(['text', 'link']).parse(change.input.kind);
        const value = z.string().trim().min(1).max(3000).parse(change.input.value);
        if (kind === 'link' && !safeUserFacingUrl(value)) return 'rejected';
        // Private reference. The shared inbox is reserved for source ingestion.
        applied = Boolean(this.run('INSERT INTO owner_manual_imports VALUES (?,?,?,?,?)', ownerId, requestId, kind, value, now));
      } else {
        applied = this.writeOwnerSource(ownerId, change, configuredChannels);
      }
      const status = applied ? 'applied' : 'conflict';
      this.run('INSERT INTO owner_requests VALUES (?,?,?,?)', ownerId, requestId, fingerprint, status);
      return status;
    });
  }

  private writeOwnerSource(ownerId: string,
    change: Extract<OwnerMutation, { kind: 'add-source' | 'set-source-enabled' | 'remove-source' }>,
    configured: readonly string[]): boolean {
    if (change.kind === 'add-source') {
      const input = z.string().trim().min(1).max(512).parse(change.locator);
      const locator = channelLocator(input);
      if (!locator) return false;
      if (this.ownerSourceSnapshot(ownerId, configured).sources.some(s => channelLocator(s.locator) === locator)) return false;
      return Boolean(this.run(`INSERT INTO owner_sources VALUES (?,?,?,1,0,1) ON CONFLICT(owner,id)
        DO UPDATE SET enabled=1,removed=0,revision=revision+1 WHERE removed=1`, ownerId, key('owner-source', locator), locator));
    }
    // Revision zero denotes a config-only channel. Its first override, including
    // a deletion tombstone, persists atomically with the owner's request.
    if (change.expectedRevision === 0) {
      const initial = this.ownerSourceSnapshot(ownerId, configured).sources.find(s => s.id === change.sourceId && !s.revision);
      return Boolean(initial && this.run(`INSERT OR IGNORE INTO owner_sources VALUES (?,?,?,?,?,1)`,
        ownerId, initial.id, initial.locator, Number(change.kind === 'set-source-enabled' && change.enabled),
        Number(change.kind === 'remove-source')));
    }
    return Boolean(this.run(`UPDATE owner_sources SET enabled=?,removed=?,revision=revision+1
      WHERE owner=? AND id=? AND revision=? AND removed=0`,
    Number(change.kind === 'set-source-enabled' && change.enabled), Number(change.kind === 'remove-source'),
    ownerId, id.parse(change.sourceId), z.number().int().positive().parse(change.expectedRevision)));
  }

  public getOwnerSource(ownerId: string, sourceId: string): StoredOwnerSource | undefined {
    const row = this.get<Omit<StoredOwnerSource, 'enabled'> & { enabled: number }>(
      'SELECT id,locator,enabled,revision FROM owner_sources WHERE owner=? AND id=? AND removed=0', id.parse(ownerId), id.parse(sourceId));
    return row && { ...row, enabled: Boolean(row.enabled) };
  }

  public ownerSourceSnapshot(ownerId: string, configured: readonly string[] = []): { generation: number; sources: StoredOwnerSource[] } {
    const rows = this.all<Omit<StoredOwnerSource, 'enabled'> & { enabled: number; removed: number }>(
      'SELECT id,locator,enabled,revision,removed FROM owner_sources WHERE owner=? ORDER BY id', id.parse(ownerId));
    const catalog = new Map<string, StoredOwnerSource>();
    for (const alias of configured) {
      const locator = channelLocator(alias);
      if (locator) catalog.set(locator, { id: key('owner-source', locator), locator, enabled: true, revision: 0 });
    }
    for (const { removed, enabled, ...source } of rows) {
      const locator = channelLocator(source.locator) ?? source.locator;
      if (removed) catalog.delete(locator);
      else catalog.set(locator, { ...source, locator, enabled: Boolean(enabled) });
    }
    return { generation: rows.reduce((sum, row) => sum + row.revision, 0), sources: [...catalog.values()] };
  }

  public listOwnerManualImports(ownerId: string, limit = 50) {
    return this.all<{ request: string; kind: 'text' | 'link'; value: string; saved: number }>(
      'SELECT request,kind,value,saved FROM owner_manual_imports WHERE owner=? ORDER BY saved DESC,request LIMIT ?',
      id.parse(ownerId), limitRows(limit));
  }

  public getProfileGeneration(ownerId: string): number {
    return this.get<{ generation: number }>('SELECT generation FROM profile_generations WHERE owner=?', id.parse(ownerId))?.generation ?? 0;
  }

  private bumpProfileGeneration(ownerId: string): void {
    this.run('DELETE FROM delivery_quiet WHERE item IN (SELECT item FROM delivery_matches WHERE owner=?)', ownerId);
    this.run(`INSERT INTO profile_generations VALUES (?,1)
      ON CONFLICT(owner) DO UPDATE SET generation=generation+1`, ownerId);
  }

  public deleteProfile(ownerId: string, profileId: string, expectedRevision: number): boolean {
    return this.write(() => {
      const deleted = Boolean(this.run(`UPDATE profiles SET data=NULL,revision=revision+1
        WHERE owner=? AND id=? AND revision=? AND data IS NOT NULL`, id.parse(ownerId), profileId, expectedRevision));
      if (deleted) this.bumpProfileGeneration(ownerId);
      return deleted;
    });
  }

  private indicativeVisibility(asOf: string): string {
    return `json_extract(p.data,'$.profile.showPotentialOffers')=1
      AND json_type(m.match,'$.indicative')='object'
      AND unixepoch(json_extract(m.match,'$.indicative.validUntil'))*1000>(${asOf})`;
  }

  private ownerVisibility(active: boolean, potential = false, now = this.clock()): string {
    const asOf = timestamp(iso(now));
    return `m.owner=? AND (? IS NULL OR m.profile=?) AND p.data IS NOT NULL
      AND (json_extract(m.match,'$.status')='eligible'${active && potential ? ` OR (${this.indicativeVisibility(String(asOf))}) OR (
        json_extract(p.data,'$.profile.showPotentialOffers')=1
        AND unixepoch(json_extract(m.match,'$.budgetReview.validUntil'))*1000>${asOf}
      ) OR (
        json_extract(p.data,'$.profile.showPotentialOffers')=1
        AND json_extract(p.data,'$.profile.hard.totalBudget.currency') IS NOT NULL
        AND json_extract(m.match,'$.status')='needs-evidence'
        AND json_extract(m.match,'$.estimate.status')='lower-bound'
        AND (SELECT count(*) FROM json_each(m.match,'$.reasons') r
          WHERE json_extract(r.value,'$.priority')='hard' AND json_extract(r.value,'$.outcome')<>'met')=1
        AND EXISTS (SELECT 1 FROM json_each(m.match,'$.reasons') r WHERE
          json_extract(r.value,'$.priority')='hard' AND json_extract(r.value,'$.outcome')='unknown'
          AND json_extract(r.value,'$.constraint')='totalBudget')
      )` : ''})
      ${active ? `AND family_review_ready(json_extract(m.match,'$.estimate.quoteReview.validUntil'),
          json_extract(m.match,'$.estimate.quoteReview.reviewId'),
          json_extract(m.match,'$.estimate.inputs[0].ref.revision.post.peerId'),${asOf})=1
        AND delivery_fx_ready(m.match,${asOf})=1
        AND json_extract(p.data,'$.preferences.enabled') IS NOT 0 AND m.generation=v.generation
        AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)` : ''}`;
  }

  private ownerCanAccess(ownerId: string, logicalOfferId: string, profileId?: string, active = true, hidden = false,
    versionId?: string, potential = false): boolean {
    return Boolean(this.get(`SELECT 1 FROM matches m JOIN versions v ON v.id=m.version
      JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
      LEFT JOIN preferences f ON f.owner=m.owner AND f.logical=v.logical
      WHERE ${this.ownerVisibility(active, potential)} AND v.logical=? AND (?=1 OR coalesce(f.dismissed,0)=0)
        AND (? IS NULL OR v.id=?) LIMIT 1`,
    id.parse(ownerId), profileId ?? null, profileId ?? null, id.parse(logicalOfferId), Number(hidden),
    versionId ?? null, versionId ?? null));
  }

  public setPreference(ownerId: string, logicalOfferId: string, preference: 'favorite' | 'dismissed',
    value: boolean, profileId?: string): void {
    const field = z.enum(['favorite', 'dismissed']).parse(preference);
    if (!this.setOwnerPreference(ownerId, logicalOfferId, { [field]: value }, profileId)) {
      throw new Error('Offer is not visible to this owner');
    }
  }

  public setOwnerPreference(ownerId: string, logicalOfferId: string,
    change: { favorite?: boolean; dismissed?: boolean }, profileId?: string): boolean {
    return this.write(() => this.ownerCanAccess(ownerId, logicalOfferId, profileId, true, true)
      && this.writePreference(ownerId, logicalOfferId, change));
  }

  private writePreference(ownerId: string, logicalOfferId: string, change: { favorite?: boolean; dismissed?: boolean }): boolean {
    const favorite = change.favorite === undefined ? null : Number(z.boolean().parse(change.favorite));
    const dismissed = change.dismissed === undefined ? null : Number(z.boolean().parse(change.dismissed));
    if (favorite === null && dismissed === null) return false;
    if (dismissed !== null) this.run(`DELETE FROM delivery_quiet WHERE item IN (
      SELECT dm.item FROM delivery_matches dm JOIN versions v ON v.id=dm.version WHERE dm.owner=? AND v.logical=?
    )`, ownerId, logicalOfferId);
    return Boolean(this.run(`INSERT INTO preferences(owner,logical,favorite,dismissed)
      VALUES (?,?,coalesce(?,0),coalesce(?,0)) ON CONFLICT(owner,logical)
      DO UPDATE SET favorite=coalesce(?,favorite),dismissed=coalesce(?,dismissed)`,
    ownerId, logicalOfferId, favorite, dismissed, favorite, dismissed));
  }

  private ownerOfferRows(ownerId: string, query: OwnerOfferQuery, take: number, logical?: string, potential = false, now = this.clock()):
  { id: string; generation: number; rank: number; created: number }[] {
    const profile = query.profileId ?? null;
    const order = z.enum(['best','recent','cheapest']).parse(query.order ?? 'recent');
    const scope = this.ownerOfferScope(id.parse(ownerId), query);
    const cursor = query.cursor === undefined ? undefined : z.tuple([
      z.literal(scope), z.number(), z.number().int(), id,
    ]).parse(decode(Buffer.from(z.string().max(1024).parse(query.cursor), 'base64url').toString('utf8')));
    const retained = query.retainUnavailable && !query.profileId && (query.hiddenOnly || query.favoritesOnly);
    const cursorArgs = [Number(Boolean(cursor)), cursor?.[1] ?? 0, cursor?.[2] ?? 0, cursor?.[3] ?? '', take] as const;
    if (retained) return this.all(`WITH candidates AS (
      SELECT v.id,v.generation,v.created,v.logical,0 AS rank,
        EXISTS (SELECT 1 FROM matches m JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
          WHERE ${this.ownerVisibility(true, potential, now)} AND m.version=v.id) AS available,
        row_number() OVER (PARTITION BY v.logical ORDER BY v.created DESC,v.id DESC) AS latest
      FROM preferences f JOIN versions v ON v.logical=f.logical
      WHERE f.owner=? AND ${query.hiddenOnly ? 'f.dismissed=1' : 'f.favorite=1'}
        AND EXISTS (SELECT 1 FROM matches m WHERE m.owner=f.owner AND m.version=v.id)
    ), visible AS (SELECT *, max(available) OVER (PARTITION BY logical) AS has_available FROM candidates)
    SELECT id,generation,rank,created FROM visible WHERE (available=1 OR (has_available=0 AND latest=1))
      AND (?=0 OR (rank,created,id)<(?,?,?)) ORDER BY rank DESC,created DESC,id DESC LIMIT ?`,
    ownerId, null, null, ownerId, ...cursorArgs);
    const observations = query.observations;
    return this.all(`WITH visible AS (
      SELECT v.id,v.generation,v.created,CASE WHEN ?='best' THEN coalesce(
        max(CASE WHEN json_extract(m.match,'$.status')='eligible' THEN m.rank END),-1.7976931348623157e308)
        WHEN ?='cheapest' THEN coalesce(max(CASE WHEN json_extract(m.match,'$.status')='eligible'
          AND json_extract(m.match,'$.estimate.status') IN ('confirmed','calculated')
          AND json_extract(m.match,'$.estimate.total.currency')='RUB'
          THEN -CAST(json_extract(m.match,'$.estimate.total.amount') AS REAL) END),-1.7976931348623157e308)
        ELSE 0 END AS rank
      FROM matches m JOIN versions v ON v.id=m.version
      JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
      LEFT JOIN preferences f ON f.owner=m.owner AND f.logical=v.logical
      WHERE ${this.ownerVisibility(!query.history, potential, now)} ${query.history ? '' : 'AND coalesce(f.dismissed,0)=0'}
        AND (?=0 OR f.favorite=1) AND (? IS NULL OR v.logical=?)
        AND (? IS NULL OR json_extract(v.offer,'$.terms.tripType')=?)
        ${observations ? `AND coalesce(CASE WHEN json_extract(v.offer,'$.terms.tripType')='hotel'
            THEN json_extract(v.offer,'$.terms.checkInDate') ELSE json_extract(v.offer,'$.terms.departureDate') END,?)>=?
          AND (SELECT max(unixepoch(json_extract(i.message,'$.observedAt'),'subsec')*1000)
            FROM appearances a JOIN json_each(a.offer,'$.contributions') c
            JOIN inbox i ON i.key=source_revision_key(json_extract(c.value,'$.ref.revision'))
            WHERE a.version=v.id AND a.active=1
              AND a.offer=(SELECT min(a2.offer) FROM appearances a2 WHERE a2.version=v.id AND a2.active=1)
              AND CAST(c.key AS INTEGER)<12) BETWEEN ? AND ?` : ''}
      GROUP BY v.id
    ) SELECT id,generation,rank,created FROM visible WHERE (?=0 OR (rank,created,id)<(?,?,?))
      ORDER BY rank DESC,created DESC,id DESC LIMIT ?`, order, order, ownerId, profile, profile, Number(Boolean(query.favoritesOnly)),
    logical ?? null, logical ?? null, query.tripType ?? null, query.tripType ?? null,
    ...(observations ? [observations.fromDeparture,observations.fromDeparture,observations.since,observations.until] : []), ...cursorArgs);
  }

  private ownerOfferScope(ownerId: string, query: OwnerOfferQuery): string {
    return key(query.history ? 'offer-history-page' : 'offer-page', ownerId, query.profileId ?? null,
      query.order ?? 'recent', Boolean(query.favoritesOnly), Boolean(query.hiddenOnly), Boolean(query.retainUnavailable),
      query.tripType ?? null, query.observations ?? null);
  }

  private ownerOfferCard(versionId: string, history = false): OwnerOfferCard {
    const row = this.get<{ offer: string }>(history ? 'SELECT offer FROM versions WHERE id=?'
      : 'SELECT min(offer) AS offer FROM appearances WHERE version=? AND active=1', versionId)!;
    return { offer: decode(row.offer), links: this.activeVariantLinks(versionId) };
  }

  private pageOwnerOffers<T>(ownerId: string, query: OwnerOfferQuery, project: (selection: OfferSelection, now: number) => T, potential = false) {
    const limit = limitRows(query.limit ?? 50);
    return this.db.transaction(() => {
      const now = this.clock();
      const rows = this.ownerOfferRows(ownerId, query, limit + 1, undefined, potential, now);
      const visible = rows.slice(0, limit);
      const last = visible[visible.length - 1];
      const scope = this.ownerOfferScope(ownerId, query);
      return { offers: visible.map(({ id, generation }) => project({ versionId: id, generation }, now)), nextCursor: rows.length > limit
        ? Buffer.from(stableJson([scope, last.rank, last.created, last.id])).toString('base64url') : undefined };
    })();
  }

  public listOwnerOffers(ownerId: string, query: OwnerOfferQuery = {}): OwnerOfferPage {
    return this.pageOwnerOffers(ownerId, query, ({ versionId }) => this.ownerOfferCard(versionId, query.history));
  }

  private ownerDetails(ownerId: string, selection: OfferSelection, profileId?: string, history = false, now = this.clock(), retained = false, includeHidden = retained): OwnerOfferDetails | undefined {
    const rows = this.all<{ match: string; score: string | null; name: string | null }>(`
      WITH visible AS (
      SELECT m.match,m.score,m.rank,m.profile,json_extract(p.data,'$.preferences.name') AS name,
        row_number() OVER (PARTITION BY m.profile ORDER BY m.generation DESC) AS latest
      FROM matches m JOIN versions v ON v.id=m.version
      JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
      LEFT JOIN preferences f ON f.owner=m.owner AND f.logical=v.logical
      WHERE ${this.ownerVisibility(!history, true, now)} AND v.id=? AND v.generation=?
        ${history || includeHidden ? '' : 'AND coalesce(f.dismissed,0)=0'}
      ) SELECT match,score,name FROM visible WHERE latest=1
        ORDER BY json_extract(match,'$.status')='eligible' DESC,rank DESC,profile`, ownerId, profileId ?? null, profileId ?? null,
    selection.versionId, selection.generation);
    const flags = this.get<{ favorite: number; dismissed: number }>(`SELECT f.favorite,f.dismissed
      FROM preferences f JOIN versions v ON v.logical=f.logical WHERE f.owner=? AND v.id=? AND v.generation=?
        AND EXISTS (SELECT 1 FROM matches m WHERE m.owner=f.owner AND m.version=v.id)`,
    ownerId, selection.versionId, selection.generation);
    if (!rows.length && !(retained && (flags?.favorite || flags?.dismissed))) return undefined;
    const matches = rows.map(({ match, score, name }) => ({
      match: decode<OfferMatch>(match), score: score ? decode<DealScore>(score) : undefined, name: name ?? undefined,
    }));
    const unavailable = !rows.length;
    const card = this.ownerOfferCard(selection.versionId, history || unavailable);
    return { ...card, links: unavailable ? [] : card.links, selection, matches,
      ...(flags ? { favorite: Boolean(flags.favorite), hidden: Boolean(flags.dismissed) } : {}),
      ...(unavailable ? { unavailable } : {}) };
  }

  public pageOwnerOfferDetails(ownerId: string, query: OwnerOfferQuery = {}) {
    return this.pageOwnerOffers(ownerId, query, (selection, now) =>
      this.ownerDetails(ownerId, selection, query.profileId, query.history, now, Boolean(query.retainUnavailable && !query.profileId))!, true);
  }

  public getOwnerOfferDetails(ownerId: string, selection: OfferSelection, history = false, profileId?: string, retained = false, includeHidden = false) {
    id.parse(ownerId);
    offerSelection.parse(selection);
    return this.db.transaction(() => this.ownerDetails(ownerId, selection, profileId, history, this.clock(), retained, includeHidden || retained))();
  }

  public compareOwnerOfferDetails(ownerId: string, selections: readonly (OfferSelection & { history: boolean; profileId?: string })[]) {
    id.parse(ownerId);
    return this.db.transaction(() => {
      const now = this.clock();
      return selections.map(({ history, profileId, ...selection }) => {
        const details = this.ownerDetails(ownerId, offerSelection.parse(selection), profileId, history, now);
        return details?.hidden ? undefined : details;
      });
    })();
  }

  public getOwnerOffer(ownerId: string, logicalOfferId: string, profileId?: string): OwnerOfferCard | undefined {
    return this.db.transaction(() => {
      const row = this.ownerOfferRows(ownerId, { profileId }, 1, id.parse(logicalOfferId))[0];
      return row && this.ownerOfferCard(row.id);
    })();
  }

  public listOwnerPriceHistory(ownerId: string, logicalOfferId: string, limit = 50, profileId?: string): PriceObservation[] {
    return this.pageOwnerPriceHistory(ownerId, logicalOfferId, { limit, profileId }).observations;
  }

  public pageOwnerPriceHistory(ownerId: string, logicalOfferId: string, query: {
    profileId?: string; limit?: number; cursor?: string;
  } = {}): { observations: PriceObservation[]; nextCursor?: string } {
    const scope = key('owner-price-history', id.parse(ownerId), id.parse(logicalOfferId), query.profileId ?? null);
    const cursor = query.cursor === undefined ? undefined : z.tuple([z.literal(scope), z.number().int(), id])
      .parse(decode(Buffer.from(z.string().max(1024).parse(query.cursor), 'base64url').toString('utf8')));
    const limit = limitRows(query.limit ?? 50);
    const profile = query.profileId ?? null;
    const rows = this.all<{ id: string; observed: number; data: string }>(`
      SELECT o.id,o.observed,o.data FROM observations o JOIN versions v ON v.id=o.version
      WHERE v.logical=? AND ${economicObservation} AND (?=0 OR (o.observed,o.id)<(?,?)) AND EXISTS (
        SELECT 1 FROM matches m JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
        WHERE m.version=v.id AND ${this.ownerVisibility(false)}
      ) ORDER BY o.observed DESC,o.id DESC LIMIT ?`,
    logicalOfferId, Number(Boolean(cursor)), cursor?.[1] ?? 0, cursor?.[2] ?? '', ownerId, profile, profile, limit + 1);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { observations: rows.slice(0, limit).map(({ data }) => decode<PriceObservation>(data)),
      nextCursor: last && Buffer.from(stableJson([scope, last.observed, last.id])).toString('base64url') };
  }

  public listOwnerOfferHistory(ownerId: string, logicalOfferId: string, limit = 50, profileId?: string): OwnerOfferCard[] {
    return this.db.transaction(() => {
      return this.all<{ id: string; offer: string }>(
        `SELECT v.id,v.offer FROM versions v WHERE v.logical=? AND EXISTS (
          SELECT 1 FROM matches m JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
          WHERE m.version=v.id AND ${this.ownerVisibility(false)}
        ) ORDER BY v.created DESC,v.id LIMIT ?`, id.parse(logicalOfferId), id.parse(ownerId), profileId ?? null,
        profileId ?? null, limitRows(limit))
        .map(({ id, offer }) => ({ offer: decode<OfferVersion>(offer), links: this.activeVariantLinks(id) }));
    })();
  }

  private activeVariantLinks(versionId: string): string[] {
    return this.all<{ url: string }>(`SELECT DISTINCT l.value AS url FROM appearances a,
      json_each(a.offer,'$.contributions') c, json_each(c.value,'$.candidate.sources') s, json_each(s.value,'$.links') l
      WHERE a.version=? AND a.active=1 ORDER BY url`, versionId).map(({ url }) => url);
  }

  public listMatches(ownerId: string, mode: 'recent' | 'best' | 'history' | 'favorites' = 'recent', limit = 50):
  { match: OfferMatch; score?: DealScore; logicalOfferId: string }[] {
    const order = mode === 'best' ? 'm.rank DESC,' : '';
    return this.all<{ match: string; score: string | null; logical: string }>(`
      SELECT m.match,m.score,v.logical FROM matches m JOIN versions v ON v.id=m.version
      JOIN profiles p ON p.owner=m.owner AND p.id=m.profile
      LEFT JOIN preferences f ON f.owner=m.owner AND f.logical=v.logical
      WHERE m.owner=? AND (?='history' OR (p.data IS NOT NULL AND p.revision=m.revision AND v.generation=m.generation
        AND coalesce(f.dismissed,0)=0 AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)))
        AND (?<>'favorites' OR f.favorite=1)
      ORDER BY ${order} v.created DESC,v.id,m.profile,m.revision DESC,m.generation DESC LIMIT ?`,
    id.parse(ownerId), mode, mode, limitRows(limit))
      .map(({ match, score, logical }) => ({ match: decode(match), score: score ? decode(score) : undefined, logicalOfferId: logical }));
  }

  public finishEvaluation(claim: JobFence, evaluation: Evaluation, snapshotFence?: string): boolean {
    return this.write((now) => {
      const job = this.leased(claim, now, 'evaluate');
      if (!job) return false;
      const work = decode<EvaluationWork>(job.payload);
      if (work.budgetFx && !this.authorizeBudgetRefresh(work.ownerId)) {
        this.finishJob(job, 'obsolete');
        return false;
      }
      if (work.budgetFx && !this.budgetFxContext(work, now)) {
        this.releaseBudgetFx(claim, now);
        return false;
      }
      const profile = this.getProfile(work.ownerId, work.profileId);
      if (profile?.revision !== work.profileRevision || profile.data.preferences?.enabled === false) {
        this.finishJob(job, 'obsolete');
        return false;
      }
      if (!this.activeVersion(work.versionId) || this.versionGeneration(work.versionId) !== work.versionGeneration) {
        this.finishJob(job, 'obsolete');
        return false;
      }
      if (snapshotFence !== undefined && this.getEvaluationSnapshot(work)?.fence !== snapshotFence) {
        this.run("UPDATE jobs SET state='pending',run_after=?,token=NULL,expires=NULL,charged=charged-1 WHERE id=?", now, job.id);
        return false;
      }
      const match = OfferMatchSchema.parse(evaluation.match);
      if (match.estimate.status !== 'unknown') {
        const version = this.readOffer(work.versionId, true)!;
        const candidates = new Set(version.variants.flatMap(({ contributions }) => contributions).map(stableJson));
        if (match.estimate.inputs.some((input) => !candidates.has(stableJson(input)))) {
          throw new Error('Match estimate includes a contribution outside the published version');
        }
      }
      if (match.versionId !== work.versionId || match.profileId !== work.profileId) throw new Error('Match does not match work identity');
      const score = evaluation.score && DealScoreSchema.parse(evaluation.score);
      const logical = this.get<{ logical: string }>('SELECT logical FROM versions WHERE id=?', work.versionId)!.logical;
      if (work.budgetFx && this.get('SELECT 1 FROM preferences WHERE owner=? AND logical=? AND dismissed=1',
        work.ownerId, logical)) {
        this.finishJob(job, 'obsolete');
        return false;
      }
      for (const observationId of score?.observationIds ?? []) {
        if (!this.get(`SELECT 1 FROM observations o JOIN versions v ON v.id=o.version
          WHERE o.id=? AND v.logical=?`, observationId, logical)) throw new Error('Unknown score observation');
      }
      this.run(`INSERT INTO matches VALUES (?,?,?,?,?,?,?,?,?)
        ${work.budgetFx ? `ON CONFLICT(owner,profile,revision,version,generation) DO UPDATE SET
          match_id=excluded.match_id,match=excluded.match,score=excluded.score,rank=excluded.rank` : ''}`,
      work.ownerId, work.profileId, work.profileRevision,
        work.versionId, work.versionGeneration, match.matchId, stableJson(match), score ? stableJson(score) : null,
        evaluation.rank === undefined ? score?.status === 'scored' ? score.score : null
          : z.number().finite().parse(evaluation.rank));
      const mode = profile.data.profile.notifications.mode.kind;
      if (!work.budgetFx && evaluation.delivery && mode !== 'off' && (match.status === 'eligible' || (match.indicative
        && profile.data.profile.showPotentialOffers === true
        && Date.parse(match.indicative.validUntil) > now))) {
        this.enqueueDelivery(work, evaluation.delivery, now);
      }
      this.finishJob(job);
      return true;
    });
  }

  private enqueueDelivery(work: EvaluationWork, intent: NonNullable<Evaluation['delivery']>, now: number): void {
    const { ownerId, profileId, profileRevision, versionId, versionGeneration } = work;
    const recipient = this.get<{ recipient: string }>('SELECT recipient FROM bindings WHERE owner=?', ownerId)?.recipient ?? null;
    if (intent.recipient && recipientId.parse(intent.recipient.chatId) !== recipient) {
      throw new Error('Delivery recipient does not match the persisted owner binding');
    }
    const available = Math.max(now, timestamp(intent.availableAt));
    const provenanceLinks = new Set(this.activeVariantLinks(versionId));
    const links = [...new Set(z.array(link).parse(intent.links ?? [...provenanceLinks]))].sort();
    if (links.some((url) => !provenanceLinks.has(url))) throw new Error('Delivery link is not an active offer variant');
    const itemId = recipient === null ? key('delivery', ['waiting', ownerId], versionId)
      : this.boundDeliveryItem(ownerId, recipient, versionId, 0, now);
    if (!itemId) return;
    if (recipient === null) {
      this.run(`INSERT OR IGNORE INTO delivery(id,owner,version,cohort,state,run_after,created)
        VALUES (?,?,?,?,'waiting',0,?)`, itemId, ownerId, versionId, this.deliveryCohort(versionId), now);
    }
    this.run('DELETE FROM delivery_quiet WHERE item=?', itemId);
    this.refreshDeliveryCohort(versionId);
    const priority = z.enum(['urgent','instant','digest']).parse(intent.priority ?? 'instant');
    const window = intent.digestWindow ?? (priority === 'digest' ? available : null);
    if (window !== null) z.number().int().nonnegative().parse(window);
    this.run('INSERT OR IGNORE INTO delivery_matches VALUES (?,?,?,?,?,?,?,?,?,?)', itemId, ownerId, profileId, profileRevision,
      versionId, versionGeneration, stableJson(links), available, priority, window);
  }

  private boundDeliveryItem(ownerId: string, chatId: string, version: string, hold: number, now: number): string | undefined {
    const existing = this.get<{ id: string; state: string }>(
      'SELECT id,state FROM delivery WHERE recipient=? AND version=? AND retired=0', chatId, version);
    if (existing) return existing.state === 'quarantined' ? undefined : existing.id;
    const canonicalId = key('delivery', ['telegram', chatId], version);
    const canonicalRetired = Boolean(this.get('SELECT 1 FROM delivery WHERE id=? AND retired=1', canonicalId));
    const itemId = canonicalRetired ? key('delivery-after-quarantine', chatId, version) : canonicalId;
    this.run(`INSERT INTO delivery(id,owner,recipient,version,cohort,state,run_after,created)
      VALUES (?,?,?,?,?,'pending',?,?)`, itemId, ownerId, chatId, version, this.deliveryCohort(version), hold, now);
    return itemId;
  }

  public bindRecipient(ownerId: string, chatId: string): number {
    id.parse(ownerId);
    recipientId.parse(chatId);
    return this.write((now) => {
      this.run(`INSERT INTO bindings VALUES (?,?) ON CONFLICT(owner)
        DO UPDATE SET recipient=excluded.recipient`, ownerId, chatId);
      this.consolidateUnboundAudit(ownerId);
      const pending = this.all<DeliveryRow>(`SELECT * FROM delivery WHERE owner=? AND state='waiting'
        ORDER BY id`, ownerId);
      const bound = new Set<string>();
      for (const row of pending) {
        // Binding preserves valid alert links even when pricing evidence is temporarily unavailable.
        const eligible = this.validDeliveryLinks('dm.item=? AND dm.owner=?', '', false, 'binding');
        if (!this.get(`SELECT 1 ${eligible} LIMIT 1`, row.id, ownerId)) continue;
        const itemId = this.boundDeliveryItem(ownerId, chatId, row.version, row.run_after, now);
        if (!itemId) continue;
        this.run(`INSERT OR IGNORE INTO delivery_matches
          SELECT ?,dm.owner,dm.profile,dm.revision,dm.version,dm.generation,dm.links,dm.ready,dm.priority,dm.digest_window
          ${eligible}`, itemId, row.id, ownerId);
        this.run('DELETE FROM delivery_quiet WHERE item=?', itemId);
        this.run(`DELETE FROM delivery_matches WHERE item=? AND (owner,profile,revision,version,generation) IN (
          SELECT dm.owner,dm.profile,dm.revision,dm.version,dm.generation ${eligible}
        )`, row.id, row.id, ownerId);
        this.run(`DELETE FROM delivery WHERE id=? AND state='waiting'
          AND NOT EXISTS (SELECT 1 FROM delivery_matches WHERE item=?)`, row.id, row.id);
        this.refreshDeliveryCohort(row.version);
        bound.add(row.version);
      }
      return bound.size;
    });
  }

  private consolidateUnboundAudit(ownerId: string): void {
    for (const audit of this.all<DeliveryRow & { created: number }>(`SELECT * FROM delivery WHERE owner=? AND retired=1
      AND state='quarantined' AND binding_provenance='unbound' AND binding_recovered=0`, ownerId)) {
      // Waiting is the sole recoverable copy. Older binders may have already transferred
      // individual links to another chat, or may have deleted the waiting row altogether.
      const untransferred = `FROM delivery_matches m WHERE m.item=? AND m.owner=? AND NOT EXISTS (
        SELECT 1 FROM delivery_matches x JOIN delivery d ON d.id=x.item
        WHERE d.retired=0 AND d.recipient IS NOT NULL AND d.binding_provenance='established' AND d.state<>'quarantined'
          AND (x.owner,x.profile,x.revision,x.version,x.generation)=(m.owner,m.profile,m.revision,m.version,m.generation)
      )`;
      if (this.get(`SELECT 1 ${untransferred} LIMIT 1`, audit.id, ownerId)) {
        const waiting = this.get<{ id: string }>(`INSERT INTO delivery(id,owner,version,cohort,state,run_after,created)
          VALUES (?,?,?,?,'waiting',?,?) ON CONFLICT(owner,version) WHERE recipient IS NULL
          DO UPDATE SET run_after=max(delivery.run_after,excluded.run_after) RETURNING id`,
        key('delivery', ['waiting', ownerId], audit.version), ownerId, audit.version, audit.cohort, audit.run_after, audit.created)!;
        this.run(`INSERT OR IGNORE INTO delivery_matches
          SELECT ?,m.owner,m.profile,m.revision,m.version,m.generation,m.links,m.ready,m.priority,m.digest_window ${untransferred}`,
        waiting.id, audit.id, ownerId);
      }
      this.run('UPDATE delivery SET binding_recovered=1 WHERE id=?', audit.id);
    }
  }

  public hasRecipientBinding(ownerId: string, chatId: string): boolean {
    return Boolean(this.get('SELECT 1 FROM bindings WHERE owner=? AND recipient=?', ownerId, chatId));
  }

  private deliveryCohort(version: string): string | null {
    return this.get<{ cohort: string | null }>(`SELECT CASE WHEN count(*)=count(cohort)
      AND count(DISTINCT cohort)=1 THEN min(cohort) END AS cohort
      FROM appearances WHERE version=? AND active=1`, version)?.cohort ?? null;
  }

  private refreshDeliveryCohort(version: string, itemId?: string): void {
    const cohort = this.deliveryCohort(version);
    const onlyItem = itemId === undefined ? '' : 'AND id=?';
    const target = itemId === undefined ? [] : [itemId];
    this.run(`UPDATE delivery SET cohort=?,state=CASE WHEN state='suppressed' THEN 'pending' ELSE state END,
      outcome=CASE WHEN state='suppressed' THEN NULL ELSE outcome END
      WHERE version=? AND state IN ('pending','waiting','suppressed') AND cohort IS NOT ? ${onlyItem}`,
    cohort, version, cohort, ...target);
    this.run(`UPDATE delivery AS d SET state='suppressed'
      WHERE d.version=? AND d.state='pending' ${onlyItem} AND EXISTS (
        SELECT 1 FROM delivery o WHERE o.recipient=d.recipient AND o.cohort=d.cohort AND o.state='receipt'
      )`, version, ...target);
  }

  private validDeliveryLinks(itemCondition: string, extraJoin = '', readyOnly = true, purpose: 'binding' | 'delivery' = 'delivery'): string {
    return `FROM delivery_matches dm JOIN matches m
      ON m.owner=dm.owner AND m.profile=dm.profile AND m.revision=dm.revision AND m.version=dm.version AND m.generation=dm.generation
      JOIN profiles p ON p.owner=m.owner AND p.id=m.profile AND p.revision=m.revision
      JOIN versions v ON v.id=m.version AND v.generation=m.generation
      LEFT JOIN preferences f ON f.owner=m.owner AND f.logical=v.logical
      ${extraJoin}
      WHERE ${itemCondition} ${readyOnly ? 'AND dm.ready<=?' : ''} AND p.data IS NOT NULL AND coalesce(f.dismissed,0)=0
      AND json_extract(p.data,'$.preferences.enabled') IS NOT 0
      AND json_extract(p.data,'$.profile.notifications.mode.kind')<>'off'
      AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=m.version AND a.active=1)
      ${purpose === 'delivery' ? `AND (json_extract(m.match,'$.status')='eligible' OR (${this.indicativeVisibility('delivery_clock()')}))
        AND family_review_ready(json_extract(m.match,'$.estimate.quoteReview.validUntil'),
          json_extract(m.match,'$.estimate.quoteReview.reviewId'),
          json_extract(m.match,'$.estimate.inputs[0].ref.revision.post.peerId'),NULL)=1
        AND (json_extract(p.data,'$.profile.hard.totalBudget.currency') IS NOT 'RUB' OR delivery_fx_ready(m.match,?)=1)` : ''}`;
  }

  /** Null is a verified capture whose local eligibility changed. Undefined is an invalid capture. */
  public hydrateDeliveryOffer(ownerId: string, chatId: string, fence: DeliveryLease, versionId: string,
    refs: readonly DeliveryMatchRef[]): OwnerOfferDetails | null | undefined {
    return this.db.transaction(() => {
      const current = this.readDeliveryOffer(ownerId, chatId, fence, versionId, refs, this.clock());
      return current == null ? current : { ...current, offer: this.ownerOfferCard(versionId).offer };
    })();
  }

  /** Recheck the entire rendered batch immediately before the synchronous transport handoff. */
  public confirmDeliverySubmission(ownerId: string, chatId: string, cards: readonly {
    lease: DeliveryLease; versionId: string; refs: readonly DeliveryMatchRef[]; matches: readonly OfferMatch[];
  }[]): boolean {
    return this.db.transaction(() => {
      const now = this.clock();
      return cards.length > 0 && cards.every(({ lease, versionId, refs, matches }) => {
        const current = this.readDeliveryOffer(ownerId, chatId, lease, versionId, refs, now);
        return current != null && stableJson(current.matches.map(({ match }) => match)) === stableJson(matches);
      });
    })();
  }

  private readDeliveryOffer(ownerId: string, chatId: string, fence: DeliveryLease, versionId: string,
    refs: readonly DeliveryMatchRef[], now: number): Omit<OwnerOfferDetails, 'offer'> | null | undefined {
    const lease = this.deliveryLease(fence, now);
    if (!lease || lease.recipient !== chatId || lease.version !== versionId || !this.hasRecipientBinding(ownerId, chatId)
      || !refs.length) return undefined;
    const matches: OwnerOfferDetails['matches'] = [];
    const links = new Set<string>();
    const generation = refs[0].generation;
    if (generation === undefined) return undefined;
    let stale = false;
    for (const ref of refs) {
      if (ref.ownerId !== ownerId || ref.versionId !== versionId || ref.generation !== generation
        || ref.revision === undefined) return undefined;
      const row = this.get<{ match: string; score: string | null; links: string; name: string | null }>(`
        SELECT m.match,m.score,dm.links,json_extract(p.data,'$.preferences.name') AS name
        ${this.validDeliveryLinks('dm.item=? AND dm.owner=? AND dm.profile=? AND dm.revision=? AND dm.generation=? AND m.match_id=?', '', false)}`,
      lease.id, ownerId, ref.profileId, ref.revision, generation, ref.matchId, now);
      if (!row) {
        const captured = this.get<{ links: string }>(`SELECT dm.links FROM delivery_matches dm JOIN matches m
          ON (m.owner,m.profile,m.revision,m.version,m.generation)=(dm.owner,dm.profile,dm.revision,dm.version,dm.generation)
          WHERE dm.item=? AND dm.owner=? AND dm.profile=? AND dm.revision=? AND dm.version=? AND dm.generation=?
            AND (m.match_id=? OR json_extract(m.match,'$.status')<>'eligible')`,
        lease.id, ownerId, ref.profileId, ref.revision, versionId, generation, ref.matchId);
        if (!captured || stableJson(ref.links) !== captured.links) return undefined;
        stale = true;
        continue;
      }
      if (stableJson(ref.links) !== row.links) return undefined;
      for (const url of ref.links) links.add(url);
      matches.push({ match: decode(row.match), score: row.score ? decode(row.score) : undefined, name: row.name ?? undefined });
    }
    if (stale) return null;
    return { links: [...links], selection: { versionId, generation }, matches };
  }

  public claimDelivery(chatId?: string): DeliveryClaim | null {
    return this.claimDeliveryBatch({ chatId, maxCards: 1 })[0] ?? null;
  }

  public claimDeliveryBatch(options: DeliveryBatchOptions = {}): DeliveryClaim[] {
    const { chatId, quietUntil } = options;
    if (chatId !== undefined) recipientId.parse(chatId);
    const maxCards = limitRows(options.maxCards ?? 10);
    const leaseMs = validLease.parse(options.leaseMs ?? this.leaseMs);
    const interval = z.number().int().nonnegative().max(86_400_000);
    const globalInterval = interval.parse(options.globalIntervalMs ?? 0);
    const recipientInterval = interval.parse(options.recipientIntervalMs ?? 0);
    const overlap = z.number().int().min(0).max(1000).parse(options.evaluationOverlapMs ?? 0);
    return this.write((now) => {
      this.recoverDeliveries(now, chatId, Math.min(250, maxCards + 64));
      const claims: DeliveryClaim[] = [];
      const batchId = randomUUID();
      let cursor: ReadyDelivery | undefined;
      // One bounded SQL result per step. A busy writer yields after a bounded number of quiet deferrals.
      for (let scanned = 0; scanned < maxCards + 64; scanned++) {
        const row = this.nextDelivery(now, chatId, claims[0], cursor, overlap);
        if (!row) break;
        cursor = row;
        const linked = this.all<DeliveryMatchRow>(`SELECT m.match,dm.links,dm.owner,dm.profile,dm.revision,dm.generation,p.data,dm.ready
          ${this.validDeliveryLinks('dm.item=?', '', false)} ORDER BY m.match_id,dm.owner,dm.profile`, row.id, now);
        const ready = linked.filter(link => link.ready <= now);
        if (!ready.length) continue;
        if (quietUntil) {
          const profiles = linked.map(({ owner, profile, revision, data }) => ({
            ownerId: owner, profileId: profile, revision, data: decode<ProfileData>(data),
          }));
          const requested = quietUntil(profiles, now);
          const quiet = requested === undefined ? now : z.number().int().parse(requested);
          if (quiet > now) {
            this.run('INSERT OR REPLACE INTO delivery_quiet VALUES (?,?)', row.id, quiet);
            continue;
          }
        }
        const priority = (['urgent', 'instant', 'digest'] as DeliveryPriority[])[row.priority];
        claims.push(this.leaseDelivery(row, priority, row.window, ready, now, leaseMs, batchId));
        if (priority !== 'digest' || claims.length >= maxCards) break;
      }
      if (claims.length) {
        if (globalInterval) this.setRateLimit(null, iso(now + globalInterval));
        if (recipientInterval) this.setRateLimit(claims[0].recipient.chatId, iso(now + recipientInterval));
      }
      return claims;
    });
  }

  private recoverDeliveries(now: number, chatId: string | undefined, limit: number): void {
    const scoped = chatId === undefined ? '' : 'AND recipient=?';
    const target = chatId === undefined ? [] : [chatId];
    // Expired senders may have reached Telegram. Work through deterministic indexed pages.
    const expired = this.all<{ id: string; version: string }>(`
      WITH due AS MATERIALIZED (SELECT id FROM delivery WHERE state='leased' AND expires<=? ${scoped}
        ORDER BY expires,id LIMIT ?)
      UPDATE delivery SET state=CASE WHEN binding_provenance<>'established' THEN 'quarantined'
        WHEN attempts>=? THEN 'terminal' ELSE 'pending' END,
        token=NULL,expires=NULL,batch=NULL,outcome=CASE WHEN attempts>=? OR binding_provenance<>'established' THEN
          json_object('status','terminal','reason','lease-expired','acceptance','unknown')
          ELSE json_object('status','retry','reason','lease-expired','acceptance','unknown','availableAt',
            strftime('%Y-%m-%dT%H:%M:%fZ',max(run_after,?)/1000.0,'unixepoch')) END,unknown_acceptance=1
      WHERE id IN (SELECT id FROM due) RETURNING id,version`, now, ...target, limit, this.maxAttempts, this.maxAttempts, now);
    for (const row of expired) this.refreshDeliveryCohort(row.version, row.id);
    this.run(`UPDATE delivery SET state='terminal',outcome=json_object('status','terminal','reason','attempts-exhausted',
      'acceptance',CASE WHEN unknown_acceptance=1 THEN 'unknown' ELSE 'rejected' END)
      WHERE id IN (SELECT id FROM delivery WHERE state IN ('pending','suppressed') AND attempts>=? ${scoped}
        ORDER BY attempts,id LIMIT ?)`, this.maxAttempts, ...target, limit);
  }

  private nextDelivery(now: number, chatId?: string, first?: DeliveryClaim, cursor?: ReadyDelivery,
    overlap = 0): ReadyDelivery | undefined {
    return this.all<ReadyDelivery>(`
      WITH ready AS (
        SELECT d.id,CASE dm.priority WHEN 'urgent' THEN 0 WHEN 'instant' THEN 1 ELSE 2 END AS priority,
          dm.digest_window AS window,dm.ready AS ready_at
        ${this.validDeliveryLinks(`${pendingDelivery} AND d.run_after<=?
          AND (? IS NULL OR d.recipient=?)
          AND NOT EXISTS (SELECT 1 FROM delivery_quiet q WHERE q.item=d.id AND q.until>?)
          AND (?=0 OR NOT EXISTS (
            SELECT 1 FROM jobs j JOIN profiles p ON p.owner=json_extract(j.payload,'$.ownerId')
              AND p.id=json_extract(j.payload,'$.profileId') AND p.revision=json_extract(j.payload,'$.profileRevision')
            JOIN bindings b ON b.owner=p.owner AND b.recipient=d.recipient
            WHERE j.kind='evaluate' AND j.state IN ('pending','leased') AND j.reason IS NULL AND j.charged<=1
              AND json_extract(j.payload,'$.budgetFx') IS NULL
              AND j.created>? AND j.run_after<=?
              AND json_extract(j.payload,'$.versionId')=v.id AND json_extract(j.payload,'$.versionGeneration')=v.generation
              AND json_extract(p.data,'$.profile.notifications.mode.kind')<>'off'
              AND json_extract(p.data,'$.preferences.enabled') IS NOT 0
              AND NOT EXISTS (SELECT 1 FROM preferences x WHERE x.owner=p.owner AND x.logical=v.logical AND x.dismissed=1)
          ))
          AND NOT EXISTS (SELECT 1 FROM rate_limits r WHERE r.deadline>?
            AND r.scope IN ('global','recipient:' || d.recipient))
          AND NOT EXISTS (SELECT 1 FROM delivery o WHERE o.recipient=d.recipient AND o.cohort=d.cohort
            AND o.state IN ('leased','receipt'))`, 'JOIN delivery d ON d.id=dm.item')}
      ), ranked AS (
        SELECT id,priority,window,ready_at,row_number() OVER
          (PARTITION BY id ORDER BY priority,ready_at,window) AS choice FROM ready
      )
      SELECT d.*,r.priority,r.window,r.ready_at FROM delivery d JOIN ranked r ON r.id=d.id
      WHERE r.choice=1 AND (? IS NULL OR (r.priority=2 AND r.window IS ?))
        AND (r.priority,r.ready_at,d.id)>(?,?,?)
      ORDER BY r.priority,r.ready_at,d.id LIMIT 1`,
    this.maxAttempts, now, first?.recipient.chatId ?? chatId ?? null, first?.recipient.chatId ?? chatId ?? null,
    now, overlap, now - overlap, now, now, now, now,
    first?.itemId ?? null, first?.digestWindow ?? null, cursor?.priority ?? -1, cursor?.ready_at ?? 0, cursor?.id ?? '')[0];
  }

  private leaseDelivery(row: DeliveryRow, priority: DeliveryPriority, digestWindow: number | null,
    links: DeliveryMatchRow[], now: number, leaseMs: number, batchId: string): DeliveryClaim {
    const token = randomUUID();
    const expires = now + leaseMs;
    this.run("UPDATE delivery SET state='leased',attempts=attempts+1,token=?,expires=?,batch=? WHERE id=?",
      token, expires, batchId, row.id);
    const distinct = new Map<string, DeliveryClaim['matches'][number]>();
    for (const row of links) {
      const { matchId, profileId, versionId } = decode<OfferMatch>(row.match);
      const identity = stableJson([row.owner, matchId, profileId, versionId]);
      const prior = distinct.get(identity)?.links ?? [];
      distinct.set(identity, { matchId, profileId, versionId, ownerId: row.owner, revision: row.revision, generation: row.generation,
        links: [...new Set([...prior, ...decode<string[]>(row.links)])].sort() });
    }
    return { itemId: row.id, token, batchId, expiresAt: iso(expires), recipient: { chatId: row.recipient! },
      versionId: row.version, offer: this.ownerOfferCard(row.version).offer, attempts: row.attempts + 1, priority, digestWindow,
      priorUnknownAcceptance: Boolean(row.unknown_acceptance), matches: [...distinct.values()] };
  }

  public setRateLimit(chatId: string | null, until: string): void {
    const scope = chatId === null ? 'global' : 'recipient:' + recipientId.parse(chatId);
    this.run(`INSERT INTO rate_limits VALUES (?,?) ON CONFLICT(scope)
      DO UPDATE SET deadline=max(rate_limits.deadline,excluded.deadline)`, scope, timestamp(until));
  }

  private deliveryLease(claim: Pick<DeliveryLease, 'itemId' | 'token'>, now: number): DeliveryRow | undefined {
    return this.get(`SELECT * FROM delivery WHERE id=? AND token=? AND state='leased' AND expires>?`,
      claim.itemId, claim.token, now);
  }

  private settle(row: DeliveryRow, outcome: DeliveryOutcome, now: number, retryFloor: number): void {
    const state = outcome.status === 'retry' ? row.attempts >= this.maxAttempts ? 'terminal' : 'pending' : outcome.status;
    const runAfter = outcome.status === 'retry' ? Math.max(timestamp(outcome.availableAt), now, retryFloor, row.run_after) : row.run_after;
    const saved = outcome.status === 'receipt' ? outcome
      : { status: state === 'terminal' ? 'terminal' : 'retry', reason: outcome.reason,
        acceptance: row.unknown_acceptance ? 'unknown' : outcome.acceptance,
        ...(state === 'pending' ? { availableAt: iso(runAfter) } : {}) };
    this.run(`UPDATE delivery SET state=?,run_after=?,outcome=?,token=NULL,expires=NULL,batch=NULL,
      unknown_acceptance=max(unknown_acceptance,?) WHERE id=?`,
    state, runAfter, stableJson(saved), Number(outcome.status !== 'receipt' && outcome.acceptance === 'unknown'), row.id);
    if (state === 'receipt' && row.cohort !== null) {
      this.run(`UPDATE delivery SET state='suppressed',outcome=? WHERE recipient=? AND cohort=?
        AND state='pending' AND id<>?`, stableJson({ reason: 'syndication-receipt' }), row.recipient, row.cohort, row.id);
    }
  }

  public settleDelivery(claim: Pick<DeliveryLease, 'itemId' | 'token'>, input: DeliveryOutcome,
    rateLimit?: ScopedRateLimit): boolean {
    return this.settleDeliveryBatch([claim], input, rateLimit);
  }

  public settleDigest(claims: readonly Pick<DeliveryLease, 'itemId' | 'token'>[],
    receipt: Extract<DeliveryOutcome, { status: 'receipt' }>): boolean {
    if (receipt.status !== 'receipt') return false;
    return this.settleDeliveryBatch(claims, receipt);
  }

  public settleDeliveryBatch(claims: readonly Pick<DeliveryLease, 'itemId' | 'token'>[], outcome: DeliveryOutcome | UnsubmittedDelivery,
    rateLimit?: ScopedRateLimit): boolean {
    const valid = outcome.status === 'unsubmitted' ? outcome : DeliveryOutcomeSchema.parse(outcome);
    if (!claims.length || new Set(claims.map(({ itemId }) => itemId)).size !== claims.length) return false;
    return this.write((now) => {
      const rows = claims.map((claim) => this.deliveryLease(claim, now));
      const batch = rows[0]?.batch;
      const recipient = rows[0]?.recipient;
      if (!batch || !recipient || rows.some((row) => row?.batch !== batch || row.recipient !== recipient)
        || this.get<{ count: number }>("SELECT count(*) AS count FROM delivery WHERE batch=? AND state='leased'", batch)?.count
          !== claims.length) return false;
      if (valid.status === 'unsubmitted') {
        this.run(`UPDATE delivery SET state='pending',attempts=attempts-1,token=NULL,expires=NULL,batch=NULL
          WHERE batch=? AND state='leased'`, batch);
        for (const version of new Set(rows.map((row) => row!.version))) this.refreshDeliveryCohort(version);
        return true;
      }
      if (rateLimit) {
        const scope = z.enum(['global', 'recipient']).parse(rateLimit.scope);
        const until = z.number().int().nonnegative().parse(rateLimit.until);
        this.setRateLimit(scope === 'global' ? null : recipient, iso(until));
      }
      const floor = this.get<{ deadline: number | null }>(
        "SELECT max(deadline) AS deadline FROM rate_limits WHERE scope IN ('global',?)", 'recipient:' + recipient)?.deadline ?? 0;
      for (const row of rows) this.settle(row!, valid, now, floor);
      for (const version of new Set(rows.map((row) => row!.version))) this.refreshDeliveryCohort(version);
      return true;
    });
  }

  public getDeliveryOutcome(ownerId: string, itemId: string): {
    state: string; attempts: number; priorUnknownAcceptance: boolean; outcome: DeliveryOutcome | { reason: string; acceptance?: string } | null;
  } | undefined {
    const row = this.get<{ state: string; attempts: number; outcome: string | null; unknown_acceptance: number }>(`
      SELECT d.state,d.attempts,d.outcome,d.unknown_acceptance FROM delivery d WHERE d.id=?
      AND EXISTS (SELECT 1 FROM delivery_matches m WHERE m.item=d.id AND m.owner=?)`, itemId, id.parse(ownerId));
    return row && { state: row.state, attempts: row.attempts, priorUnknownAcceptance: Boolean(row.unknown_acceptance),
      outcome: row.outcome ? decode(row.outcome) : null };
  }

  /** Private provisional observations. Callers supply only the owner's currently consented scopes. */
  public listTezFamilyQuotes(scopes: readonly { scope: string; query: string }[]) {
    if (!scopes.length) return [];
    const now = this.clock();
    const rows = this.all<{ scope: string; candidate: string; observed: number; status: string | null }>(`
      WITH scoped AS (
        SELECT json_extract(i.message,'$.structuredFacts."request.familyScope"') AS scope,
          json_extract(i.message,'$.structuredFacts."hotel.reportedAvailability"') AS status,
          json_extract(r.result,'$.candidates[0]') AS candidate, i.key,
          (SELECT max(o.observed) FROM raw_observations o WHERE o.revision=i.key) AS observed
        FROM parse_results r JOIN inbox i ON i.key=r.revision
        WHERE ${indicativeTez}
          AND json_extract(r.result,'$.candidates[0].terms.tripType')='package'
          AND json_extract(r.result,'$.candidates[0].terms.quote.period')='stay'
          AND json_extract(r.result,'$.candidates[0].terms.checkInDate') >= ?
          AND EXISTS (SELECT 1 FROM json_each(?) requested
            WHERE json_extract(requested.value,'$.scope')=json_extract(i.message,'$.structuredFacts."request.familyScope"')
              AND json_extract(requested.value,'$.query')=json_extract(i.message,'$.structuredFacts."request.queryScope"'))
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY scope ORDER BY observed DESC,
          CASE WHEN status IN ('unavailable','on-request') THEN 0 ELSE 1 END, key) AS latest
        FROM scoped WHERE observed > ? AND observed <= ?
      )
      SELECT scope,candidate,observed,status FROM ranked WHERE latest=1
        AND coalesce(status,'unknown') NOT IN ('unavailable','on-request') ORDER BY observed DESC,key LIMIT 8`,
    iso(now).slice(0, 10), JSON.stringify(scopes), now - 86_400_000, now);
    return rows.flatMap(({ scope, candidate, observed, status }) => {
      const { terms: { checkInDate, quote } } = decode<AttributedCandidate['candidate']>(candidate);
      return checkInDate && quote?.original.kind === 'exact'
        ? [{ scope, checkIn: checkInDate, price: quote.original.amount, observedAt: iso(observed), status }] : [];
    });
  }

  public listTezIndicativeQuotes(scope: string, queries: readonly string[]) {
    if (!queries.length) return [];
    const now = this.clock();
    const rows = this.all<{ candidate: string; observed: number; facts: string; query: string }>(`
      WITH scoped AS (
        SELECT json_extract(r.result,'$.candidates[0]') AS candidate,
          json_extract(i.message,'$.structuredFacts') AS facts,
          json_extract(i.message,'$.structuredFacts."request.queryScope"') AS query,
          (SELECT max(o.observed) FROM raw_observations o WHERE o.revision=i.key) AS observed, i.key
        FROM parse_results r JOIN inbox i ON i.key=r.revision
        WHERE ${indicativeTez}
          AND json_extract(i.message,'$.structuredFacts."request.indicativeScope"')=?
          AND json_extract(i.message,'$.structuredFacts."request.queryScope"') IN (SELECT value FROM json_each(?))
          AND json_extract(r.result,'$.candidates[0].terms.checkInDate') >= ?
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY query ORDER BY observed DESC,key) AS latest
        FROM scoped WHERE observed > ? AND observed <= ?
      )
      SELECT candidate, observed, facts, query FROM ranked WHERE latest=1`,
    scope, JSON.stringify(queries), iso(now).slice(0, 10), now - 86_400_000, now);
    return rows.flatMap(({ candidate, observed, facts, query }) => {
      const quote = tezQuote(decode<AttributedCandidate['candidate']>(candidate), decode(facts), iso(observed));
      return quote ? [{ query, quote }] : [];
    });
  }

  private projectionCount(predicate: string): number {
    return this.get<{ count: number }>(`SELECT count(*) AS count FROM projection_results WHERE ${predicate}`)!.count;
  }

  public health(): {
    jobs: { kind: string; state: string; count: number; oldestAgeMs: number; maxAttempts: number; errors: number }[];
    delivery: { state: string; count: number; oldestAgeMs: number; maxAttempts: number; errors: number }[];
    actionableWaiting: { count: number; oldestAgeMs: number | null };
    actionablePending: { count: number; oldestAgeMs: number | null };
    revisionConflicts: number;
    partialParses: number;
    emptyParses: number;
    emptyProjections: number;
    incompleteProjections: number;
    terminalProjections: number;
    reconciliationProjections: number;
    exhaustedParses: number;
    parseReasons: { state: string; reason: string; count: number }[];
    unknownAcceptance: number;
    errorCategories: Record<string, number>;
  } {
    return this.db.transaction(() => {
      const now = this.clock();
      type Counts = { state: string; count: number; oldestAgeMs: number; maxAttempts: number; errors: number };
      const aggregates = `count(*) AS count,max(0,?-min(created)) AS oldestAgeMs,max(attempts) AS maxAttempts`;
      const taskErrors = this.all<{ category: string; count: number }>(`SELECT CASE
          WHEN reason IN ('budget','quota','timeout','provider','parser-degraded','lease-expired','invalid-output','terminal-failure','legacy-parser-origin-ambiguous','legacy-reserved-text-parser','reserved-historical-parser-namespace')
          THEN reason ELSE 'other' END AS category,count(*) AS count FROM jobs WHERE reason IS NOT NULL GROUP BY category`);
      const deliveryErrors = this.all<{ category: string; count: number }>(`SELECT CASE
          WHEN json_extract(outcome,'$.reason') IN ('rate-limit','network','server','timeout','lease-expired',
            'blocked','invalid-request','unauthorized','syndication-receipt','legacy-lease-deadline-lost')
          THEN json_extract(outcome,'$.reason') ELSE 'other' END AS category,count(*) AS count
          FROM delivery WHERE json_extract(outcome,'$.reason') IS NOT NULL GROUP BY category`);
      return {
        emptyProjections: this.projectionCount("status='success' AND offered=0"),
        incompleteProjections: this.projectionCount(`status='partial' AND NOT EXISTS (
          SELECT 1 FROM parse_results r JOIN inbox i ON i.key=r.revision
          WHERE r.revision=projection_results.revision AND r.parser=projection_results.parser
          AND projection_results.offered=0 AND ${indicativeTez})`),
        terminalProjections: this.projectionCount("status='terminal'"),
        reconciliationProjections: this.projectionCount("status='reconcile'"),
        exhaustedParses: this.get<{ count: number }>(`SELECT count(*) AS count FROM jobs
          WHERE kind='parse' AND state='degraded' AND charged>=?
            AND reason NOT IN ('invalid-output','terminal-failure')`, this.maxAttempts)!.count,
        parseReasons: this.all<{ state: string; reason: string; count: number }>(`SELECT state,reason,count(*) AS count FROM jobs WHERE kind='parse'
          AND state IN ('pending','degraded') AND reason IN
            ('quota','timeout','provider','parser-degraded','invalid-output','terminal-failure','worker-error','lease-expired')
          GROUP BY state,reason`),
        errorCategories: Object.fromEntries([
          ...taskErrors.map(({ category, count }) => ['job.' + category, count]),
          ...deliveryErrors.map(({ category, count }) => ['delivery.' + category, count]),
        ]),
        unknownAcceptance: this.get<{ count: number }>('SELECT count(*) AS count FROM delivery WHERE unknown_acceptance=1')!.count,
        jobs: this.all<Counts & { kind: string }>(`
          WITH classified AS (
            SELECT kind,attempts,reason,
              CASE WHEN ${budgetFxJob} AND state IN ('pending','leased','degraded') THEN CASE
                WHEN NOT ${currentBudgetFxJob} THEN 'obsolete'
                WHEN state<>'degraded' AND budget_fx_ready(payload,?)=0 THEN 'fx-wait'
                ELSE state END ELSE state END AS state,
              CASE WHEN ${budgetFxJob} THEN max(created,run_after) ELSE created END AS created
            FROM jobs
          )
          SELECT kind,state,${aggregates},count(reason) AS errors
          FROM classified GROUP BY kind,state ORDER BY kind,state`, now, now),
        delivery: this.all<Counts>(`SELECT state,${aggregates},
          sum(CASE WHEN json_extract(outcome,'$.reason') IS NOT NULL THEN 1 ELSE 0 END) AS errors
          FROM delivery GROUP BY state ORDER BY state`, now),
        actionableWaiting: this.get<{ count: number; oldestAgeMs: number | null }>(`
          SELECT count(*) AS count,max(0,?-min(d.created)) AS oldestAgeMs FROM delivery d
          WHERE d.state='waiting' AND EXISTS (
            SELECT 1 ${this.validDeliveryLinks('dm.item=d.id AND dm.owner=d.owner', '', false)}
          )`, now, now)!,
        // Scheduled, rate-limited and quiet-hour deliveries remain actionable backlog.
        actionablePending: this.get<{ count: number; oldestAgeMs: number | null }>(`
          SELECT count(*) AS count,max(0,?-min(d.created)) AS oldestAgeMs FROM delivery d
          WHERE ${pendingDelivery} AND EXISTS (
            SELECT 1 ${this.validDeliveryLinks('dm.item=d.id', '', false)}
          )`, now, this.maxAttempts, now)!,
        revisionConflicts: this.get<{ count: number }>('SELECT count(*) AS count FROM post_heads WHERE conflict IS NOT NULL')!.count,
        partialParses: this.get<{ count: number }>(`SELECT count(*) AS count FROM parse_results r JOIN inbox i ON i.key=r.revision
          WHERE json_extract(r.result,'$.status')='partial' AND NOT coalesce((${indicativeTez}),0)`)!.count,
        emptyParses: this.get<{ count: number }>(`SELECT count(*) AS count FROM parse_results
          WHERE json_extract(result,'$.status')='success' AND json_array_length(result,'$.candidates')=0`)!.count,
      };
    })();
  }
}
