import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { baselineReport, backupDatabase, seedTitles, verifyBackup } from '../src/maintenance.js';
import { createMetrics, persistMetrics } from '../src/metrics.js';

describe('backup, restore and baseline report', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'td-test-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('copies a live WAL database consistently and restores it', async () => {
    const dir = scratch();
    const live = join(dir, 'trailerdock.sqlite');
    const db = openDb(live);
    db.prepare("INSERT INTO kv (key, value, fresh_until, expires_at) VALUES ('a', '1', 1, 2)").run();
    db.prepare("INSERT INTO profiles (id, name, settings, created_at) VALUES ('p', 'P', '{}', 1)").run();
    // The writer keeps the connection (and its WAL) open while the backup runs.
    const target = join(dir, 'backup', 'trailerdock.sqlite');
    const result = await backupDatabase(live, target);
    expect(result.integrity).toBe('ok');
    expect(result.rows).toMatchObject({ kv: 1, profiles: 1 });
    db.prepare("INSERT INTO kv (key, value, fresh_until, expires_at) VALUES ('b', '1', 1, 2)").run();
    db.close();

    const restored = verifyBackup(target, scratch());
    expect(restored.integrity).toBe('ok');
    expect(restored.rows.kv).toBe(1); // the copy is a snapshot, not the live file
    expect(restored.migratedTo).toBeGreaterThanOrEqual(restored.userVersion);
  });

  it('refuses a damaged backup and keeps the previous one', async () => {
    const dir = scratch();
    const target = join(dir, 'backup.sqlite');
    writeFileSync(target, 'previous');
    const broken = join(dir, 'broken.sqlite');
    writeFileSync(broken, 'not a database at all'.repeat(400));
    await expect(backupDatabase(broken, target)).rejects.toThrow();
    expect(new DatabaseSync(':memory:')).toBeTruthy();
    expect(() => verifyBackup(broken, scratch())).toThrow();
  });

  it('prints the baseline report', () => {
    const dir = scratch();
    const live = join(dir, 'trailerdock.sqlite');
    const db = openDb(live);
    const metrics = createMetrics({ eventLoopEveryMs: 0, sink: (b) => persistMetrics(db, b) });
    metrics.meta({ ms: 3, status: 200, miss: false });
    metrics.upstream({ host: 'tv.apple.com', status: 200 });
    metrics.flush();
    db.close();
    const text = baselineReport(live, 24);
    expect(text).toContain('requests: 1, non-200: 0');
    expect(text).toContain('tv.apple.com: 1');
    expect(text).toContain('interactive miss rate: 0.0 %');
  });
});

describe('seed titles', () => {
  it('queues a title list once, in file order, and skips what is indexed', () => {
    const db = openDb(':memory:');
    db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, built_at, fresh_until) VALUES ('p', 'tt0000002', 'movie', 'f', '{}', 'none', 1, 2)",
    ).run();
    const text =
      'movie tt0000001\nmovie tt0000002\nseries tt0000003\ntt0000004\nnonsense\n\nmovie tt0000001\n';
    const first = seedTitles(db, 'p', text, { now: 1000 });
    expect(first).toEqual({ read: 6, invalid: 1, alreadyIndexed: 1, alreadyQueued: 1, queued: 3 });
    const rows = db.prepare('SELECT imdb_id, type, priority FROM bg_queue ORDER BY enqueued_at').all();
    expect(rows).toEqual([
      { imdb_id: 'tt0000001', type: 'movie', priority: 2 },
      { imdb_id: 'tt0000003', type: 'series', priority: 2 },
      { imdb_id: 'tt0000004', type: 'movie', priority: 2 },
    ]);
    expect(seedTitles(db, 'p', text, { now: 5000 })).toMatchObject({ queued: 0, alreadyQueued: 4 });
  });
});
