import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api, type ApiError } from '../lib/api';
import { causeLabel, qualityLabel, relativeTime, statusLine } from '../lib/format';
import { countOf, groupByTitle, percentOf, sparkHeights, type HomeReport } from '../lib/home';
import { stripPrivateUse } from '../lib/insights';
import { languageName } from '../lib/lang';
import { splitUpcoming, type ReleasesData } from '../lib/library';
import { findItem } from '../lib/player-list';
import { onTitleChanged } from '../lib/title-events';
import { backdropUrl, langBadge, posterUrl, providerName } from '../lib/media';
import type { DeliveredItem, Stats } from '../lib/types';
import { Icon, RESULT_META } from '../components/Icon';
import { UpcomingCard } from '../components/LibraryCards';
import { usePlayer, useToast, type PlaySpec } from '../components/Player';
import { Link } from '../router';

const REFRESH_MS = 30_000;
const HERO_MAX_AGE_MS = 7 * 86_400_000;
/** Cause chips in this order; each links to History filtered by that result. */
const CAUSES = ['fallback', 'language-unknown', 'none', 'youtube-only', 'provider-error', 'partial'];

function playSpecFor(item: DeliveredItem): PlaySpec {
  const name = item.title ?? item.imdbId;
  return {
    title: `${name} · ${langBadge(item.language)}`,
    url: item.url,
    container: item.container,
    summary: [
      languageName(item.language),
      providerName(item.providerId),
      item.height ? qualityLabel(item.height) : '',
    ]
      .filter(Boolean)
      .join(' · '),
    target: { type: item.type, imdbId: item.imdbId, profileId: item.profileId, name },
  };
}

/**
 * Home's lists are cached or show what was delivered back then, so a trailer is looked up when it is played: one that was
 * hidden or marked since does not open again.
 */
function usePlayServed(): (spec: PlaySpec) => void {
  const play = usePlayer();
  const toast = useToast();
  return useCallback(
    (spec: PlaySpec) => {
      const t = spec.target!;
      void api
        .answer(t.type, t.imdbId, t.profileId)
        .catch(() => undefined)
        .then((served) => {
          if (!served) return play(spec);
          const item = served.items[Math.max(0, findItem(served.items, spec))];
          if (!item) return toast(`No trailer is served for ${t.name} right now`);
          const same = findItem([item], spec) === 0;
          play({
            ...spec,
            url: item.url,
            container: item.container,
            summary: same ? spec.summary : item.title,
            target: { ...t, key: item.key },
          });
        });
    },
    [play, toast],
  );
}

