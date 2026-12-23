import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createIndexer, type Indexer } from './core.js';
import { PRIORITY } from './scheduler.js';
import { createNoteBuffer, type Note, type NoteBuffer } from './notes.js';
import { persistMetrics, type MetricsBatch } from '../metrics.js';
import type { MediaType } from '../providers/types.js';
import type { Services } from '../services.js';
import type { SchedulerStats } from './scheduler.js';

/** Messages from the serving thread to the indexer. */
export type ToIndexer =
  | { t: 'notes'; items: Note[] }
  | { t: 'metrics'; batch: MetricsBatch }
  | { t: 'profile'; profileId: string }
  | { t: 'refetch'; imdbId: string; type: MediaType; profileId?: string }
  /** A person changed a title's pin, hide or allow: its answer is rebuilt from the stored candidates. */
  | { t: 'title'; profileId: string; imdbId: string; type: MediaType }
  /** Tokens that were played since the last message: their `last_used` is written here, not on the serving thread. */
  | { t: 'touch'; ids: string[] }
  | { t: 'idmap-refresh' }
  | { t: 'stop' };

/** Messages from the indexer to the serving thread. */
export type FromIndexer =
  | { t: 'log'; line: string }
  | {
      t: 'stats';
      queue: SchedulerStats;
      /** What only the indexer thread knows: upstream pauses and the latest provider latencies and errors. */
      pauses: Record<string, number>;
      providers: {
        id: string;
        p50: number | null;
        p95: number | null;
        lastError?: { at: number; message: string };
      }[];
      /** Stored provider answers (`idx_candidates` rows), counted here because the table is large and this thread owns its writes. */
      candidates?: number;
    }
  | { t: 'ready' }
  | { t: 'ack' }
  | { t: 'error'; message: string };

export interface IndexClient {
  notes: NoteBuffer;
  /** Hands a performance batch to the indexer thread (the serving thread never writes). */
  sendMetrics(batch: MetricsBatch): void;
  /** A profile's settings changed: its published answers are rebuilt in the background. */
  profileChanged(profileId: string): void;
  /** Something a title's ids depend on changed (an Apple id override): every profile's answer is fetched again, as a click. */
  refetch(imdbId: string, type: MediaType, profileId?: string): void;
  /** A title's overrides changed: that one answer is rebuilt locally in the background (no upstream request). */
  titleChanged(profileId: string, imdbId: string, type: MediaType): void;
  /** Tokens that `/hls` and `/play` resolved: the indexer thread records their use. */
  touchTokens(ids: string[]): void;
  /** Checks the id map source now (admin button); the indexer thread does the download and the swap. */
  refreshIdMap(): void;
  /** Latest snapshot of the indexer's work list and the upstream pauses. */
  stats():
    | {
        queue: SchedulerStats;
        pauses: Record<string, number>;
        providers: {
          id: string;
          p50: number | null;
          p95: number | null;
          lastError?: { at: number; message: string };
        }[];
        candidates?: number;
        at: number;
      }
    | undefined;
  /** Test helper: delivers buffered notes now (inline indexer only). */
  deliver(): Promise<void>;
  indexer?: Indexer;
  stop(): Promise<void>;
}

/** Applies one message inside the thread that owns the indexer. */
export function handleMessage(
  indexer: Indexer,
  services: Pick<Services, 'db' | 'profiles' | 'scheduler' | 'tokens' | 'idMap'>,
  msg: ToIndexer,
  log: (line: string) => void,
): void {
  try {
    if (msg.t === 'notes') indexer.onNotes(msg.items);
    else if (msg.t === 'metrics') persistMetrics(services.db, msg.batch);
    else if (msg.t === 'profile') void indexer.republishProfile(msg.profileId);
    else if (msg.t === 'refetch')
      // Without a profile every profile asks (their wanted languages can differ).
      for (const profile of services.profiles.list().filter((p) => !msg.profileId || p.id === msg.profileId))
        services.scheduler.enqueue(profile.id, msg.imdbId, msg.type, PRIORITY.click);
    else if (msg.t === 'title') indexer.republishTitle(msg.profileId, msg.imdbId, msg.type);
    else if (msg.t === 'touch') services.tokens.touch(msg.ids);
    else if (msg.t === 'idmap-refresh') {
      if (services.idMap.running()) log('id map: a refresh is already running');
      else
        services.idMap
          .refresh()
          .then((r) => log(`id map ${r.changed ? 'updated' : 'unchanged'} (admin): ${r.rows} titles`))
          .catch((e: Error) => log(`id map refresh failed (admin): ${e.message}`));
    }
  } catch (error) {
    log(`indexer: ${msg.t} failed: ${(error as Error).message}`);
  }
}

