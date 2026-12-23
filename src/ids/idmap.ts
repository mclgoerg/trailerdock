/**
 * The id map: IMDb id → Apple TV, AlloCiné, MUBI, iTunes, ComingSoon.it, Filmweb, TMDB, TVDB, TVmaze, plus the original
 * language (Wikidata P364, ISO 639-1; the last column, added without a schema change). It is built once a day
 * by the public data repo `mclgoerg/trailerdock-data` (Wikidata, CC0, plus the Wikidata-Fetcher CSVs, Unlicense; see
 * THIRD_PARTY_NOTICES.md) and published as `idmap.tsv.gz` with a `manifest.json`. An instance downloads it, checks it, keeps
 * the last good copy and never queries Wikidata itself. A known-good snapshot ships in the image (`IDMAP_BUNDLE_DIR`), so a
 * fresh install has ids before the first download. `IDMAP_SELF_BUILD` runs the same build script locally instead.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import type { CacheStore } from '../cache/store.js';
import type { Db } from '../db/index.js';
import type { Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import type { ExternalIds, MediaType } from '../providers/types.js';

const DEFAULT_URL = 'https://github.com/mclgoerg/trailerdock-data/releases/latest/download/idmap.tsv.gz';
const SCHEMA = 1;
const DAY = 86400;
/** A new map may lose this share of a column at most (a column below it fails the load). */
const COLUMN_FLOOR = 0.8;
/** The daily id-map check, minutes after 00:00 UTC. */
const CHECK_AT_UTC_MIN = 3 * 60 + 30;
const NUMERIC = /^\d+$/;
const APPLE = /^umc\.cmc\.[a-z0-9]+$/i;
const TOKEN = /^[\w.-]{1,60}$/;
const IMDB = /^tt\d{5,12}$/;
const LANGUAGE = /^[a-z]{2}$/;

export const ID_COLUMNS = [
  'apple_movie',
  'apple_show',
  'allocine',
  'allocine_series',
  'mubi',
  'itunes',
  'comingsoon',
  'comingsoon_series',
  'filmweb',
  'tmdb_movie',
  'tmdb_tv',
  'tvdb',
  'tvmaze',
  'original_language',
] as const;
export type IdColumn = (typeof ID_COLUMNS)[number];

const VALID: Record<IdColumn, RegExp> = {
  apple_movie: APPLE,
  apple_show: APPLE,
  allocine: NUMERIC,
  allocine_series: NUMERIC,
  mubi: NUMERIC,
  itunes: NUMERIC,
  comingsoon: TOKEN,
  comingsoon_series: TOKEN,
  filmweb: NUMERIC,
  tmdb_movie: NUMERIC,
  tmdb_tv: NUMERIC,
  tvdb: NUMERIC,
  tvmaze: NUMERIC,
  original_language: LANGUAGE,
};

/**
 * Columns a release may lack (an older one): their absence is not a shrinking column, so the 80 % floor does not apply to a map
 * without them.
 */
const OPTIONAL_COLUMNS: readonly IdColumn[] = ['original_language'];
/** Columns that keep every valid value of a cell instead of the first one. */
const LIST_COLUMNS: readonly IdColumn[] = ['original_language'];

/** What the map knows about one title, by the type it was asked for. */
export interface MappedIds {
  apple?: ExternalIds['apple'];
  allocine?: string;
  allocineSeries?: string;
  mubi?: string;
  itunes?: string;
  comingsoon?: string;
  comingsoonSeries?: string;
  filmweb?: string;
  tmdb?: string;
  tvdb?: string;
  tvmaze?: string;
  /** ISO 639-1 codes of the original language (Wikidata P364), alphabetical; more than one for a bilingual work. */
  originalLanguages?: string[];
}

