import type { Db } from '../db/index.js';
import { redactDeep } from '../log/redact.js';
import type { CandidateRecord, RequestRecord, RequestSummary } from './types.js';

const HISTORY_LIMIT = 3000;
/** Lookups of a warm run are kept in small numbers: they would otherwise flood the history. */
const QUEUED_LIMIT = 300;

interface Row {
  id: string;
  ts: number;
  profile_id: string;
  imdb_id: string;
  type: 'movie' | 'series';
  title: string | null;
  year: string | null;
  poster: string | null;
  result: RequestRecord['result'];
  partial: number;
  queued: number;
  chosen_provider: string | null;
  settings: string;
  providers: string;
  output: string;
  log: string;
}

export interface HistoryFilter {
  result?: string;
  provider?: string;
  /** Include the lookups of a warm run. Default: excluded. */
  queued?: boolean;
  limit?: number;
  offset?: number;
}

export function createHistory(db: Db, limit = HISTORY_LIMIT) {
  const insertRequest = db.prepare(
    `INSERT INTO requests (id, ts, profile_id, imdb_id, type, title, year, poster, result, partial, chosen_provider, settings, providers, output, log, queued)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertCandidate = db.prepare(
    'INSERT OR REPLACE INTO request_candidates (request_id, candidate_id, provider_id, decision, reason, rank, candidate) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  function toRecord(row: Row): Omit<RequestRecord, 'candidates'> {
    const settings = JSON.parse(row.settings) as RequestRecord['settings'];
    const output = JSON.parse(row.output) as RequestRecord['output'] & {
      profileName?: string;
      rerunOf?: string;
    };
    return {
      id: row.id,
      ts: row.ts,
      profileId: row.profile_id,
      profileName: output.profileName ?? row.profile_id,
      imdbId: row.imdb_id,
      type: row.type,
      title: row.title ?? undefined,
      year: row.year ?? undefined,
      poster: row.poster ?? undefined,
      result: row.result,
      partial: !!row.partial,
      ...(row.queued ? { queued: true } : {}),
      chosenProvider: row.chosen_provider ?? undefined,
      settings,
      providers: JSON.parse(row.providers) as RequestRecord['providers'],
      output: {
        trailerStreams: output.trailerStreams,
        trailerCount: output.trailerCount,
        cacheControl: output.cacheControl,
      },
      log: row.log,
      rerunOf: output.rerunOf,
    };
  }

  /** The rows of a list page, one per step (so a caller can give the event loop a turn between them), then the page. */
  function* summaries(filter: HistoryFilter): Generator<void, { items: RequestSummary[]; total: number }> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (!filter.queued) where.push('r.queued = 0');
    if (filter.result) {
      where.push('r.result = ?');
      params.push(filter.result);
    }
    if (filter.provider) {
      where.push(
        'EXISTS (SELECT 1 FROM request_candidates c WHERE c.request_id = r.id AND c.provider_id = ?)',
      );
      params.push(filter.provider);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM requests r ${clause}`).get(...params) as { n: number }).n,
    );
    const rows = db
      .prepare(
        // A summary leaves out the settings and the log (the widest columns); toRecord only needs them to exist.
        `SELECT r.id, r.ts, r.profile_id, r.imdb_id, r.type, r.title, r.year, r.poster, r.result, r.partial, r.queued,
                r.chosen_provider, '{}' AS settings, r.providers, r.output, '' AS log
           FROM requests r ${clause} ORDER BY r.ts DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, Math.min(filter.limit ?? 50, 200), filter.offset ?? 0) as unknown as Row[];
    const chosenOf = db.prepare(
      "SELECT candidate FROM request_candidates WHERE request_id = ? AND decision = 'selected' ORDER BY rank LIMIT 1",
    );
    const items: RequestSummary[] = [];
    for (const row of rows) {
      const { settings: _settings, log: _log, ...rest } = toRecord(row);
      void _settings;
      void _log;
      const chosenRow = chosenOf.get(row.id) as { candidate: string } | undefined;
      const chosen = chosenRow ? (JSON.parse(chosenRow.candidate) as CandidateRecord) : undefined;
      items.push({
        ...rest,
        chosen:
          chosen && chosen.result.decision === 'selected'
            ? {
                providerId: chosen.candidate.providerId,
                language: chosen.result.language,
                evidence: chosen.candidate.audio[0]?.evidence ?? 'unknown',
                height: chosen.result.height ?? chosen.candidate.height,
                sourceHeight: chosen.candidate.height,
                mode: chosen.result.mode,
                fallback: rest.result === 'fallback',
              }
            : undefined,
      });
      yield;
    }
    return { items, total };
  }

  return {
    /** Stores a request. Every URL and text passes through the redaction before it reaches the database. */
    record(request: RequestRecord): void {
      const safe = redactDeep(request);
      db.exec('BEGIN');
      try {
        insertRequest.run(
          safe.id,
          safe.ts,
          safe.profileId,
          safe.imdbId,
          safe.type,
          safe.title ?? null,
          safe.year ?? null,
          safe.poster ?? null,
          safe.result,
          safe.partial ? 1 : 0,
          safe.chosenProvider ?? null,
          JSON.stringify(safe.settings),
          JSON.stringify(safe.providers),
          JSON.stringify({ ...safe.output, profileName: safe.profileName, rerunOf: safe.rerunOf }),
          safe.log,
          safe.queued ? 1 : 0,
        );
        for (const [i, c] of safe.candidates.entries()) {
          insertCandidate.run(
            safe.id,
            c.candidate.id,
            c.candidate.providerId,
            c.result.decision,
            c.result.decision === 'dropped' ? c.result.reason : null,
            c.result.decision === 'selected' ? c.result.n : i + 1000,
            JSON.stringify(c),
          );
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      this.prune();
    },

    get(id: string): RequestRecord | undefined {
      const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Row | undefined;
      if (!row) return undefined;
      const candidates = (
        db.prepare('SELECT candidate FROM request_candidates WHERE request_id = ? ORDER BY rank').all(id) as {
          candidate: string;
        }[]
      ).map((r) => JSON.parse(r.candidate) as CandidateRecord);
      return { ...toRecord(row), candidates };
    },

    list(filter: HistoryFilter = {}): { items: RequestSummary[]; total: number } {
      const walk = summaries(filter);
      let step = walk.next();
      while (!step.done) step = walk.next();
      return step.value;
    },

    /** `list` with `yieldIfDue()` awaited after every row: each one reads its stored candidate, a cold-cache disk read. */
    async listSliced(
      filter: HistoryFilter,
      yieldIfDue: () => Promise<void>,
    ): Promise<{ items: RequestSummary[]; total: number }> {
      const walk = summaries(filter);
      let step = walk.next();
      while (!step.done) {
        await yieldIfDue();
        step = walk.next();
      }
      return step.value;
    },

    count(): number {
      return Number((db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n);
    },

    /** Keeps the newest `limit` regular requests and the newest `QUEUED_LIMIT` queued ones. */
    prune(): number {
      let removed = 0;
      for (const [queued, keep] of [
        [0, limit],
        [1, QUEUED_LIMIT],
      ] as const) {
        const cut = db
          .prepare('SELECT ts FROM requests WHERE queued = ? ORDER BY ts DESC LIMIT 1 OFFSET ?')
          .get(queued, keep - 1) as { ts: number } | undefined;
        if (!cut) continue;
        const old = db.prepare('SELECT id FROM requests WHERE queued = ? AND ts < ?').all(queued, cut.ts) as {
          id: string;
        }[];
        for (const { id } of old) {
          db.prepare('DELETE FROM request_candidates WHERE request_id = ?').run(id);
          db.prepare('DELETE FROM requests WHERE id = ?').run(id);
        }
        removed += old.length;
      }
      return removed;
    },
  };
}

export type History = ReturnType<typeof createHistory>;
