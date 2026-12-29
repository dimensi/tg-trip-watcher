import Database from 'better-sqlite3';
import { key, stableJson } from './identity';
import { SearchProfileSchema, type AttributedCandidate, type ParseResult, type PriceObservation } from '../domain';
import { deferQuiet } from '../services/travelSchedule';
import { priceCaptureKey } from './observationCapture';
import { installTezAlerts } from './tezAlerts';

function createTours(db: Database.Database, table: 'tours' | 'tours_new'): void {
  db.exec(`CREATE TABLE ${table} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_channel TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    offer_index INTEGER NOT NULL DEFAULT 0,
    raw_text TEXT NOT NULL,
    parsed_json TEXT NOT NULL,
    matched_filters INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(source_channel, message_id, offer_index)
  )`);
}

function uniqueKeys(db: Database.Database, table: string): string[] {
  const indexes = db.prepare('SELECT name,partial FROM pragma_index_list(?) WHERE "unique"=1')
    .all(table) as { name: string; partial: number }[];
  return indexes.map(({ name, partial }) => {
    const columns = db.prepare('SELECT name,coll,"desc" AS reversed FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno')
      .all(name) as { name: string | null; coll: string; reversed: number }[];
    if (partial || columns.some((column) => !column.name || column.coll !== 'BINARY' || column.reversed)) {
      throw new Error('Invalid legacy unique index');
    }
    return columns.map((column) => column.name).join(',');
  });
}

function checkLegacyTable(db: Database.Database, table: string, spec: Record<string, string>, unique: string): void {
  const rows = db.prepare('SELECT name,type,"notnull" AS required,pk,hidden,dflt_value AS default_value FROM pragma_table_xinfo(?)')
    .all(table) as { name: string; type: string; required: number; pk: number; hidden: number; default_value: string | null }[];
  const shape = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table) as { sql: string } | undefined;
  const keys = uniqueKeys(db, table);
  const ddl = shape?.sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, ' ');
  if (!ddl || !/\(\s*(?:id|"id")\s+integer\s+primary\s+key\s+autoincrement\s*,/i.test(ddl)
    || /\b(?:check|without|strict|generated)\b/i.test(ddl) || rows.length !== Object.keys(spec).length
    || rows.some(({ name, type, required, pk, hidden, default_value }) => type.toUpperCase() !== spec[name] || hidden
      || (name === 'id' ? pk !== 1 : pk !== 0 || required !== 1)
      || ((name === 'created_at' || name === 'sent_at') && !/^datetime\s*\(\s*'now'\s*\)$/i.test(default_value ?? ''))
      || (name === 'offer_index' && default_value !== '0'))
    || keys.length !== 1 || keys[0] !== unique) throw new Error('Incompatible legacy storage schema');
}

function checkReceipts(db: Database.Database): void {
  checkLegacyTable(db, 'sent_notifications', { id: 'INTEGER', tour_id: 'INTEGER', sent_at: 'TEXT' }, 'tour_id');
  const parents = db.pragma('foreign_key_list(sent_notifications)') as {
    table: string; from: string; to: string; on_update: string; on_delete: string;
  }[];
  if (parents.length !== 1 || !parents.some((parent) => parent.table === 'tours' && parent.from === 'tour_id'
    && parent.to === 'id' && parent.on_update === 'NO ACTION' && parent.on_delete === 'NO ACTION')) {
    throw new Error('Invalid historical notification foreign key');
  }
}

