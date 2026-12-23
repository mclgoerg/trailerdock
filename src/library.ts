import type { Db } from './db/index.js';
import { describeItem } from './addon/output.js';
import { createSlicedCache } from './sliced.js';
import type { MediaType } from './providers/types.js';

/** What the published answer of a title amounts to: in the preferred language, a fallback, language unknown, or nothing. */
export type LibraryState = 'preferred' | 'fallback' | 'unknown' | 'none';
export const LIBRARY_SORTS = ['asked', 'released', 'added', 'title'] as const;
export type LibrarySort = (typeof LIBRARY_SORTS)[number];

export interface LibraryItem {
  imdbId: string;
  type: MediaType;
  title: string;
  year?: string;
  released?: string;
  state: LibraryState;
  /** Language code of the first stream (`DE`, `??`); absent without a trailer. */
  language?: string;
  trailers: number;
  /** Source of the first stream (`Plex`, `Filmstarts`). */
  source?: string;
}

export interface LibraryEntry extends LibraryItem {
  /** The title folded for searching. */
  search: string;
  requests: number;
  lastRequested: number;
  firstSeen: number;
}

export type StateCounts = Record<'all' | LibraryState, number>;

/** Rows per step: small enough that a step stays well inside a slice on cold pages. */
const CHUNK = 200;
/** A list is served this long before it is read again; an older one is still served (up to `MAX_STALE_MS`) while it is. */
const TTL_MS = 60_000;
const MAX_STALE_MS = 15 * 60_000;
const RECENT_DAYS = 30;
const NEW_TRAILER_DAYS = 30;

/** Lower case without diacritics, so that "amelie" finds "Amélie". */
export const foldText = (text: string): string =>
  // Plain ASCII (most titles) needs no decomposition; the list is folded once per read, on the serving thread.
  // eslint-disable-next-line no-control-regex
  (/^[\x00-\x7f]*$/.test(text) ? text : text.normalize('NFD').replace(/\p{M}/gu, '')).toLowerCase().trim();

