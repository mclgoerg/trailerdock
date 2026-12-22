import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import { causeLabel, qualityLabel, relativeTime, statusLine } from '../lib/format';
import { languageName } from '../lib/lang';
import { backdropUrl, langBadge, posterUrl, providerName } from '../lib/media';
import type { DeliveredItem, Stats } from '../lib/types';
import { Icon, RESULT_META } from '../components/Icon';
import { usePlayer, type PlaySpec } from '../components/Player';
import { Link } from '../router';

const REFRESH_MS = 30_000;
/** Cause chips in this order; each links to History filtered by that result. */
const CAUSES = ['fallback', 'none', 'youtube-only', 'provider-error', 'partial'];

function playSpecFor(item: DeliveredItem): PlaySpec {
  const name = item.title ?? item.imdbId;
  return {
    title: `${name} · ${langBadge(item.language)}`,
    url: item.url,
    container: item.container,
    summary: `${item.height ? `${item.height}p · ` : ''}${providerName(item.providerId)}${item.container === 'mp4' ? ' · MP4' : ''}`,
    facts: [
      { label: 'Provider', value: providerName(item.providerId) },
      { label: 'Language', value: `${languageName(item.language)} · ${item.evidence}` },
      ...(item.height ? [{ label: 'Delivered', value: qualityLabel(item.height) }] : []),
    ],
  };
}

function Tile({ item, showProfile }: { item: DeliveredItem; showProfile: boolean }) {
  const play = usePlayer();
  const [broken, setBroken] = useState(false);
  const name = item.title ?? item.imdbId;
  return (
    <article>
      <button
        className={`thumb cover${broken ? ' empty' : ''}`}
        aria-label={`Play trailer for ${name}`}
        onClick={() => play(playSpecFor(item))}
      >
        {!broken && (
          <img
            src={backdropUrl(item.imdbId)}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        )}
        <span className="tags">
          <b>{langBadge(item.language)}</b>
          {item.height && <b>{item.height}p</b>}
          {item.result === 'fallback' && <b>Fallback</b>}
        </span>
        <span className="disc">
          <Icon name="play" fill />
        </span>
      </button>
      <h3>
        <Link to={`/history/${item.id}`}>{name}</Link>
      </h3>
      <p className="info">
        <b>{providerName(item.providerId)}</b>
        {showProfile && item.profileName ? ` · ${item.profileName}` : ''} · {relativeTime(item.ts)}
      </p>
    </article>
  );
}