function migrateLegacy(db: Database.Database): void {
  const exists = (name: string) => Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
  if (exists('sent_notifications')) checkReceipts(db);
  const hasTours = exists('tours');
  const hasStaging = exists('tours_new');
  const columns = 'id, source_channel, message_id, offer_index, raw_text, parsed_json, matched_filters, created_at';
  const tableShape = (table: 'tours' | 'tours_new'): boolean => {
    const hasIndex = Boolean(db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='offer_index'").get(table));
    checkLegacyTable(db, table, {
      id: 'INTEGER', source_channel: 'TEXT', message_id: 'INTEGER', raw_text: 'TEXT',
      parsed_json: 'TEXT', matched_filters: 'INTEGER', created_at: 'TEXT',
      ...(hasIndex ? { offer_index: 'INTEGER' } : {}),
    }, hasIndex ? 'source_channel,message_id,offer_index' : 'source_channel,message_id');
    if (db.prepare('SELECT 1 FROM pragma_foreign_key_list(?)').get(table)) throw new Error('Unexpected legacy tour foreign key');
    return hasIndex;
  };
  const hasIndex = hasTours && tableShape('tours');
  if (hasStaging && !tableShape('tours_new')) throw new Error('Invalid legacy staging table shape');
  const original = hasIndex ? columns : columns.replace('offer_index', '0 AS offer_index');
  const hasRows = (table: 'tours' | 'tours_new') => Boolean(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
  const seq = exists('sqlite_sequence') ? (db.prepare(
    "SELECT max(seq) AS seq FROM sqlite_sequence WHERE name IN ('tours','tours_new')"
  ).safeIntegers().get() as { seq: bigint | null }).seq : null;

  if (hasStaging && hasTours) {
    if (hasRows('tours_new') && (hasRows('tours') || !hasIndex)) {
      const differs = db.prepare(`
        SELECT EXISTS (SELECT ${original} FROM tours EXCEPT SELECT ${columns} FROM tours_new)
          OR EXISTS (SELECT ${columns} FROM tours_new EXCEPT SELECT ${original} FROM tours) AS differs
      `).get() as { differs: number };
      if (differs.differs) throw new Error('Conflicting legacy tour migration tables');
    }
    if (!hasRows('tours_new')) db.exec('DROP TABLE tours_new');
    else db.exec('DROP TABLE tours');
  }
  if (exists('tours_new')) db.exec('ALTER TABLE tours_new RENAME TO tours');
  else if (!hasTours) createTours(db, 'tours');
  else if (!hasIndex) {
    createTours(db, 'tours_new');
    db.exec(`INSERT INTO tours_new (${columns}) SELECT ${original} FROM tours;
      DROP TABLE tours;
      ALTER TABLE tours_new RENAME TO tours`);
  }

  // A sequence already discarded by a historical DROP cannot be reconstructed.
  if (seq !== null) {
    db.prepare("INSERT INTO sqlite_sequence(name, seq) SELECT 'tours', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'tours')").run(seq);
    db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'tours'").run(seq);
  }
  if (db.prepare('SELECT 1 FROM tours WHERE NOT json_valid(parsed_json) LIMIT 1').get()) {
    throw new Error('Invalid historical tour JSON');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS sent_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tour_id INTEGER NOT NULL UNIQUE REFERENCES tours(id),
    sent_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  checkReceipts(db);
}

function createStorage(db: Database.Database): void {
  db.exec(`
    CREATE TABLE inbox (
      key TEXT PRIMARY KEY, post TEXT NOT NULL, message TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX inbox_post ON inbox(post);
    CREATE TABLE raw_observations (
      revision TEXT NOT NULL REFERENCES inbox(key), observed INTEGER NOT NULL, message TEXT NOT NULL,
      PRIMARY KEY(revision, observed, message)
    );
    CREATE TABLE post_heads (post TEXT PRIMARY KEY, revision TEXT REFERENCES inbox(key), conflict TEXT);
    CREATE TABLE history (
      stream TEXT PRIMARY KEY, cursor TEXT, complete INTEGER NOT NULL,
      token TEXT, expires INTEGER
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', run_after INTEGER NOT NULL, created INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, charged INTEGER NOT NULL DEFAULT 0, token TEXT, expires INTEGER, reason TEXT
    );
    CREATE INDEX jobs_ready ON jobs(kind, state, run_after, id);
    CREATE TABLE parse_results (
      revision TEXT NOT NULL REFERENCES inbox(key), parser TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(revision, parser)
    );
    CREATE TABLE logical_offers (id TEXT PRIMARY KEY);
    CREATE TABLE aliases (key TEXT PRIMARY KEY, logical TEXT NOT NULL REFERENCES logical_offers(id));
    CREATE TABLE versions (
      id TEXT PRIMARY KEY, logical TEXT NOT NULL REFERENCES logical_offers(id), material TEXT NOT NULL,
      offer TEXT NOT NULL, created INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, UNIQUE(logical,material)
    );
    CREATE TABLE projections (
      revision TEXT PRIMARY KEY REFERENCES inbox(key), parser TEXT NOT NULL
    );
    CREATE TABLE appearances (
      post TEXT NOT NULL, revision TEXT NOT NULL REFERENCES inbox(key),
      version TEXT NOT NULL REFERENCES versions(id), offer TEXT NOT NULL, cohort TEXT,
      active INTEGER NOT NULL, PRIMARY KEY(revision,version,offer)
    );
    CREATE INDEX appearances_current ON appearances(version,active);
    CREATE INDEX versions_logical ON versions(logical,created,id);
    CREATE INDEX appearances_post ON appearances(post,active);
    CREATE TABLE appearance_sources (
      revision TEXT NOT NULL, version TEXT NOT NULL, offer TEXT NOT NULL, post TEXT NOT NULL,
      source_revision TEXT NOT NULL REFERENCES inbox(key),
      PRIMARY KEY(revision,version,offer,source_revision),
      FOREIGN KEY(revision,version,offer) REFERENCES appearances(revision,version,offer)
    );
    CREATE INDEX appearance_sources_post ON appearance_sources(post,source_revision);
    CREATE TABLE observations (
      id TEXT PRIMARY KEY, version TEXT NOT NULL REFERENCES versions(id), observed INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX observations_version ON observations(version,observed,id);
    CREATE TABLE profiles (
      owner TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT,
      PRIMARY KEY(owner,id)
    );
    CREATE TABLE seeds (owner TEXT PRIMARY KEY);
    CREATE TABLE profile_generations (owner TEXT PRIMARY KEY, generation INTEGER NOT NULL);
    CREATE TABLE bindings (owner TEXT PRIMARY KEY, recipient TEXT NOT NULL);
    CREATE TABLE matches (
      owner TEXT NOT NULL, profile TEXT NOT NULL, revision INTEGER NOT NULL,
      version TEXT NOT NULL REFERENCES versions(id), generation INTEGER NOT NULL, match_id TEXT NOT NULL,
      match TEXT NOT NULL, score TEXT, rank REAL,
      PRIMARY KEY(owner,profile,revision,version,generation)
    );
    CREATE INDEX matches_owner ON matches(owner,version);
    CREATE TABLE preferences (
      owner TEXT NOT NULL, logical TEXT NOT NULL REFERENCES logical_offers(id),
      favorite INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(owner,logical)
    );
    CREATE TABLE delivery (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, recipient TEXT, version TEXT NOT NULL REFERENCES versions(id),
      cohort TEXT, state TEXT NOT NULL, run_after INTEGER NOT NULL, created INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, token TEXT, expires INTEGER, outcome TEXT,
      unknown_acceptance INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX delivery_waiting ON delivery(owner,version) WHERE recipient IS NULL;
    CREATE UNIQUE INDEX delivery_recipient_version ON delivery(recipient,version) WHERE recipient IS NOT NULL;
    CREATE INDEX delivery_ready ON delivery(state,run_after,id);
    CREATE INDEX delivery_cohort ON delivery(recipient,cohort,state);
    CREATE TABLE delivery_matches (
      item TEXT NOT NULL REFERENCES delivery(id), owner TEXT NOT NULL, profile TEXT NOT NULL,
      revision INTEGER NOT NULL, version TEXT NOT NULL, generation INTEGER NOT NULL, links TEXT NOT NULL, ready INTEGER NOT NULL,
      priority TEXT NOT NULL, digest_window INTEGER,
      PRIMARY KEY(item,owner,profile,revision,version,generation),
      FOREIGN KEY(owner,profile,revision,version,generation) REFERENCES matches(owner,profile,revision,version,generation)
    );
    CREATE TABLE rate_limits (scope TEXT PRIMARY KEY, deadline INTEGER NOT NULL);
  `);
}

function upgradeStorage(db: Database.Database): void {
  db.exec(`
    ALTER TABLE delivery ADD COLUMN batch TEXT;
    ALTER TABLE observations ADD COLUMN capture_key TEXT;
    CREATE UNIQUE INDEX observations_capture ON observations(capture_key);
    ALTER TABLE parse_results ADD COLUMN commit_order INTEGER NOT NULL DEFAULT 0;
    UPDATE parse_results SET commit_order=rowid;
    CREATE UNIQUE INDEX parse_results_commit_order ON parse_results(commit_order);
    ALTER TABLE projections ADD COLUMN result_order INTEGER NOT NULL DEFAULT 0;
    UPDATE projections SET result_order=coalesce((SELECT commit_order FROM parse_results r
      WHERE r.revision=projections.revision AND r.parser=projections.parser),0);
    CREATE TABLE projection_results (
      revision TEXT NOT NULL, parser TEXT NOT NULL, status TEXT NOT NULL,
      reason TEXT, offered INTEGER NOT NULL, invalid_candidates INTEGER NOT NULL,
      PRIMARY KEY(revision,parser), FOREIGN KEY(revision,parser) REFERENCES parse_results(revision,parser)
    );
    CREATE INDEX delivery_batch ON delivery(batch) WHERE batch IS NOT NULL;
    UPDATE delivery SET run_after=0 WHERE attempts=0 AND state IN ('pending','waiting','suppressed')
      AND run_after<=(SELECT ready FROM delivery_matches WHERE item=delivery.id ORDER BY rowid LIMIT 1);
  `);
}

function addRecoverySchema(db: Database.Database): void {
  db.exec(`
    ALTER TABLE delivery ADD COLUMN binding_provenance TEXT NOT NULL DEFAULT 'established';
    CREATE INDEX delivery_expired ON delivery(expires,id) WHERE state='leased';
    CREATE INDEX delivery_recipient_expired ON delivery(recipient,expires,id) WHERE state='leased';
    CREATE INDEX delivery_version_unsent ON delivery(version,recipient) WHERE state IN ('pending','waiting','suppressed');
    CREATE INDEX delivery_exhaustion ON delivery(attempts,id) WHERE state IN ('pending','suppressed');
    CREATE INDEX delivery_recipient_exhaustion ON delivery(recipient,attempts,id) WHERE state IN ('pending','suppressed');
    CREATE TRIGGER delivery_requires_binding BEFORE INSERT ON delivery
    WHEN NEW.recipient IS NOT NULL
      AND NEW.recipient IS NOT (SELECT recipient FROM bindings WHERE owner=NEW.owner)
    BEGIN SELECT raise(ABORT,'Delivery insert requires owner binding'); END;
    CREATE TRIGGER delivery_quarantines_legacy_retry AFTER UPDATE OF state ON delivery
    WHEN NEW.state='pending' AND NEW.binding_provenance<>'established'
    BEGIN UPDATE delivery SET state='quarantined' WHERE id=NEW.id; END;
    CREATE TRIGGER jobs_require_text_namespace BEFORE INSERT ON jobs
    WHEN NEW.kind='parse' AND substr(json_extract(NEW.payload,'$.parserVersion'),1,11)='structured:'
    BEGIN SELECT raise(ABORT,'Reserved structured parser namespace'); END;
    CREATE TRIGGER delivery_requires_batch BEFORE UPDATE OF state ON delivery
    WHEN NEW.state='leased' AND OLD.state<>'leased' AND NEW.batch IS NULL
    BEGIN SELECT raise(ABORT,'Delivery claim requires current storage'); END;
  `);
}

function repairPriorStorage(db: Database.Database): void {
  // The old schema did not retain binding history. A matching persisted binding is the only
  // available authorization. Never rewrite the original recipient or an actual receipt.
  db.exec(`
    UPDATE delivery AS d SET binding_provenance=CASE WHEN attempts=0 AND state<>'leased'
      AND NOT EXISTS (SELECT 1 FROM bindings b WHERE b.owner=d.owner)
      AND EXISTS (SELECT 1 FROM delivery_matches m WHERE m.item=d.id AND m.owner=d.owner)
      AND NOT EXISTS (SELECT 1 FROM delivery_matches m WHERE m.item=d.id AND m.owner<>d.owner)
      THEN 'unbound' ELSE 'uncertain' END
    WHERE recipient IS NOT NULL AND state IN ('pending','suppressed','leased')
      AND (d.recipient IS NOT (SELECT b.recipient FROM bindings b WHERE b.owner=d.owner)
        OR EXISTS (SELECT 1 FROM delivery_matches m WHERE m.item=d.id
          AND d.recipient IS NOT (SELECT b.recipient FROM bindings b WHERE b.owner=m.owner)));
    UPDATE delivery SET state='quarantined'
      WHERE state IN ('pending','suppressed') AND binding_provenance<>'established';
  `);
  const unbound = db.prepare(`SELECT id,owner,version,cohort,run_after,created FROM delivery
    WHERE state='quarantined' AND binding_provenance='unbound'`).all() as {
    id: string; owner: string; version: string; cohort: string | null; run_after: number; created: number;
  }[];
  const waiting = db.prepare(`INSERT INTO delivery(id,owner,version,cohort,state,run_after,created)
    VALUES (?,?,?,?,'waiting',?,?) ON CONFLICT(owner,version) WHERE recipient IS NULL
    DO UPDATE SET run_after=max(delivery.run_after,excluded.run_after)`);
  const transfer = db.prepare(`INSERT OR IGNORE INTO delivery_matches
    SELECT ?,owner,profile,revision,version,generation,links,ready,priority,digest_window
      FROM delivery_matches WHERE item=?`);
  for (const row of unbound) {
    const id = key('delivery', ['waiting', row.owner], row.version);
    waiting.run(id, row.owner, row.version, row.cohort, row.run_after, row.created);
    transfer.run(id, row.id);
  }
  db.exec(`
    WITH current_cohorts AS MATERIALIZED (
      SELECT version,CASE WHEN count(*)=count(cohort) AND count(DISTINCT cohort)=1 THEN min(cohort) END AS cohort
        FROM appearances WHERE active=1 GROUP BY version
    )
    UPDATE delivery AS d SET cohort=(SELECT c.cohort FROM current_cohorts c WHERE c.version=d.version),
      state=CASE WHEN state='suppressed' THEN 'pending' ELSE state END,
      outcome=CASE WHEN state='suppressed' AND json_extract(outcome,'$.reason')='syndication-receipt'
        THEN NULL ELSE outcome END
    WHERE state IN ('pending','waiting','suppressed')
      AND cohort IS NOT (SELECT c.cohort FROM current_cohorts c WHERE c.version=d.version);
    UPDATE delivery AS d SET state='suppressed'
    WHERE state='pending' AND EXISTS (
      SELECT 1 FROM delivery o WHERE o.recipient=d.recipient AND o.cohort=d.cohort AND o.state='receipt'
    );
    UPDATE jobs SET state='degraded',reason='reserved-parser-namespace',token=NULL,expires=NULL
    WHERE kind='parse' AND state IN ('pending','leased','parked')
      AND substr(json_extract(payload,'$.parserVersion'),1,11)='structured:';
    UPDATE jobs AS p SET state='degraded',reason='reserved-parser-namespace',token=NULL,expires=NULL
    WHERE p.kind='publish' AND p.state IN ('pending','leased') AND substr(json_extract(p.payload,'$.parserVersion'),1,11)='structured:'
      AND EXISTS (SELECT 1 FROM jobs t WHERE t.kind='parse' AND t.state='done' AND t.attempts>0
        AND t.payload=p.payload);
  `);
}

function addAuditSchema(db: Database.Database): void {
  db.exec(`
    ALTER TABLE delivery ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE delivery ADD COLUMN binding_recovered INTEGER NOT NULL DEFAULT 0;
    DROP INDEX delivery_recipient_version;
    CREATE UNIQUE INDEX delivery_recipient_version ON delivery(recipient,version) WHERE recipient IS NOT NULL AND retired=0;
    CREATE INDEX delivery_unbound_audit ON delivery(owner,recipient,version) WHERE retired=1
      AND binding_recovered=0 AND binding_provenance='unbound' AND state='quarantined';
    CREATE TABLE legacy_parse_identities (
      revision TEXT NOT NULL, original_parser TEXT NOT NULL, storage_parser TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY(revision,original_parser), UNIQUE(revision,storage_parser),
      FOREIGN KEY(revision,storage_parser) REFERENCES parse_results(revision,parser)
    );
    CREATE TRIGGER delivery_preserve_retired_state BEFORE UPDATE OF state ON delivery
    WHEN OLD.retired=1 AND NEW.state<>'quarantined'
    BEGIN SELECT raise(IGNORE); END;
    CREATE TRIGGER delivery_preserve_retired_matches BEFORE INSERT ON delivery_matches
    WHEN EXISTS (SELECT 1 FROM delivery d WHERE d.id=NEW.item AND d.retired=1)
    BEGIN SELECT raise(IGNORE); END;
    CREATE TRIGGER delivery_preserve_unbound_match BEFORE DELETE ON delivery_matches
    WHEN EXISTS (SELECT 1 FROM delivery d WHERE d.id=OLD.item AND d.state='waiting')
      AND NOT EXISTS (
        SELECT 1 FROM delivery src JOIN bindings b ON b.owner=OLD.owner
        JOIN delivery dst ON dst.version=src.version AND dst.recipient=b.recipient AND dst.retired=0
          AND dst.state<>'quarantined'
        JOIN delivery_matches m ON m.item=dst.id AND m.owner=OLD.owner AND m.profile=OLD.profile
          AND m.revision=OLD.revision AND m.version=OLD.version AND m.generation=OLD.generation
        WHERE src.id=OLD.item
      )
    BEGIN SELECT raise(IGNORE); END;
    CREATE TRIGGER delivery_preserve_waiting_row BEFORE DELETE ON delivery
    WHEN OLD.state='waiting' AND EXISTS (SELECT 1 FROM delivery_matches m WHERE m.item=OLD.id)
    BEGIN SELECT raise(IGNORE); END;
    CREATE TRIGGER jobs_protect_legacy_identity BEFORE INSERT ON jobs
    WHEN NEW.kind IN ('parse','publish') AND substr(json_extract(NEW.payload,'$.parserVersion'),1,15)='legacy-storage:'
    BEGIN SELECT raise(ABORT,'Reserved historical parser namespace'); END;
    CREATE TRIGGER parse_results_require_current_structured_writer BEFORE INSERT ON parse_results
    WHEN NEW.commit_order=0 AND substr(NEW.parser,1,11)='structured:'
    BEGIN SELECT raise(ABORT,'Structured result requires current storage'); END;
  `);
}

function preserveLegacyParseIdentities(db: Database.Database): void {
  interface HistoricalParse { revision: string; parser: string; result: string; ambiguous: number }
  // The v4 repair also paused direct structured jobs when an unclaimed text job
  // had been displaced. Zero text leases prove that a text result could not have committed.
  db.exec(`UPDATE jobs AS p SET state='pending',reason=NULL
    WHERE p.kind='publish' AND p.state='degraded' AND p.reason='reserved-parser-namespace'
      AND EXISTS (SELECT 1 FROM jobs t WHERE t.kind='parse' AND t.state='done'
        AND t.attempts=0 AND t.payload=p.payload)`);
  const entries = db.prepare(`
    SELECT r.revision,r.parser,r.result,EXISTS (
      SELECT 1 FROM raw_observations raw WHERE raw.revision=r.revision
        AND json_type(raw.message,'$.structuredFacts')='object'
        AND EXISTS (SELECT 1 FROM json_each(raw.message,'$.structuredFacts'))
    ) AS ambiguous FROM parse_results r
    WHERE substr(r.parser,1,11)='structured:' AND EXISTS (
      SELECT 1 FROM jobs t WHERE t.kind='parse' AND t.state='done' AND t.attempts>0
        AND json_extract(t.payload,'$.revisionKey')=r.revision AND json_extract(t.payload,'$.parserVersion')=r.parser
    )
    ORDER BY r.revision,r.parser
  `).all() as HistoricalParse[];
  const used = db.prepare('SELECT 1 FROM parse_results WHERE revision=? AND parser=?');
  const moveJob = db.prepare(`UPDATE jobs SET id=?,payload=?,token=NULL,expires=NULL,
    state=CASE WHEN state='done' THEN 'done' ELSE 'degraded' END,reason=?
    WHERE kind='publish' AND json_extract(payload,'$.revisionKey')=? AND json_extract(payload,'$.parserVersion')=?`);
  for (const entry of entries) {
    const { revision, parser, result, ambiguous } = entry;
    const reason = ambiguous ? 'legacy-parser-origin-ambiguous' : 'legacy-reserved-text-parser';
    let nonce = 0;
    let alias: string;
    do { alias = 'legacy-storage:' + key(revision, parser, nonce++); }
    while (used.get(revision, alias) || db.prepare('SELECT 1 FROM jobs WHERE id=?').get(key('publish', { revisionKey: revision, parserVersion: alias })));
    const payload = { revisionKey: revision, parserVersion: alias };
    db.prepare('UPDATE parse_results SET parser=?,result=? WHERE revision=? AND parser=?')
      .run(alias, stableJson({ ...(JSON.parse(result) as ParseResult), parserVersion: alias }), revision, parser);
    db.prepare('UPDATE projection_results SET parser=? WHERE revision=? AND parser=?').run(alias, revision, parser);
    db.prepare('UPDATE projections SET parser=? WHERE revision=? AND parser=?').run(alias, revision, parser);
    moveJob.run(key('publish', payload), stableJson(payload), reason, revision, parser);
    db.prepare('INSERT INTO legacy_parse_identities VALUES (?,?,?,?)').run(revision, parser, alias, reason);
  }
}

function repairQuarantine(db: Database.Database, version: number): void {
  if (version >= 3) db.exec(`
    UPDATE delivery SET state='quarantined',binding_provenance='uncertain',unknown_acceptance=1,
      token=NULL,expires=NULL,batch=NULL,
      outcome=json_object('status','terminal','reason','legacy-lease-deadline-lost','acceptance','unknown')
    WHERE state IN ('leased','quarantined') AND batch IS NULL AND expires=0;
  `);
  db.exec(`
    UPDATE delivery SET retired=1
    WHERE state='quarantined' AND attempts=0 AND unknown_acceptance=0 AND recipient IS NOT NULL
      AND token IS NULL AND expires IS NULL AND batch IS NULL
      AND (outcome IS NULL OR json_extract(outcome,'$.reason')='syndication-receipt');
  `);
}

function addHistoricalJobFence(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER jobs_fence_historical_claim BEFORE UPDATE OF state ON jobs
    WHEN NEW.state='leased' AND NEW.kind IN ('parse','publish')
      AND substr(json_extract(NEW.payload,'$.parserVersion'),1,15)='legacy-storage:'
    BEGIN SELECT raise(ABORT,'Historical parser work is quarantined'); END;
  `);
}

function quarantineHistoricalJobs(db: Database.Database): void {
  db.exec(`
    UPDATE jobs SET state='degraded',reason='reserved-historical-parser-namespace',token=NULL,expires=NULL
    WHERE kind IN ('parse','publish') AND state IN ('pending','leased','parked')
      AND substr(json_extract(payload,'$.parserVersion'),1,15)='legacy-storage:';
  `);
}

/** Install a version's table layout in an empty connection for schema comparison and offline fixtures. */
export function installStorageTables(db: Database.Database, version: number): void {
  createStorage(db);
  if (version >= 3) upgradeStorage(db);
  if (version >= 4) addRecoverySchema(db);
  if (version >= 5) addAuditSchema(db);
  if (version >= 6) addHistoricalJobFence(db);
}

interface SchemaEntry { type: string; name: string; tbl_name: string; sql: string | null }

const runtimeTables = ['runtime_text_parser', 'delivery_quiet', 'observation_associations', 'observation_duplicates'];

function installRuntimeTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE runtime_text_parser (singleton INTEGER PRIMARY KEY CHECK(singleton=1), parser TEXT NOT NULL);
    CREATE TABLE delivery_quiet (item TEXT PRIMARY KEY REFERENCES delivery(id) ON DELETE CASCADE, until INTEGER NOT NULL);
  `);
}

/** The single-column legacy layout only recorded an inferred quiet end, not its provenance. */
function splitLegacyDeliveryDeadlines(db: Database.Database): void {
  db.exec(`UPDATE delivery SET run_after=max(run_after,coalesce(
    cast(round(unixepoch(json_extract(outcome,'$.availableAt'),'subsec') * 1000) AS INTEGER),run_after))
    WHERE state IN ('pending','waiting','suppressed') AND json_extract(outcome,'$.status')='retry'
      AND token IS NULL AND expires IS NULL AND batch IS NULL`);
  const items = db.prepare(`SELECT id,run_after,
    CASE WHEN attempts=0 THEN 0 ELSE cast(round(unixepoch(json_extract(outcome,'$.availableAt'),'subsec') * 1000) AS INTEGER) END AS floor
    FROM delivery WHERE state='pending' AND binding_provenance='established' AND retired=0
      AND recipient IS NOT NULL AND run_after>0 AND token IS NULL AND expires IS NULL AND batch IS NULL
      AND unknown_acceptance=0 AND ((attempts=0 AND outcome IS NULL)
        OR (attempts>0 AND json_extract(outcome,'$.status')='retry' AND json_extract(outcome,'$.acceptance')='rejected'))`);
  const matches = db.prepare(`SELECT p.data,dm.ready FROM delivery_matches dm JOIN profiles p
    ON p.owner=dm.owner AND p.id=dm.profile AND p.revision=dm.revision
    JOIN versions v ON v.id=dm.version AND v.generation=dm.generation
    LEFT JOIN preferences f ON f.owner=dm.owner AND f.logical=v.logical
    WHERE dm.item=? AND p.data IS NOT NULL AND coalesce(f.dismissed,0)=0
      AND EXISTS (SELECT 1 FROM appearances a WHERE a.version=v.id AND a.active=1)`);
  const hold = db.prepare('INSERT INTO delivery_quiet VALUES (?,?)');
  const restore = db.prepare('UPDATE delivery SET run_after=? WHERE id=?');
  for (const row of items.all() as { id: string; run_after: number; floor: number | null }[]) {
    if (row.floor === null || row.floor >= row.run_after || !Number.isSafeInteger(row.run_after)
      || row.run_after > 8_640_000_000_000_000) continue;
    const linked = matches.all(row.id) as { data: string; ready: number }[];
    if (!linked.some(({ ready }) => ready < row.run_after)) continue;
    const policies = linked.flatMap(({ data }) => {
      const profile = SearchProfileSchema.safeParse(JSON.parse(data).profile);
      return profile.success ? [profile.data.notifications] : [];
    });
    // Require an actual opening at the old deadline. Leave ambiguous holds intact.
    if (deferQuiet(row.run_after - 1, policies) !== row.run_after) continue;
    hold.run(row.id, row.run_after);
    restore.run(row.floor, row.id);
  }
}

function installObservationTables(db: Database.Database): void {
  db.exec(`CREATE TABLE observation_associations (
    observation TEXT NOT NULL REFERENCES observations(id), source TEXT NOT NULL, PRIMARY KEY(observation,source)
  );
  CREATE TABLE observation_duplicates (
    observation TEXT PRIMARY KEY REFERENCES observations(id), canonical TEXT NOT NULL REFERENCES observations(id)
  );`);
}

function upgradeRuntimeObservations(db: Database.Database): void {
  db.exec(`
    INSERT OR IGNORE INTO observation_associations SELECT id,json_extract(data,'$.source') FROM observations;
    CREATE TEMP TABLE runtime_capture_migration (id TEXT PRIMARY KEY, capture TEXT NOT NULL, preferred INTEGER NOT NULL);
  `);
  const read = db.prepare('SELECT id,version,observed,data,capture_key FROM observations WHERE id>? ORDER BY id LIMIT 250');
  const candidates = db.prepare(`SELECT DISTINCT c.value AS source FROM appearances a, json_each(a.offer,'$.contributions') c
    WHERE a.version=? AND json_extract(c.value,'$.ref.revision')=?`);
  const link = db.prepare('INSERT OR IGNORE INTO observation_associations VALUES (?,?)');
  const track = db.prepare('INSERT INTO runtime_capture_migration VALUES (?,?,?)');
  const duplicate = db.prepare('SELECT 1 FROM observation_duplicates WHERE observation=?');
  let after = '';
  for (;;) {
    const rows = read.all(after) as { id: string; version: string; observed: number; data: string; capture_key: string | null }[];
    if (!rows.length) break;
    for (const row of rows) {
      const original = (JSON.parse(row.data) as PriceObservation).source;
      const capture = priceCaptureKey(db, row.version, original, row.observed);
      if (!capture) continue;
      const preference = row.capture_key === capture ? 3 : duplicate.get(row.id) ? 0 : row.capture_key ? 2 : 1;
      track.run(row.id, capture, preference);
      for (const { source } of candidates.all(row.version, stableJson(original.ref.revision)) as { source: string }[]) {
        const candidate = JSON.parse(source) as AttributedCandidate;
        if (priceCaptureKey(db, row.version, candidate, row.observed) === capture) link.run(row.id, stableJson(candidate));
      }
    }
    after = rows[rows.length - 1].id;
  }
  db.exec(`
    CREATE TEMP TABLE runtime_capture_winners AS
      SELECT id,capture,first_value(id) OVER (PARTITION BY capture ORDER BY preferred DESC,id) AS canonical
      FROM runtime_capture_migration;
    CREATE INDEX runtime_capture_winners_id ON runtime_capture_winners(id);
    UPDATE observations SET capture_key=NULL WHERE id IN (SELECT id FROM runtime_capture_winners);
    UPDATE observations AS o SET capture_key=w.capture FROM runtime_capture_winners w WHERE w.id=o.id AND w.id=w.canonical;
    DELETE FROM observation_duplicates WHERE observation IN (SELECT id FROM runtime_capture_winners);
    INSERT INTO observation_duplicates SELECT id,canonical FROM runtime_capture_winners WHERE id<>canonical;
    INSERT OR IGNORE INTO observation_associations SELECT w.canonical,a.source
      FROM runtime_capture_winners w JOIN observation_associations a ON a.observation=w.id WHERE w.id<>w.canonical;
    DROP TABLE runtime_capture_winners;
    DROP TABLE runtime_capture_migration;
  `);
}

function installOwnerRequests(db: Database.Database): void {
  db.exec(`CREATE TABLE owner_requests (
    owner TEXT NOT NULL, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('applied','conflict')), PRIMARY KEY(owner,request)
  );
  CREATE TABLE owner_sources (
    owner TEXT NOT NULL, id TEXT NOT NULL, locator TEXT NOT NULL, enabled INTEGER NOT NULL,
    removed INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(owner,id)
  );
  CREATE TABLE owner_manual_imports (
    owner TEXT NOT NULL, request TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','link')),
    value TEXT NOT NULL, saved INTEGER NOT NULL, PRIMARY KEY(owner,request)
  )`);
}

function installFamilyPricing(db: Database.Database): void {
  db.exec(`CREATE TABLE runtime_family_pricing (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), policy TEXT NOT NULL)`);
}

function runtimeLayout(db: Database.Database, version: number): 'none' | 'base' | 'observations' {
  const present = runtimeTables.map((name) => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name)));
  if (present.every((exists) => !exists) && version < 7) return 'none';
  if (version === 4 && present[0] && present[1] && !present[2] && !present[3]) return 'base';
  if ((version === 5 || version >= 7) && present.every(Boolean)) return 'observations';
  throw new Error('Incompatible runtime storage schema');
}

