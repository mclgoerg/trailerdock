import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import { migrate, openDb } from '../src/db/index.js';
import { createIndexWriter } from '../src/indexer/store.js';
import {
  createLibrary,
  decodeCursor,
  localDay,
  pageOf,
  readLibrary,
  releasesOf,
  sortEntries,
  type PageQuery,
} from '../src/library.js';
import { createTrailerEvents } from '../src/trailer-events.js';

type Db = ReturnType<typeof openDb>;
const NOW = Date.now();
const noYield = async () => undefined;

function put(
  db: Db,
  imdbId: string,
  options: {
    title?: string;
    type?: 'movie' | 'series';
    released?: string;
    result?: string;
    stream?: string;
    requests?: number;
    profile?: string;
  } = {},
) {
  const writer = createIndexWriter(db);
  const type = options.type ?? 'movie';
  writer.saveTitle({
    imdbId,
    type,
    title: options.title,
    year: '2026',
    released: options.released,
    hasIds: true,
    at: NOW,
  });
  if (options.requests) writer.touchTitle(imdbId, type, NOW, options.requests);
  const items = options.stream ? [{ title: options.stream, url: 'https://td.example/a.mp4' }] : [];
  writer.putAnswer({
    profileId: options.profile ?? 'p',
    imdbId,
    type,
    fingerprint: 'f',
    body: { name: options.title ?? imdbId, items },
    result: options.result ?? (items.length ? 'preferred' : 'none'),
    reason: '',
    trailers: items.length,
    builtAt: NOW,
    freshUntil: NOW,
    provisional: false,
  });
}

function seed(db: Db) {
  put(db, 'tt0000001', {
    title: 'Amélie',
    stream: 'Trailer · DE · Plex',
    requests: 5,
    released: localDay(NOW, 3),
  });
  put(db, 'tt0000002', {
    title: 'Beta',
    stream: 'S1 · Trailer · EN · MUBI',
    result: 'fallback',
    type: 'series',
    requests: 9,
    released: localDay(NOW),
  });
  put(db, 'tt0000003', { title: 'Gamma', requests: 5, released: localDay(NOW, -30) });
  put(db, 'tt0000004', {
    title: 'Delta',
    stream: 'Trailer · ?? · Apple TV',
    result: 'language-unknown',
    released: localDay(NOW, -31),
  });
  put(db, 'tt0000005', { stream: 'Trailer · DE · Plex', profile: 'q' });
}

const query = (q: Partial<PageQuery> = {}): PageQuery => ({ sort: 'asked', limit: 50, ...q });

