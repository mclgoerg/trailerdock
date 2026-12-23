import type { Db } from '../db/index.js';
import { languageName } from '../addon/output.js';
import type { ProviderRunSummary, RequestRecord } from './types.js';

export type StatsRange = '24h' | '7d';

export const RANGE_MS: Record<StatsRange, number> = { '24h': 24 * 3600_000, '7d': 7 * 86400_000 };

interface DeliveredItem {
  id: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  year?: string;
  /** Profile that asked. */
  profileId: string;
  profileName?: string;
  ts: number;
  result: 'preferred' | 'fallback';
  language: string;
  evidence: string;
  /** Delivered height. */
  height?: number;
  providerId: string;
  /** Container of the source candidate (a `/play` URL does not reveal it). */
  container?: 'hls' | 'mp4' | 'webm';
  /** The exact URL of trailer #1 as served in `trailerStreams`. */
  url: string;
  trailerCount: number;
}

interface AttentionItem {
  id: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  year?: string;
  profileName?: string;
  ts: number;
  result: RequestRecord['result'];
  /** Plain-language reason. */
  reason: string;
}

export interface Stats {
  range: StatsRange;
  since: number;
  total: number;
  preferred: number;
  /** 0..1, null without requests. */
  preferredShare: number | null;
  /** Most common preferred language of the requests in the range (BCP-47). */
  preferredLanguage?: string;
  /** Preferred-language share per profile and language. */
  profiles: ProfileShare[];
  fallbacks: number;
  misses: number;
  youtubeOnly: number;
  providerErrors: number;
  languageUnknown: number;
  partial: number;
  recent: DeliveredItem[];
  attention: AttentionItem[];
  attentionTotal: number;
  /** Titles whose newest request in the range did not get the preferred language, per result class. */
  attentionByCause: Record<string, number>;
}

interface Row {
  id: string;
  ts: number;
  imdb_id: string;
  type: 'movie' | 'series';
  title: string | null;
  year: string | null;
  result: RequestRecord['result'];
  partial: number;
  profile_id: string;
  settings: string;
  providers: string;
  output: string;
}

const RECENT_LIMIT = 12;
const ATTENTION_LIMIT = 8;

/** One sentence a person understands: what went wrong and what was served instead. */
export function reasonFor(
  result: RequestRecord['result'],
  settings: { preferredLanguage: string; fallbackEnabled: boolean; fallbackLanguages: string[] },
  providers: ProviderRunSummary[],
  chosenLanguage?: string,
): string {
  const wanted = languageName(settings.preferredLanguage);
  const failed = providers.find(
    (p) => p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout'),
  );
  switch (result) {
    case 'fallback':
      return `No ${wanted} trailer found. Served ${chosenLanguage ? languageName(chosenLanguage) : 'a fallback language'} instead.`;
    case 'youtube-only':
      return `Only YouTube trailers exist in ${wanted}, and those cannot play directly.`;
    case 'provider-error':
      return failed
        ? `${failed.label.split(' (')[0]} ${failed.status === 'timeout' ? 'timed out' : 'failed'}${failed.error ? `: ${failed.error}` : ''}, and nothing else matched.`
        : 'A provider failed and nothing else matched.';
    case 'partial':
      return 'The lookup did not finish. The title is looked up again in the background.';
    case 'language-unknown':
      return `No ${wanted} trailer found. Served one whose audio language no source states (last resort).`;
    case 'none':
      return settings.fallbackEnabled
        ? `No trailer in ${wanted} or the fallback languages.`
        : `No ${wanted} trailer found, and fallback is off.`;
    default:
      return '';
  }
}

interface ProfileShare {
  profileId: string;
  name: string;
  language: string;
  total: number;
  preferred: number;
  /** 0..1 */
  share: number;
}

/**
 * Counts, the latest deliveries and the exceptions of the history since a point in time. Everything is aggregated in
 * SQL (GROUP BY, window functions, `json_extract`): no row is loaded that does not end up in the answer.
 */
