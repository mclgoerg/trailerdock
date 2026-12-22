import { copyFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync, backup } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { dayKey } from './counters.js';
import { migrate } from './db/index.js';
import { readPerf, readUpstream } from './metrics.js';

const TABLES = ['kv', 'profiles', 'tokens', 'requests', 'bg_queue', 'idmap', 'title_watch'];

function counts(db: DatabaseSync): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of TABLES)
    out[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  return out;
}

function integrity(db: DatabaseSync): string {
  return (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
}

/**
 * Writes a consistent copy of the live database with SQLite's online backup (one step: a single read snapshot, writers
 * are not blocked in WAL mode). The copy is checked before it replaces the previous backup, so a failed run never
 * leaves a broken file behind.
 */
export async function backupDatabase(
  livePath: string,
  targetPath: string,
): Promise<{
  path: string;
  bytes: number;
  durationMs: number;
  integrity: string;
  rows: Record<string, number>;
}> {
  const started = Date.now();
  mkdirSync(dirname(targetPath), { recursive: true });
  const partial = `${targetPath}.partial`;
  rmSync(partial, { force: true });
  const source = new DatabaseSync(livePath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 10000');
    await backup(source, partial, { rate: 1_000_000 });
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(partial, { readOnly: true });
  try {
    const check = integrity(copy);
    if (check !== 'ok') throw new Error(`integrity check of the copy failed: ${check}`);
    const rows = counts(copy);
    renameSync(partial, targetPath);
    return {
      path: targetPath,
      bytes: statSync(targetPath).size,
      durationMs: Date.now() - started,
      integrity: check,
      rows,
    };
  } finally {
    copy.close();
    rmSync(`${partial}-wal`, { force: true });
    rmSync(`${partial}-shm`, { force: true });
  }
}

/** Restore test: the backup is copied into `scratchDir`, opened like the server does, checked and migrated. */
export function verifyBackup(
  file: string,
  scratchDir: string,
): {
  restored: string;
  integrity: string;
  userVersion: number;
  migratedTo: number;
  rows: Record<string, number>;
} {
  const restored = join(scratchDir, 'trailerdock.sqlite');
  copyFileSync(file, restored);
  const db = new DatabaseSync(restored);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
    const check = integrity(db);
    if (check !== 'ok') throw new Error(`integrity check failed: ${check}`);
    const userVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    migrate(db);
    const migratedTo = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    return { restored, integrity: check, userVersion, migratedTo, rows: counts(db) };
  } finally {
    db.close();
  }
}

/** Markdown snapshot of the performance baseline, read from the database (read-only). */
export function baselineReport(livePath: string, hours: number, now: number = Date.now()): string {
  const db = new DatabaseSync(livePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const perf = readPerf(db, hours, now);
    const pct = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)} %`);
    const ms = (v: number | null) => (v === null ? '–' : `${v} ms`);
    const lines: string[] = [
      `Baseline ${new Date(now).toISOString().slice(0, 16)} UTC, last ${hours} h (${perf.from} to ${perf.to})`,
      '',
      '### Meta route (server side)',
      `- requests: ${perf.meta.requests}, non-200: ${perf.meta.non200}${Object.keys(perf.meta.byStatus).length ? ` (${JSON.stringify(perf.meta.byStatus)})` : ''}`,
      `- latency: p50 ${ms(perf.meta.p50Ms)}, p95 ${ms(perf.meta.p95Ms)}, p99 ${ms(perf.meta.p99Ms)} (bucket upper bounds), slowest bucket ${ms(perf.meta.maxBucketMs)}`,
      `- interactive miss rate: ${pct(perf.misses.interactive.rate)} (${perf.misses.interactive.misses} of ${perf.misses.interactive.requests})`,
      `- warm-run miss rate: ${pct(perf.misses.warmRun.rate)} (${perf.misses.warmRun.misses} of ${perf.misses.warmRun.requests})`,
      `- event loop: worst 10 s p99 ${ms(perf.eventLoop.p99Ms)}, max ${ms(perf.eventLoop.maxMs)} (${perf.eventLoop.windows} windows)`,
      '',
      '### Per hour',
      '| hour (UTC) | requests | non-200 | p99 | event-loop p99 |',
      '|---|---|---|---|---|',
      ...perf.hours.map(
        (h) => `| ${h.hour} | ${h.requests} | ${h.non200} | ${ms(h.p99Ms)} | ${h.elP99Ms} ms |`,
      ),
      '',
      '### Upstream requests per host and day',
    ];
    for (const d of readUpstream(db, 3, now)) {
      lines.push(
        `- ${d.day}: ${d.total} requests, ${d.throttled} throttled, ${d.errors} failed`,
        ...d.hosts
          .slice(0, 15)
          .map(
            (h) =>
              `  - ${h.host}: ${h.requests}${h.throttled ? ` (${h.throttled} throttled)` : ''}${h.errors ? ` (${h.errors} failed)` : ''}`,
          ),
      );
    }
    const since = dayKey(now - 6 * 86400_000);
    const cov = db
      .prepare('SELECT language, result, SUM(n) AS n FROM cov_day WHERE day >= ? GROUP BY language, result')
      .all(since) as { language: string; result: string; n: number }[];
    lines.push('', '### Coverage per language (real lookups, last 7 days)');
    for (const language of [...new Set(cov.map((c) => c.language))].sort()) {
      const mine = cov.filter((c) => c.language === language);
      const total = mine.reduce((n, c) => n + Number(c.n), 0);
      const hit = mine.filter((c) => c.result === 'preferred').reduce((n, c) => n + Number(c.n), 0);
      lines.push(
        `- ${language}: ${hit} of ${total} with a preferred-language trailer (${mine.map((c) => `${c.result} ${c.n}`).join(', ')})`,
      );
    }
    if (!cov.length) lines.push('- no data');
    const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
    lines.push(
      '',
      '### State',
      `- background queue: ${n('SELECT COUNT(*) AS n FROM bg_queue')} titles`,
      `- provider answers cached: ${n("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'prov:%'")}, warm titles: ${n("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'warm:%'")}`,
      `- requests in history: ${n('SELECT COUNT(*) AS n FROM requests')}`,
    );
    return lines.join('\n');
  } finally {
    db.close();
  }
}

export interface SeedResult {
  read: number;
  invalid: number;
  alreadyIndexed: number;
  alreadyQueued: number;
  queued: number;
}

/**
 * Puts a list of titles (`movie tt0003419`, `series tt0903747`; a bare id counts as a movie) into the indexer's work list
 * at the given priority (2 = seed). Titles that already have a published answer for the profile or wait in the list are
 * left alone. The order of the file is kept.
 */
export function seedTitles(
  db: DatabaseSync,
  profileId: string,
  text: string,
  options: { priority?: number; now?: number } = {},
): SeedResult {
  const priority = options.priority ?? 2;
  const base = options.now ?? Date.now();
  const result: SeedResult = { read: 0, invalid: 0, alreadyIndexed: 0, alreadyQueued: 0, queued: 0 };
  const indexed = db.prepare('SELECT 1 FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  const insert = db.prepare(
    'INSERT OR IGNORE INTO bg_queue (profile_id, imdb_id, type, enqueued_at, attempts, priority) VALUES (?, ?, ?, ?, 0, ?)',
  );
  db.exec('BEGIN');
  try {
    for (const line of text.split('\n')) {
      const parts = line.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) continue;
      result.read += 1;
      const type = parts.length > 1 ? parts[0]! : 'movie';
      const id = parts[parts.length - 1]!;
      if ((type !== 'movie' && type !== 'series') || !/^tt\d{5,12}$/.test(id)) {
        result.invalid += 1;
        continue;
      }
      if (indexed.get(profileId, id, type)) result.alreadyIndexed += 1;
      else if (Number(insert.run(profileId, id, type, base + result.read, priority).changes))
        result.queued += 1;
      else result.alreadyQueued += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}