describe('the library list', () => {
  it('holds every answered title of one profile with state, language and source', async () => {
    const db = openDb(':memory:');
    seed(db);
    const entries = await readLibrary(db, 'p', noYield);
    expect(entries.map((e) => [e.title, e.state, e.language, e.source])).toEqual([
      ['Amélie', 'preferred', 'DE', 'Plex'],
      ['Beta', 'fallback', 'EN', 'MUBI'],
      ['Gamma', 'none', undefined, undefined],
      ['Delta', 'unknown', '??', 'Apple TV'],
    ]);
  });

  it('reads a row written without the stream column from the body', async () => {
    const db = openDb(':memory:');
    put(db, 'tt0000001', { stream: 'Trailer · DE · Plex' });
    db.exec('UPDATE idx_answers SET first_stream = NULL');
    expect((await readLibrary(db, 'p', noYield))[0]).toMatchObject({
      title: 'tt0000001',
      source: 'Plex',
    });
  });

  it('reads more than one step of rows', async () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 450; i += 1) put(db, `tt${String(i).padStart(7, '0')}`);
    let turns = 0;
    const entries = await readLibrary(db, 'p', async () => void (turns += 1));
    expect(entries).toHaveLength(450);
    expect(turns).toBeGreaterThan(2);
  });

  it('reads both tables through covering indexes', () => {
    const db = openDb(':memory:');
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join();
    expect(
      plan(
        "SELECT imdb_id, type, result, trailers, first_stream FROM idx_answers INDEXED BY idx_answers_library WHERE profile_id = 'p' AND (imdb_id, type) > ('', '') ORDER BY imdb_id, type LIMIT 200",
      ),
    ).toContain('COVERING INDEX idx_answers_library');
    expect(
      plan(
        "SELECT imdb_id, type, title, year, released, requests, last_requested, first_seen FROM idx_titles INDEXED BY idx_titles_library WHERE (imdb_id, type) > ('', '') ORDER BY imdb_id, type LIMIT 200",
      ),
    ).toContain('COVERING INDEX idx_titles_library');
  });

  it('fills the stream column of answers published before the migration', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    put(db, 'tt0000001', { stream: 'Trailer · DE · Plex' });
    // Back to the schema before the last migration, as an existing installation has it.
    db.exec(
      'DROP INDEX idx_answers_library; DROP INDEX idx_titles_library; ALTER TABLE idx_answers DROP COLUMN first_stream',
    );
    db.exec(`PRAGMA user_version = ${version - 1}`);
    migrate(db);
    expect(db.prepare('SELECT first_stream AS s FROM idx_answers').get()).toEqual({
      s: 'Trailer · DE · Plex',
    });
  });

  it('pages with a cursor, filters by state and type and counts for the search', async () => {
    const db = openDb(':memory:');
    seed(db);
    const sorted = sortEntries(await readLibrary(db, 'p', noYield), 'asked');
    const first = pageOf(sorted, query({ limit: 2 }));
    expect(first.items.map((i) => i.title)).toEqual(['Beta', 'Amélie']);
    expect(first.total).toBe(4);
    expect(first.counts).toEqual({ all: 4, preferred: 1, fallback: 1, unknown: 1, none: 1 });
    const second = pageOf(sorted, query({ limit: 2, cursor: decodeCursor(first.next!) }));
    expect(second.items.map((i) => i.title)).toEqual(['Gamma', 'Delta']);
    expect(second.next).toBeNull();
    expect(pageOf(sorted, query({ state: 'none' })).items.map((i) => i.title)).toEqual(['Gamma']);
    expect(pageOf(sorted, query({ type: 'series' })).counts.all).toBe(1);
    expect(pageOf(sorted, query({ q: 'AMELIE' })).items.map((i) => i.title)).toEqual(['Amélie']);
    expect(pageOf(sorted, query({ q: 'tt0000003' })).items.map((i) => i.title)).toEqual(['Gamma']);
  });

  it('keeps its place when titles are added between two pages', async () => {
    const db = openDb(':memory:');
    seed(db);
    const read = async () => sortEntries(await readLibrary(db, 'p', noYield), 'title');
    const first = pageOf(await read(), query({ sort: 'title', limit: 2 }));
    expect(first.items.map((i) => i.title)).toEqual(['Amélie', 'Beta']);
    put(db, 'tt0000009', { title: 'Aardvark' });
    const next = pageOf(await read(), query({ sort: 'title', cursor: decodeCursor(first.next!) }));
    expect(next.items.map((i) => i.title)).toEqual(['Delta', 'Gamma']);
  });

  it('refuses a cursor that is not one', () => {
    expect(decodeCursor('nonsense')).toBeUndefined();
    expect(decodeCursor(Buffer.from('[1,2]').toString('base64url'))).toBeUndefined();
  });

  it('splits releases into coming up and the last 30 days', async () => {
    const db = openDb(':memory:');
    seed(db);
    const releases = releasesOf(await readLibrary(db, 'p', noYield), NOW);
    expect(releases.upcoming.map((i) => i.title)).toEqual(['Amélie']);
    expect(releases.recent.map((i) => i.title)).toEqual(['Beta', 'Gamma']);
    expect(releases.recent[0]).toMatchObject({ asked: 9 });
  });

  it('lists the newest trailer event per title and keeps the list for a while', async () => {
    const db = openDb(':memory:');
    seed(db);
    const events = createTrailerEvents(db);
    events.record({
      imdbId: 'tt0000001',
      type: 'movie',
      kind: 'new_candidate',
      provider: 'plex',
      detail: 'x',
    });
    events.record({
      imdbId: 'tt0000001',
      type: 'movie',
      kind: 'higher_quality',
      provider: 'mubi',
      detail: 'x',
    });
    events.record({ imdbId: 'tt9999999', type: 'movie', kind: 'new_candidate', detail: 'not indexed' });
    let now = NOW + 1000;
    const library = createLibrary(db, () => now);
    const listed = await library.newTrailers('p');
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ title: 'Amélie', kind: 'higher_quality', provider: 'mubi' });
    expect(listed.tabs).toEqual({ titles: 4, comingUp: 1, newTrailers: 1 });
    put(db, 'tt0000008', { title: 'Later' });
    expect((await library.releases('p')).tabs.titles).toBe(4);
    now += 20 * 60_000;
    expect((await library.releases('p')).tabs.titles).toBe(5);
  });
});

describe('GET /api/library', () => {
  const t = createApiHarness();
  afterEach(t.close);

  it('answers for the default profile and validates its query', async () => {
    const world = await t.open();
    const { body: profiles } = await t.api('GET', '/api/profiles');
    const id = (profiles as { profiles: { id: string }[] }).profiles[0]!.id;
    put(world.services.db, 'tt0000001', { title: 'One', stream: 'Trailer · DE · Plex', profile: id });
    const { body } = await t.api('GET', '/api/library?state=preferred&sort=title');
    expect(body).toMatchObject({
      profile: { id },
      total: 1,
      next: null,
      items: [{ imdbId: 'tt0000001', title: 'One', language: 'DE', trailers: 1, source: 'Plex' }],
      tabs: { titles: 1 },
    });
    expect((await t.api('GET', '/api/library/releases')).res.statusCode).toBe(200);
    expect((await t.api('GET', '/api/library/new-trailers')).res.statusCode).toBe(200);
    expect((await t.api('GET', '/api/library?sort=nope')).res.statusCode).toBe(400);
    expect((await t.api('GET', '/api/library?cursor=zzz')).res.statusCode).toBe(400);
    expect((await t.api('GET', '/api/library?profile=unknown')).res.statusCode).toBe(404);
  });

  it('needs a session', async () => {
    const world = await t.open({ AUTH_DISABLED: 'false' });
    for (const url of ['/api/library', '/api/library/releases', '/api/library/new-trailers'])
      expect((await world.app.inject(url)).statusCode).toBeGreaterThanOrEqual(401);
  });
});