function Tile({ item, showProfile }: { item: DeliveredItem; showProfile: boolean }) {
  const play = usePlayServed();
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

type NewTrailer = HomeReport['newTrailers'][number];

function newSpec(n: NewTrailer, profileId: string): PlaySpec | undefined {
  if (!n.stream) return undefined;
  const name = stripPrivateUse(n.title ?? n.imdbId);
  return {
    title: name,
    url: n.stream.url,
    container: n.stream.container,
    summary: stripPrivateUse(n.stream.title),
    target: { type: n.type, imdbId: n.imdbId, profileId, name },
  };
}

/** Where a title without a playable stream goes: History's lookup, prefilled. */
const lookupLink = (n: NewTrailer) => `/history?lookup=${n.imdbId}&type=${n.type}`;

function NewTile({ n, profileId }: { n: NewTrailer; profileId: string }) {
  const play = usePlayServed();
  const [broken, setBroken] = useState(false);
  const name = stripPrivateUse(n.title ?? n.imdbId);
  const spec = newSpec(n, profileId);
  const cover = (
    <>
      {!broken && (
        <img
          src={backdropUrl(n.imdbId)}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      )}
      <span className="tags">
        <b>{n.type === 'series' ? 'Series' : 'Movie'}</b>
      </span>
      {spec && (
        <span className="disc">
          <Icon name="play" fill />
        </span>
      )}
    </>
  );
  return (
    <article>
      {spec ? (
        <button
          className={`thumb cover${broken ? ' empty' : ''}`}
          aria-label={`Play trailer for ${name}`}
          onClick={() => play(spec)}
        >
          {cover}
        </button>
      ) : (
        <Link
          className={`thumb cover${broken ? ' empty' : ''}`}
          to={lookupLink(n)}
          aria-label={`Look up ${name}`}
        >
          {cover}
        </Link>
      )}
      <h3>{name}</h3>
      <p className="info">
        <b>{n.provider ? providerName(n.provider) : 'Indexer'}</b> · {relativeTime(n.ts)}
      </p>
    </article>
  );
}

function Kpis({ home }: { home: HomeReport }) {
  const { index, aiometadata, meta, profile } = home;
  const share = percentOf(index.preferred, index.answers);
  const spark = sparkHeights(aiometadata.hours.map((h) => h.answers));
  return (
    <div className="home-kpis" id="kpis">
      <div>
        <b>{index.withTrailers.toLocaleString('en-US')}</b>
        <small>
          titles with a trailer
          {index.answers
            ? ` · ${percentOf(index.withTrailers, index.answers)}% of ${index.answers.toLocaleString('en-US')}`
            : ''}
        </small>
      </div>
      <div>
        <b className="ok">{share === null ? '–' : `${share}%`}</b>
        <small>
          in {languageName(profile.language.split('-')[0]!)} · {countOf(index.preferred, 'title')}
          {home.profileCount > 1 ? ` · profile ${profile.name}` : ''}
        </small>
      </div>
      <div>
        <b>{aiometadata.answers.toLocaleString('en-US')}</b>
        <small>answers to AIOMetadata in 24 h</small>
        {spark.length > 1 && (
          <span className="spark" aria-hidden="true">
            {spark.map((h, i) => (
              <i key={i} style={{ height: `${h}%` }} />
            ))}
          </span>
        )}
      </div>
      <div>
        <b>{meta.p99Ms === null ? '–' : `${Math.round(meta.p99Ms)} ms`}</b>
        <small>p99 answer time · {countOf(meta.non200, 'error')}</small>
      </div>
    </div>
  );
}

export function HomePage() {
  const play = usePlayServed();
  const [stats, setStats] = useState<Stats>();
  const [home, setHome] = useState<HomeReport>();
  const [releases, setReleases] = useState<ReleasesData>();
  const [error, setError] = useState<string>();
  const [heroBroken, setHeroBroken] = useState(false);
  const rail = useRef<HTMLDivElement>(null);
  const newRail = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    // Independent calls: when one fails, the other half of Home still renders.
    const [nextStats, nextHome] = await Promise.allSettled([api.stats('24h'), api.home()]);
    if (nextStats.status === 'fulfilled') setStats(nextStats.value);
    if (nextHome.status === 'fulfilled') setHome(nextHome.value);
    const failed = [nextStats, nextHome].find((r) => r.status === 'rejected');
    setError(failed ? (failed.reason as ApiError).message : undefined);
  }, []);

  // Release dates change once a day: read on its own, outside the 30 s refresh.
  useEffect(() => {
    api.releases().then(setReleases, () => undefined);
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), REFRESH_MS);
    const off = onTitleChanged(undefined, () => void load());
    return () => {
      window.clearInterval(t);
      off();
    };
  }, [load]);

  // Hero: the newest trailer the index found. Without one (a fresh index), the latest delivery to AIOMetadata.
  const fresh = home?.newTrailers ?? [];
  const coming = splitUpcoming(releases?.upcoming ?? []).featured;
  // A trailer found weeks ago is not news: the hero then falls back to the latest delivery.
  const hero = fresh[0] && Date.now() - fresh[0].ts < HERO_MAX_AGE_MS ? fresh[0] : undefined;
  const heroSpec = hero && newSpec(hero, home!.profile.id);
  const latest = hero ? undefined : stats?.recent[0];
  const heroId = hero?.imdbId ?? latest?.imdbId;
  const delivered = (stats?.recent ?? []).filter((d) => d.result === 'preferred' && d.imdbId !== heroId);
  useEffect(() => setHeroBroken(false), [heroId]);
  const showProfile = (stats?.profileCount ?? 1) > 1;
  const status = stats
    ? statusLine({
        failing: stats.providers.list.filter((p) => p.status === 'failing').length,
        index: stats.index,
      })
    : undefined;
  const paused = !!stats?.index.pauses.length;
  const causes = CAUSES.filter((c) => (stats?.attentionByCause[c] ?? 0) > 0);
  const scroll = (target: RefObject<HTMLDivElement | null>, dir: number) =>
    target.current?.scrollBy({ left: dir * target.current.clientWidth * 0.8, behavior: 'smooth' });

  return (
    <>
      <section className={`hero home-hero cover${heroId ? '' : ' bare'}`}>
        {heroId && !heroBroken && (
          <img
            src={backdropUrl(heroId)}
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
          {hero ? (
            <>
              <p className="when">New in your index · {relativeTime(hero.ts)}</p>
              <h1>{stripPrivateUse(hero.title ?? hero.imdbId)}</h1>
              <div className="actions">
                {heroSpec ? (
                  <button
                    id="heroPlay"
                    className="btn"
                    aria-label={`Play trailer for ${hero.title ?? hero.imdbId}`}
                    onClick={() => play(heroSpec)}
                  >
                    <Icon name="play" fill /> Play trailer
                  </button>
                ) : (
                  <Link id="heroPlay" className="btn" to={lookupLink(hero)}>
                    <Icon name="search" /> Look up
                  </Link>
                )}
                <div className="stream">
                  <b>{stripPrivateUse(hero.stream?.title ?? 'Trailer found')}</b>
                  found by the indexer, not by a request
                </div>
              </div>
            </>
          ) : latest ? (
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
        {home && <Kpis home={home} />}
        {fresh.length > 0 && (
          <section id="fresh">
            <div className="head">
              <h2>New trailers in your index</h2>
              <div className="arrows">
                <button aria-label="Previous titles" onClick={() => scroll(newRail, -1)}>
                  <Icon name="left" />
                </button>
                <button aria-label="Next titles" onClick={() => scroll(newRail, 1)}>
                  <Icon name="right" />
                </button>
              </div>
            </div>
            <div className="rail" ref={newRail}>
              {fresh.map((n) => (
                <NewTile key={`${n.imdbId}/${n.type}`} n={n} profileId={home!.profile.id} />
              ))}
            </div>
          </section>
        )}
        {releases && coming.length > 0 && (
          <section id="coming">
            <div className="head">
              <h2>Coming up</h2>
              <Link to="/library?tab=releases" className="muted">
                All {releases.upcoming.length} in Library
              </Link>
            </div>
            <div className="rail">
              {coming.map((item) => (
                <UpcomingCard key={`${item.imdbId}/${item.type}`} item={item} today={releases.today} />
              ))}
            </div>
          </section>
        )}
        {delivered.length > 0 && (
          <section id="recent">
            <div className="head">
              <h2>Recently delivered</h2>
              <div className="arrows">
                <button aria-label="Previous titles" onClick={() => scroll(rail, -1)}>
                  <Icon name="left" />
                </button>
                <button aria-label="Next titles" onClick={() => scroll(rail, 1)}>
                  <Icon name="right" />
                </button>
              </div>
            </div>
            <div className="rail" ref={rail}>
              {delivered.map((item) => (
                <Tile key={item.id} item={item} showProfile={showProfile} />
              ))}
            </div>
          </section>
        )}

        {stats && (
          <Link to="/insights#coverage" className="recap" id="recap">
            <span>Last 24 hours</span>
            <span>
              {home && home.aiometadata.answers > 0
                ? `${countOf(home.aiometadata.answers, 'answer')} · `
                : ''}
              {stats.total ? `${countOf(stats.total, 'request')} in History` : 'No requests in History yet'}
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
              {groupByTitle(stats.attention, home?.asked ?? [], home?.profile.name)
                .slice(0, 4)
                .map((a) => {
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
                        <small>
                          {a.reason}
                          {a.asked > 1 ? ` Asked ${a.asked}×.` : ''}
                        </small>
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
