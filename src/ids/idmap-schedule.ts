import type { IdMap } from './idmap.js';

/**
 * Keeps the central id map current from the indexer thread (the download, gunzip, insert and swap never run on the
 * serving thread): the image snapshot first when the table is empty, then a check every hour that acts only when the
 * daily check is due (`IdMap.isDue`: once per UTC day after 03:30, never during the warm-run window). A failure keeps
 * the last good map; the next hourly tick tries again.
 */
export function startIdMapRefresh(
  idMap: IdMap,
  options: { log: (line: string) => void; intervalMs?: number },
): () => void {
  let stopped = false;
  const check = async (): Promise<void> => {
    if (stopped || idMap.running() || !idMap.isDue()) return;
    try {
      const r = await idMap.refresh();
      options.log(`id map ${r.changed ? 'updated' : 'unchanged'}: ${r.rows} titles, ${idMap.size()} loaded`);
    } catch (error) {
      options.log(`id map refresh failed (the last good map stays in use): ${(error as Error).message}`);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  idMap
    .loadBundled()
    .catch((error: Error) => options.log(`bundled id map not loaded: ${error.message}`))
    .finally(() => {
      if (stopped) return;
      void check();
      timer = setInterval(() => void check(), options.intervalMs ?? 3600_000);
      timer.unref();
    });
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
