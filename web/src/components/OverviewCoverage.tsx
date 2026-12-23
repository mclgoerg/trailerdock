/** Insights Overview: movies and series separately, and the most-asked titles without a trailer. */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { pct } from '../lib/format';
import { mostAskedAction, mostAskedReason, typeShares } from '../lib/overview';
import type { GapItem, GapsReport } from '../lib/gaps';
import { Link } from '../router';
import { useToast } from './Player';
import { TitlePoster } from './TitlePoster';

/** Rows of the grid: three columns of three on a wide screen. */
const SHOWN = 9;

export function TypeCoverage({
  byType,
  language,
}: {
  byType: Record<'movie' | 'series', Record<string, number>>;
  /** Name of the preferred language ("German"), or "the preferred language". */
  language: string;
}) {
  const rows = (
    [
      ['Movies', byType.movie],
      ['Series', byType.series],
    ] as const
  ).map(([label, results]) => ({ label, ...typeShares(results) }));
  const unknown = rows.some((r) => r.unknown > 0);
  return (
    <>
      <ul className="types" aria-label="Movies and series">
        {rows.map((r) => (
          <li key={r.label}>
            <span className="k">
              <b>{r.label}</b> {r.total.toLocaleString('en-US')}
            </span>
            <span className="v">
              {pct(r.total ? r.preferred : null)}{' '}
              {language === 'the preferred language' ? 'preferred' : language}
            </span>
            <span
              className="stack"
              role="img"
              aria-label={`${pct(r.preferred)} preferred, ${pct(r.fallback)} fallback, ${pct(r.unknown)} language unknown, ${pct(r.none)} none`}
            >
              <span className="fill mint" style={{ width: `${r.preferred * 100}%` }} />
              <span className="fill amber" style={{ width: `${r.fallback * 100}%` }} />
              <span className="fill violet" style={{ width: `${r.unknown * 100}%` }} />
            </span>
          </li>
        ))}
      </ul>
      <p className="legend">
        <span>
          <i className="dot mint" /> {language === 'the preferred language' ? 'Preferred' : language}
        </span>
        <span>
          <i className="dot amber" /> Fallback
        </span>
        {unknown && (
          <span>
            <i className="dot violet" /> Language unknown
          </span>
        )}
        <span>
          <i className="dot none" /> None
        </span>
      </p>
    </>
  );
}

export function MostAsked({ range, onAllGaps }: { range: '24h' | '7d' | '30d'; onAllGaps: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<Pick<GapsReport, 'items' | 'lastResort'>>();
  const [busy, setBusy] = useState<string>();

  const load = useCallback(() => {
    // The Gaps worklist has the same titles with what can be done about each; a failure only hides this block.
    api.mostAsked(range, SHOWN).then(setData, () => setData(undefined));
  }, [range]);
  useEffect(load, [load]);

  if (!data?.items.length) return null;

  async function act(g: GapItem, action: 'allow' | 'undo' | 'mute') {
    const name = g.title ?? g.imdbId;
    const t = { profileId: g.profileId, type: g.type, imdbId: g.imdbId };
    setBusy(g.imdbId);
    try {
      if (action === 'mute') await api.muteTitle(g);
      else if (action === 'undo') await api.clearTitleOverride(t, 'allow-unknown');
      else await api.setTitleOverride(t, { action: 'allow-unknown' });
      toast(
        action === 'mute'
          ? `Muted ${name}. Gaps lists muted titles.`
          : action === 'undo'
            ? `${name}: back to no trailer`
            : `${name}: a trailer of unknown language is served from now on`,
      );
      load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <>
      <h3>Most asked without a trailer</h3>
      <ul className="most" aria-label="Top titles without a trailer">
        {data.items.map((g) => {
          const action = mostAskedAction(g, data.lastResort);
          const name = g.title ?? g.imdbId;
          return (
            <li key={`${g.type}-${g.imdbId}`}>
              <TitlePoster poster={g.poster} title={g.title} />
              <div>
                <Link to={`/title/${g.type}/${g.imdbId}`}>{name}</Link>
                <small>{mostAskedReason(g.kind)}</small>
                <small>asked {g.asked.toLocaleString('en-US')}×</small>
              </div>
              <button
                type="button"
                className={`btn${action === 'undo' ? ' on' : ''}`}
                disabled={busy === g.imdbId}
                aria-label={`${action === 'mute' ? 'Mute' : action === 'undo' ? 'Undo allow for' : 'Allow'} ${name}`}
                onClick={() => void act(g, action)}
              >
                {action === 'mute' ? 'Mute' : action === 'undo' ? 'Undo' : 'Allow'}
              </button>
            </li>
          );
        })}
      </ul>
      <button type="button" className="btn quiet" onClick={onAllGaps}>
        All gaps
      </button>
    </>
  );
}