export function computeStats(db: Db, range: StatsRange, now: number = Date.now()): Stats {
  const since = now - RANGE_MS[range];

  const byResult = Object.fromEntries(
    (
      db
        .prepare('SELECT result, COUNT(*) AS n FROM requests WHERE ts >= ? AND queued = 0 GROUP BY result')
        .all(since) as {
        result: string;
        n: number;
      }[]
    ).map((r) => [r.result, Number(r.n)]),
  ) as Record<string, number>;
  const total = Object.values(byResult).reduce((a, b) => a + b, 0);
  const count = (result: RequestRecord['result']) => byResult[result] ?? 0;

  // Share per profile and language: the one overall number would hide that profiles want different languages. The counts come
  // from the covering `requests_stats` index (no wide history row is read); the language is the profile's current one, or
  // for a deleted profile the one its newest history row carries.
  const languageOfProfile = db.prepare(
    "SELECT json_extract(settings, '$.preferredLanguage') AS language FROM profiles WHERE id = ?",
  );
  const languageFromHistory = db.prepare(
    "SELECT json_extract(settings, '$.preferredLanguage') AS language FROM requests WHERE profile_id = ? ORDER BY ts DESC LIMIT 1",
  );
  const nameOfProfile = db.prepare('SELECT name FROM profiles WHERE id = ?');
  const nameFromHistory = db.prepare(
    "SELECT json_extract(output, '$.profileName') AS name FROM requests WHERE profile_id = ? ORDER BY ts DESC LIMIT 1",
  );
  const profiles = (
    db
      .prepare(
        `SELECT profile_id AS profileId, COUNT(*) AS total, SUM(result = 'preferred') AS preferred
           FROM requests INDEXED BY requests_stats WHERE ts >= ? AND queued = 0 GROUP BY profile_id ORDER BY total DESC, profile_id`,
      )
      .all(since) as { profileId: string; total: number; preferred: number }[]
  ).map((r): ProfileShare => {
    const language =
      (languageOfProfile.get(r.profileId) as { language: string | null } | undefined)?.language ??
      (languageFromHistory.get(r.profileId) as { language: string | null } | undefined)?.language ??
      null;
    // A deleted profile keeps the name its history rows carry.
    const name =
      (nameOfProfile.get(r.profileId) as { name: string } | undefined)?.name ??
      (nameFromHistory.get(r.profileId) as { name: string | null } | undefined)?.name ??
      r.profileId;
    return {
      profileId: r.profileId,
      name,
      language: language ?? '',
      total: Number(r.total),
      preferred: Number(r.preferred),
      share: Number(r.preferred) / Number(r.total),
    };
  });
  const languageTotals = new Map<string, number>();
  for (const p of profiles)
    if (p.language) languageTotals.set(p.language, (languageTotals.get(p.language) ?? 0) + p.total);
  const preferredLanguage = [...languageTotals].sort((a, b) => b[1] - a[1])[0]?.[0];

  // Newest delivery per title (any profile), with the selected candidate #1. Only the newest few titles take the join with the
  // stored candidates (a cold page cache would otherwise read that of every delivery in the range); a few more than needed
  // cover titles without a selected candidate.
  const recent = (
    db
      .prepare(
        `WITH delivered AS (
           SELECT id, MAX(ts) AS ts, imdb_id FROM requests INDEXED BY requests_stats
            WHERE ts >= ? AND result IN ('preferred', 'fallback') GROUP BY imdb_id ORDER BY ts DESC LIMIT ?
         )
         SELECT r.id, r.ts, r.profile_id, r.imdb_id, r.type, r.title, r.year, r.result,
                json_extract(r.output, '$.profileName') AS profileName,
                json_extract(r.output, '$.trailerStreams[0].url') AS url,
                json_extract(r.output, '$.trailerCount') AS trailerCount,
                c.candidate
           FROM delivered d
           JOIN requests r ON r.id = d.id
           JOIN request_candidates c ON c.request_id = d.id AND c.decision = 'selected' AND c.rank = 1
          ORDER BY d.ts DESC LIMIT ?`,
      )
      .all(since, RECENT_LIMIT * 4, RECENT_LIMIT) as {
      id: string;
      ts: number;
      profile_id: string;
      imdb_id: string;
      type: 'movie' | 'series';
      title: string | null;
      year: string | null;
      result: 'preferred' | 'fallback';
      profileName: string | null;
      url: string;
      trailerCount: number | null;
      candidate: string;
    }[]
  ).map((row): DeliveredItem => {
    const { candidate, result: decision } = JSON.parse(row.candidate) as {
      candidate: {
        providerId: string;
        container?: 'hls' | 'mp4' | 'webm';
        height?: number;
        audio: { evidence: string }[];
      };
      result: { language?: string; height?: number };
    };
    return {
      id: row.id,
      imdbId: row.imdb_id,
      type: row.type,
      title: row.title ?? undefined,
      year: row.year ?? undefined,
      profileId: row.profile_id,
      profileName: row.profileName ?? undefined,
      ts: row.ts,
      result: row.result,
      language: decision.language ?? '',
      evidence: candidate.audio[0]?.evidence ?? 'unknown',
      height: decision.height ?? candidate.height,
      providerId: candidate.providerId,
      container: candidate.container,
      url: row.url,
      trailerCount: row.trailerCount ?? 1,
    };
  });

  // Needs attention: the newest request per profile and title, unless that one succeeded (a title that works again
  // is no longer an exception).
  // GROUP BY + MAX(ts): SQLite returns the bare `id` and `result` of the newest row of each group, and a covering index
  // (profile_id, imdb_id, ts, result) answers it without touching the table.
  const newestPerTitle = `SELECT id, MAX(ts) AS ts, result FROM requests WHERE ts >= ? AND queued = 0 GROUP BY profile_id, imdb_id`;
  const chosenOf = db.prepare(
    "SELECT json_extract(candidate, '$.result.language') AS language FROM request_candidates WHERE request_id = ? AND decision = 'selected' AND rank = 1",
  );
  // One pass: the page of entries and, via COUNT() OVER (), how many exceptions exist in total. Only the page joins the wide
  // history rows (the count needs every open title, not its row).
  const attentionRows = db
    .prepare(
      `WITH latest AS (${newestPerTitle}),
            open AS (SELECT id, ts, COUNT(*) OVER () AS total FROM latest WHERE result != 'preferred')
       SELECT r.id, r.ts, r.imdb_id, r.type, r.title, r.year, r.result, r.settings, r.providers, r.output, o.total AS total FROM (SELECT * FROM open ORDER BY ts DESC LIMIT ?) o JOIN requests r ON r.id = o.id ORDER BY o.ts DESC`,
    )
    .all(since, ATTENTION_LIMIT) as unknown as (Row & { total: number })[];
  const attentionTotal = attentionRows.length ? Number(attentionRows[0]!.total) : 0;
  const attentionByCause = Object.fromEntries(
    (
      db
        .prepare(
          `WITH latest AS (${newestPerTitle}) SELECT result, COUNT(*) AS n FROM latest WHERE result != 'preferred' GROUP BY result`,
        )
        .all(since) as { result: string; n: number }[]
    ).map((r) => [r.result, Number(r.n)]),
  );
  const attention = attentionRows.map((row): AttentionItem => {
    const chosen =
      row.result === 'fallback'
        ? (chosenOf.get(row.id) as { language: string | null } | undefined)
        : undefined;
    return {
      id: row.id,
      imdbId: row.imdb_id,
      type: row.type,
      title: row.title ?? undefined,
      year: row.year ?? undefined,
      profileName: (JSON.parse(row.output) as { profileName?: string }).profileName,
      ts: row.ts,
      result: row.result,
      reason: reasonFor(
        row.result,
        JSON.parse(row.settings) as Parameters<typeof reasonFor>[1],
        JSON.parse(row.providers) as ProviderRunSummary[],
        chosen?.language ?? undefined,
      ),
    };
  });

  return {
    range,
    since,
    total,
    preferred: count('preferred'),
    preferredShare: total ? count('preferred') / total : null,
    preferredLanguage,
    profiles,
    fallbacks: count('fallback'),
    misses: count('none'),
    youtubeOnly: count('youtube-only'),
    providerErrors: count('provider-error'),
    languageUnknown: count('language-unknown'),
    partial: count('partial'),
    recent,
    attention,
    attentionTotal,
    attentionByCause,
  };
}