export function HomePage() {
  const play = usePlayer();
  const [stats, setStats] = useState<Stats>();
  const [error, setError] = useState<string>();
  const [heroBroken, setHeroBroken] = useState(false);
  const rail = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setStats(await api.stats('24h'));
      setError(undefined);
    } catch (e) {
      setError((e as ApiError).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const latest = stats?.recent[0];
  const earlier = stats?.recent.slice(1) ?? [];
  useEffect(() => setHeroBroken(false), [latest?.imdbId]);
  const showProfile = (stats?.profileCount ?? 1) > 1;
  const status = stats
    ? statusLine({
        failing: stats.providers.list.filter((p) => p.status === 'failing').length,
        index: stats.index,
      })
    : undefined;
  const paused = !!stats?.index.pauses.length;
  // One share across profiles that want different languages needs its breakdown: a tooltip and an accessible name.
  const breakdown = (stats?.profiles ?? [])
    .map((p) => `${p.name} · ${p.language}: ${Math.round(p.share * 100)}% (${p.preferred} of ${p.total})`)
    .join('\n');
  const causes = CAUSES.filter((c) => (stats?.attentionByCause[c] ?? 0) > 0);
  const scroll = (dir: number) =>
    rail.current?.scrollBy({ left: dir * rail.current.clientWidth * 0.8, behavior: 'smooth' });

  return (
    <>
      <section className={`hero home-hero cover${latest ? '' : ' bare'}`}>
        {latest && !heroBroken && (
          <img
            src={backdropUrl(latest.imdbId)}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setHeroBroken(true)}
          />
        )}
        <div className="overview shell">
          <Link
            to={paused ? '/insights#budget' : '/insights#index'}
            className={`live${status?.tone === 'warn' ? ' degraded' : ''}`}
            id="status"
          >
            <span>{status?.text ?? 'Loading…'}</span>
            <Icon name="right" />
          </Link>
          {latest ? (
            <>
              <p className="when">Latest delivery · {relativeTime(latest.ts)}</p>
              <h1>
                <Link to={`/history/${latest.id}`}>{latest.title ?? latest.imdbId}</Link>
              </h1>
              <div className="actions">
                <button
                  id="heroPlay"
                  className="btn"
                  aria-label={`Play trailer for ${latest.title ?? latest.imdbId}`}
                  onClick={() => play(playSpecFor(latest))}
                >
                  <Icon name="play" fill /> Play trailer
                </button>
                <div className="stream">
                  <b>
                    {langBadge(latest.language)}
                    {latest.height ? ` · ${latest.height}p` : ''}
                    {latest.result === 'fallback' ? ' · Fallback' : ''}
                  </b>
                  {providerName(latest.providerId)}
                  {showProfile && latest.profileName ? ` · ${latest.profileName}` : ''}
                </div>
              </div>
            </>
          ) : (
            stats && (
              <>
                <h1 className="quiet">No trailer delivered in the last 24 hours</h1>
                <p className="when">
                  Deliveries appear here when AIOMetadata asks TrailerDock for a title.{' '}
                  <Link to="/history">Open History</Link>
                </p>
              </>
            )
          )}
        </div>
      </section>

      <div className="shell">
        {error && <div className="notice error">{error}</div>}
        {earlier.length > 0 && (
          <section id="recent">
            <div className="head">
              <h2>Recently delivered</h2>
              <div className="arrows">
                <button aria-label="Previous titles" onClick={() => scroll(-1)}>
                  <Icon name="left" />
                </button>
                <button aria-label="Next titles" onClick={() => scroll(1)}>
                  <Icon name="right" />
                </button>
              </div>
            </div>
            <div className="rail" ref={rail}>
              {earlier.map((item) => (
                <Tile key={item.id} item={item} showProfile={showProfile} />
              ))}
            </div>
          </section>
        )}

        {stats && (
          <Link to="/insights#coverage" className="recap" id="recap">
            <span>Last 24 hours</span>
            <span title={breakdown || undefined}>
              {stats.total
                ? `${stats.total.toLocaleString('en-US')} request${stats.total === 1 ? '' : 's'}${stats.preferredShare === null ? '' : ` · ${Math.round(stats.preferredShare * 100)}% preferred`}`
                : 'No requests yet'}
            </span>
            <Icon name="right" />
          </Link>
        )}

        {stats && stats.attentionTotal > 0 && (
          <section id="issues">
            <div className="head">
              <h2>Worth a look</h2>
              <Link to="/history" className="muted">
                All {stats.attentionTotal} in History
              </Link>
            </div>
            <p className="chips causes">
              {causes.map((c) => (
                <Link key={c} to={`/history?result=${c}`} className={`chip cause s-${c}`}>
                  <Icon name={RESULT_META[c]?.icon ?? 'miss'} /> {causeLabel(c, stats.attentionByCause[c]!)}
                </Link>
              ))}
            </p>
            <div className="cards">
              {stats.attention.slice(0, 4).map((a) => {
                const meta = RESULT_META[a.result] ?? RESULT_META['none']!;
                return (
                  <Link key={a.id} to={`/history/${a.id}`} className="issue btn">
                    <img
                      className="poster"
                      src={posterUrl(a.imdbId)}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                    />
                    <span className="grow">
                      <span className={`status s-${a.result}`}>
                        <Icon name={meta.icon} /> {meta.label}
                        {showProfile && a.profileName && <span className="muted"> · {a.profileName}</span>}
                      </span>
                      <b>
                        {a.title ?? a.imdbId}
                        {a.year ? ` (${a.year})` : ''}
                      </b>
                      <small>{a.reason}</small>
                    </span>
                    <Icon name="right" />
                  </Link>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
