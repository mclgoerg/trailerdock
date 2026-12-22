import { retryBusy, type Db } from './db/index.js';
import { redactText } from './log/redact.js';

export interface AlertEvent {
  /** `cloudflare`, `provider_down`, `justwatch_breaker`, `idmap_stale`, `new_trailers`, `test`. */
  kind: string;
  /** Same key within the quiet period = the same alert (not sent again). */
  key: string;
  title: string;
  body: string;
}

export interface AlertRow {
  id: number;
  ts: number;
  kind: string;
  key: string;
  title: string;
  body: string;
  /** `pending` (waiting for a transport), `sent`, `failed` (gave up), `local` (no transport configured: shown only). */
  state: 'pending' | 'sent' | 'failed' | 'local';
  attempts: number;
  lastError?: string;
  sentAt?: number;
}

export interface AlertTransport {
  name: string;
  send(event: { title: string; body: string }): Promise<void>;
}

export interface AlertsOptions {
  /** Same key again within this time is dropped (default 6 h). */
  quietMs?: number;
  /** Delivery attempts before an alert is given up (default 5). */
  maxAttempts?: number;
  now?: () => number;
  log?: (line: string) => void;
}

const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 2 * 3600_000];

/**
 * Alerts: a persistent outbox in SQLite with dedup, a quiet period and retries. Transports are optional; without one
 * every alert is recorded as `local` and only shows on the Insights page. Nothing is ever sent on its own in tests.
 */
export function createAlerts(db: Db, transports: AlertTransport[], options: AlertsOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const quietMs = options.quietMs ?? 6 * 3600_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const log = options.log ?? (() => {});
  const insert = db.prepare(
    'INSERT INTO alerts (ts, kind, key, title, body, state, attempts, next_try) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
  );
  const recent = db.prepare('SELECT id FROM alerts WHERE key = ? AND ts > ? LIMIT 1');
  const due = db.prepare(
    "SELECT * FROM alerts WHERE state = 'pending' AND next_try <= ? ORDER BY ts LIMIT 20",
  );
  const mark = db.prepare(
    'UPDATE alerts SET state = ?, attempts = ?, next_try = ?, last_error = ?, sent_at = ? WHERE id = ?',
  );
  let flushing = false;

  const toRow = (r: Record<string, unknown>): AlertRow => ({
    id: Number(r['id']),
    ts: Number(r['ts']),
    kind: String(r['kind']),
    key: String(r['key']),
    title: String(r['title']),
    body: String(r['body']),
    state: r['state'] as AlertRow['state'],
    attempts: Number(r['attempts']),
    ...(r['last_error'] ? { lastError: String(r['last_error']) } : {}),
    ...(r['sent_at'] ? { sentAt: Number(r['sent_at']) } : {}),
  });

  async function deliver(row: AlertRow): Promise<void> {
    let lastError: string | undefined;
    try {
      for (const t of transports) await t.send({ title: row.title, body: row.body });
      mark.run('sent', row.attempts + 1, 0, null, now(), row.id);
      return;
    } catch (error) {
      lastError = redactText((error as Error).message);
    }
    const attempts = row.attempts + 1;
    if (attempts >= maxAttempts) {
      mark.run('failed', attempts, 0, lastError ?? null, null, row.id);
      log(`alert #${row.id} (${row.kind}) given up after ${attempts} attempts: ${lastError}`);
    } else {
      mark.run(
        'pending',
        attempts,
        now() + (BACKOFF_MS[attempts - 1] ?? 2 * 3600_000),
        lastError ?? null,
        null,
        row.id,
      );
    }
  }

  return {
    /** Records an alert; false when the same key was raised inside the quiet period (dedup). */
    raise(event: AlertEvent): boolean {
      if (recent.get(event.key, now() - quietMs)) return false;
      const title = redactText(event.title);
      const body = redactText(event.body);
      insert.run(now(), event.kind, event.key, title, body, transports.length ? 'pending' : 'local', 0);
      log(`alert (${event.kind}): ${title}`);
      return true;
    },
    /** A test alert: ignores dedup, goes out through every configured transport, once, when asked. */
    async sendTest(): Promise<AlertRow> {
      const t = now();
      const res = await retryBusy(() =>
        insert.run(
          t,
          'test',
          `test:${t}`,
          'TrailerDock test alert',
          'This is a test alert from the Insights page.',
          transports.length ? 'pending' : 'local',
          0,
        ),
      );
      const row = toRow(
        db.prepare('SELECT * FROM alerts WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<
          string,
          unknown
        >,
      );
      if (transports.length) await deliver(row);
      return toRow(db.prepare('SELECT * FROM alerts WHERE id = ?').get(row.id) as Record<string, unknown>);
    },
    /** Delivers what is due (retries with backoff). */
    async flush(): Promise<number> {
      if (flushing || !transports.length) return 0;
      flushing = true;
      try {
        let n = 0;
        for (const r of due.all(now())) {
          await deliver(toRow(r as Record<string, unknown>));
          n += 1;
        }
        return n;
      } finally {
        flushing = false;
      }
    },
    last(limit = 20): AlertRow[] {
      return (
        db.prepare('SELECT * FROM alerts ORDER BY ts DESC, id DESC LIMIT ?').all(limit) as Record<
          string,
          unknown
        >[]
      ).map(toRow);
    },
    counts(): Record<string, number> {
      const out: Record<string, number> = { pending: 0, sent: 0, failed: 0, local: 0 };
      for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM alerts GROUP BY state').all() as {
        state: string;
        n: number;
      }[])
        out[r.state] = Number(r.n);
      return out;
    },
    transports: (): string[] => transports.map((t) => t.name),
    /** Drops alerts older than 30 days. */
    prune(): void {
      db.prepare('DELETE FROM alerts WHERE ts < ?').run(now() - 30 * 86400_000);
    },
  };
}

export type Alerts = ReturnType<typeof createAlerts>;

/** Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`): disabled when either is unset. A minimal transport. */
export function createTelegramTransport(
  config: { token: string; chatId: string },
  post: (url: string, body: string) => Promise<{ status: number }>,
): AlertTransport | undefined {
  if (!config.token || !config.chatId) return undefined;
  return {
    name: 'telegram',
    async send({ title, body }) {
      const res = await post(
        `https://api.telegram.org/bot${config.token}/sendMessage`,
        JSON.stringify({ chat_id: config.chatId, text: `${title}\n${body}`.slice(0, 4000) }),
      );
      if (res.status < 200 || res.status >= 300) throw new Error(`Telegram answered HTTP ${res.status}`);
    },
  };
}