function checkModern(db: Database.Database, version: number, layout: ReturnType<typeof runtimeLayout>): void {
  checkReceipts(db);
  checkLegacyTable(db, 'tours', { id: 'INTEGER', source_channel: 'TEXT', message_id: 'INTEGER', offer_index: 'INTEGER',
    raw_text: 'TEXT', parsed_json: 'TEXT', matched_filters: 'INTEGER', created_at: 'TEXT' }, 'source_channel,message_id,offer_index');
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tours_new'").get()) throw new Error('Unexpected staging table in current schema');
  const reference = new Database(':memory:');
  try {
    installStorageTables(reference, version >= 7 ? 6 : layout === 'none' ? version : 3);
    if (layout !== 'none') installRuntimeTables(reference);
    if (layout === 'observations') installObservationTables(reference);
    if (version >= 8) installOwnerRequests(reference);
    if (version >= 9) installFamilyPricing(reference);
    if (version >= 11) installTezAlerts(reference);
    const query = "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('table','index','trigger') AND sql IS NOT NULL";
    const actual = new Map((db.prepare(query).all() as SchemaEntry[]).map((entry) => [entry.name, entry]));
    const expected = reference.prepare(query).all() as SchemaEntry[];
    const managed = new Set(expected.filter(({ type }) => type === 'table').map(({ name }) => name));
    const known = new Set(expected.map(({ name }) => name));
    if ([...actual.values()].some(({ type, name, tbl_name, sql }) => type === 'index' && managed.has(tbl_name)
      && !known.has(name) && /^CREATE\s+UNIQUE\s+INDEX/i.test(sql ?? ''))) {
      throw new Error('Unexpected unique index in versioned storage schema');
    }
    for (const entry of expected) {
      const declared = actual.get(entry.name);
      if (declared?.type !== entry.type || declared.sql !== entry.sql) {
        throw new Error('Incompatible versioned storage schema');
      }
    }
  } finally {
    reference.close();
  }
}

