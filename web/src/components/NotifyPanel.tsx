import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type ApiError } from '../lib/api';
import type { NotifyView } from '../lib/activity';
import { useToast } from './Player';

type Channel = NotifyView['channels'][number];

const CHANNELS: Record<
  Channel['id'],
  { name: string; hint: string; fields: { name: string; label: string; placeholder?: string }[] }
> = {
  telegram: {
    name: 'Telegram',
    hint: 'Bot token and chat ID',
    fields: [
      { name: 'token', label: 'Bot token' },
      { name: 'chatId', label: 'Chat ID' },
    ],
  },
  ntfy: {
    name: 'ntfy',
    hint: 'Topic URL',
    fields: [{ name: 'url', label: 'Topic URL', placeholder: 'https://ntfy.sh/your-topic' }],
  },
  webhook: {
    name: 'Webhook',
    hint: 'JSON to any address',
    fields: [{ name: 'url', label: 'Address', placeholder: 'https://example.com/hook' }],
  },
};

const SWITCHES: { name: keyof NotifyView['events']; label: string }[] = [
  { name: 'sources', label: 'A source stops working' },
  { name: 'first', label: 'First trailer for a title without one' },
  { name: 'pauses', label: 'Short pauses and catalog runs' },
];

const listed = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];

/** The form of one channel. What is typed goes to the server once and is never read back. */
function SetUp({ channel, done }: { channel: Channel; done: (saved: boolean) => void }) {
  const { name, fields } = CHANNELS[channel.id];
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.saveChannel(channel.id, values);
      done(true);
    } catch (err) {
      const { issues, message } = err as ApiError;
      setError(issues?.[0]?.message ?? message);
      setSaving(false);
    }
  }

  return (
    <form className="notify-form" onSubmit={save} aria-label={`Set up ${name}`} autoComplete="off">
      {fields.map((f, i) => (
        <label key={f.name}>
          {f.label}
          <input
            // Not a sign-in form: keep password managers away from it.
            type={f.name === 'chatId' ? 'text' : 'password'}
            autoComplete="new-password"
            autoFocus={i === 0}
            required
            placeholder={f.placeholder}
            value={values[f.name] ?? ''}
            onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
          />
        </label>
      ))}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <span className="acts">
        <button type="submit" className="btn" disabled={saving}>
          Save
        </button>
        <button type="button" className="btn quiet" onClick={() => done(false)}>
          Cancel
        </button>
      </span>
    </form>
  );
}

export function NotifyPanel() {
  const toast = useToast();
  const [view, setView] = useState<NotifyView>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<Channel['id']>();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string[]>([]);

  const load = useCallback(() => {
    api.notify().then(setView, (e: ApiError) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  if (error) return <div className="notice error">{error}</div>;
  if (!view) return <aside className="panel notify" aria-busy="true" />;
  const set = view.channels.filter((c) => c.set);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (e) {
      toast((e as Error).message);
    }
    load();
  };

  async function test() {
    setSending(true);
    setResult([]);
    try {
      const { alert } = await api.sendTestAlert();
      setResult(
        (alert.results ?? []).map(
          (r) =>
            `${CHANNELS[r.channel as Channel['id']].name}: ${r.ok ? 'sent' : `failed (${r.error ?? 'unknown'})`}`,
        ),
      );
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <aside className="panel notify" aria-labelledby="notify-title">
      <h3 id="notify-title">Tell me about it</h3>
      <p className="muted">
        {set.length
          ? `Sent through ${listed(set.map((c) => CHANNELS[c.id].name))}.`
          : 'Right now nothing leaves this page.'}
      </p>
      <ul>
        {view.channels.map((c) => (
          <li key={c.id}>
            <span className="row">
              <span>
                <b>{CHANNELS[c.id].name}</b>
                <small>
                  {c.source === 'env'
                    ? 'Set by environment'
                    : c.set
                      ? `Set up${c.host ? ` · ${c.host}` : ''}`
                      : CHANNELS[c.id].hint}
                </small>
              </span>
              {c.source !== 'env' && open !== c.id && (
                <span className="acts">
                  {c.set && (
                    <button
                      type="button"
                      className="btn quiet"
                      aria-label={`Remove ${CHANNELS[c.id].name}`}
                      onClick={() => void run(() => api.removeChannel(c.id))}
                    >
                      Remove
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    aria-label={`${c.set ? 'Change' : 'Set up'} ${CHANNELS[c.id].name}`}
                    onClick={() => setOpen(c.id)}
                  >
                    {c.set ? 'Change' : 'Set up'}
                  </button>
                </span>
              )}
            </span>
            {open === c.id && (
              <SetUp
                channel={c}
                done={(saved) => {
                  setOpen(undefined);
                  if (saved) {
                    setResult([]);
                    load();
                  }
                }}
              />
            )}
          </li>
        ))}
      </ul>
      <h4>Send</h4>
      <ul>
        {SWITCHES.map((s) => (
          <li key={s.name}>
            <label className="row">
              <span>
                {s.label}
                {s.name === 'first' && view.envWithoutFirst && (
                  <small>Telegram from the environment gets none until you change this.</small>
                )}
                {s.name === 'pauses' && view.envAlsoPauses && (
                  <small>Telegram from the environment gets short pauses until you change this.</small>
                )}
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={view.events[s.name]}
                onChange={(e) => {
                  const on = e.target.checked;
                  setView({ ...view, events: { ...view.events, [s.name]: on } });
                  void run(() => api.setNotifyEvents({ [s.name]: on }));
                }}
              />
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className="btn" onClick={test} disabled={sending || !set.length}>
        Send a test
      </button>
      {result.length > 0 && (
        <p className="muted" role="status">
          {result.join(' · ')}
        </p>
      )}
    </aside>
  );
}
