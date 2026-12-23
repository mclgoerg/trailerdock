import { useEffect, useState, type FormEvent } from 'react';
import { api, type ApiError } from '../lib/api';
import { NONE_REASON_LABEL, RESULT_LABEL } from '../lib/format';
import type { PreviewAnswer, Settings } from '../lib/types';
import { Icon } from './Icon';

type Kind = '' | 'movie' | 'series';

/** What a client lists for a title: the stream names in order, in a phone-like card. */
export function ClientList({ title, items }: { title?: string; items: string[] }) {
  return (
    <div className="client-list" role="group" aria-label="As your client lists it">
      <small>Trailers{title ? ` · ${title}` : ''}</small>
      {items.length ? (
        <ol>
          {items.map((name, i) => (
            <li key={i}>
              <span className="n">{i + 1}</span>
              {name}
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted">Your client gets no trailers for this title.</p>
      )}
    </div>
  );
}

/**
 * Tries settings on one title from the index (`POST /api/preview`): no upstream request, nothing saved. A title the
 * index does not know can be looked up the normal way (an explicit button), which lists what that lookup returned.
 */
export function TitleTester({
  profileId,
  settings,
  button,
  placeholder = 'tt1234567',
}: {
  profileId: string;
  settings: Settings;
  button: string;
  placeholder?: string;
}) {
  const [imdbId, setImdbId] = useState('');
  const [kind, setKind] = useState<Kind>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [answer, setAnswer] = useState<PreviewAnswer>();
  const [looked, setLooked] = useState<{ title?: string; items: string[] }>();

  // A result belongs to the settings it was computed with: a change makes it stale.
  useEffect(() => {
    setAnswer(undefined);
    setLooked(undefined);
  }, [settings]);

  async function run(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    setLooked(undefined);
    try {
      setAnswer(
        await api.preview({ imdbId: imdbId.trim(), ...(kind ? { type: kind } : {}), settings, profileId }),
      );
    } catch (err) {
      setAnswer(undefined);
      setError((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  async function lookUp(type: 'movie' | 'series') {
    setBusy(true);
    setError(undefined);
    try {
      const record = await api.resolve(imdbId.trim(), type, profileId);
      setLooked({
        title: record.title,
        items: record.output.trailerStreams.map((s) => s.title),
      });
    } catch (err) {
      setError((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  const missing = answer?.indexed ? answer.missing.length : 0;
  return (
    <form className="tester" onSubmit={run}>
      <div className="flex">
        <input
          value={imdbId}
          onChange={(e) => setImdbId(e.target.value)}
          placeholder={placeholder}
          aria-label="IMDb id"
          spellCheck={false}
          maxLength={40}
        />
        <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Type">
          <option value="">Film or series</option>
          <option value="movie">Film</option>
          <option value="series">Series</option>
        </select>
        <button type="submit" className="btn primary" disabled={busy || !imdbId.trim()}>
          <Icon name="play" /> {button}
        </button>
      </div>
      {error && <div className="notice error">{error}</div>}
      {answer?.indexed && (
        <div className="testResult" aria-live="polite">
          <ClientList title={answer.title} items={answer.items} />
          <p>
            <span className="pill">{RESULT_LABEL[answer.result ?? ''] ?? answer.result}</span>{' '}
            {answer.reason ? (NONE_REASON_LABEL[answer.reason] ?? answer.reason) : null}
          </p>
          {missing > 0 && (
            <small>
              {answer.missing.length} enabled source{missing === 1 ? ' has' : 's have'} no stored answer for
              these settings yet; the real answer waits for the indexer.
            </small>
          )}
        </div>
      )}
      {answer && !answer.indexed && !looked && (
        <div className="testResult" aria-live="polite">
          <p>This title is not in the index yet, so there is nothing to select from.</p>
          <div className="flex">
            {(kind ? [kind] : (['movie', 'series'] as const)).map((t) => (
              <button type="button" key={t} className="btn" disabled={busy} onClick={() => void lookUp(t)}>
                Look it up as {t === 'movie' ? 'film' : 'series'}
              </button>
            ))}
          </div>
        </div>
      )}
      {looked && (
        <div className="testResult" aria-live="polite">
          <ClientList title={looked.title} items={looked.items} />
          <small>Result of a normal lookup with the saved settings.</small>
        </div>
      )}
    </form>
  );
}