/** `YYYY-MM-DD` of the server's local day (`TZ`), `days` away from `now`. */
export function localDay(now: number, days = 0): string {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

interface TitleRecord {
  imdb_id: string;
  type: MediaType;
  title: string | null;
  year: string | null;
  released: string | null;
  requests: number;
  last_requested: number;
  first_seen: number;
}
interface AnswerRecord {
  imdb_id: string;
  type: MediaType;
  result: string;
  trailers: number;
  first_stream: string | null;
}

/** Walks a `WITHOUT ROWID` table in primary key order, one small statement per step. */
async function walk<T extends { imdb_id: string; type: string }>(
  step: (imdbId: string, type: string) => T[],
  visit: (row: T) => void,
  yieldIfDue: () => Promise<void>,
): Promise<void> {
  let imdbId = '';
  let type = '';
  for (;;) {
    const rows = step(imdbId, type);
    for (const row of rows) visit(row);
    if (rows.length < CHUNK) return;
    ({ imdb_id: imdbId, type } = rows.at(-1)!);
    await yieldIfDue();
  }
}

/**
 * Every title of a profile that has a published answer. Both tables are read by primary key in short steps (the rows of
 * `idx_answers` are small; no full scan in one statement), so a cold page cache slows the one build and stalls nothing.
 */
export async function readLibrary(
  db: Db,
  profileId: string,
  yieldIfDue: () => Promise<void>,
): Promise<LibraryEntry[]> {
  const titleStep = db.prepare(
    `SELECT imdb_id, type, title, year, released, requests, last_requested, first_seen FROM idx_titles INDEXED BY idx_titles_library
      WHERE (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT ${CHUNK}`,
  );
  const answerStep = db.prepare(
    `SELECT imdb_id, type, result, trailers, first_stream FROM idx_answers INDEXED BY idx_answers_library
      WHERE profile_id = ? AND (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT ${CHUNK}`,
  );
  const bodyOf = db.prepare('SELECT body FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  // Only for a row written without the column (by an older image).
  const streamInBody = (row: AnswerRecord): string | undefined =>
    (
      JSON.parse((bodyOf.get(profileId, row.imdb_id, row.type) as { body: string }).body) as {
        items?: { title: string }[];
      }
    ).items?.[0]?.title;
  const titles = new Map<string, TitleRecord>();
  await walk(
    (i, t) => titleStep.all(i, t) as unknown as TitleRecord[],
    (row) => titles.set(`${row.imdb_id}/${row.type}`, row),
    yieldIfDue,
  );
  const entries: LibraryEntry[] = [];
  // Many titles share a stream name (`Trailer · DE · Plex`): read each back once.
  const read = new Map<string, ReturnType<typeof describeItem>>();
  await walk(
    (i, t) => answerStep.all(profileId, i, t) as unknown as AnswerRecord[],
    (row) => {
      const info = titles.get(`${row.imdb_id}/${row.type}`);
      const trailers = Number(row.trailers);
      const stream = trailers ? (row.first_stream ?? streamInBody(row)) : undefined;
      let facts = stream ? read.get(stream) : undefined;
      if (stream && !facts) read.set(stream, (facts = describeItem({ title: stream })));
      const state: LibraryState = !trailers
        ? 'none'
        : row.result === 'preferred'
          ? 'preferred'
          : row.result === 'language-unknown'
            ? 'unknown'
            : 'fallback';
      const title = info?.title || row.imdb_id;
      entries.push({
        imdbId: row.imdb_id,
        type: row.type,
        title,
        ...(info?.year ? { year: info.year } : {}),
        ...(info?.released ? { released: info.released } : {}),
        state,
        ...(facts?.language ? { language: facts.language } : {}),
        trailers,
        ...(facts?.source ? { source: facts.source } : {}),
        search: foldText(title),
        requests: Number(info?.requests ?? 0),
        lastRequested: Number(info?.last_requested ?? 0),
        firstSeen: Number(info?.first_seen ?? 0),
      });
    },
    yieldIfDue,
  );
  return entries;
}

const toItem = (e: LibraryEntry): LibraryItem => ({
  imdbId: e.imdbId,
  type: e.type,
  title: e.title,
  ...(e.year ? { year: e.year } : {}),
  ...(e.released ? { released: e.released } : {}),
  state: e.state,
  ...(e.language ? { language: e.language } : {}),
  trailers: e.trailers,
  ...(e.source ? { source: e.source } : {}),
});

/** Sort values; a larger one comes first, except for `title`. */
type Key = [number | string, number];
const keyOf: Record<LibrarySort, (e: LibraryEntry) => Key> = {
  asked: (e) => [e.requests, e.lastRequested],
  released: (e) => [e.released ?? '', e.requests],
  added: (e) => [e.firstSeen, 0],
  title: (e) => [e.search, 0],
};

type Position = [...Key, string, string];
const positionOf = (sort: LibrarySort, e: LibraryEntry): Position => [...keyOf[sort](e), e.imdbId, e.type];

const compareValues = (a: number | string, b: number | string): number => (a < b ? -1 : a > b ? 1 : 0);

function comparePositions(sort: LibrarySort, a: Position, b: Position): number {
  const direction = sort === 'title' ? 1 : -1;
  return (
    direction * (compareValues(a[0], b[0]) || compareValues(a[1], b[1])) ||
    compareValues(a[2], b[2]) ||
    compareValues(a[3], b[3])
  );
}

export const sortEntries = (entries: readonly LibraryEntry[], sort: LibrarySort): LibraryEntry[] =>
  entries
    .map((e) => ({ e, p: positionOf(sort, e) }))
    .sort((a, b) => comparePositions(sort, a.p, b.p))
    .map((x) => x.e);

const encodeCursor = (p: Position): string => Buffer.from(JSON.stringify(p)).toString('base64url');

export function decodeCursor(cursor: string): Position | undefined {
  try {
    const p = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(p) &&
      p.length === 4 &&
      (typeof p[0] === 'number' || typeof p[0] === 'string') &&
      typeof p[1] === 'number' &&
      typeof p[2] === 'string' &&
      typeof p[3] === 'string'
    )
      return p as Position;
  } catch {
    // not a cursor of ours
  }
  return undefined;
}

export interface PageQuery {
  sort: LibrarySort;
  state?: LibraryState;
  type?: MediaType;
  q?: string;
  cursor?: Position;
  limit: number;
}

/**
 * One page of the sorted list. The cursor is the sort position of the last title shown, so it stays valid when the list
 * is read again in between. The counts answer "how many per state" for the search and type, whichever state is chosen.
 */
export function pageOf(
  sorted: readonly LibraryEntry[],
  { sort, state, type, q, cursor, limit }: PageQuery,
): { items: LibraryItem[]; next: string | null; total: number; counts: StateCounts } {
  const needle = q ? foldText(q) : '';
  const byId = /^tt\d+$/.test(needle);
  const counts: StateCounts = { all: 0, preferred: 0, fallback: 0, unknown: 0, none: 0 };
  const items: LibraryEntry[] = [];
  let total = 0;
  let more = false;
  for (const e of sorted) {
    if (type && e.type !== type) continue;
    if (needle && !(byId ? e.imdbId.startsWith(needle) : e.search.includes(needle))) continue;
    counts.all += 1;
    counts[e.state] += 1;
    if (state && e.state !== state) continue;
    total += 1;
    if (cursor && comparePositions(sort, positionOf(sort, e), cursor) <= 0) continue;
    if (items.length < limit) items.push(e);
    else more = true;
  }
  return {
    items: items.map(toItem),
    next: more ? encodeCursor(positionOf(sort, items.at(-1)!)) : null,
    total,
    counts,
  };
}

/** Titles coming out after today (soonest first) and those of the last 30 days including today (newest first). */
export function releasesOf(entries: readonly LibraryEntry[], now: number) {
  const today = localDay(now);
  const since = localDay(now, -RECENT_DAYS);
  const upcoming: LibraryEntry[] = [];
  const recent: LibraryEntry[] = [];
  for (const e of entries) {
    if (!e.released) continue;
    if (e.released > today) upcoming.push(e);
    else if (e.released >= since) recent.push(e);
  }
  const asked = (a: LibraryEntry, b: LibraryEntry) =>
    b.requests - a.requests || compareValues(a.imdbId, b.imdbId);
  upcoming.sort((a, b) => compareValues(a.released!, b.released!) || asked(a, b));
  recent.sort((a, b) => compareValues(b.released!, a.released!) || asked(a, b));
  const withAsked = (e: LibraryEntry) => ({ ...toItem(e), asked: e.requests });
  return { today, upcoming: upcoming.map(withAsked), recent: recent.map(withAsked) };
}

export interface NewTrailer extends LibraryItem {
  ts: number;
  /** What changed: `new_candidate`, `better_language`, `better_evidence` or `higher_quality`. */
  kind: string;
  provider?: string;
}

interface EventRecord {
  ts: number;
  imdb_id: string;
  type: MediaType;
  kind: string;
  provider: string | null;
}

/** The newest trailer event per title of the last 30 days, with what the profile's answer holds now. */
function newTrailersOf(db: Db, byKey: Map<string, LibraryEntry>, now: number): NewTrailer[] {
  const rows = db
    .prepare(
      'SELECT ts, imdb_id, type, kind, provider FROM trailer_events WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT 1000',
    )
    .all(now - NEW_TRAILER_DAYS * 86_400_000) as unknown as EventRecord[];
  const seen = new Set<string>();
  const out: NewTrailer[] = [];
  for (const r of rows) {
    const key = `${r.imdb_id}/${r.type}`;
    const entry = byKey.get(key);
    if (!entry || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...toItem(entry),
      ts: Number(r.ts),
      kind: r.kind,
      ...(r.provider ? { provider: r.provider } : {}),
    });
  }
  return out;
}

