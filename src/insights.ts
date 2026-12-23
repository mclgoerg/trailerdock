import { dayKey, hourKey } from './counters.js';
import { inTransaction, type Db } from './db/index.js';
import type { CandidateRecord, ProviderRunSummary } from './history/types.js';
import type { Candidate } from './providers/types.js';
import {
  HIDDEN_REASON,
  NOT_THIS_TITLE_COPY_REASON,
  NOT_THIS_TITLE_REASON,
  WRONG_LANGUAGE_COPY_REASON,
  WRONG_LANGUAGE_REASON,
} from './selection/curation.js';
import { selectTrailers, type SelectionSettings } from './selection/select.js';

export type NoneReason =
  | 'no_ids'
  | 'no_source'
  | 'only_youtube'
  | 'only_other_languages'
  | 'provider_failed'
  /** Served only because the last resort allows a trailer whose audio language no source states. */
  | 'language_unknown'
  /** The files there are were all hidden or marked by a person (at least one marked). */
  | 'removed_by_you';

const MARK_REASONS: ReadonlySet<string> = new Set([
  NOT_THIS_TITLE_REASON,
  NOT_THIS_TITLE_COPY_REASON,
  WRONG_LANGUAGE_REASON,
  WRONG_LANGUAGE_COPY_REASON,
]);
const dropReason = (c: CandidateRecord): string => (c.result.decision === 'dropped' ? c.result.reason : '');

/**
 * Why a title ended without a trailer in the wanted language. Language-agnostic: it looks at what the sources
 * returned, never at which language was wanted.
 */
export function classifyNone(input: {
  result: string;
  hasIds: boolean;
  providers: Pick<ProviderRunSummary, 'kind' | 'status' | 'incomplete'>[];
  candidates: CandidateRecord[];
}): NoneReason {
  const direct = input.candidates.filter((c) => c.candidate.url);
  const youtube = input.candidates.filter((c) => c.candidate.ytId && !c.candidate.url);
  const providerFailed = input.providers.some(
    (p) => p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout' || p.incomplete),
  );
  if (input.result === 'youtube-only') return 'only_youtube';
  if (providerFailed && !direct.length) return 'provider_failed';
  const reasons = direct.map(dropReason);
  if (
    reasons.some((r) => MARK_REASONS.has(r)) &&
    reasons.every((r) => MARK_REASONS.has(r) || r === HIDDEN_REASON)
  )
    return 'removed_by_you';
  if (direct.length) return 'only_other_languages';
  if (youtube.length) return 'only_youtube';
  if (!input.hasIds) return 'no_ids';
  return 'no_source';
}

export interface AnswerInput {
  ts: number;
  profileId: string;
  language: string;
  type: 'movie' | 'series';
  imdbId: string;
  title?: string;
  poster?: string;
  result: string;
  /** The index did not know the title yet (an empty answer): not a coverage sample. */
  miss: boolean;
  /** `hit` when every provider answer came from the cache. */
  cache: 'hit' | 'miss' | 'stale';
  hasIds: boolean;
  /** The none-reason when the caller already knows it (index mode stores it with the published answer). */
  reason?: NoneReason;
  providers: ProviderRunSummary[];
  candidates: CandidateRecord[];
}

const LATENCY_SAMPLES = 400;

export interface InsightsDeps {
  db: Db;
  now?: () => number;
}

