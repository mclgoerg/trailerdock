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

  // Share per profile and language: the one overall number would hide that profiles want different languages.
  const nameOfProfile = db.prepare('SELECT name FROM profiles WHERE id = ?');
  const nameFromHistory = db.prepare(
    "SELECT json_extract(output, '$.profileName') AS name FROM requests WHERE profile_id = ? ORDER BY ts DESC LIMIT 1",
  );
  const profiles = (
    db
      .prepare(
        `SELECT profile_id AS profileId,
                json_extract(settings, '$.preferredLanguage') AS language,
                COUNT(*) AS total,
                SUM(result = 'preferred') AS preferred
           FROM requests WHERE ts >= ? AND queued = 0 GROUP BY profile_id, language ORDER BY total DESC, profile_id`,
      )
      .all(since) as { profileId: string; language: string | null; total: number; preferred: number }[]
  ).map((r): ProfileShare => {
    // A deleted profile keeps the name its history rows carry.
    const name =
      (nameOfProfile.get(r.profileId) as { name: string } | undefined)?.name ??
      (nameFromHistory.get(r.profileId) as { name: string | null } | undefined)?.name ??
      r.profileId;
    return {
      profileId: r.profileId,
      name,
      language: r.language ?? '',
      total: Number(r.total),
      preferred: Number(r.preferred),
      share: Number(r.preferred) / Number(r.total),
    };
  });
  const languageTotals = new Map<string, number>();
  for (const p of profiles)
    if (p.language) languageTotals.set(p.language, (languageTotals.get(p.language) ?? 0) + p.total);
  const preferredLanguage = [...languageTotals].sort((a, b) => b[1] - a[1])[0]?.[0];

  // Newest delivery per title (any profile), with the selected candidate #1.
  const recent = (
    db
      .prepare(
        `WITH delivered AS (
           SELECT id, MAX(ts) AS ts, imdb_id FROM requests
            WHERE ts >= ? AND result IN ('preferred', 'fallback') GROUP BY imdb_id
         )
         SELECT r.id, r.ts, r.imdb_id, r.type, r.title, r.year, r.result,
                json_extract(r.output, '$.profileName') AS profileName,
                json_extract(r.output, '$.trailerStreams[0].url') AS url,
                json_extract(r.output, '$.trailerCount') AS trailerCount,
                c.candidate
           FROM delivered d
           JOIN requests r ON r.id = d.id
           JOIN request_candidates c ON c.request_id = d.id AND c.decision = 'selected' AND c.rank = 1
          ORDER BY d.ts DESC LIMIT ?`,
      )
      .all(since, RECENT_LIMIT) as {
      id: string;
      ts: number;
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
  // One pass: the page of entries and, via COUNT() OVER (), how many exceptions exist in total.
  const attentionRows = db
    .prepare(
      `WITH latest AS (${newestPerTitle}),
            open AS (SELECT id, ts, COUNT(*) OVER () AS total FROM latest WHERE result != 'preferred')
       SELECT r.*, o.total AS total FROM open o JOIN requests r ON r.id = o.id ORDER BY o.ts DESC LIMIT ?`,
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
 * Runs answered from the provider cache are not counted again.
 */
export function addonStats(db: Db, now: number = Date.now()): AddonStat[] {
  const rows = db
    .prepare(
      `SELECT json_extract(a.value, '$.host') AS host,
              COUNT(*) AS runs,
              SUM(json_extract(a.value, '$.direct')) AS direct,
              SUM(json_extract(a.value, '$.youtube')) AS youtube,
              AVG(json_extract(a.value, '$.durationMs')) AS avgMs,
              SUM(json_extract(a.value, '$.status') != 'ok') AS failed
         FROM requests r, json_each(r.providers) p, json_each(p.value, '$.addons') a
        WHERE r.ts >= ?
          AND json_extract(p.value, '$.providerId') = 'stremio-addon'
          AND COALESCE(json_extract(p.value, '$.cached'), 0) = 0
        GROUP BY host
        ORDER BY host`,
    )
    .all(now - RANGE_MS['7d']) as {
    host: string;
    runs: number;
    direct: number;
    youtube: number;
    avgMs: number;
    failed: number;
  }[];
  return rows.map((r) => ({
    host: r.host,
    runs: Number(r.runs),
    direct: Number(r.direct ?? 0),
    youtube: Number(r.youtube ?? 0),
    avgMs: Math.round(Number(r.avgMs ?? 0)),
    failed: Number(r.failed ?? 0),
  }));
}
