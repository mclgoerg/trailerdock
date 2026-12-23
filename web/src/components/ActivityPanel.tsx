import { useCallback, useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import { attentionItems, changeLabel, type ActivityReport, type ActivityTrailer } from '../lib/activity';
import { relativeTime } from '../lib/format';
import { stripPrivateUse } from '../lib/insights';
import { onTitleChanged } from '../lib/title-events';
import { Link } from '../router';
import { Icon } from './Icon';
import { NotifyPanel } from './NotifyPanel';
import { usePlayer, useToast } from './Player';
import { TitlePoster } from './TitlePoster';

/** Trailers shown before "Show all". */
const FIRST = 12;

export function ActivityPanel() {
  const toast = useToast();
  const play = usePlayer();
  const [data, setData] = useState<ActivityReport>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<string>();
  const [all, setAll] = useState(false);

  const load = useCallback(() => {
    api.activity().then(
      (r) => {
        setData(r);
        setError(undefined);
      },
      (e: ApiError) => setError(e.message),
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    const off = onTitleChanged(undefined, load);
    return () => {
      clearInterval(t);
      off();
    };
  }, [load]);

  /** Plays what is served now; the event only says that something was found. */
  async function playTitle(t: ActivityTrailer, name: string) {
    if (!data) return;
    try {
      const item = (await api.answer(t.type, t.imdbId, data.profileId))?.items[0];
      if (item)
        play({
          title: name,
          url: item.url,
          container: item.container,
          summary: item.title,
          target: { type: t.type, imdbId: t.imdbId, profileId: data.profileId, name, key: item.key },
        });
      else toast(`No trailer is served for ${name} right now`);
    } catch (e) {
      toast((e as Error).message);
    }
  }

  const items = data ? attentionItems(data) : [];
  const trailers = data ? (all ? data.trailers : data.trailers.slice(0, FIRST)) : [];

  return (
    <div className="activity">
      <div className="activity-main">
        {error && <div className="notice error">{error}</div>}
        {!data && !error && <p className="muted">Loading…</p>}
        {data && (
          <>
            <section aria-labelledby="attention-title">
              <div className="act-head">
                <h2 id="attention-title">Needs attention</h2>
                <small>last 30 days</small>
              </div>
              {!items.length && <p className="muted">Nothing needs attention.</p>}
              <ul>
                {items.map((i) => (
                  <li key={i.key} className="act">
                    <span className={`ic ${i.tone}`}>
                      <Icon name={i.icon} />
                    </span>
                    <div>
                      <b>
                        {i.title}
                        {i.count > 1 && <span className="count">{i.count}×</span>}
                      </b>
                      <small>{i.text}</small>
                    </div>
                    {i.details.length > 0 && (
                      <button
                        type="button"
                        className="btn"
                        aria-expanded={open === i.key}
                        aria-label={`Details: ${i.title}`}
                        onClick={() => setOpen(open === i.key ? undefined : i.key)}
                      >
                        Details
                      </button>
                    )}
                    {open === i.key && (
                      <ul className="act-details">
                        {i.details.slice(0, 10).map((a) => (
                          <li key={a.id}>
                            <b>{stripPrivateUse(a.title)}</b>
                            <small>
                              {relativeTime(a.ts)} · {a.body}
                              {a.state !== 'local' ? ` · ${a.state}` : ''}
                              {a.lastError ? ` · ${a.lastError}` : ''}
                            </small>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </section>
            <section aria-labelledby="found-title">
              <div className="act-head">
                <h2 id="found-title">
                  New trailers <span className="count">{data.trailerTotal}</span>
                </h2>
                <small>found by the regular checks</small>
              </div>
              {!data.trailers.length && (
                <p className="muted">Nothing new yet. Upcoming and recent titles are refreshed daily.</p>
              )}
              <ul className="found" aria-label="New trailers">
                {trailers.map((t) => {
                  const name = stripPrivateUse(t.title ?? t.imdbId);
                  return (
                    <li key={`${t.type}-${t.imdbId}`}>
                      <TitlePoster poster={t.poster} title={name} />
                      <div>
                        <Link to={`/title/${t.type}/${t.imdbId}`}>{name}</Link>
                        <small>
                          {changeLabel(t)} · {relativeTime(t.ts)}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        aria-label={`Play trailer for ${name}`}
                        onClick={() => void playTitle(t, name)}
                      >
                        <Icon name="play" fill />
                      </button>
                    </li>
                  );
                })}
              </ul>
              {data.trailers.length > FIRST && (
                <button type="button" className="btn quiet" onClick={() => setAll(!all)}>
                  {all ? 'Show fewer' : `Show all ${data.trailers.length}`}
                  <Icon name="down" className={all ? 'up' : ''} />
                </button>
              )}
            </section>
          </>
        )}
      </div>
      <NotifyPanel />
    </div>
  );
}