export function createInsights({ db, now = () => Date.now() }: InsightsDeps) {
  const upCov = db.prepare(
    'INSERT INTO cov_day (day, profile_id, language, type, result, reason, n) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (day, profile_id, language, type, result, reason) DO UPDATE SET n = n + 1',
  );
  const upHour = db.prepare(
    'INSERT INTO agg_hour (hour, kind, n) VALUES (?, ?, 1) ON CONFLICT (hour, kind) DO UPDATE SET n = n + 1',
  );
  const upNone = db.prepare(
    `INSERT INTO none_titles (profile_id, imdb_id, type, language, title, poster, reason, n, first_ts, last_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (profile_id, imdb_id, type) DO UPDATE SET n = n + 1, last_ts = excluded.last_ts,
       reason = excluded.reason, language = excluded.language,
       title = COALESCE(excluded.title, title), poster = COALESCE(excluded.poster, poster)`,
  );
  const dropNone = db.prepare('DELETE FROM none_titles WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  const upProv = db.prepare(
    'INSERT INTO prov_day (day, provider, status, n, ms_sum) VALUES (?, ?, ?, 1, ?) ON CONFLICT (day, provider, status) DO UPDATE SET n = n + 1, ms_sum = ms_sum + excluded.ms_sum',
  );

  // ---- provider health ----------------------------------------------------------------------------------------
  const latencies = new Map<string, number[]>();
  const lastError = new Map<string, { at: number; message: string }>();
  const failingSince = new Map<string, number>();

  const percentile = (values: number[], q: number): number | undefined => {
    if (!values.length) return undefined;
    const a = [...values].sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(a.length * q))];
  };

  function record(a: AnswerInput): void {
    const day = dayKey(a.ts);
    const hour = hourKey(a.ts);
    upHour.run(hour, 'answer200');
    upHour.run(hour, a.cache === 'hit' ? 'warm' : 'cold');
    if (a.miss) return; // an empty answer for an unknown title is no coverage sample
    // A language-unknown answer has a file to play, but nothing in a language anyone can vouch for: it stays on the gap lists.
    const noTrailer = ['none', 'youtube-only', 'partial', 'provider-error', 'language-unknown'].includes(
      a.result,
    );
    const reason: string = noTrailer
      ? (a.reason ??
        classifyNone({
          result: a.result,
          hasIds: a.hasIds,
          providers: a.providers,
          candidates: a.candidates,
        }))
      : '';
    upCov.run(day, a.profileId, a.language, a.type, a.result, reason);
    if (noTrailer) {
      upNone.run(
        a.profileId,
        a.imdbId,
        a.type,
        a.language,
        a.title ?? null,
        a.poster ?? null,
        reason,
        a.ts,
        a.ts,
      );
    } else {
      dropNone.run(a.profileId, a.imdbId, a.type);
    }
  }

  return {
    /** One answered lookup: coverage, the none list and the hourly counters. */
    answer(a: AnswerInput): void {
      try {
        // The hourly counters, coverage and none list of one answer: one commit instead of five.
        inTransaction(db, () => record(a));
      } catch {
        // the aggregates must never fail an answer
      }
    },
    /** One provider run that really happened (not a cache hit). */
    provider(id: string, status: string, ms: number, error?: string): void {
      const t = now();
      try {
        upProv.run(dayKey(t), id, status, Math.round(ms));
      } catch {
        // never fail a run for its statistics
      }
      const ring = latencies.get(id) ?? [];
      ring.push(ms);
      if (ring.length > LATENCY_SAMPLES) ring.shift();
      latencies.set(id, ring);
      if (status === 'failed' || status === 'timeout') {
        if (error) lastError.set(id, { at: t, message: error.slice(0, 200) });
        failingSince.set(id, failingSince.get(id) ?? t);
      } else if (status === 'ok' || status === 'empty') {
        failingSince.delete(id);
      }
    },

    /** Providers that have been failing without a single success for `minutes`. */
    failingFor(minutes: number): { id: string; since: number }[] {
      const t = now();
      return [...failingSince]
        .filter(([, since]) => t - since >= minutes * 60_000)
        .map(([id, since]) => ({ id, since }));
    },

    providerHealth(days: number): {
      id: string;
      ok: number;
      empty: number;
      failed: number;
      timeout: number;
      skipped: number;
      successRate: number | null;
      errorRate: number | null;
      avgMs: number | null;
      p50: number | null;
      p95: number | null;
      lastError?: { at: number; message: string };
    }[] {
      const since = dayKey(now() - (days - 1) * 86400_000);
      const rows = db
        .prepare(
          'SELECT provider, status, SUM(n) AS n, SUM(ms_sum) AS ms FROM prov_day WHERE day >= ? GROUP BY provider, status',
        )
        .all(since) as { provider: string; status: string; n: number; ms: number }[];
      const ids = new Set([...rows.map((r) => r.provider), ...latencies.keys()]);
      return [...ids].sort().map((id) => {
        const by = (s: string) => Number(rows.find((r) => r.provider === id && r.status === s)?.n ?? 0);
        const ok = by('ok');
        const empty = by('empty');
        const failed = by('failed');
        const timeout = by('timeout');
        const ran = ok + empty + failed + timeout;
        const msTotal = rows.filter((r) => r.provider === id).reduce((n, r) => n + Number(r.ms), 0);
        const ring = latencies.get(id) ?? [];
        return {
          id,
          ok,
          empty,
          failed,
          timeout,
          skipped: by('skipped'),
          successRate: ran ? (ok + empty) / ran : null,
          errorRate: ran ? (failed + timeout) / ran : null,
          avgMs: ran ? Math.round(msTotal / ran) : null,
          p50: percentile(ring, 0.5) ?? null,
          p95: percentile(ring, 0.95) ?? null,
          ...(lastError.get(id) ? { lastError: lastError.get(id) } : {}),
        };
      });
    },

    coverage(days: number) {
      const since = dayKey(now() - (days - 1) * 86400_000);
      const rows = db
        .prepare(
          'SELECT profile_id AS profileId, language, type, result, reason, SUM(n) AS n FROM cov_day WHERE day >= ? GROUP BY profile_id, language, type, result, reason',
        )
        .all(since) as {
        profileId: string;
        language: string;
        type: string;
        result: string;
        reason: string;
        n: number;
      }[];
      const total = rows.reduce((n, r) => n + Number(r.n), 0);
      const sum = (pred: (r: (typeof rows)[number]) => boolean) =>
        rows.filter(pred).reduce((n, r) => n + Number(r.n), 0);
      const resultsOf = (pred: (r: (typeof rows)[number]) => boolean) => {
        const out: Record<string, number> = {};
        for (const r of rows.filter(pred)) out[r.result] = (out[r.result] ?? 0) + Number(r.n);
        return out;
      };
      const byKey = <K extends string>(key: (r: (typeof rows)[number]) => K) =>
        [...new Set(rows.map(key))]
          .sort()
          .map((k) => ({ key: k, total: sum((r) => key(r) === k), results: resultsOf((r) => key(r) === k) }));
      const reasons: Record<string, number> = {};
      for (const r of rows) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + Number(r.n);
      const profileKey = (r: (typeof rows)[number]) => `${r.profileId}\u0000${r.language}`;
      return {
        total,
        results: resultsOf(() => true),
        byType: byKey((r) => r.type as 'movie' | 'series'),
        byLanguage: byKey((r) => r.language),
        byProfile: [...new Set(rows.map(profileKey))].sort().map((k) => {
          const [profileId, language] = k.split('\u0000') as [string, string];
          return {
            profileId,
            language,
            total: sum((r) => profileKey(r) === k),
            results: resultsOf((r) => profileKey(r) === k),
          };
        }),
        noneReasons: reasons,
      };
    },

    topNone(limit = 20, days = 30) {
      return (
        db
          .prepare(
            'SELECT profile_id AS profileId, imdb_id AS imdbId, type, language, title, poster, reason, n, last_ts AS lastTs FROM none_titles WHERE last_ts >= ? AND NOT EXISTS (SELECT 1 FROM muted_titles m WHERE m.profile_id = none_titles.profile_id AND m.imdb_id = none_titles.imdb_id AND m.type = none_titles.type) ORDER BY n DESC, last_ts DESC LIMIT ?',
          )
          .all(now() - days * 86400_000, limit) as unknown as {
          profileId: string;
          imdbId: string;
          type: string;
          language: string;
          title: string | null;
          poster: string | null;
          reason: string | null;
          n: number;
          lastTs: number;
        }[]
      ).map((r) => ({ ...r, n: Number(r.n), lastTs: Number(r.lastTs) }));
    },

    aiometadata(hours = 48) {
      const since = hourKey(now() - hours * 3600_000);
      const rows = db
        .prepare('SELECT hour, kind, n FROM agg_hour WHERE hour >= ? ORDER BY hour')
        .all(since) as {
        hour: string;
        kind: string;
        n: number;
      }[];
      const byHour = new Map<string, Record<string, number>>();
      for (const r of rows) byHour.set(r.hour, { ...(byHour.get(r.hour) ?? {}), [r.kind]: Number(r.n) });
      const hoursOut = [...byHour].map(([hour, k]) => ({
        hour,
        answers: (k['answer200'] ?? 0) + (k['answer503'] ?? 0),
        cold: k['cold'] ?? 0,
        warm: k['warm'] ?? 0,
      }));
      const cold = hoursOut.reduce((n, h) => n + h.cold, 0);
      const warm = hoursOut.reduce((n, h) => n + h.warm, 0);
      return {
        hours: hoursOut,
        coldWarm: { cold, warm, warmShare: cold + warm ? warm / (cold + warm) : null },
      };
    },

    prune(): void {
      db.prepare(
        'DELETE FROM none_titles WHERE (profile_id, imdb_id, type) NOT IN (SELECT profile_id, imdb_id, type FROM none_titles ORDER BY last_ts DESC LIMIT 800)',
      ).run();
      db.prepare('DELETE FROM cov_day WHERE day < ?').run(dayKey(now() - 400 * 86400_000));
      db.prepare('DELETE FROM prov_day WHERE day < ?').run(dayKey(now() - 400 * 86400_000));
      db.prepare('DELETE FROM agg_hour WHERE hour < ?').run(hourKey(now() - 60 * 86400_000));
      db.prepare('DELETE FROM trailer_events WHERE ts < ?').run(now() - 180 * 86400_000);
    },
  };
}

