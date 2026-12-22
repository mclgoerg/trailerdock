import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/index.js';

const SESSION_COOKIE = 'td_session';
export const SESSION_TTL_MS = 7 * 86400_000;
/** A session never lives longer than this, however active it is, so group changes take effect. */
const SESSION_ABSOLUTE_MS = 24 * 3600_000;

/** `__Host-` binds the cookie to the exact host and `Path=/`; it needs `Secure`, so only over https. */
export const sessionCookieName = (secure: boolean): string =>
  secure ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE;
/** The sliding expiry is only written when the stored value is older than this. */
const TOUCH_AFTER_MS = 60_000;

export interface SessionUser {
  sub: string;
  name?: string;
  email?: string;
  groups: string[];
}

const hash = (id: string) => createHash('sha256').update(id).digest('hex');

export function createSessions(db: Db, secret: string, now: () => number = () => Date.now()) {
  const sign = (id: string) => createHmac('sha256', secret).update(`session:${id}`).digest('base64url');

  return {
    /** Creates a session and returns the cookie value `id.signature`. Only a hash of the id is stored. */
    create(user: SessionUser): string {
      const id = randomBytes(32).toString('base64url');
      const t = now();
      db.prepare(
        'INSERT INTO sessions (id_hash, sub, name, email, groups, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        hash(id),
        user.sub,
        user.name ?? null,
        user.email ?? null,
        JSON.stringify(user.groups),
        t,
        t,
        t + SESSION_TTL_MS,
      );
      return `${id}.${sign(id)}`;
    },

    /** The user behind a cookie value, or undefined for forged, unknown and expired sessions. Slides the expiry. */
    verify(cookie: string | undefined): SessionUser | undefined {
      if (!cookie) return undefined;
      const [id, signature, extra] = cookie.split('.');
      if (!id || !signature || extra !== undefined) return undefined;
      const expected = Buffer.from(sign(id));
      const given = Buffer.from(signature);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
      const row = db
        .prepare(
          'SELECT sub, name, email, groups, created_at, last_seen, expires_at FROM sessions WHERE id_hash = ?',
        )
        .get(hash(id)) as
        | {
            sub: string;
            name: string | null;
            email: string | null;
            groups: string;
            created_at: number;
            last_seen: number;
            expires_at: number;
          }
        | undefined;
      const t = now();
      if (!row || row.expires_at <= t || t - row.created_at > SESSION_ABSOLUTE_MS) return undefined;
      if (t - row.last_seen > TOUCH_AFTER_MS) {
        try {
          db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id_hash = ?').run(
            t,
            t + SESSION_TTL_MS,
            hash(id),
          );
        } catch {
          // The indexer thread holds the write lock: the slide happens on a later request.
        }
      }
      return {
        sub: row.sub,
        name: row.name ?? undefined,
        email: row.email ?? undefined,
        groups: JSON.parse(row.groups) as string[],
      };
    },

    destroy(cookie: string | undefined): void {
      const id = cookie?.split('.')[0];
      if (id) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hash(id));
    },

    purgeExpired(): number {
      // Sessions past the absolute limit can never verify again, however recently they were used.
      return Number(
        db
          .prepare('DELETE FROM sessions WHERE expires_at <= ? OR created_at <= ?')
          .run(now(), now() - SESSION_ABSOLUTE_MS).changes,
      );
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}
