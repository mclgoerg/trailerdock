import type { Lifetime } from './cache/store.js';

const DAY = 86400;

/** `recent`: announced, upcoming, or released within 60 days (refreshed at least daily). */
export type Stage = 'recent' | 'new' | 'released' | 'old';

interface StageTtl {
  fresh: number;
  freshEmpty: number;
  keep: number;
}

/** TTLs by release stage, as in trailers-ng `resolve.js`. */
export const STAGE_TTL: Record<Stage, StageTtl> = {
  recent: { fresh: 1 * DAY, freshEmpty: 0.5 * DAY, keep: 30 * DAY },
  new: { fresh: 2 * DAY, freshEmpty: 0.5 * DAY, keep: 30 * DAY },
  released: { fresh: 7 * DAY, freshEmpty: 3 * DAY, keep: 60 * DAY },
  old: { fresh: 30 * DAY, freshEmpty: 14 * DAY, keep: 365 * DAY },
};

/**
 * `recent` = upcoming or released ≤ 60 days ago, `new` ≤ 180 days, `released` ≤ 2 years, else `old`. Unknown dates count
 * as `released`.
 */
export function stageOf(released: string | undefined, nowMs: number = Date.now()): Stage {
  const time = released ? Date.parse(released) : NaN;
  if (!Number.isFinite(time)) return 'released';
  const ageDays = (nowMs - time) / (DAY * 1000);
  if (ageDays <= 60) return 'recent'; // negative ages are upcoming titles
  if (ageDays <= 180) return 'new';
  if (ageDays <= 730) return 'released';
  return 'old';
}

export const EXPIRY_MARGIN_SEC = 600;

/**
 * Cache lifetime of a provider answer: stage TTL, capped by the earliest link expiry minus 10 minutes. When that
 * cap is already used up, nothing is stored.
 */
export function lifetimeFor(
  kind: 'ok' | 'empty' | 'failed' | 'partial' | 'refresh-failed',
  stage: Stage,
  expiries: (number | undefined)[],
  nowMs: number = Date.now(),
): Lifetime {
  const ttl = STAGE_TTL[stage];
  let life: Lifetime;
  if (kind === 'failed') life = { fresh: 60, keep: 60 };
  // Incomplete answers never get the stage TTL.
  else if (kind === 'partial') life = { fresh: 15 * 60, keep: 60 * 60 };
  else if (kind === 'refresh-failed') life = { fresh: 300, keep: ttl.keep };
  else life = { fresh: kind === 'empty' ? ttl.freshEmpty : ttl.fresh, keep: ttl.keep };

  const first = Math.min(...expiries.filter((e): e is number => typeof e === 'number'));
  if (Number.isFinite(first)) {
    const untilExpiry = first - nowMs / 1000;
    const fresh = Math.min(life.fresh, untilExpiry - EXPIRY_MARGIN_SEC);
    if (fresh <= 0) return { fresh: 0, keep: 0 };
    life = { fresh, keep: Math.min(life.keep, untilExpiry) };
  }
  return life;
}