function enableWal(db: Database.Database, timeout: number): void {
  const deadline = performance.now() + timeout;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if (!(error instanceof Database.SqliteError) || error.code !== 'SQLITE_BUSY' || performance.now() >= deadline) throw error;
      // SQLite may skip the busy handler while competing connections change journal mode.
      Atomics.wait(pause, 0, 0, Math.min(20, Math.max(0, deadline - performance.now())));
    }
  }
}

function retireFilterProfiles(db: Database.Database): void {
  db.exec(`
    INSERT INTO profile_generations SELECT DISTINCT owner,1 FROM profiles WHERE json_extract(data,'$.kind')='legacy'
      ON CONFLICT(owner) DO UPDATE SET generation=generation+1;
    UPDATE jobs SET state='obsolete',reason=NULL,token=NULL,expires=NULL
      WHERE kind='evaluate' AND state IN ('pending','leased','degraded') AND EXISTS (
        SELECT 1 FROM profiles p WHERE json_extract(p.data,'$.kind')='legacy'
          AND p.owner=json_extract(jobs.payload,'$.ownerId') AND p.id=json_extract(jobs.payload,'$.profileId')
      );
    DELETE FROM delivery_quiet WHERE item IN (
      SELECT dm.item FROM delivery_matches dm JOIN profiles p
        ON (p.owner,p.id,p.revision)=(dm.owner,dm.profile,dm.revision)
      WHERE json_extract(p.data,'$.kind')='legacy'
    );
    -- Tombstone instead of deleting: old matches and delivery links must never match a newly created profile revision.
    UPDATE profiles SET data=NULL,revision=revision+1 WHERE json_extract(data,'$.kind')='legacy';
  `);
}