export interface AddonStat {
  host: string;
  runs: number;
  /** Entries that are directly playable vs. YouTube ids or links only. */
  direct: number;
  youtube: number;
  avgMs: number;
  /** Runs that failed or ran into the addon's time budget. */
  failed: number;
}

/**
 * Per-addon numbers of the generic addon provider over the last 7 days, from the providers column of the history.
 * Runs answered from the provider cache are not counted again. The wide `providers` column is read one row at a time with
 * `yieldIfDue()` between rows (the history spans most of the file, so a cold page cache would otherwise hold the event
 * loop for seconds); the newest ids come from the narrow `requests_ts` index.
 */
export async function addonStats(
  db: Db,
  now: number = Date.now(),
  yieldIfDue: () => Promise<void> = async () => {},
): Promise<AddonStat[]> {
  const ids = db.prepare('SELECT id FROM requests WHERE ts >= ?').all(now - RANGE_MS['7d']) as {
    id: string;
  }[];
  const providersOf = db.prepare('SELECT providers FROM requests WHERE id = ?');
  const perHost = new Map<
    string,
    { runs: number; direct: number; youtube: number; ms: number; timed: number; failed: number }
  >();
  for (const { id } of ids) {
    const row = providersOf.get(id) as { providers: string } | undefined;
    if (!row) continue;
    for (const provider of JSON.parse(row.providers) as {
      providerId: string;
      cached?: boolean;
      addons?: { host: string; direct?: boolean; youtube?: boolean; durationMs?: number; status?: string }[];
    }[]) {
      if (provider.providerId !== 'stremio-addon' || provider.cached) continue;
      for (const addon of provider.addons ?? []) {
        const stat = perHost.get(addon.host) ?? {
          runs: 0,
          direct: 0,
          youtube: 0,
          ms: 0,
          timed: 0,
          failed: 0,
        };
        stat.runs += 1;
        stat.direct += Number(addon.direct ?? 0);
        stat.youtube += Number(addon.youtube ?? 0);
        if (typeof addon.durationMs === 'number') {
          stat.ms += addon.durationMs;
          stat.timed += 1;
        }
        if (addon.status !== undefined && addon.status !== 'ok') stat.failed += 1;
        perHost.set(addon.host, stat);
      }
    }
    await yieldIfDue();
  }
  return [...perHost]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([host, r]) => ({
      host,
      runs: r.runs,
      direct: r.direct,
      youtube: r.youtube,
      avgMs: r.timed ? Math.round(r.ms / r.timed) : 0,
      failed: r.failed,
    }));
}