export interface IdMapMeta {
  /** Where the loaded map came from. */
  source: 'download' | 'bundle' | 'self-build';
  sha256: string;
  builtAt?: string;
  rows: number;
  counts: Record<string, number>;
  /** The data repo flags a build that carried columns over from the previous release. */
  partial?: boolean;
  /** When this map was loaded, and when the source was last checked (a check without a new build only moves this). */
  loadedAt: number;
  checkedAt: number;
  /** The last download that was refused (checksum, counts, 80 % floor, schema): the check still counts as done. */
  refused?: { at: number; reason: string };
}

export interface IdMapOptions {
  /** URL of `idmap.tsv.gz`; `manifest.json` is its sibling. */
  url?: string;
  /** Directory with a bundled `idmap.tsv.gz` and `manifest.json` (a fresh install starts from it). */
  bundleDir?: string;
  /** Build the map here with the vendored script instead of downloading it. */
  selfBuild?: { script: string; dir: string };
  /** The limiter of the id map's host family (`upstreams.idmap`): every request and redirect hop is counted. */
  limiter?: LimitFn;
  now?: () => number;
  log?: (line: string) => void;
}

interface Manifest {
  schema: number;
  built_at?: string;
  partial?: boolean;
  rows?: number;
  column_counts?: Record<string, number>;
  sha256: string;
  bytes?: number;
}

const gunzip = promisify(gunzipCb);
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
/** A cell can hold several ids separated by `,` (Wikidata may list more than one): the first valid one counts. */
const cell = (value: string | undefined, valid: RegExp): string | undefined =>
  value
    ?.split(',')
    .map((v) => v.trim())
    .find((v) => valid.test(v));

/** A cell whose valid values all count (a bilingual work has two original languages), still `,`-separated. */
const cellList = (value: string | undefined, valid: RegExp): string | undefined =>
  value
    ?.split(',')
    .map((v) => v.trim())
    .filter((v) => valid.test(v))
    .join(',') || undefined;

/**
 * Rows of `idmap.tsv.gz` in batches of `size` (so a loader can yield to the event loop between them): columns are found by
 * header name, so a newer map with extra columns still loads.
 */
function idMapBatches(text: string, size = 500) {
  const end = (from: number) => {
    const at = text.indexOf('\n', from);
    return at < 0 ? text.length : at;
  };
  let pos = end(0);
  const header = text.slice(0, pos).replace(/\r$/, '').split('\t');
  const at = (name: string) => header.indexOf(name);
  const imdb = at('imdb');
  if (imdb < 0) throw new Error('id map: no imdb column');
  const type = at('type');
  const columns = ID_COLUMNS.map((name) => ({ name, index: at(name) }));
  return {
    header,
    *batches(): Generator<Row[]> {
      let batch: Row[] = [];
      while (pos < text.length) {
        const next = end(pos + 1);
        const line = text.slice(pos + 1, next).replace(/\r$/, '');
        pos = next;
        if (!line) continue;
        const cells = line.split('\t');
        const id = cells[imdb]?.trim();
        if (!id || !IMDB.test(id)) continue;
        const row: Row = { imdb: id, type: cells[type] ?? 'unknown' };
        for (const { name, index } of columns)
          if (index >= 0)
            row[name] = LIST_COLUMNS.includes(name)
              ? cellList(cells[index], VALID[name])
              : cell(cells[index], VALID[name]);
        batch.push(row);
        if (batch.length >= size) {
          yield batch;
          batch = [];
        }
      }
      if (batch.length) yield batch;
    },
  };
}

/** The whole map at once (tests, small files). */
export function parseIdMap(text: string): { rows: Row[]; header: string[] } {
  const parsed = idMapBatches(text);
  return { rows: [...parsed.batches()].flat(), header: parsed.header };
}

type Row = { imdb: string; type: string } & Partial<Record<IdColumn, string>>;

const CREATE = (table: string) => `CREATE TABLE ${table} (
  imdb_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ${ID_COLUMNS.map((c) => `${c} TEXT`).join(',\n  ')}
) WITHOUT ROWID`;

