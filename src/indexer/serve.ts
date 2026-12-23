import { buildAnswer, fingerprint } from '../answer.js';
import type { Registry } from '../providers/index.js';
import type { MediaType } from '../providers/types.js';
import type { Profile } from '../settings/store.js';
import type { Note, NoteBuffer } from './notes.js';
import { runsFor } from './runs.js';
import type { TitleOverrides } from '../title-overrides.js';
import type { IndexReader } from './store.js';

type ServedFrom = 'hit' | 'stale' | 'settings' | 'computed' | 'miss';

export interface ServedAnswer {
  name: string;
  items: { title: string; url: string; thumbnail?: string; description?: string }[];
  cacheControl: string;
  from: ServedFrom;
  /** The title was not (completely) indexed: counted as a miss. */
  miss: boolean;
}

export interface ServeDeps {
  reader: IndexReader;
  registry: Pick<Registry, 'providers'>;
  tokens: { compute: Parameters<typeof buildAnswer>[0]['tokens']['compute'] };
  publicUrl: string;
  notes: NoteBuffer;
  /** A person's pins, hides and allows for a title (read only when an answer is computed because none is published yet). */
  overrides?: (profileId: string, imdbId: string, type: MediaType) => TitleOverrides;
  /** True inside a warm run (the metrics classification). */
  warmRun: () => boolean;
  now?: () => number;
}

const MISS_CACHE = 'public, max-age=60';

/**
 * The request path of the addon's meta route: reads the local index and nothing else (no fetch, no id resolution, no
 * deadline, no write). Anything it cannot answer is an empty 200 plus a note for the indexer; every database or
 * selection error is an empty 200 as well, never a 5xx.
 */
export function createIndexAnswers(deps: ServeDeps) {
  const now = deps.now ?? (() => Date.now());
  const prints = new WeakMap<Profile['settings'], string>();
  const printOf = (profile: Profile): string => {
    let print = prints.get(profile.settings);
    if (!print) {
      print = fingerprint(profile.settings, deps.publicUrl);
      prints.set(profile.settings, print);
    }
    return print;
  };

  function serve(profile: Profile, imdbId: string, type: MediaType, quiet = false): ServedAnswer {
    const t = now();
    const note = (
      kind: 'miss' | 'stale' | 'republish' | 'hit',
      served: { result: string; reason: string; title?: string; poster?: string },
      tokens?: Note['tokens'],
    ): void => {
      if (quiet) return;
      deps.notes.add({
        profileId: profile.id,
        imdbId,
        type,
        kind,
        ts: t,
        warm: deps.warmRun(),
        served: { language: profile.settings.preferredLanguage, ...served },
        ...(tokens?.length ? { tokens } : {}),
      });
    };
    try {
      const row = deps.reader.answer(profile.id, imdbId, type);
      if (row) {
        const sameSettings = row.fingerprint === printOf(profile);
        const stale = row.freshUntil < t;
        note(sameSettings ? (stale ? 'stale' : 'hit') : 'republish', {
          result: row.result,
          reason: row.reason,
          title: row.body.name === imdbId ? undefined : row.body.name,
        });
        return {
          name: row.body.name,
          items: row.body.items,
          cacheControl: row.body.items.length ? 'public, max-age=3600' : 'public, max-age=900',
          from: sameSettings ? (stale ? 'stale' : 'hit') : 'settings',
          miss: false,
        };
      }
      // Nothing published for this profile yet: select from the candidates the index holds (CPU only).
      const rows = deps.reader.candidates(imdbId, type);
      if (rows.length) {
        const info = deps.reader.title(imdbId, type);
        const { runs } = runsFor(profile.settings, type, rows, deps.registry);
        const built = buildAnswer({
          profile,
          imdbId,
          type,
          runs,
          title: info?.title,
          year: info?.year,
          poster: info?.poster,
          released: info?.released,
          hasIds: info?.hasIds,
          overrides: deps.overrides?.(profile.id, imdbId, type),
          publicUrl: deps.publicUrl,
          tokens: deps.tokens,
          now: t,
          lean: true,
        });
        note(
          'miss',
          { result: built.result, reason: built.reason, title: info?.title, poster: info?.poster },
          built.tokens,
        );
        return {
          name: info?.title ?? imdbId,
          items: built.items,
          cacheControl: MISS_CACHE,
          from: 'computed',
          miss: true,
        };
      }
    } catch {
      // an unreadable index is a miss: the answer stays a 200
    }
    note('miss', { result: 'none', reason: '' });
    return { name: imdbId, items: [], cacheControl: MISS_CACHE, from: 'miss', miss: true };
  }

  /**
   * Runs the request path once for a few indexed titles before the first real request: the code paths are compiled and the
   * database pages read, so the first lookup after a start does not pay for it. Leaves no notes.
   */
  function warmup(profile: Profile, titles = 8): number {
    let n = 0;
    try {
      for (const t of deps.reader.sample(titles)) {
        serve(profile, t.imdbId, t.type, true);
        n += 1;
      }
    } catch {
      // nothing to warm
    }
    return n;
  }

  return { serve, warmup };
}

export type IndexAnswers = ReturnType<typeof createIndexAnswers>;