/**
 * Starts the indexer for the serving thread: a worker thread in production, the same thread with `INDEX_INLINE` (tests,
 * which drive the queue themselves).
 */
export function startIndexClient(
  services: Services,
  options: {
    log: (line: string) => void;
    warmRun: () => boolean;
    /** Tests: a build of the worker (`worker.js`) and the environment it starts with. */
    worker?: { file: string; env: NodeJS.ProcessEnv };
  },
): IndexClient {
  const { env } = services;
  let snapshot: IndexClient['stats'] extends () => infer R ? R : never;

  if (env.INDEX_INLINE) {
    const indexer = createIndexer(services, { log: options.log });
    services.useWarm((item) => indexer.index(item));
    let pending: Note[][] = [];
    const notes = createNoteBuffer({ send: (batch) => pending.push(batch) });
    const deliver = async () => {
      notes.flush();
      const batches = pending;
      pending = [];
      for (const items of batches) handleMessage(indexer, services, { t: 'notes', items }, options.log);
    };
    return {
      notes,
      indexer,
      sendMetrics: (batch) => persistMetrics(services.db, batch),
      profileChanged: (profileId) => void indexer.republishProfile(profileId),
      refetch: (imdbId, type, profileId) =>
        handleMessage(indexer, services, { t: 'refetch', imdbId, type, profileId }, options.log),
      titleChanged: (profileId, imdbId, type) =>
        handleMessage(indexer, services, { t: 'title', profileId, imdbId, type }, options.log),
      touchTokens: (ids) => handleMessage(indexer, services, { t: 'touch', ids }, options.log),
      refreshIdMap: () => handleMessage(indexer, services, { t: 'idmap-refresh' }, options.log),
      stats: () => ({
        queue: services.scheduler.stats(),
        pauses: {},
        providers: [],
        candidates: Number(
          (services.db.prepare('SELECT COUNT(*) AS n FROM idx_candidates').get() as { n: number }).n,
        ),
        at: Date.now(),
      }),
      deliver,
      stop: async () => {},
    };
  }

  let worker: Worker;
  let stopping = false;
  let unacked = 0;
  const spawn = (): void => {
    worker = new Worker(options.worker?.file ?? fileURLToPath(new URL('./worker.js', import.meta.url)), {
      workerData: { env: options.worker?.env ?? process.env },
    });
    unacked = 0;
    worker.on('message', (msg: FromIndexer) => {
      if (msg.t === 'log') options.log(msg.line);
      else if (msg.t === 'stats')
        snapshot = {
          queue: msg.queue,
          pauses: msg.pauses,
          providers: msg.providers,
          ...(msg.candidates !== undefined ? { candidates: msg.candidates } : {}),
          at: Date.now(),
        };
      else if (msg.t === 'error') options.log(`indexer error: ${msg.message}`);
      else if (msg.t === 'ack') unacked = 0;
    });
    worker.on('error', (error: Error) => options.log(`indexer thread crashed: ${error.message}`));
    worker.on('exit', (code) => {
      options.log(`indexer thread exited (${code})`);
      // The request path keeps answering from the index without it; the indexer comes back after a short pause.
      if (!stopping) setTimeout(spawn, 5000).unref();
    });
  };
  spawn();
  const safePost = (msg: ToIndexer): void => {
    try {
      worker.postMessage(msg);
    } catch {
      // the indexer thread is between two lives: this statistic or rebuild request is lost, answers are not affected
    }
  };
  const notes = createNoteBuffer({
    send: (items) => {
      // A stuck indexer must not make the serving thread queue messages without bound: statistics-only batches are dropped.
      if (unacked > 50 && items.every((n) => n.kind === 'hit')) return;
      unacked += 1;
      worker.postMessage({ t: 'notes', items } satisfies ToIndexer);
    },
  });
  notes.start();
  return {
    notes,
    sendMetrics: (batch) => safePost({ t: 'metrics', batch }),
    profileChanged: (profileId) => safePost({ t: 'profile', profileId }),
    refetch: (imdbId, type, profileId) => safePost({ t: 'refetch', imdbId, type, profileId }),
    titleChanged: (profileId, imdbId, type) => safePost({ t: 'title', profileId, imdbId, type }),
    touchTokens: (ids) => safePost({ t: 'touch', ids }),
    refreshIdMap: () => safePost({ t: 'idmap-refresh' }),
    stats: () => snapshot,
    deliver: async () => {},
    stop: async () => {
      stopping = true;
      notes.stop();
      worker.postMessage({ t: 'stop' } satisfies ToIndexer);
      await Promise.race([
        new Promise<void>((resolve) => worker.once('exit', () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
      await worker.terminate();
    },
  };
}