export function openStorage(path: string, timeout = 5000): Database.Database {
  const db = new Database(path, { timeout });
  try {
    enableWal(db, timeout);
    db.pragma('synchronous = FULL');
    // The historical parent-table rebuild needs enforcement suspended on this connection only.
    // Check consistency before commit and re-enable enforcement before handing out the connection.
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      const version = db.pragma('user_version', { simple: true });
      if (typeof version !== 'number' || ![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].includes(version)) throw new Error('Unsupported storage schema version');
      const layout = runtimeLayout(db, version);
      const storageVersion = version >= 7 ? 6 : layout === 'none' ? version : 3;
      if (version === 1 && (!db.prepare("SELECT 1 FROM pragma_table_info('tours') WHERE name='offer_index'").get()
        || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sent_notifications'").get()
        || db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tours_new'").get())) {
        throw new Error('Incompatible legacy migration checkpoint schema');
      }
      if (version === 0 || version === 1) {
        migrateLegacy(db);
        db.pragma('user_version = 1');
        createStorage(db);
        db.pragma('user_version = 2');
      }
      if (version >= 2) checkModern(db, version, layout);
      if (storageVersion < 3) {
        upgradeStorage(db);
        db.pragma('user_version = 3');
      }
      if (storageVersion < 4) {
        addRecoverySchema(db);
        if (storageVersion === 2 || storageVersion === 3) repairPriorStorage(db);
        db.pragma('user_version = 4');
      }
      if (storageVersion < 5) {
        addAuditSchema(db);
        if (storageVersion >= 2) {
          repairQuarantine(db, storageVersion);
          preserveLegacyParseIdentities(db);
        }
        db.pragma('user_version = 5');
      }
      if (storageVersion < 6) {
        addHistoricalJobFence(db);
        quarantineHistoricalJobs(db);
        db.pragma('user_version = 6');
      }
      if (version < 7) {
        if (layout === 'none') {
          installRuntimeTables(db);
          if (storageVersion >= 2) splitLegacyDeliveryDeadlines(db);
        }
        if (layout !== 'observations') installObservationTables(db);
        upgradeRuntimeObservations(db);
        db.pragma('user_version = 7');
      }
      if (version < 8) {
        installOwnerRequests(db);
        db.pragma('user_version = 8');
      }
      if (version < 9) {
        installFamilyPricing(db);
        db.pragma('user_version = 9');
      }
      if (version < 10) {
        retireFilterProfiles(db);
        db.pragma('user_version = 10');
      }
      if (version < 11) {
        installTezAlerts(db);
        db.pragma('user_version = 11');
      }
      // Auxiliary diagnostics: keep the managed schema compatible with rolling back the image.
      db.exec(`CREATE TABLE IF NOT EXISTS parse_job_traces (
        job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, trace TEXT NOT NULL UNIQUE
      )`);
      if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Storage contains foreign key violations');
    }).immediate();
    db.pragma('foreign_keys = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
