import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import {
  checkedAt,
  detail,
  exampleLabel,
  headline,
  mostlyUnchecked,
  progress,
  UNKNOWN_WHY,
  withTrailer,
  type ChangeCounts,
  type ImpactAnswer,
  type ImpactBucket,
  type ImpactTitle,
} from '../lib/impact';
import { Icon } from './Icon';
import { TitlePoster } from './TitlePoster';

const BUCKETS: ImpactBucket[] = ['preferred', 'fallback', 'unknown', 'none'];

function Bar({ label, counts, total }: { label: string; counts: ChangeCounts['before']; total: number }) {
  const percent = `${withTrailer(counts, total)}%`;
  return (
    <div className="impact-bar">
      <span>{label}</span>
      <div className="stack" role="img" aria-label={`${label}: ${percent} of titles with a trailer`}>
        {BUCKETS.filter((b) => b !== 'none' && counts[b] > 0).map((b) => (
          <i key={b} className={b} style={{ width: `${(counts[b] / total) * 100}%` }} />
        ))}
      </div>
      <b>{percent}</b>
    </div>
  );
}

function Example({ t }: { t: ImpactTitle }) {
  return (
    // A new tab: leaving the page would drop the unsaved changes.
    <a href={`/title/${t.type}/${t.imdbId}`} target="_blank" rel="noopener" className="impact-title">
      <span className="poster">
        <TitlePoster poster={t.poster} title={t.title} />
      </span>
      <span>
        <b>{t.title}</b>
        <small>{exampleLabel(t)}</small>
      </span>
    </a>
  );
}

/** Every affected title, a page at a time. */
function AllTitles({ stateKey, total, onClose }: { stateKey: string; total: number; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<ImpactTitle[]>([]);
  const [error, setError] = useState<string>();
  const load = (offset: number) =>
    api
      .impactTitles(stateKey, offset)
      .then((page) => setItems((list) => [...list.slice(0, offset), ...page.items]))
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    dialog.current?.showModal();
    void load(0);
  }, []);

  return (
    <dialog
      ref={dialog}
      className="impact-all"
      aria-labelledby="impactAll"
      onClose={onClose}
      onClick={(e) => e.target === dialog.current && dialog.current.close()}
    >
      <div className="head">
        <h2 id="impactAll">{total.toLocaleString('en-US')} affected titles</h2>
        <button type="button" className="square" aria-label="Close" onClick={() => dialog.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      {error && <div className="notice error">{error}</div>}
      <div className="list">
        {items.map((t) => (
          <Example key={`${t.type}:${t.imdbId}`} t={t} />
        ))}
      </div>
      {items.length < total && !error && (
        <button type="button" className="btn" onClick={() => void load(items.length)}>
          Show more
        </button>
      )}
    </dialog>
  );
}

export function ImpactPanel({
  state,
  error,
  language,
  notes,
  onRetry,
}: {
  state?: ImpactAnswer;
  error?: string;
  /** Name of the preferred language. */
  language: string;
  /** Why the numbers can still move after saving. */
  notes: string[];
  onRetry: () => void;
}) {
  const [all, setAll] = useState(false);
  if (state?.status === 'unaffected' || (!state && !error)) return null;
  const result = state?.status === 'done' ? state.result : undefined;
  return (
    <div className="impact" id="impact">
      <h3>What this change does</h3>
      {error || state?.status === 'failed' || state?.status === 'superseded' ? (
        <>
          <p className="muted">
            {state?.status === 'superseded'
              ? 'A newer check took the place of this one.'
              : `The effect could not be checked${error ? `: ${error}` : '.'}`}{' '}
            Saving works as usual.
          </p>
          <button type="button" className="btn" onClick={onRetry}>
            Check again
          </button>
        </>
      ) : state?.status === 'unknown' ? (
        <>
          <p className="headline">Not known before the sources are asked again</p>
          <p className="muted">
            {UNKNOWN_WHY[state.why]} The index only holds what the sources answered for the settings used so
            far. Saving works as usual.
          </p>
        </>
      ) : state?.status === 'running' ? (
        <>
          <p className="muted">{progress(state)} You can save at any time.</p>
          <progress value={state.done} max={state.total || 1} aria-label="Titles checked" />
        </>
      ) : result && mostlyUnchecked(result.unchecked, result.total) ? (
        <>
          <p className="headline">Not known yet</p>
          <p className="muted">
            {result.unchecked.toLocaleString('en-US')} of {result.total.toLocaleString('en-US')} titles are
            still waiting for a source to answer. Saving works as usual.
          </p>
        </>
      ) : result ? (
        <>
          <p className="muted">
            Checked against{' '}
            {result.unchecked
              ? `${(result.total - result.unchecked).toLocaleString('en-US')} of ${result.total.toLocaleString('en-US')}`
              : `all ${result.total.toLocaleString('en-US')}`}{' '}
            titles in your index
            {state?.status === 'done' && state.at && Date.now() - state.at > 60_000
              ? ` (${checkedAt(state.at)})`
              : ''}
            . Nothing is saved yet.
            {result.unchecked > 0 &&
              ` ${result.unchecked.toLocaleString('en-US')} titles not checked yet: a source has not answered for them.`}
          </p>
          <p className="headline">
            {headline(result).map((h, i) => (
              <span key={h.text}>
                {i > 0 && ' · '}
                <span className={h.tone}>{h.text}</span>
              </span>
            ))}
          </p>
          <p className="muted">{detail(result, language)}</p>
          {notes.map((note) => (
            <p className="muted" key={note}>
              {note}
            </p>
          ))}
          <Bar label="Today" counts={result.before} total={result.total - result.unchecked} />
          <Bar label="After" counts={result.after} total={result.total - result.unchecked} />
          <div className="legend">
            <span className="preferred">{language}</span>
            <span className="fallback">Fallback</span>
            {(result.before.unknown > 0 || result.after.unknown > 0) && (
              <span className="unknown">Language unknown (??)</span>
            )}
            <span className="none">None</span>
          </div>
          {result.changed > 0 && (
            <>
              <div className="examples">
                {result.examples.map((t) => (
                  <Example key={`${t.type}:${t.imdbId}`} t={t} />
                ))}
              </div>
              <button type="button" className="btn" onClick={() => setAll(true)}>
                See all {result.changed.toLocaleString('en-US')} <Icon name="right" />
              </button>
              {all && state?.status === 'done' && (
                <AllTitles stateKey={state.key} total={result.changed} onClose={() => setAll(false)} />
              )}
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