export function createIdMap(db: Db, store: CacheStore, http: Http, options: IdMapOptions = {}) {
  const url = options.url ?? DEFAULT_URL;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const select = db.prepare(`SELECT * FROM idmap WHERE imdb_id = ?`);
  let running: Promise<IdMapResult> | undefined;
  let rowCount: number | undefined;

  const meta = () => store.get<IdMapMeta>('idmap:meta')?.value;
  const setMeta = (value: IdMapMeta) => store.set('idmap:meta', value, { fresh: 400 * DAY, keep: 400 * DAY });

  /**
   * Loads one map into a new table and swaps it in with a single short transaction: a failed or refused load leaves the
   * old map untouched and readers never see a half map. Refused when a column shrank below 80 % of the loaded one or when
   * the counts disagree with the manifest.
   */
  async function load(gz: Uint8Array, manifest: Manifest | undefined, source: IdMapMeta['source']) {
    const digest = sha256(gz);
    if (manifest && manifest.sha256 !== digest) throw new Error('id map: sha256 does not match the manifest');
    const parsed = idMapBatches(new TextDecoder().decode(await gunzip(gz)));
    const counts: Record<string, number> = {};
    for (const name of ID_COLUMNS) counts[name] = 0;
    let total = 0;
    db.exec('DROP TABLE IF EXISTS idmap_next');
    db.exec(CREATE('idmap_next'));
    try {
      const insert = db.prepare(
        `INSERT OR REPLACE INTO idmap_next (imdb_id, type, ${ID_COLUMNS.join(', ')}) VALUES (?, ?, ${ID_COLUMNS.map(() => '?').join(', ')})`,
      );
      // Parsed and written in small batches with a yield in between: the serving thread never stalls for long.
      for (const batch of parsed.batches()) {
        db.exec('BEGIN');
        try {
          for (const r of batch) {
            insert.run(r.imdb, r.type, ...ID_COLUMNS.map((c) => r[c] ?? null));
            for (const name of ID_COLUMNS) if (r[name]) counts[name]! += 1;
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        total += batch.length;
        await yieldLoop();
      }
      if (!total) throw new Error('id map: no rows');
      if (manifest?.column_counts) {
        // The manifest's counts come from the builder's own parse: a gap means a truncated or altered file.
        for (const name of ID_COLUMNS) {
          const expected = manifest.column_counts[name];
          if (expected !== undefined && Math.abs(counts[name]! - expected) > Math.max(5, expected * 0.01))
            throw new Error(`id map: ${name} has ${counts[name]} ids, the manifest says ${expected}`);
        }
      }
      const previous = meta()?.counts;
      if (previous) {
        for (const name of ID_COLUMNS) {
          // An older release without an optional column is still accepted (rollback, bundle): the column just empties.
          if (OPTIONAL_COLUMNS.includes(name) && !parsed.header.includes(name)) continue;
          const before = previous[name] ?? 0;
          if (before > 0 && counts[name]! < before * COLUMN_FLOOR)
            throw new Error(
              `id map: ${name} dropped from ${before} to ${counts[name]} ids, keeping the last map`,
            );
        }
      }
      db.exec('BEGIN');
      try {
        db.exec('DROP TABLE idmap');
        db.exec('ALTER TABLE idmap_next RENAME TO idmap');
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      db.exec('DROP TABLE IF EXISTS idmap_next');
      throw error;
    }
    rowCount = total;
    const t = now();
    setMeta({
      source,
      sha256: digest,
      builtAt: manifest?.built_at,
      rows: total,
      counts,
      ...(manifest?.partial ? { partial: true } : {}),
      loadedAt: t,
      // A bundled snapshot is as old as the image: the first download check follows at once.
      checkedAt: source === 'bundle' ? 0 : t,
    });
    log(`id map loaded (${source}): ${total} titles, ${parsed.header.length - 2} columns`);
    return { rows: total, changed: true };
  }

  const tableSize = (): number => {
    // An empty count is never kept: another thread (the serving thread loads the map, the indexer reads it) may fill the table.
    if (!rowCount) {
      // The load wrote the row count into the meta: a first-page probe plus that number replaces a scan of the whole table
      // (22 MB, seconds on a cold page cache). Without meta, count.
      const loaded = meta()?.rows;
      rowCount =
        loaded && db.prepare('SELECT 1 AS n FROM idmap LIMIT 1').get()
          ? loaded
          : Number((db.prepare('SELECT COUNT(*) AS n FROM idmap').get() as { n: number }).n);
    }
    return rowCount;
  };
  const manifestUrl = (): string => new URL('manifest.json', url).href;
  const allowHosts = (): string[] => [new URL(url).hostname, 'github.com', '*.githubusercontent.com'];

  async function download(): Promise<IdMapResult> {
    const got = await http.get(manifestUrl(), {
      limiter: options.limiter,
      allowHosts: allowHosts(),
      maxBytes: 1024 * 1024,
      timeoutMs: 30_000,
    });
    if (got.status < 200 || got.status >= 300) throw new Error(`manifest.json: HTTP ${got.status}`);
    const manifest = JSON.parse(got.text()) as Manifest;
    if (manifest.schema !== SCHEMA || !/^[0-9a-f]{64}$/.test(manifest.sha256 ?? ''))
      throw new Error(`manifest.json: unsupported schema ${manifest.schema}`);
    const current = meta();
    // Unchanged (same checksum): only the check time moves.
    if (current?.sha256 === manifest.sha256 && tableSize() > 0) {
      setMeta({ ...current, checkedAt: now() });
      return { rows: current.rows, changed: false };
    }
    const file = await http.get(url, {
      limiter: options.limiter,
      allowHosts: allowHosts(),
      maxBytes: 128 * 1024 * 1024,
      timeoutMs: 180_000,
    });
    if (file.status < 200 || file.status >= 300) throw new Error(`idmap.tsv.gz: HTTP ${file.status}`);
    try {
      return await load(file.body, manifest, 'download');
    } catch (error) {
      // A refused map is a decision, not a blip: the check counts as done (the next one is tomorrow's), the last good map stays.
      if (current)
        setMeta({ ...current, checkedAt: now(), refused: { at: now(), reason: (error as Error).message } });
      throw error;
    }
  }

  async function selfBuild(): Promise<IdMapResult> {
    const { script, dir } = options.selfBuild!;
    const out = join(dir, 'out');
    const prev = join(dir, 'prev');
    await mkdir(out, { recursive: true });
    await mkdir(prev, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath,
        [script, '--out', out, '--prev', prev, '--cache', join(dir, 'cache')],
        { timeout: 60 * 60_000, maxBuffer: 8 * 1024 * 1024 },
        (error, _stdout, stderr) =>
          error ? reject(new Error(`self-build failed: ${stderr || error.message}`)) : resolve(),
      );
    });
    const [gz, text] = await Promise.all([
      readFile(join(out, 'idmap.tsv.gz')),
      readFile(join(out, 'manifest.json'), 'utf8'),
    ]);
    const result = await load(gz, JSON.parse(text) as Manifest, 'self-build');
    // The next build compares against this one.
    const { copyFile } = await import('node:fs/promises');
    await copyFile(join(out, 'idmap.tsv.gz'), join(prev, 'idmap.tsv.gz'));
    await copyFile(join(out, 'manifest.json'), join(prev, 'manifest.json'));
    return result;
  }

  return {
    /** Ids for an IMDb id as the given type, or undefined when the map does not know the title. */
    lookup(imdbId: string, type: MediaType): MappedIds | undefined {
      const row = select.get(imdbId) as Record<string, string | null> | undefined;
      if (!row) return undefined;
      const series = type === 'series';
      const apple = series ? row.apple_show : row.apple_movie;
      const own = <K extends string>(key: K, value: string | null | undefined) =>
        value ? { [key]: value } : {};
      return {
        ...(apple
          ? {
              apple: {
                id: apple,
                kind: series ? ('show' as const) : ('movie' as const),
                source: 'idmap' as const,
              },
            }
          : {}),
        ...(series ? own('allocineSeries', row.allocine_series) : own('allocine', row.allocine)),
        ...own('mubi', row.mubi),
        ...own('itunes', row.itunes),
        ...own('filmweb', row.filmweb),
        ...(series ? own('comingsoonSeries', row.comingsoon_series) : own('comingsoon', row.comingsoon)),
        ...own('tmdb', series ? row.tmdb_tv : row.tmdb_movie),
        ...own('tvdb', row.tvdb),
        ...own('tvmaze', row.tvmaze),
        ...(row.original_language ? { originalLanguages: row.original_language.split(',') } : {}),
      };
    },
    /** IMDb ids for TMDB ids (one scan of the table; the seeding maps whole title lists with it). Keys are the TMDB ids. */
    byTmdb(kind: 'movie' | 'tv', tmdbIds: readonly string[]): Map<string, string> {
      const column = kind === 'tv' ? 'tmdb_tv' : 'tmdb_movie';
      const out = new Map<string, string>();
      for (let i = 0; i < tmdbIds.length; i += 200) {
        const chunk = tmdbIds.slice(i, i + 200);
        const rows = db
          .prepare(
            `SELECT imdb_id, ${column} AS tmdb FROM idmap WHERE ${column} IN (${chunk.map(() => '?').join(',')})`,
          )
          .all(...chunk) as { imdb_id: string; tmdb: string }[];
        for (const r of rows) out.set(String(r.tmdb), r.imdb_id);
      }
      return out;
    },
    /** Titles in the loaded map (cached once it is known; a swap resets it). */
    size: tableSize,
    meta,
    /** Per-column id counts of the loaded map. */
    counts: (): Record<string, number> => meta()?.counts ?? {},
    /** A fresh install starts from the snapshot in the image when the table is empty. */
    async loadBundled(): Promise<IdMapResult | undefined> {
      const dir = options.bundleDir;
      if (!dir || this.size() > 0) return undefined;
      const [gzPath, manifestPath] = [join(dir, 'idmap.tsv.gz'), join(dir, 'manifest.json')];
      if (!existsSync(gzPath) || !existsSync(manifestPath)) return undefined;
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest;
      return load(await readFile(gzPath), manifest, 'bundle');
    },
    /** Downloads (or self-builds) the map when its checksum changed and swaps it in. One run at a time. */
    refresh(): Promise<IdMapResult> {
      running ??= (options.selfBuild ? selfBuild() : download()).finally(() => {
        running = undefined;
      });
      return running;
    },
    running: (): boolean => !!running,
    /** True when the source was not reachable for three days (the loaded map is still used). */
    needsRefreshOverdue(): boolean {
      const m = meta();
      const last = m ? Math.max(m.checkedAt, m.loadedAt) : 0;
      return !last || now() - last > 3 * DAY * 1000;
    },
    /**
     * The daily check: due once per UTC day from `CHECK_AT_UTC_MIN` on (the data repo publishes at 02:17 UTC), never in the
     * AIOMetadata warm-run window (20:30 to 22:15 UTC), and at once when the map is empty. A check that failed on the network
     * stays due (the caller retries hourly); a refused map or an unchanged one is not.
     */
    isDue(): boolean {
      if (this.size() === 0) return true;
      const t = now();
      const minute = Math.floor((t % 86400_000) / 60_000);
      if (minute >= 20 * 60 + 30 && minute < 22 * 60 + 15) return false;
      const last = meta()?.checkedAt ?? 0;
      // A bundled snapshot was never checked: it is as old as the image.
      if (!last) return true;
      const slot = t - (t % 86400_000) + CHECK_AT_UTC_MIN * 60_000;
      return t >= slot && last < slot;
    },
  };
}

export interface IdMapResult {
  rows: number;
  changed: boolean;
}

export type IdMap = ReturnType<typeof createIdMap>;
