import type { Db } from './db/index.js';
import { describeItem } from './addon/output.js';
import { createSlicedCache } from './sliced.js';
import { fingerprint } from './answer.js';
import { baseLanguage } from './selection/language.js';
import type { Settings } from './settings/schema.js';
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
  /** The preferred language when the answer is in it, else the code of the first stream (`EN`, `??`); absent without a trailer. */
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
/** A list is served this long before it is read again; up to twice as long it is still served while it is. */
const TTL_MS = 60_000;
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
  fingerprint: string;
}

/** What tells whether an answer was built for the profile as it is now. */
export interface Wanted {
  /** Base code of the preferred language (`de`). */
  language: string;
  fingerprint: string;
}

export const wantedOf = (settings: Settings, publicUrl: string): Wanted => ({
  language: baseLanguage(settings.preferredLanguage),
  fingerprint: fingerprint(settings, publicUrl),
});

type Facts = Pick<LibraryItem, 'state' | 'language' | 'trailers' | 'source'>;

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
 * State and badge of an answer row. An answer built for the profile as it is now says itself whether it is in the
 * preferred language (a series may start with a fallback trailer of an earlier season). One still waiting to be
 * republished may be built for another language: it counts as preferred only if its first stream is in today's.
 */
function factsReader(db: Db, profileId: string, wanted: Wanted): (row: AnswerRecord) => Facts {
  const bodyOf = db.prepare('SELECT body FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  // Only for a row written without the column (by an older image).
  const streamInBody = (row: AnswerRecord): string | undefined =>
    (
      JSON.parse((bodyOf.get(profileId, row.imdb_id, row.type) as { body: string }).body) as {
        items?: { title: string }[];
      }
    ).items?.[0]?.title;
  // Many titles share a stream name (`Trailer · DE · Plex`): read each back once.
  const read = new Map<string, ReturnType<typeof describeItem>>();
  const preferred = wanted.language.toUpperCase();
  return (row) => {
    const trailers = Number(row.trailers);
    if (!trailers) return { state: 'none', trailers };
    const stream = row.first_stream ?? streamInBody(row);
    let facts = stream ? read.get(stream) : undefined;
    if (stream && !facts) read.set(stream, (facts = describeItem({ title: stream })));
    const inPreferred =
      row.fingerprint === wanted.fingerprint ? row.result === 'preferred' : facts?.language === preferred;
    const language = inPreferred ? preferred : facts?.language;
    return {
      state: inPreferred ? 'preferred' : row.result === 'language-unknown' ? 'unknown' : 'fallback',
      ...(language ? { language } : {}),
      trailers,
      ...(facts?.source ? { source: facts.source } : {}),
    };
  };
}

/**
 * Every title of a profile that has a published answer. Both tables are read by primary key in short steps (the rows of
 * `idx_answers` are small; no full scan in one statement), so a cold page cache slows the one build and stalls nothing.
 */
export async function readLibrary(
  db: Db,
  profileId: string,
  wanted: Wanted,
  yieldIfDue: () => Promise<void>,
): Promise<LibraryEntry[]> {
  const titleStep = db.prepare(
    `SELECT imdb_id, type, title, year, released, requests, last_requested, first_seen FROM idx_titles INDEXED BY idx_titles_library
      WHERE (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT ${CHUNK}`,
  );
  const answerStep = db.prepare(
    `SELECT imdb_id, type, result, trailers, first_stream, fingerprint FROM idx_answers INDEXED BY idx_answers_library
      WHERE profile_id = ? AND (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT ${CHUNK}`,
  );
  const titles = new Map<string, TitleRecord>();
  await walk(
    (i, t) => titleStep.all(i, t) as unknown as TitleRecord[],
    (row) => titles.set(`${row.imdb_id}/${row.type}`, row),
    yieldIfDue,
  );
  const entries: LibraryEntry[] = [];
  const factsOf = factsReader(db, profileId, wanted);
  await walk(
    (i, t) => answerStep.all(profileId, i, t) as unknown as AnswerRecord[],
    (row) => {
      const info = titles.get(`${row.imdb_id}/${row.type}`);
      const title = info?.title || row.imdb_id;
      entries.push({
        imdbId: row.imdb_id,
        type: row.type,
        title,
        ...(info?.year ? { year: info.year } : {}),
        ...(info?.released ? { released: info.released } : {}),
        ...factsOf(row),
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

/** Titles that are out come first (newest first), then the upcoming ones (soonest first), then those without a date. */
function releaseKey(released: string | undefined, today: string): string {
  if (!released) return '';
  if (released <= today) return `1${released}`;
  return `0${released.replace(/\d/g, (d) => String(9 - Number(d)))}`;
}

function keyOf(sort: LibrarySort, e: LibraryEntry, today: string): Key {
  switch (sort) {
    case 'asked':
      return [e.requests, e.lastRequested];
    case 'released':
      return [releaseKey(e.released, today), e.requests];
    case 'added':
      return [e.firstSeen, 0];
    case 'title':
      return [e.search, 0];
  }
}

type Position = [...Key, string, string];
const positionOf = (sort: LibrarySort, e: LibraryEntry, today: string): Position => [
  ...keyOf(sort, e, today),
  e.imdbId,
  e.type,
];

const compareValues = (a: number | string, b: number | string): number => (a < b ? -1 : a > b ? 1 : 0);

function comparePositions(sort: LibrarySort, a: Position, b: Position): number {
  const direction = sort === 'title' ? 1 : -1;
  return (
    direction * (compareValues(a[0], b[0]) || compareValues(a[1], b[1])) ||
    compareValues(a[2], b[2]) ||
    compareValues(a[3], b[3])
  );
}

export const sortEntries = (
  entries: readonly LibraryEntry[],
  sort: LibrarySort,
  today = localDay(Date.now()),
): LibraryEntry[] =>
  entries
    .map((e) => ({ e, p: positionOf(sort, e, today) }))
    .sort((a, b) => comparePositions(sort, a.p, b.p))
    .map((x) => x.e);

const encodeCursor = (sort: LibrarySort, p: Position): string =>
  Buffer.from(JSON.stringify([sort, ...p])).toString('base64url');

/** The position in a cursor made for `sort`; undefined for anything else. */
export function decodeCursor(cursor: string, sort: LibrarySort): Position | undefined {
  try {
    const p = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(p) &&
      p.length === 5 &&
      p[0] === sort &&
      (typeof p[1] === 'number' || typeof p[1] === 'string') &&
      typeof p[2] === 'number' &&
      typeof p[3] === 'string' &&
      typeof p[4] === 'string'
    )
      return p.slice(1) as Position;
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
 * `refresh` brings the rows about to be returned up to date; if one changed its state, the page is picked again.
 */
export function pageOf(
  sorted: readonly LibraryEntry[],
  { sort, state, type, q, cursor, limit }: PageQuery,
  refresh?: (rows: LibraryEntry[]) => boolean,
  today = localDay(Date.now()),
): { items: LibraryItem[]; next: string | null; total: number; counts: StateCounts } {
  const needle = q ? foldText(q) : '';
  const byId = /^tt\d+$/.test(needle);
  const pick = () => {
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
      if (cursor && comparePositions(sort, positionOf(sort, e, today), cursor) <= 0) continue;
      if (items.length < limit) items.push(e);
      else more = true;
    }
    return { items, more, total, counts };
  };
  let page = pick();
  if (refresh?.(page.items)) {
    page = pick();
    refresh(page.items);
  }
  const { items, more, total, counts } = page;
  return {
    items: items.map(toItem),
    next: more ? encodeCursor(sort, positionOf(sort, items.at(-1)!, today)) : null,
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

/** The newest trailer event per title of the last 30 days that the list holds. */
function eventsOf(db: Db, byKey: Map<string, LibraryEntry>, now: number) {
  const rows = db
    .prepare(
      'SELECT ts, imdb_id, type, kind, provider FROM trailer_events WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT 1000',
    )
    .all(now - NEW_TRAILER_DAYS * 86_400_000) as unknown as EventRecord[];
  const newest = new Map<LibraryEntry, EventRecord>();
  for (const r of rows) {
    const entry = byKey.get(`${r.imdb_id}/${r.type}`);
    if (entry && !newest.has(entry)) newest.set(entry, r);
  }
  return [...newest];
}

interface Snapshot {
  entries: LibraryEntry[];
  byKey: Map<string, LibraryEntry>;
  sorted: Map<string, LibraryEntry[]>;
}

type ProfileRef = { id: string; settings: Settings };

export function createLibrary(
  db: Db,
  { publicUrl, now = () => Date.now() }: { publicUrl: string; now?: () => number },
) {
  // One list per profile, for the settings it was read with: a settings change starts a new one.
  const caches = new Map<
    string,
    { fingerprint: string; cache: ReturnType<typeof createSlicedCache<Snapshot>> }
  >();
  const current = db.prepare(
    `SELECT imdb_id, type, result, trailers, first_stream, fingerprint FROM idx_answers INDEXED BY idx_answers_library
      WHERE profile_id = ? AND imdb_id = ? AND type = ?`,
  );

  async function snapshot(profile: ProfileRef) {
    const wanted = wantedOf(profile.settings, publicUrl);
    let held = caches.get(profile.id);
    if (held?.fingerprint !== wanted.fingerprint) {
      held = {
        fingerprint: wanted.fingerprint,
        cache: createSlicedCache({
          ttlMs: TTL_MS,
          now,
          compute: async (yieldIfDue) => {
            const entries = await readLibrary(db, profile.id, wanted, yieldIfDue);
            await yieldIfDue();
            const byKey = new Map(entries.map((e) => [`${e.imdbId}/${e.type}`, e]));
            // The default order is made here, so the first request does not sort.
            return { entries, byKey, sorted: new Map([['asked', sortEntries(entries, 'asked')]]) };
          },
        }),
      };
      caches.set(profile.id, held);
    }
    const s: Snapshot = await held.cache.get();
    const factsOf = factsReader(db, profile.id, wanted);
    /**
     * Point reads of the rows about to be returned: the indexer republishes on its own, after a hide, pin or settings
     * change too. Updates the entries in place; true when a state changed.
     */
    const refresh = (rows: LibraryEntry[]): boolean => {
      let changed = false;
      for (const e of rows) {
        const row = current.get(profile.id, e.imdbId, e.type) as AnswerRecord | undefined;
        if (!row) continue;
        const facts = factsOf(row);
        changed ||= facts.state !== e.state;
        delete e.language;
        delete e.source;
        Object.assign(e, facts);
      }
      return changed;
    };
    return { s, refresh };
  }

  /** The numbers on the three tabs. */
  function tabsOf(s: Snapshot) {
    const today = localDay(now());
    return {
      titles: s.entries.length,
      comingUp: s.entries.reduce((n, e) => n + (e.released && e.released > today ? 1 : 0), 0),
      newTrailers: eventsOf(db, s.byKey, now()).length,
    };
  }

  return {
    warm: async (profile: ProfileRef): Promise<void> => void (await snapshot(profile)),
    /** Forgets the list of a profile: a person changed something in it. */
    expire: (profileId: string): void => void caches.delete(profileId),
    async page(profile: ProfileRef, query: PageQuery) {
      const { s, refresh } = await snapshot(profile);
      const today = localDay(now());
      // The release order depends on the day.
      const order = query.sort === 'released' ? `released:${today}` : query.sort;
      let sorted = s.sorted.get(order);
      if (!sorted) s.sorted.set(order, (sorted = sortEntries(s.entries, query.sort, today)));
      return { ...pageOf(sorted, query, refresh, today), tabs: tabsOf(s) };
    },
    async releases(profile: ProfileRef) {
      const { s, refresh } = await snapshot(profile);
      const since = localDay(now(), -RECENT_DAYS);
      const listed = s.entries.filter((e) => e.released && e.released >= since);
      refresh(listed);
      return { ...releasesOf(listed, now()), tabs: tabsOf(s) };
    },
    async newTrailers(profile: ProfileRef) {
      const { s, refresh } = await snapshot(profile);
      const events = eventsOf(db, s.byKey, now());
      refresh(events.map(([entry]) => entry));
      const items: NewTrailer[] = events.map(([entry, r]) => ({
        ...toItem(entry),
        ts: Number(r.ts),
        kind: r.kind,
        ...(r.provider ? { provider: r.provider } : {}),
      }));
      return { items, tabs: tabsOf(s) };
    },
  };
}
