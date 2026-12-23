import { useCallback, useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import {
  GAP_KIND_LABEL,
  GAP_KIND_TONE,
  gapDetail,
  plural,
  type GapItem,
  type GapKind,
  type GapsReport,
} from '../lib/gaps';
import { relativeTime } from '../lib/format';
import { Icon } from './Icon';
import { TitlePoster } from './TitlePoster';
import { useToast } from './Player';
import { Link } from '../router';

const RANGE_TEXT = {
  '24h': 'the last 24 hours',
  '7d': 'the last 7 days',
  '30d': 'the last 30 days',
} as const;
/** Rows shown before "Show all": the list is a worklist, not a table to scroll. */
const FIRST = 20;
const KINDS: GapKind[] = [
  'language_unknown',
  'other_languages',
  'only_youtube',
  'no_ids',
  'provider_failed',
  'nothing_found',
  'removed_by_you',
];

export function GapsPanel({ range }: { range: '24h' | '7d' | '30d' }) {
  const toast = useToast();
  const [data, setData] = useState<GapsReport>();
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState<GapKind | 'all' | 'muted'>('all');
  const [busy, setBusy] = useState<string>();
  const [all, setAll] = useState(false);

  const load = useCallback(() => {
    api.gaps(range).then(setData, (e: ApiError) => setError(e.message));
  }, [range]);
  useEffect(load, [load]);

  if (error) return <div className="notice error">{error}</div>;
  if (!data) return <p className="muted">Loading…</p>;

  const key = (g: GapItem) => `${g.profileId}-${g.type}-${g.imdbId}`;
  /** Runs an action on a title; it may return the message for the toast. */
  async function act(g: GapItem, run: () => Promise<string | void>, done = '') {
    setBusy(key(g));
    try {
      toast((await run()) || done);
      load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  }

  const kinds = KINDS.filter((k) => (data.counts[k] ?? 0) > 0);
  const active = filter === 'muted' || filter === 'all' || kinds.includes(filter) ? filter : 'all';
  const matching =
    active === 'muted' ? data.muted : data.items.filter((g) => active === 'all' || g.kind === active);
  const rows = all ? matching : matching.slice(0, FIRST);
  const inLanguage = data.items.filter((g) => g.kind === 'language_unknown').length;

  return (
    <div className="gaps">
      <p className="muted gaps-intro">
        {data.index.withoutTrailer.toLocaleString('en-US')} of {data.index.titles.toLocaleString('en-US')}{' '}
        indexed titles have no trailer for {data.profileName}.{' '}
        {data.items.length > 0 && (
          <>
            These {data.items.length.toLocaleString('en-US')} were asked for in {RANGE_TEXT[data.range]}, most
            often first.
            {inLanguage > 0 &&
              ` ${inLanguage === data.items.length ? 'All' : 'Some'} have a trailer whose audio language no source states.`}
          </>
        )}
      </p>
      <div className="gaps-filters" role="group" aria-label="Filter by reason">
        <button type="button" aria-pressed={active === 'all'} onClick={() => setFilter('all')}>
          All {data.items.length}
        </button>
        {kinds.map((k) => (
          <button key={k} type="button" aria-pressed={active === k} onClick={() => setFilter(k)}>
            <i
              className={`dot ${GAP_KIND_TONE[k] === 'red' ? 'red' : GAP_KIND_TONE[k] === 'violet' ? 'violet' : 'amber'}`}
            />{' '}
            {GAP_KIND_LABEL[k]} {data.counts[k]}
          </button>
        ))}
        <button
          type="button"
          className="gaps-muted"
          aria-pressed={active === 'muted'}
          onClick={() => setFilter(active === 'muted' ? 'all' : 'muted')}
        >
          Muted {data.muted.length}
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="muted">
          {active === 'muted'
            ? 'No title is muted.'
            : 'No title without a trailer was asked for in this range.'}
        </p>
      ) : (
        <ul
          className="gaps-list"
          aria-label={active === 'muted' ? 'Muted titles' : 'Titles without a trailer'}
        >
          {rows.map((g) => (
            <li key={key(g)}>
              <TitlePoster poster={g.poster} title={g.title} />
              <span className="what">
                <b>{g.title ?? g.imdbId}</b>
                <small>
                  {g.type === 'series' ? 'Series' : 'Movie'} · {g.imdbId}
                </small>
              </span>
              <span className="asked">
                {g.asked.toLocaleString('en-US')}×
                <small>in total{g.lastTs ? `, last ${relativeTime(g.lastTs)}` : ''}</small>
              </span>
              <span className="why">
                <b className={GAP_KIND_TONE[g.kind]}>{GAP_KIND_LABEL[g.kind]}</b>
                <small>{gapDetail(g.kind, g.candidates)}</small>
              </span>
              <span className="acts">
                {active === 'muted' ? (
                  <button
                    type="button"
                    className="btn quiet"
                    disabled={busy === key(g)}
                    onClick={() => void act(g, () => api.unmuteTitle(g), `Unmuted ${g.title ?? g.imdbId}`)}
                  >
                    Unmute
                  </button>
                ) : (
                  <>
                    {g.kind === 'no_ids' ? (
                      <Link to="/settings#overrides" className="btn">
                        <Icon name="settings" /> Set ids
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy === key(g)}
                        onClick={() =>
                          void act(g, async () => {
                            const r = await api.resolve(
                              g.imdbId,
                              g.type === 'series' ? 'series' : 'movie',
                              g.profileId,
                              true,
                            );
                            return `Looked up ${g.title ?? g.imdbId} again: ${
                              r.result === 'none' ? 'still no trailer' : r.result.replace('-', ' ')
                            }`;
                          })
                        }
                      >
                        <Icon name="refresh" /> Retry
                      </button>
                    )}
                    {(g.kind === 'language_unknown' || g.unknownFile) &&
                      (data.lastResort ? (
                        <span className="chip" title="Profile setting: Last resort, language unknown">
                          Allowed by setting
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`btn${g.allowUnknown ? ' on' : ''}`}
                          aria-pressed={g.allowUnknown}
                          disabled={busy === key(g)}
                          title={
                            g.allowUnknown
                              ? 'Served with a trailer of unknown language. Click to undo.'
                              : 'Serve a trailer whose audio language no source states, for this title only'
                          }
                          onClick={() =>
                            void act(
                              g,
                              async () => {
                                const t = { profileId: g.profileId, type: g.type, imdbId: g.imdbId };
                                if (g.allowUnknown) await api.clearTitleOverride(t, 'allow-unknown');
                                else await api.setTitleOverride(t, { action: 'allow-unknown' });
                              },
                              g.allowUnknown
                                ? `${g.title ?? g.imdbId}: back to no trailer`
                                : `${g.title ?? g.imdbId}: a trailer of unknown language is served from now on`,
                            )
                          }
                        >
                          {g.allowUnknown ? 'Allowed · undo' : 'Allow'}
                        </button>
                      ))}
                    <button
                      type="button"
                      className="btn quiet"
                      disabled={busy === key(g)}
                      onClick={() => void act(g, () => api.muteTitle(g), `Muted ${g.title ?? g.imdbId}`)}
                    >
                      Mute
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {matching.length > FIRST && (
        <button type="button" className="btn quiet" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${matching.length}`}
          <Icon name="down" className={all ? 'up' : ''} />
        </button>
      )}
      {active !== 'muted' && data.items.length > 0 && (
        <small className="muted">
          {plural(data.items.length, 'title')} listed. Muting hides a title from here and from "Most asked
          without a trailer"; the lookups go on. Allow serves a trailer whose language no source states, named
          "??", for that title only.
        </small>
      )}
    </div>
  );
}
