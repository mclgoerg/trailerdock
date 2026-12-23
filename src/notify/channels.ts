/**
 * Notification channels set up in the UI, and what each channel is sent. Tokens and target addresses are write-only:
 * `view()` says that one is set and names at most the host, and every error a sender throws has a fixed wording, so
 * none of them reaches a log, an alert row or an API answer.
 */
import { z } from 'zod';
import { type AlertTransport, createTelegramTransport } from '../alerts.js';
import { inTransaction, type Db } from '../db/index.js';
import { registerSecrets } from '../log/redact.js';
import { bareHost, hostAllowed, type Http, HttpError, isBlockedLiteral } from '../net/http.js';

export const CHANNEL_IDS = ['telegram', 'ntfy', 'webhook'] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];

/** The three switches of the UI. */
export const EVENT_NAMES = ['sources', 'first', 'pauses'] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export type EventPrefs = Record<EventName, boolean>;

/** A channel set up in the UI starts with these. */
const UI_DEFAULTS: EventPrefs = { sources: true, first: true, pauses: false };
/** A Telegram bot from the environment keeps getting what it got before there were switches. */
const ENV_DEFAULTS: EventPrefs = { sources: true, first: false, pauses: true };

/** Which switch governs an alert kind; a watched title and a test were asked for by name and have none. */
export function eventOf(kind: string): EventName | 'runs' | undefined {
  if (kind === 'watched_trailer' || kind === 'test') return undefined;
  if (kind === 'first_trailer') return 'first';
  if (kind === 'cloudflare') return 'pauses';
  if (kind === 'catalog_run') return 'runs';
  return 'sources';
}

/** `stored`: only the switches a person has touched; the others stay at the channel's default. */
export function wants(kind: string, stored: Partial<EventPrefs>, fromEnv: boolean): boolean {
  const event = eventOf(kind);
  if (!event) return true;
  const defaults = fromEnv ? ENV_DEFAULTS : UI_DEFAULTS;
  // Catalog runs share the pauses switch, but are new: an environment bot gets them only once somebody turns it on.
  if (event === 'runs') return stored.pauses ?? false;
  return stored[event] ?? defaults[event];
}

const address = z.string().trim().min(8).max(2000);
export const channelSchemas = {
  telegram: z
    .object({
      // The token becomes part of the request path: only the characters a bot token has.
      token: z
        .string()
        .trim()
        .regex(/^\d{3,20}:[A-Za-z0-9_-]{10,120}$/),
      chatId: z
        .string()
        .trim()
        .regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$/),
    })
    .strict(),
  ntfy: z.object({ url: address }).strict(),
  webhook: z.object({ url: address }).strict(),
} as const;
export type ChannelConfig = {
  [K in ChannelId]: z.infer<(typeof channelSchemas)[K]>;
};

/**
 * Why a target address is refused at once, or undefined. Names that resolve to private addresses are refused when the
 * message is sent (the lookup is pinned).
 */
export function addressProblem(raw: string, privateHosts: readonly string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a valid address';
  }
  if (url.username || url.password) return 'an address with a user name or password is not supported';
  if (hostAllowed(bareHost(url.hostname), privateHosts))
    return url.protocol === 'https:' || url.protocol === 'http:' ? undefined : 'must be an http(s) address';
  if (url.protocol !== 'https:') return 'must be an https address';
  if (isBlockedLiteral(url.hostname))
    return 'private addresses are refused unless the host is listed in OUTBOUND_ALLOWED_PRIVATE_HOSTS';
  return undefined;
}

/** A header value may only be ASCII: ntfy reads RFC 2047 encoded words. */
export const headerText = (value: string): string =>
  /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;

export interface NotifyDeps {
  db: Db;
  /** An `Http` of its own, without request tracing or metrics: the addresses are secrets. */
  http: Http;
  env: {
    TELEGRAM_BOT_TOKEN: string;
    TELEGRAM_CHAT_ID: string;
    OUTBOUND_ALLOWED_PRIVATE_HOSTS: string[];
  };
  now?: () => number;
}

export interface ChannelView {
  id: ChannelId;
  set: boolean;
  /** `env`: set by environment variables and read-only here. */
  source: 'env' | 'ui' | null;
  host?: string;
}