export type Insights = ReturnType<typeof createInsights>;

/** Per source: published title/profile answers in the preferred language that only this source could give. */
export interface UniqueWins {
  days: number;
  /** When the numbers were computed. */
  at: number;
  /** Published preferred answers (title × profile) built within `days`. */
  preferred: number;
  /** Provider id → answers where it was the only source with eligible preferred audio. */
  byProvider: Record<string, number>;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * "Unique preferred wins" of every source over the last `days` (the 14-day review rule of the index-first plan). A
 * published preferred answer counts once for a source when it was the only source whose stored candidates would give a
 * trailer that starts in the profile's preferred language (the normal selection, fallback off). The work runs in short
 * slices off the request path and is cached; `get()` returns the last result (null until the first one is ready).
 */
export function createUniqueWins({
  db,
  settingsOf,
  days = 14,
  ttlMs = 10 * 60_000,
  sliceMs = 12,
  now = () => Date.now(),
}: {
  db: Db;
  settingsOf: (profileId: string) => SelectionSettings | undefined;
  days?: number;
  ttlMs?: number;
  sliceMs?: number;
  now?: () => number;
}) {
  let snapshot: UniqueWins | null = null;
  let running: Promise<UniqueWins> | undefined;

  async function compute(): Promise<UniqueWins> {
    const started = now();
    const answers = db
      .prepare(
        "SELECT profile_id AS profileId, imdb_id AS imdbId, type FROM idx_answers WHERE result = 'preferred' AND built_at >= ? ORDER BY imdb_id, type",
      )
      .all(started - days * 86400_000) as { profileId: string; imdbId: string; type: string }[];
    const candidatesOf = db.prepare(
      'SELECT provider_id, outcome FROM idx_candidates WHERE imdb_id = ? AND type = ?',
    );
    const byProvider: Record<string, number> = {};
    let preferred = 0;
    let slice = Date.now();
    for (let i = 0; i < answers.length;) {
      const { imdbId, type } = answers[i]!;
      const profiles: string[] = [];
      while (i < answers.length && answers[i]!.imdbId === imdbId && answers[i]!.type === type)
        profiles.push(answers[i++]!.profileId);
      const perProvider = new Map<string, Candidate[]>();
      for (const row of candidatesOf.all(imdbId, type) as { provider_id: string; outcome: string }[]) {
        try {
          const outcome = JSON.parse(row.outcome) as { candidates?: Candidate[] };
          if (outcome.candidates?.length)
            perProvider.set(row.provider_id, [
              ...(perProvider.get(row.provider_id) ?? []),
              ...outcome.candidates,
            ]);
        } catch {
          // a damaged row is no evidence
        }
      }
      for (const profileId of profiles) {
        const settings = settingsOf(profileId);
        if (!settings) continue;
        preferred += 1;
        const only = { ...settings, fallbackEnabled: false, maxTrailers: 1 };
        const eligible = [...perProvider].filter(([, candidates]) => {
          try {
            return selectTrailers(candidates, only).resultClass === 'preferred';
          } catch {
            return false;
          }
        });
        if (eligible.length === 1) {
          const id = eligible[0]![0];
          byProvider[id] = (byProvider[id] ?? 0) + 1;
        }
      }
      if (Date.now() - slice > sliceMs) {
        await yieldToLoop();
        slice = Date.now();
      }
    }
    return { days, at: now(), preferred, byProvider };
  }

  return {
    /** The cached numbers; starts a refresh in the background when they are missing or older than the TTL. */
    get(): UniqueWins | null {
      if (!running && (!snapshot || now() - snapshot.at > ttlMs)) {
        running = compute()
          .then((s) => (snapshot = s))
          .finally(() => (running = undefined));
        running.catch(() => undefined);
      }
      return snapshot;
    },
    /** Computes now and waits (tests, and the first page load that can afford it). */
    async refresh(): Promise<UniqueWins> {
      snapshot = await (running ?? compute());
      return snapshot;
    },
  };
}
