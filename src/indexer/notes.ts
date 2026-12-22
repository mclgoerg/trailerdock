import type { TokenPayload } from '../addon/tokens.js';
import type { MediaType } from '../providers/types.js';

/**
 * What the request path tells the indexer about a lookup. `miss`: nothing published (fetch, priority 0). `stale`: an
 * answer was served but is past its freshness (fetch, priority 1). `republish`: an answer made with other settings was
 * served (local selection, or a fetch when providers are missing). `hit`: served from the index.
 */
type NoteKind = 'miss' | 'stale' | 'republish' | 'hit';

export interface Note {
  profileId: string;
  imdbId: string;
  type: MediaType;
  kind: NoteKind;
  /** Lookups of this title in the batch window. */
  n: number;
  ts: number;
  /** Part of a warm run: its history rows are kept apart from the regular history. */
  warm: boolean;
  /** For the coverage aggregates of the Insights page. */
  served: { language: string; result: string; reason: string; title?: string; poster?: string };
  /** Tokens of an answer computed on the request path: only the indexer may store them. */
  tokens?: { kind: 'hls' | 'play'; payload: TokenPayload }[];
}

const RANK: Record<NoteKind, number> = { hit: 0, republish: 1, stale: 2, miss: 3 };

export interface NoteBufferDeps {
  /** Hands a batch to the indexer (a worker's `postMessage`, or a direct call in tests). */
  send: (batch: Note[]) => void;
  flushMs?: number;
  /** Titles kept before the oldest hits are dropped (a stuck indexer must not grow this without bound). */
  maxTitles?: number;
  now?: () => number;
}

/**
 * A bounded buffer between the request path and the indexer: lookups are merged per title and sent in batches by a
 * timer, so a request never waits for the indexer and a warm run costs one small message per flush.
 */
export function createNoteBuffer(deps: NoteBufferDeps) {
  const flushMs = deps.flushMs ?? 500;
  const maxTitles = deps.maxTitles ?? 20_000;
  let pending = new Map<string, Note>();
  let dropped = 0;
  let timer: NodeJS.Timeout | undefined;

  function flush(): void {
    if (!pending.size) return;
    const batch = [...pending.values()];
    pending = new Map();
    try {
      deps.send(batch);
    } catch {
      // a dead indexer must not break answers
    }
  }

  return {
    add(note: Omit<Note, 'n'>): void {
      const key = `${note.profileId}:${note.type}:${note.imdbId}`;
      const known = pending.get(key);
      if (known) {
        known.n += 1;
        if (RANK[note.kind] > RANK[known.kind]) known.kind = note.kind;
        return;
      }
      if (pending.size >= maxTitles) {
        // Over the bound: a hit is only a statistic, a miss is work that must not get lost.
        if (note.kind === 'hit') {
          dropped += 1;
          return;
        }
        const oldestHit = [...pending].find(([, v]) => v.kind === 'hit')?.[0];
        if (oldestHit) {
          pending.delete(oldestHit);
          dropped += 1;
        }
      }
      pending.set(key, { ...note, n: 1 });
    },
    flush,
    size: (): number => pending.size,
    dropped: (): number => dropped,
    start(): void {
      timer ??= setInterval(flush, flushMs);
      timer.unref();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
      flush();
    },
  };
}

export type NoteBuffer = ReturnType<typeof createNoteBuffer>;
