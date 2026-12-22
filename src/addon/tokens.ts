import { createHash } from 'node:crypto';
import { inTransaction, type Db } from '../db/index.js';
import type { MediaType } from '../providers/types.js';

export type TokenKind = 'hls' | 'play';

export interface TokenPayload {
  providerId: string;
  candidateId: string;
  imdbId: string;
  type: MediaType;
  /** The wanted languages when the token was issued; they select the same provider cache entry again. */
  languages: string[];
  /** HLS only: the language and quality the master is trimmed to. */
  language?: string;
  quality?: string | number;
  /** Generic addon provider only: its configured URLs select the same provider cache entry again. */
  addonUrls?: string[];
}

function canonical(kind: TokenKind, payload: TokenPayload): string {
  return JSON.stringify([
    kind,
    payload.providerId,
    payload.candidateId,
    payload.imdbId,
    payload.type,
    payload.languages,
    payload.language ?? null,
    payload.quality ?? null,
    payload.addonUrls ?? null,
  ]);
}

/**
 * Stable tokens for `/hls` and `/play`: the same candidate and trim parameters always give the same URL, so
 * AIOMetadata's 24 h cache never holds a URL that stopped resolving.
 */
const tokenId = (kind: TokenKind, payload: TokenPayload): string =>
  createHash('sha256').update(canonical(kind, payload)).digest('base64url').slice(0, 22);

export function createTokens(db: Db, now: () => number = () => Date.now()) {
  /** Tokens used since the last `takeTouched()`: the serving thread only remembers them, the indexer thread writes. */
  const touched = new Set<string>();
  return {
    /** The token a payload gets, without storing anything (the request path computes answers without writes). */
    compute: tokenId,
    issue(kind: TokenKind, payload: TokenPayload): string {
      const id = tokenId(kind, payload);
      const t = now();
      db.prepare(
        'INSERT INTO tokens (id, kind, payload, created_at, last_used) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_used = excluded.last_used',
      ).run(id, kind, JSON.stringify(payload), t, t);
      return id;
    },
    resolve(kind: TokenKind, id: string): TokenPayload | undefined {
      const row = db.prepare('SELECT payload FROM tokens WHERE id = ? AND kind = ?').get(id, kind) as
        { payload: string } | undefined;
      if (!row) return undefined;
      touched.add(id);
      return JSON.parse(row.payload) as TokenPayload;
    },
    /** The tokens `resolve` returned since the last call (for `touch`, possibly in another thread). */
    takeTouched(): string[] {
      const ids = [...touched];
      touched.clear();
      return ids;
    },
    /** Marks tokens as used now: one transaction, the write of the thread that owns the database writes. */
    touch(ids: readonly string[]): void {
      if (!ids.length) return;
      const update = db.prepare('UPDATE tokens SET last_used = ? WHERE id = ?');
      const t = now();
      inTransaction(db, () => {
        for (const id of ids) update.run(t, id);
      });
    },
    /** Removes tokens unused for `maxAgeDays`. */
    prune(maxAgeDays = 180): number {
      return Number(
        db.prepare('DELETE FROM tokens WHERE last_used < ?').run(now() - maxAgeDays * 86400_000).changes,
      );
    },
  };
}

export type Tokens = ReturnType<typeof createTokens>;