export function createNotifications({ db, http, env, now = () => Date.now() }: NotifyDeps) {
  const fromEnv = !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  const privateHosts = env.OUTBOUND_ALLOWED_PRIVATE_HOSTS;

  function stored(): Partial<ChannelConfig> {
    const out: Record<string, unknown> = {};
    for (const row of db.prepare('SELECT channel, config FROM notify_channels').all() as {
      channel: string;
      config: string;
    }[]) {
      const schema = channelSchemas[row.channel as ChannelId];
      if (!schema) continue;
      try {
        const parsed = schema.safeParse(JSON.parse(row.config));
        if (parsed.success) out[row.channel] = parsed.data;
      } catch {
        // an unreadable row is a channel that is not set up
      }
    }
    return out as Partial<ChannelConfig>;
  }

  function events(): Partial<EventPrefs> {
    const out: Partial<EventPrefs> = {};
    for (const row of db.prepare('SELECT name, enabled FROM notify_events').all() as {
      name: string;
      enabled: number;
    }[])
      if ((EVENT_NAMES as readonly string[]).includes(row.name)) out[row.name as EventName] = !!row.enabled;
    return out;
  }

  /** A request whose failure never names the address: a status, a timeout, a refusal. */
  async function post(url: string, body: string, headers: Record<string, string>): Promise<void> {
    let status: number;
    try {
      const res = await http.get(url, {
        method: 'POST',
        body,
        headers,
        publicOnly: true,
        privateHosts,
        redirects: false,
        headersOnly: true,
        retry429: false,
        timeoutMs: 8000,
      });
      status = res.status;
    } catch (error) {
      const kind = error instanceof HttpError ? error.kind : 'network';
      // No `cause`: the original error can name the address.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        kind === 'blocked' ? 'address refused' : kind === 'timeout' ? 'timeout' : 'connection failed',
      );
    }
    if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
  }

  const telegram = (config: ChannelConfig['telegram']): AlertTransport =>
    createTelegramTransport(config, async (url, body) => {
      await post(url, body, { 'Content-Type': 'application/json' });
      return { status: 200 };
    })!;

  function sender(id: ChannelId, config: ChannelConfig[ChannelId]): AlertTransport {
    if (id === 'telegram') return telegram(config as ChannelConfig['telegram']);
    const { url } = config as ChannelConfig['ntfy'];
    if (id === 'ntfy')
      return {
        name: 'ntfy',
        send: ({ title, body }) =>
          post(url, body.slice(0, 4000), {
            'Content-Type': 'text/plain; charset=utf-8',
            Title: headerText(title.slice(0, 250)),
          }),
      };
    return {
      name: 'webhook',
      send: ({ title, body, kind, key, ts }) =>
        post(
          url,
          JSON.stringify({ event: kind, key, title, message: body, at: new Date(ts ?? now()).toISOString() }),
          { 'Content-Type': 'application/json' },
        ),
    };
  }

  /** Secrets are also registered for redaction, in case one ever ends up in a text from elsewhere. */
  function remember(config: ChannelConfig[ChannelId]): void {
    if ('token' in config) registerSecrets([config.token]);
    else registerSecrets([config.url]);
  }

  return {
    fromEnv,
    /** The channels to send through now, each with what it accepts. */
    transports(): AlertTransport[] {
      const configured = stored();
      const prefs = events();
      return CHANNEL_IDS.flatMap((id) => {
        const envBot = id === 'telegram' && fromEnv;
        const config = envBot
          ? { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID }
          : configured[id];
        if (!config) return [];
        remember(config);
        return [{ ...sender(id, config), accepts: (kind: string) => wants(kind, prefs, envBot) }];
      });
    },
    /** Everything the UI may know: never a token, a chat id, a topic or a path. */
    view(): {
      channels: ChannelView[];
      events: EventPrefs;
      envAlsoPauses: boolean;
      envWithoutFirst: boolean;
    } {
      const configured = stored();
      const prefs = events();
      const channels = CHANNEL_IDS.map((id): ChannelView => {
        if (id === 'telegram' && fromEnv) return { id, set: true, source: 'env' };
        const config = configured[id];
        if (!config) return { id, set: false, source: null };
        return {
          id,
          set: true,
          source: 'ui',
          ...('url' in config ? { host: new URL(config.url).host } : {}),
        };
      });
      const onlyEnv = fromEnv && !channels.some((c) => c.source === 'ui');
      return {
        channels,
        events: { ...(onlyEnv ? ENV_DEFAULTS : UI_DEFAULTS), ...prefs },
        // The switch shows off for the UI channels while the environment bot still gets the pauses it always got.
        envAlsoPauses: fromEnv && !onlyEnv && prefs.pauses === undefined,
        // And on for them while it gets no first trailers.
        envWithoutFirst: fromEnv && !onlyEnv && prefs.first === undefined,
      };
    },
    privateHosts,
    save<K extends ChannelId>(id: K, config: ChannelConfig[K]): void {
      remember(config);
      db.prepare(
        'INSERT INTO notify_channels (channel, config, updated_at) VALUES (?, ?, ?) ON CONFLICT (channel) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at',
      ).run(id, JSON.stringify(config), now());
    },
    remove(id: ChannelId): void {
      db.prepare('DELETE FROM notify_channels WHERE channel = ?').run(id);
    },
    setEvents(change: Partial<EventPrefs>): void {
      const set = db.prepare(
        'INSERT INTO notify_events (name, enabled) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET enabled = excluded.enabled',
      );
      inTransaction(db, () => {
        for (const name of EVENT_NAMES) if (change[name] !== undefined) set.run(name, change[name] ? 1 : 0);
      });
    },
  };
}

export type Notifications = ReturnType<typeof createNotifications>;