interface Snapshot {
  entries: LibraryEntry[];
  byKey: Map<string, LibraryEntry>;
  sorted: Map<LibrarySort, LibraryEntry[]>;
}

export function createLibrary(db: Db, now: () => number = () => Date.now()) {
  const caches = new Map<string, ReturnType<typeof createSlicedCache<Snapshot>>>();
  function snapshot(profileId: string): Promise<Snapshot> {
    let cache = caches.get(profileId);
    if (!cache) {
      cache = createSlicedCache({
        ttlMs: TTL_MS,
        maxStaleMs: MAX_STALE_MS,
        now,
        compute: async (yieldIfDue) => {
          const entries = await readLibrary(db, profileId, yieldIfDue);
          await yieldIfDue();
          const byKey = new Map(entries.map((e) => [`${e.imdbId}/${e.type}`, e]));
          // The default order is made here, so the first request does not sort.
          return { entries, byKey, sorted: new Map([['asked', sortEntries(entries, 'asked')]]) };
        },
      });
      caches.set(profileId, cache);
    }
    return cache.get();
  }

  /** The numbers on the three tabs. */
  function tabsOf(s: Snapshot) {
    const today = localDay(now());
    return {
      titles: s.entries.length,
      comingUp: s.entries.reduce((n, e) => n + (e.released && e.released > today ? 1 : 0), 0),
      newTrailers: newTrailersOf(db, s.byKey, now()).length,
    };
  }

  return {
    warm: (profileId: string) => snapshot(profileId),
    async page(profileId: string, query: PageQuery) {
      const s = await snapshot(profileId);
      let sorted = s.sorted.get(query.sort);
      if (!sorted) s.sorted.set(query.sort, (sorted = sortEntries(s.entries, query.sort)));
      return { ...pageOf(sorted, query), tabs: tabsOf(s) };
    },
    async releases(profileId: string) {
      const s = await snapshot(profileId);
      return { ...releasesOf(s.entries, now()), tabs: tabsOf(s) };
    },
    async newTrailers(profileId: string) {
      const s = await snapshot(profileId);
      return { items: newTrailersOf(db, s.byKey, now()), tabs: tabsOf(s) };
    },
  };
}
