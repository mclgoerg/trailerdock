import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/** Forward-only migrations; the index + 1 is the `user_version` after the step ran. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    fresh_until INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX kv_expires ON kv (expires_at);

  CREATE TABLE profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    settings TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE apple_overrides (
    imdb_id TEXT PRIMARY KEY,
    apple_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE tokens (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT,
    year TEXT,
    poster TEXT,
    result TEXT NOT NULL,
    partial INTEGER NOT NULL DEFAULT 0,
    chosen_provider TEXT,
    settings TEXT NOT NULL,
    providers TEXT NOT NULL,
    output TEXT NOT NULL,
    log TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX requests_ts ON requests (ts DESC);
  CREATE INDEX requests_result ON requests (result, ts DESC);

  CREATE TABLE request_candidates (
    request_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT,
    rank INTEGER,
    candidate TEXT NOT NULL,
    PRIMARY KEY (request_id, candidate_id)
  ) WITHOUT ROWID;
  CREATE INDEX request_candidates_provider ON request_candidates (provider_id);
  `,
  `
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    sub TEXT NOT NULL,
    name TEXT,
    email TEXT,
    groups TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX sessions_expires ON sessions (expires_at);

  CREATE TABLE oidc_flows (
    state TEXT PRIMARY KEY,
    verifier TEXT NOT NULL,
    nonce TEXT NOT NULL,
    return_to TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  `
  ALTER TABLE oidc_flows ADD COLUMN browser_hash TEXT NOT NULL DEFAULT '';
  `,
  `
  -- window functions of the stats API partition by these keys
  CREATE INDEX requests_profile_title_ts ON requests (profile_id, imdb_id, ts DESC, result);
  CREATE INDEX requests_title_ts ON requests (imdb_id, ts DESC, result);
  `,
  `
  -- burst mode: answers queued for background resolution are flagged and kept out of the normal history views
  ALTER TABLE requests ADD COLUMN queued INTEGER NOT NULL DEFAULT 0;
  -- the stats API filters on queued = 0: keep its indexes covering
  DROP INDEX requests_profile_title_ts;
  DROP INDEX requests_title_ts;
  CREATE INDEX requests_profile_title_ts ON requests (profile_id, imdb_id, ts DESC, result, queued);
  CREATE INDEX requests_title_ts ON requests (imdb_id, ts DESC, result, queued);
  CREATE INDEX requests_result_ts ON requests (result, ts DESC, queued);

  -- offline IMDb -> TMDB/TVDB/TVmaze map (Wikidata-Fetcher CSVs, Unlicense)
  CREATE TABLE id_map (
    imdb_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    tmdb_id TEXT,
    tvdb_id TEXT,
    tvmaze_id TEXT
  ) WITHOUT ROWID;

  -- titles waiting for background resolution (survives restarts)
  CREATE TABLE bg_queue (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  CREATE INDEX bg_queue_order ON bg_queue (enqueued_at);

  -- daily / hourly counters (background cap, KinoCheck budget, throughput)
  CREATE TABLE counters (
    bucket TEXT NOT NULL,
    name TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bucket, name)
  ) WITHOUT ROWID;
  `,
  `
  -- the id map is keyed by IMDb id and kind: a TV row must not overwrite a movie row
  CREATE TABLE id_map_v2 (
    imdb_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    tmdb_id TEXT,
    tvdb_id TEXT,
    tvmaze_id TEXT,
    PRIMARY KEY (imdb_id, kind)
  ) WITHOUT ROWID;
  INSERT OR IGNORE INTO id_map_v2 SELECT imdb_id, kind, tmdb_id, tvdb_id, tvmaze_id FROM id_map;
  DROP TABLE id_map;
  ALTER TABLE id_map_v2 RENAME TO id_map;
  `,
  `
  -- titles that still have no trailer in the preferred language after the background run: candidates for the slow
  -- Filmstarts lane (its own rate, budget and stop switch)
  CREATE TABLE fs_queue (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  `,
  `
  -- distinct titles taken into the background queue per day (a title re-queued the same day uses no second slot)
  CREATE TABLE bg_seen (
    day TEXT NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY (day, key)
  ) WITHOUT ROWID;
  `,
  `
  -- complete Wikidata id maps (IMDb -> Apple, AlloCine, MUBI), fetched daily with a few large queries
  CREATE TABLE wd_bulk (
    imdb_id TEXT PRIMARY KEY,
    apple_movie TEXT,
    apple_show TEXT,
    allocine TEXT,
    allocine_series TEXT,
    mubi TEXT
  ) WITHOUT ROWID;
  `,
  `
  -- alerts: a persistent outbox (dedup, retries, quiet period)
  CREATE TABLE alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at INTEGER
  );
  CREATE INDEX alerts_state ON alerts (state, next_try);
  CREATE INDEX alerts_key ON alerts (key, ts DESC);

  -- insights: small aggregates, so the page stays cheap whatever the history holds
  CREATE TABLE cov_day (
    day TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    language TEXT NOT NULL,
    type TEXT NOT NULL,
    result TEXT NOT NULL,
    reason TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, profile_id, language, type, result, reason)
  ) WITHOUT ROWID;
  CREATE TABLE none_titles (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    language TEXT NOT NULL,
    title TEXT,
    poster TEXT,
    reason TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 1,
    first_ts INTEGER NOT NULL,
    last_ts INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  CREATE INDEX none_titles_last ON none_titles (last_ts DESC);
  CREATE TABLE prov_day (
    day TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    ms_sum INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider, status)
  ) WITHOUT ROWID;
  CREATE TABLE agg_hour (
    hour TEXT NOT NULL,
    kind TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, kind)
  ) WITHOUT ROWID;
  CREATE TABLE bursts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started INTEGER NOT NULL,
    ended INTEGER,
    answers INTEGER NOT NULL DEFAULT 0,
    cold INTEGER NOT NULL DEFAULT 0,
    unanswered INTEGER NOT NULL DEFAULT 0,
    longest_streak INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE trailer_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    profile_id TEXT,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT,
    kind TEXT NOT NULL,
    provider TEXT,
    detail TEXT NOT NULL
  );
  CREATE INDEX trailer_events_ts ON trailer_events (ts DESC);
  CREATE TABLE title_watch (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    released TEXT,
    stage TEXT NOT NULL,
    next_refresh INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  CREATE INDEX title_watch_next ON title_watch (next_refresh);
  `,
  `
  -- bulk maps for the newer sources: iTunes (P6398), ComingSoon.it film / series (P7132 / P11871), Filmweb (P5032)
  ALTER TABLE wd_bulk ADD COLUMN itunes TEXT;
  ALTER TABLE wd_bulk ADD COLUMN comingsoon TEXT;
  ALTER TABLE wd_bulk ADD COLUMN comingsoon_series TEXT;
  ALTER TABLE wd_bulk ADD COLUMN filmweb TEXT;
  `,
  `
  -- degraded titles stay in the queue with a backoff instead of being dropped: how often a title ended degraded
  ALTER TABLE bg_queue ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- performance baseline: meta route latency histogram, non-200 answers, miss rates and event-loop delay per hour,
  -- upstream requests per host and day
  CREATE TABLE perf_hour (
    hour TEXT PRIMARY KEY,
    meta_n INTEGER NOT NULL DEFAULT 0,
    meta_non200 INTEGER NOT NULL DEFAULT 0,
    req_warm INTEGER NOT NULL DEFAULT 0,
    miss_warm INTEGER NOT NULL DEFAULT 0,
    req_int INTEGER NOT NULL DEFAULT 0,
    miss_int INTEGER NOT NULL DEFAULT 0,
    el_p99_max REAL NOT NULL DEFAULT 0,
    el_max REAL NOT NULL DEFAULT 0,
    el_windows INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE perf_lat (
    hour TEXT NOT NULL,
    bucket INTEGER NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, bucket)
  ) WITHOUT ROWID;
  CREATE TABLE perf_status (
    hour TEXT NOT NULL,
    status INTEGER NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, status)
  ) WITHOUT ROWID;
  CREATE TABLE upstream_day (
    day TEXT NOT NULL,
    host TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    throttled INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, host)
  ) WITHOUT ROWID;
  `,
  `
  -- index-first answers: titles with the answer state, candidates per title and provider (the source of truth), and
  -- published answers per profile (the request path reads only these)
  CREATE TABLE idx_titles (
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT,
    year TEXT,
    poster TEXT,
    released TEXT,
    has_ids INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL,
    last_requested INTEGER NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    indexed_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (imdb_id, type)
  ) WITHOUT ROWID;
  CREATE TABLE idx_candidates (
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    languages TEXT NOT NULL,
    outcome TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (imdb_id, type, provider_id, languages)
  ) WITHOUT ROWID;
  CREATE TABLE idx_answers (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    body TEXT NOT NULL,
    result TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    trailers INTEGER NOT NULL DEFAULT 0,
    built_at INTEGER NOT NULL,
    fresh_until INTEGER NOT NULL,
    provisional INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  -- the background queue becomes the indexer's work list: 0 requested miss, 1 requested stale, 2 seed, 3 refresh, 4 backfill
  ALTER TABLE bg_queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 2;
  CREATE INDEX bg_queue_priority ON bg_queue (priority, enqueued_at);
  `,
  // Phase 2: how long a person waited until the index knew a title they asked for (priority 0 and 1). The tables of the
  // retired queue, Filmstarts lane and burst tracking stay in place so the previous image still starts on this database.
  `
  CREATE TABLE idx_latency (
    ts INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    ms INTEGER NOT NULL
  );
  CREATE INDEX idx_latency_ts ON idx_latency (ts);
  `,
  `
  -- the central id map (trailerdock-data): one row per IMDb id. id_map and wd_bulk stay, unused, so the previous image
  -- still starts on this database
  CREATE TABLE idmap (
    imdb_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    apple_movie TEXT, apple_show TEXT, allocine TEXT, allocine_series TEXT, mubi TEXT, itunes TEXT,
    comingsoon TEXT, comingsoon_series TEXT, filmweb TEXT, tmdb_movie TEXT, tmdb_tv TEXT, tvdb TEXT, tvmaze TEXT
  ) WITHOUT ROWID;
  `,
  `
  -- work-list rows put there by a one-off migration (not by a person): they stay out of the time-to-index statistic
  ALTER TABLE bg_queue ADD COLUMN migrated INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- optional sources (JustWatch, generic addons, regional packs) that did not answer when the answer was built: shown in Insights
  -- next to the provisional share (which only core providers cause); the previous image's inserts name their columns and still work
  ALTER TABLE idx_answers ADD COLUMN optional_skipped INTEGER NOT NULL DEFAULT 0;
  `,
  // `GET /api/connect` reads the newest request time of the index on the serving thread: an index instead of a full scan
  `
  CREATE INDEX IF NOT EXISTS idx_titles_last_requested ON idx_titles (last_requested);
  `,
  `
  -- titles a person muted per profile: they stay out of the Insights gap lists (insights.topNone and gaps.report read this table)
  CREATE TABLE muted_titles (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    muted_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  `,
  `
  -- what a person decided about one title per profile: pin (one trailer first), hide (a trailer never takes part) and
  -- allow-unknown (the unknown-language last resort for this title). candidate_key is the dedupe identity of the trailer
  -- ('' for allow-unknown); the answer is rebuilt from the stored candidates when a row changes
  CREATE TABLE title_overrides (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    candidate_key TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL CHECK (action IN ('pin', 'hide', 'allow-unknown')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type, action, candidate_key)
  ) WITHOUT ROWID;
  `,
  // The serving thread counts and groups these tables on first load (Home, Insights, Settings). The wide rows (JSON bodies,
  // outcomes) sit inline, so a scan reads every page cold: narrow covering indexes let the counts read a few small pages.
  // (A WITHOUT ROWID index carries the primary key columns too.) Only additions: older images ignore them.
  `
  CREATE INDEX IF NOT EXISTS idx_answers_counts ON idx_answers (profile_id, result, trailers, provisional, optional_skipped);
  -- the indexer's republish after a settings change finds the out-of-date answers without reading the bodies
  CREATE INDEX IF NOT EXISTS idx_answers_fingerprint ON idx_answers (profile_id, fingerprint);
  CREATE INDEX IF NOT EXISTS idx_answers_built ON idx_answers (result, built_at);
  CREATE INDEX IF NOT EXISTS requests_stats ON requests (ts, queued, profile_id, result, imdb_id, type);
  `,
  `
  -- notification channels set up in the UI (the config holds secrets and never leaves the server) and what to send
  CREATE TABLE notify_channels (
    channel TEXT PRIMARY KEY,
    config TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE notify_events (
    name TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL
  ) WITHOUT ROWID;
  -- which channels an alert goes to and which of them have it: a retry never sends twice through one that worked
  ALTER TABLE alerts ADD COLUMN delivery TEXT;
  -- titles whose new trailers a person wants to hear about; seen is the JSON list of trailer keys already served
  CREATE TABLE watched_titles (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen TEXT NOT NULL,
    next_refresh INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  CREATE INDEX watched_titles_next ON watched_titles (next_refresh);
  -- "first trailer" is told once per title
  CREATE TABLE notified_titles (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type)
  ) WITHOUT ROWID;
  -- the generic addon (host) a new trailer came from; null for other sources and older events
  ALTER TABLE trailer_events ADD COLUMN source TEXT;
  `,
  // The Library lists every answer of a profile and shows the language and source of its first stream. Reading the JSON
  // bodies for that takes seconds on a cold page cache, so the stream name gets its own column and a covering index
  // (an index on a JSON expression does not cover). Rows an older image writes leave it NULL and are read from the body.
  `
  ALTER TABLE idx_answers ADD COLUMN first_stream TEXT;
  UPDATE idx_answers SET first_stream = body ->> '$.items[0].title' WHERE trailers > 0;
  CREATE INDEX idx_answers_library ON idx_answers (profile_id, imdb_id, type, result, trailers, first_stream, fingerprint);
  CREATE INDEX idx_titles_library ON idx_titles (imdb_id, type, title, year, released, requests, last_requested, first_seen);
  `,
  `
  -- what a person said about single trailers of a title (use, wrong-language, wrong-title; no CHECK, so a mark can be added
  -- without rebuilding the table)
  CREATE TABLE title_marks (
    profile_id TEXT NOT NULL,
    imdb_id TEXT NOT NULL,
    type TEXT NOT NULL,
    candidate_key TEXT NOT NULL,
    mark TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, imdb_id, type, candidate_key, mark)
  ) WITHOUT ROWID;
  `,
];

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
  );
  migrate(db);
  return db;
}

/**
 * Runs `fn` in one transaction (one commit for several small writes); inside an open transaction it just runs `fn`.
 * A throwing `fn` rolls back.
 */
export function inTransaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw error;
  }
}

/** The serving thread's write connection waits this long for a lock (the indexer thread writes too); a longer wait would stall every request. */
export const SERVING_BUSY_TIMEOUT_MS = 50;

const isBusy = (error: unknown): boolean =>
  /database is locked|SQLITE_BUSY/i.test((error as Error)?.message ?? '');

/**
 * Runs a write that a person asked for (saving settings, signing in): with the short busy timeout of the serving connection
 * a lock held by the indexer thread fails fast, and the write is tried again after a pause that does not block the event
 * loop. Everything else rethrows at once.
 */
export async function retryBusy<T>(fn: () => T, tries = 20, pauseMs = 100): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (!isBusy(error) || attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

export function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
