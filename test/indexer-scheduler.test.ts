import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCounters } from '../src/counters.js';
import { openDb } from '../src/db/index.js';
import { createNoteBuffer, type Note } from '../src/indexer/notes.js';
import { createScheduler, PRIORITY, readTimeToIndex, type RunOutcome } from '../src/indexer/scheduler.js';
import { hostBlock } from '../src/net/upstreams.js';
import { createTitleWatch } from '../src/trailer-events.js';
import { buildWorld, type MetaAnswer, type World, worldRoutes } from './helpers/world.js';

describe('work list', () => {
  const setup = (
    outcome: (item: { imdbId: string; priority: number }) => RunOutcome = () => 'warmed',
    options: { used?: () => number; cap?: number; concurrency?: number } = {},
  ) => {
    const db = openDb(':memory:');
    let t = Date.parse('2026-12-21T10:00:00Z');
    const ran: { imdbId: string; priority: number }[] = [];
    const scheduler = createScheduler({
      db,
      counters: createCounters(db, () => t),
      run: async (item) => {
        ran.push({ imdbId: item.imdbId, priority: item.priority });
        return outcome(item);
      },
      budget: { used: options.used ?? (() => 0), cap: options.cap ?? 1000 },
      concurrency: options.concurrency ?? 1,
      now: () => t,
    });
    return { db, scheduler, ran, tick: (ms: number) => (t += ms) };
  };
  const ids = (ran: { imdbId: string }[]) => ran.map((r) => r.imdbId);

  describe('scheduler priorities', () => {
    it('runs clicks, then requested stale, seeds, refreshes and backfill; clicks and stale newest first, the rest oldest first', async () => {
      const { scheduler, ran, tick } = setup();
      const add = (id: string, priority: number) => {
        scheduler.enqueue('p', id, 'movie', priority);
        tick(1000);
      };
      add('tt0000010', PRIORITY.backfill);
      add('tt0000011', PRIORITY.seed);
      add('tt0000012', PRIORITY.seed);
      add('tt0000013', PRIORITY.refresh);
      add('tt0000014', PRIORITY.requestedStale);
      add('tt0000015', PRIORITY.click);
      add('tt0000016', PRIORITY.click);
      add('tt0000017', PRIORITY.requestedStale);
      await scheduler.drain(20);
      expect(ids(ran)).toEqual([
        'tt0000016', // clicks: newest first
        'tt0000015',
        'tt0000017', // requested stale: newest first
        'tt0000014',
        'tt0000011', // seeds: oldest first
        'tt0000012',
        'tt0000013',
        'tt0000010',
      ]);
    });

    it('a title that waits moves up when it is asked for at a higher priority, and a click skips a retry backoff', async () => {
      const { scheduler, ran, db } = setup((item) => (item.priority === 0 ? 'warmed' : 'degraded'));
      scheduler.enqueue('p', 'tt0000020', 'movie', PRIORITY.seed);
      await scheduler.drain(1);
      expect(scheduler.size()).toBe(0); // degraded: waits out its backoff
      expect(scheduler.delayed()).toBe(1);
      expect(scheduler.enqueue('p', 'tt0000020', 'movie', PRIORITY.seed)).toBe('exists');
      expect(scheduler.size()).toBe(0); // asked again as a seed: still waiting
      expect(scheduler.enqueue('p', 'tt0000020', 'movie', PRIORITY.click)).toBe('exists');
      expect(scheduler.size()).toBe(1); // a person wants it now
      await scheduler.drain(1);
      expect(ran.map((r) => r.priority)).toEqual([2, 0]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM bg_queue').get()).toEqual({ n: 0 });
      // after a failure, a person asking again does not wait out the retry backoff either
      const failing = setup(() => 'failed');
      failing.scheduler.enqueue('p', 'tt1000002', 'movie', PRIORITY.click);
      await failing.scheduler.drain(10);
      failing.scheduler.enqueue('p', 'tt1000002', 'movie', PRIORITY.click);
      await failing.scheduler.drain(10);
      expect(failing.ran).toHaveLength(2);
    });

    it('a click that arrives while a title runs is next, not behind the rest of the batch', async () => {
      const db = openDb(':memory:');
      const ran: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const scheduler = createScheduler({
        db,
        counters: createCounters(db),
        run: async (item) => {
          ran.push(item.imdbId);
          if (ran.length === 1) await gate;
          return 'warmed';
        },
        budget: { used: () => 0, cap: 1000 },
        concurrency: 1,
      });
      for (let i = 0; i < 5; i += 1) scheduler.enqueue('p', `tt000006${i}`, 'movie', PRIORITY.seed);
      const done = scheduler.drain(20);
      await new Promise((resolve) => setImmediate(resolve)); // the first seed is running
      scheduler.enqueue('p', 'tt0000069', 'movie', PRIORITY.click);
      release();
      await done;
      expect(ran.slice(0, 2)).toEqual(['tt0000060', 'tt0000069']);
    });

    it('stops seeds, refreshes and backfill once the request budget is used up; requested titles still run', async () => {
      let used = 0;
      const { scheduler, ran } = setup(() => 'warmed', { used: () => used, cap: 100 });
      scheduler.enqueue('p', 'tt0000030', 'movie', PRIORITY.seed);
      scheduler.enqueue('p', 'tt0000031', 'movie', PRIORITY.refresh);
      scheduler.enqueue('p', 'tt0000032', 'movie', PRIORITY.requestedStale);
      used = 100;
      await scheduler.drain(5);
      expect(ids(ran)).toEqual(['tt0000032']);
      expect(scheduler.stats()).toMatchObject({ requestsToday: 100, budget: 100, queued: 2 });
      used = 99; // the next day's count starts over
      await scheduler.drain(5);
      expect(ids(ran)).toEqual(['tt0000032', 'tt0000030', 'tt0000031']);
    });

    it('demotes exactly the given requested titles, and clicks older than ten minutes, to catalogue priority', () => {
      const { scheduler, db, tick } = setup();
      scheduler.enqueue('p', 'tt0000040', 'movie', PRIORITY.click);
      scheduler.enqueue('p', 'tt0000041', 'movie', PRIORITY.click);
      scheduler.enqueue('p', 'tt0000042', 'movie', PRIORITY.requestedStale);
      scheduler.enqueue('p', 'tt0000043', 'series', PRIORITY.requestedStale); // e.g. moved there by a migration
      expect(
        scheduler.demote([
          { profileId: 'p', imdbId: 'tt0000041', type: 'movie' },
          { profileId: 'p', imdbId: 'tt0000042', type: 'movie' },
        ]),
      ).toBe(2);
      const rows = () => db.prepare('SELECT imdb_id, priority FROM bg_queue ORDER BY imdb_id').all();
      expect(rows()).toEqual([
        { imdb_id: 'tt0000040', priority: 0 },
        { imdb_id: 'tt0000041', priority: 2 },
        { imdb_id: 'tt0000042', priority: 3 },
        { imdb_id: 'tt0000043', priority: 1 },
      ]);
      // leftovers of a warm run: clicks that waited more than ten minutes
      tick(11 * 60_000);
      scheduler.enqueue('p', 'tt0000044', 'movie', PRIORITY.click);
      expect(scheduler.demoteOld(10 * 60_000)).toBe(1);
      expect(rows()).toContainEqual({ imdb_id: 'tt0000040', priority: 2 });
      expect(rows()).toContainEqual({ imdb_id: 'tt0000044', priority: 0 });
    });
  });

  describe('scheduler retries', () => {
    it('a degraded title goes back with a backoff of 1 h, 4 h, then 24 h, and is dropped only after the last retry', async () => {
      const { db, scheduler, ran, tick } = setup(() => 'degraded');
      scheduler.enqueue('p', 'tt1000001', 'movie');
      await scheduler.drain(1);
      expect(ids(ran)).toEqual(['tt1000001']);
      expect(scheduler.size()).toBe(0); // nothing runnable now ...
      expect(scheduler.delayed()).toBe(1); // ... but the row is still there
      await scheduler.drain(1);
      expect(ran).toHaveLength(1); // not before the backoff is over
      tick(61 * 60_000);
      expect(scheduler.size()).toBe(1);
      await scheduler.drain(1);
      expect(ran).toHaveLength(2);
      tick(3 * 3600_000);
      expect(scheduler.size()).toBe(0); // the next wait is 4 h
      tick(61 * 60_000);
      expect(scheduler.size()).toBe(1);
      for (let i = 0; i < 6; i += 1) {
        tick(25 * 3600_000);
        await scheduler.drain(1);
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM bg_queue').get()).toEqual({ n: 0 });
      expect(ran.length).toBe(6);
    });

    it('holds a deferred title for a while without counting an attempt or a degraded run', async () => {
      const results: RunOutcome[] = ['deferred', 'warmed'];
      const { db, scheduler, ran, tick } = setup(() => results.shift() ?? 'warmed');
      scheduler.enqueue('p', 'tt0000001', 'movie', PRIORITY.seed);
      await scheduler.drain(1);
      expect(ran).toHaveLength(1);
      expect(db.prepare('SELECT attempts, degraded FROM bg_queue').get()).toEqual({
        attempts: 0,
        degraded: 0,
      });
      await scheduler.drain(1); // still held
      expect(ran).toHaveLength(1);
      tick(3 * 60_000);
      await scheduler.drain(2);
      expect(ran).toHaveLength(2);
      expect(scheduler.size()).toBe(0);
    });
  });

  describe('time to index', () => {
    it('records how long a click waited and reports the median and 95th percentile', async () => {
      const { db, scheduler, tick } = setup();
      for (const [i, wait] of [10_000, 20_000, 30_000, 40_000, 200_000].entries()) {
        scheduler.enqueue('p', `tt200000${i}`, 'movie', PRIORITY.click);
        tick(wait);
        await scheduler.drain(1);
      }
      scheduler.enqueue('p', 'tt2000009', 'movie', PRIORITY.seed); // seeds are not a person waiting
      await scheduler.drain(1);
      const stats = readTimeToIndex(db, 24, Date.parse('2026-12-21T12:00:00Z'));
      expect(stats.p0).toEqual({ n: 5, medianMs: 30_000, p95Ms: 200_000 });
      expect(stats.p1.n).toBe(0);
    });

    it('rows queued by a one-off migration at priority 1 are not a P1 sample; asked for by a person, they are', async () => {
      const { db, scheduler, tick } = setup();
      const at = () => Date.parse('2026-12-21T10:00:00Z') + 120_000;
      scheduler.enqueue('p', 'tt0000001', 'series', PRIORITY.requestedStale, { migrated: true });
      scheduler.enqueue('p', 'tt0000002', 'series', PRIORITY.requestedStale);
      tick(60_000);
      await scheduler.drain(5);
      expect(readTimeToIndex(db, 1, at()).p1.n).toBe(1);

      scheduler.enqueue('p', 'tt0000003', 'series', PRIORITY.requestedStale, { migrated: true });
      scheduler.enqueue('p', 'tt0000003', 'series', PRIORITY.requestedStale); // a person opens it meanwhile
      tick(60_000);
      await scheduler.drain(5);
      expect(readTimeToIndex(db, 1, at()).p1.n).toBe(2);
    });
  });

  describe('note buffer', () => {
    const note = (id: string, kind: Note['kind']): Omit<Note, 'n'> => ({
      profileId: 'p',
      imdbId: id,
      type: 'movie',
      kind,
      ts: 1,
      warm: false,
      served: { language: 'de-DE', result: 'none', reason: '' },
    });

    it('merges lookups per title, keeps the most urgent kind and survives a failing sink', () => {
      const sent: Note[][] = [];
      const buffer = createNoteBuffer({ send: (b) => sent.push(b) });
      buffer.add(note('tt1', 'hit'));
      buffer.add(note('tt1', 'miss'));
      buffer.add(note('tt1', 'hit'));
      buffer.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject([{ imdbId: 'tt1', kind: 'miss', n: 3 }]);
      const broken = createNoteBuffer({
        send: () => {
          throw new Error('worker gone');
        },
      });
      broken.add(note('tt1', 'miss'));
      expect(() => broken.flush()).not.toThrow();
    });

    it('is bounded: over the limit hits are dropped, misses are kept', () => {
      const sent: Note[][] = [];
      const buffer = createNoteBuffer({ send: (b) => sent.push(b), maxTitles: 3 });
      for (const id of ['a', 'b', 'c']) buffer.add(note(id, 'hit'));
      buffer.add(note('d', 'hit'));
      expect(buffer.size()).toBe(3);
      buffer.add(note('m', 'miss'));
      expect(buffer.size()).toBe(3);
      buffer.flush();
      expect(sent[0]!.map((n) => n.imdbId)).toContain('m');
      expect(buffer.dropped()).toBe(2);
    });
  });

  describe('indexer queue priorities', () => {
    let world: World | undefined;
    afterEach(async () => {
      vi.useRealTimers();
      await world?.app.close();
      world = undefined;
    });
    const NO_SETTLE = { settle: false };
    const queued = (w: World) =>
      w.services.db.prepare('SELECT imdb_id, priority FROM bg_queue ORDER BY priority, imdb_id').all() as {
        imdb_id: string;
        priority: number;
      }[];
    const calls = (w: World, needle: string) => w.fake.calls.filter((c) => c.includes(needle)).length;
    const note = (w: World, imdbId: string, kind: Note['kind'], warm: boolean, result = 'none'): Note => ({
      profileId: w.profileId,
      imdbId,
      type: 'movie',
      kind,
      n: 1,
      ts: Date.now(),
      warm,
      served: { language: 'de-DE', result, reason: '' },
    });

    it('a click is a priority 0 request with a history row; a warm run is catalogue traffic and leaves none', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      await Promise.all(
        ['tt15398776', 'tt16311594', 'tt33764258'].map((id) => world!.services.ids(id, 'movie')),
      );
      const indexer = world.services.index!.indexer!;
      indexer.onNotes([note(world, 'tt16311594', 'miss', true)]); // AIOMetadata's warm run
      indexer.onNotes([note(world, 'tt15398776', 'miss', false)]); // a person opened a title meanwhile
      expect(queued(world)).toEqual([
        { imdb_id: 'tt15398776', priority: 0 },
        { imdb_id: 'tt16311594', priority: 2 },
      ]);
      world.services.scheduler.enqueue(world.profileId, 'tt33764258', 'movie', 2); // a seed
      await world.services.scheduler.drain();
      const rows = world.services.db.prepare('SELECT imdb_id, queued FROM requests').all();
      expect(rows).toEqual([{ imdb_id: 'tt15398776', queued: 0 }]);
      expect(world.services.db.prepare('SELECT COUNT(*) AS n FROM idx_answers').get()).toEqual({ n: 3 });
    });

    it('a stale answer is priority 1 for a person and priority 3 (refresh) during a warm run', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      const indexer = world.services.index!.indexer!;
      indexer.onNotes([note(world, 'tt16311594', 'stale', true, 'preferred')]);
      indexer.onNotes([note(world, 'tt15398776', 'stale', false, 'preferred')]);
      expect(queued(world)).toEqual([
        { imdb_id: 'tt15398776', priority: 1 },
        { imdb_id: 'tt16311594', priority: 3 },
      ]);
    });

    it('when a warm run is recognised, the lookups that came just before it move down to catalogue priority', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      const indexer = world.services.index!.indexer!;
      // the first lookups of the run, before the rate shows it
      indexer.onNotes([note(world, 'tt0000001', 'miss', false), note(world, 'tt0000002', 'miss', false)]);
      indexer.onNotes([note(world, 'tt0000003', 'miss', true)]);
      expect(queued(world).map((r) => r.priority)).toEqual([2, 2, 2]);
    });

    it('a sustained high rate of lookups is a warm run: its misses are priority 2 and never ahead of a later click', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      for (let i = 0; i < 40; i += 1)
        await world.app.inject(`${world.base}/meta/movie/tt${String(2000000 + i)}.json`);
      await world.services.index!.deliver();
      const rows = queued(world);
      expect(rows).toHaveLength(40);
      expect(rows.every((r) => r.priority === PRIORITY.seed)).toBe(true);
      world.services.scheduler.enqueue(world.profileId, 'tt15398776', 'movie', PRIORITY.click);
      const order: string[] = [];
      world.services.useWarm(async (item) => (order.push(item.imdbId), 'warmed'));
      await world.services.scheduler.drain(1);
      expect(order[0]).toBe('tt15398776');
      // a single lookup at a low rate is a click
      const res = await world.app.inject(`${world.base}/meta/movie/tt2000100.json`);
      expect(res.json<MetaAnswer>().meta.trailerStreams).toEqual([]);
    });

    it('Filmstarts (Webedia) is asked only for titles a person asked for', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      await world.services.ids('tt33764258', 'movie');
      await world.services.ids('tt15398776', 'movie');
      const { scheduler } = world.services;
      scheduler.enqueue(world.profileId, 'tt33764258', 'movie', PRIORITY.seed);
      scheduler.enqueue(world.profileId, 'tt15398776', 'movie', PRIORITY.refresh); // a stale answer touched by a warm run
      await scheduler.drain();
      expect(calls(world, 'filmstarts.de')).toBe(0);
      expect(calls(world, 'api.mubi.com')).toBeGreaterThan(0); // the other direct sources ran

      scheduler.enqueue(world.profileId, 'tt15398776', 'movie', PRIORITY.click);
      await scheduler.drain();
      expect(calls(world, 'filmstarts.de')).toBeGreaterThan(0);
    });

    it('a paused host leaves its provider out and the title degraded (tried again later); the others still answer', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      await world.services.ids('tt16311594', 'movie');
      const { upstreams, resolver } = world.services;
      upstreams.apple.pause(60 * 60_000);
      expect(hostBlock(upstreams, 'apple-tv')?.message).toMatch(/apple is paused/);
      expect(hostBlock(upstreams, 'mubi')).toBeUndefined();
      let found: { runs: { providerId: string; skipped?: string }[] } | undefined;
      const outcome = await resolver.warm(
        { profileId: world.profileId, imdbId: 'tt16311594', type: 'movie' },
        { collect: (f) => (found = f) },
      );
      expect(outcome).toBe('degraded');
      expect(found!.runs.find((r) => r.providerId === 'apple-tv')?.skipped).toMatch(/paused/);
      expect(found!.runs.find((r) => r.providerId === 'mubi')?.skipped).toBeUndefined();
      expect(calls(world, 'tv.apple.com')).toBe(0);
    });

    it('the title watch feeds priority 3 and a recent title is watched again in a day', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse('2026-12-21T10:00:00Z'));
      world = await buildWorld(worldRoutes(), {}, {}, NO_SETTLE);
      const indexer = world.services.index!.indexer!;
      world.services.titleWatch.touch(world.profileId, 'tt15398776', 'movie', '2026-12-01');
      expect(indexer.feedWatch()).toBe(0); // not due yet
      vi.setSystemTime(Date.parse('2026-12-22T10:00:01Z'));
      expect(indexer.feedWatch()).toBe(1);
      expect(queued(world)).toEqual([{ imdb_id: 'tt15398776', priority: PRIORITY.refresh }]);
      expect(indexer.feedWatch()).toBe(0); // next one in a day
    });

    it('touch() puts a title on the watch list with a first refresh in a day', () => {
      const db = openDb(':memory:');
      let t = 1_000_000;
      const watch = createTitleWatch(db, () => t);
      watch.touch('p', 'tt1000001', 'movie', '2026-12-01');
      expect(watch.size()).toBe(1);
      t += 86400_000 + 1;
      expect(watch.due(5)).toHaveLength(1);
    });
  });
});
