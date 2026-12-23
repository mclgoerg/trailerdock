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
  /** Whether alerts of this kind go to it (absent: all of them). A test goes to every transport. */
  accepts?(kind: string): boolean;
  send(event: { title: string; body: string; kind?: string; key?: string; ts?: number }): Promise<void>;
}

export interface DeliveryResult {
  channel: string;
  ok: boolean;
  error?: string;
}

interface Delivery {
  targets: string[];
  done: string[];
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
export function createAlerts(
  db: Db,
  channels: AlertTransport[] | (() => AlertTransport[]),
  options: AlertsOptions = {},
) {
  // Channels set up in the UI change while the process runs: they are asked for when needed.
  const current = typeof channels === 'function' ? channels : () => channels;
  const now = options.now ?? (() => Date.now());
  const quietMs = options.quietMs ?? 6 * 3600_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const log = options.log ?? (() => {});
  const insert = db.prepare(
    'INSERT INTO alerts (ts, kind, key, title, body, state, attempts, next_try, delivery) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
  );
  const progress = db.prepare('UPDATE alerts SET delivery = ? WHERE id = ?');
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

  const wanted = (transports: AlertTransport[], kind: string) =>
    transports.filter((t) => t.accepts?.(kind) ?? true).map((t) => t.name);

  /** One attempt through every channel that still lacks the alert. `final`: no retry after it. */
  async function deliver(row: AlertRow, delivery?: string, final = false): Promise<DeliveryResult[]> {
    const transports = current();
    const stored = delivery ? (JSON.parse(delivery) as Delivery) : undefined;
    const state: Delivery = stored ?? { targets: wanted(transports, row.kind), done: [] };
    const open = transports.filter((t) => state.targets.includes(t.name) && !state.done.includes(t.name));
    const results = await Promise.all(
      open.map(async (t): Promise<DeliveryResult> => {
        try {
          await t.send({ title: row.title, body: row.body, kind: row.kind, key: row.key, ts: row.ts });
        } catch (error) {
          return { channel: t.name, ok: false, error: redactText((error as Error).message) };
        }
        // Written at once: a restart while another channel is still slow must not send through this one again.
        state.done.push(t.name);
        // The serving thread delivers test alerts: its writes give up fast on a lock and are tried again.
        await retryBusy(() => progress.run(JSON.stringify(state), row.id));
        return { channel: t.name, ok: true };
      }),
    );
    const failed = results.filter((r) => !r.ok);
    const attempts = row.attempts + 1;
    if (!failed.length) {
      // Channels that were removed meanwhile are not waited for.
      await retryBusy(() =>
        state.done.length
          ? mark.run('sent', attempts, 0, null, now(), row.id)
          : mark.run('local', row.attempts, 0, null, null, row.id),
      );
      return results;
    }
    const lastError = failed.map((r) => `${r.channel}: ${r.error}`).join('; ');
    if (final || attempts >= maxAttempts) {
      await retryBusy(() => mark.run('failed', attempts, 0, lastError, null, row.id));
      log(`alert #${row.id} (${row.kind}) given up after ${attempts} attempts: ${lastError}`);
    } else {
      await retryBusy(() =>
        mark.run(
          'pending',
          attempts,
          now() + (BACKOFF_MS[attempts - 1] ?? 2 * 3600_000),
          lastError,
          null,
          row.id,
        ),
      );
    }
    return results;
  }

  const byId = (id: number) =>
    toRow(db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as Record<string, unknown>);

  return {
    /**
     * Records an alert; false when the same key was raised inside the quiet period (dedup). `hold`: shown only, never
     * sent.
     */
    raise(event: AlertEvent, opts: { hold?: boolean } = {}): boolean {
      if (recent.get(event.key, now() - quietMs)) return false;
      const title = redactText(event.title);
      const body = redactText(event.body);
      const targets = opts.hold ? [] : wanted(current(), event.kind);
      insert.run(
        now(),
        event.kind,
        event.key,
        title,
        body,
        targets.length ? 'pending' : 'local',
        0,
        targets.length ? JSON.stringify({ targets, done: [] }) : null,
      );
      log(`alert (${event.kind}): ${title}`);
      return true;
    },
    /** A test alert: ignores dedup, goes out through every configured channel, once, when asked. */
    async sendTest(): Promise<AlertRow & { results: DeliveryResult[] }> {
      const t = now();
      const targets = current().map((c) => c.name);
      const delivery = JSON.stringify({ targets, done: [] });
      const res = await retryBusy(() =>
        insert.run(
          t,
          'test',
          `test:${t}`,
          'TrailerDock test alert',
          'This is a test alert from the Insights page.',
          targets.length ? 'pending' : 'local',
          // Delivered right here: the indexer thread's flush must not pick it up meanwhile.
          t + 10 * 60_000,
          delivery,
        ),
      );
      const id = Number(res.lastInsertRowid);
      const results = targets.length ? await deliver(byId(id), delivery, true) : [];
      return { ...byId(id), results };
    },
    /** Delivers what is due (retries with backoff). */
    async flush(): Promise<number> {
      if (flushing) return 0;
      flushing = true;
      try {
        let n = 0;
        for (const r of due.all(now()) as Record<string, unknown>[]) {
          await deliver(toRow(r), r['delivery'] ? String(r['delivery']) : undefined);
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
    transports: (): string[] => current().map((t) => t.name),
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
