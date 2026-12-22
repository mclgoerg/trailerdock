/**
 * SQLite KV cache with stale-while-revalidate and in-flight dedupe. Pattern ported from trailers-ng
 * `src/cache.js` `createCachedLookup` (MIT, Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md);
 * the store is SQLite instead of Worker/memory layers.
 */
import type { Db } from '../db/index.js';

/** Seconds a value stays fresh, and seconds it is kept for stale serving. `keep: 0` means do not store. */
export interface Lifetime {
  fresh: number;
  keep: number;
}

export type Policy<T> = Lifetime | ((value: T) => Lifetime);

export interface CacheStore {
  get<T>(key: string): { value: T; fresh: boolean } | undefined;
  set(key: string, value: unknown, life: Lifetime): void;
  delete(key: string): void;
  purgeExpired(): number;
}

export function createStore(db: Db, now: () => number = () => Date.now()): CacheStore {
  const get = db.prepare('SELECT value, fresh_until, expires_at FROM kv WHERE key = ?');
  const set = db.prepare(
    'INSERT OR REPLACE INTO kv (key, value, fresh_until, expires_at) VALUES (?, ?, ?, ?)',
  );
  const del = db.prepare('DELETE FROM kv WHERE key = ?');
  const purge = db.prepare('DELETE FROM kv WHERE expires_at <= ?');
  return {
    get<T>(key: string) {
      const row = get.get(key) as { value: string; fresh_until: number; expires_at: number } | undefined;
      if (!row || row.expires_at <= now()) return undefined;
      return { value: JSON.parse(row.value) as T, fresh: row.fresh_until > now() };
    },
    set(key, value, life) {
      if (life.keep <= 0) return;
      const t = now();
      set.run(key, JSON.stringify(value), t + Math.min(life.fresh, life.keep) * 1000, t + life.keep * 1000);
    },
    delete(key) {
      del.run(key);
    },
    purgeExpired() {
      return Number(purge.run(now()).changes);
    },
  };
}

export interface CachedResult<T> {
  value: T;
  /** The value came from a stale entry; a refresh runs in the background. */
  stale: boolean;
  /** The value came from the store (fresh or stale), not from a load made for this call. */
  hit: boolean;
}

export function createCachedLookup(store: CacheStore) {
  const pending = new Map<string, Promise<unknown>>();

  function refresh<T>(
    key: string,
    policy: Policy<T>,
    load: (previous?: T) => Promise<T>,
    previous?: T,
  ): Promise<T> {
    const running = pending.get(key) as Promise<T> | undefined;
    if (running) return running;
    const work = (async () => {
      const value = await load(previous);
      const life = typeof policy === 'function' ? policy(value) : policy;
      try {
        store.set(key, value, life);
      } catch {
        // A failing cache write must not fail the lookup.
      }
      return value;
    })();
    pending.set(key, work);
    work.then(
      () => pending.delete(key),
      () => pending.delete(key),
    );
    return work;
  }

  /**
   * Fresh entry → returned as is. Stale entry → returned at once while a refresh runs in the background (errors
   * keep the stale value). No entry → loads, de-duplicating concurrent calls for the same key.
   */
  return function cached<T>(
    key: string,
    policy: Policy<T>,
    load: (previous?: T) => Promise<T>,
    options: { force?: boolean; awaitStale?: boolean } = {},
  ): Promise<CachedResult<T>> {
    let entry: { value: T; fresh: boolean } | undefined;
    try {
      entry = store.get<T>(key);
    } catch {
      entry = undefined;
    }
    // A forced refresh reloads whatever is cached, but hands the cached value to the loader as `previous`: it can tell
    // what changed (new-trailer detection) and keep the good answer when the reload fails.
    // `awaitStale` does the same for a stale entry only (the indexer wants the refreshed answer, not the old one).
    if (options.force || (options.awaitStale && entry && !entry.fresh))
      return refresh(key, policy, load, entry?.value).then((value) => ({ value, stale: false, hit: false }));
    if (entry?.fresh) return Promise.resolve({ value: entry.value, stale: false, hit: true });
    if (entry) {
      const previous = entry.value;
      refresh(key, policy, load, previous).catch(() => {});
      return Promise.resolve({ value: previous, stale: true, hit: true });
    }
    return refresh(key, policy, load).then((value) => ({ value, stale: false, hit: false }));
  };
}
