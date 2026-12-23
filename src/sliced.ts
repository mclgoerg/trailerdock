const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A `yieldIfDue()` that hands the event loop a turn whenever `sliceMs` have passed since the last one. */
export function sliceScheduler(sliceMs = 12): () => Promise<void> {
  let slice = Date.now();
  return async () => {
    if (Date.now() - slice < sliceMs) return;
    await yieldToLoop();
    slice = Date.now();
  };
}

/**
 * A cached result computed in short slices on the serving thread: `compute` calls `yieldIfDue()` between small units of
 * work and the event loop gets a turn whenever `sliceMs` have passed, so a cold page cache costs the one caller a slow
 * answer instead of stalling every request. A fresh value is returned at once, a stale one is returned at once while a
 * refresh runs, and concurrent callers share one computation. A failed computation is not cached.
 */
export function createSlicedCache<T>({
  compute,
  ttlMs,
  sliceMs = 12,
  now = () => Date.now(),
}: {
  compute: (yieldIfDue: () => Promise<void>) => Promise<T>;
  ttlMs: number;
  sliceMs?: number;
  now?: () => number;
}) {
  let snapshot: { at: number; value: T } | undefined;
  let running: Promise<T> | undefined;

  function start(): Promise<T> {
    running = compute(sliceScheduler(sliceMs))
      .then((value) => {
        snapshot = { at: now(), value };
        return value;
      })
      .finally(() => (running = undefined));
    return running;
  }

  return {
    async get(): Promise<T> {
      if (snapshot && now() - snapshot.at < ttlMs) return snapshot.value;
      const pending = running ?? start();
      if (!snapshot) return pending;
      pending.catch(() => undefined);
      return snapshot.value;
    },
    /** Drops the cached value (tests, and after a change the next read must see). */
    clear(): void {
      snapshot = undefined;
    },
  };
}
