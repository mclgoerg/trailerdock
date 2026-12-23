import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, type ApiError } from '../lib/api';
import {
  coverageShare,
  NONE_REASON_LABEL,
  pct,
  preferredShare,
  relativeTime,
  resultSummary,
  smallShare,
  spanLabel,
} from '../lib/format';
import { plural } from '../lib/gaps';
import { durationLabel, eventLoopTone, hourSlots, hourTick, newest, stripPrivateUse } from '../lib/insights';
import { languageName } from '../lib/lang';
import { providerName, upstreamName } from '../lib/media';
import type { InsightsReport } from '../lib/types';
import { Fold, revealId } from '../components/Fold';
import { TitlePoster } from '../components/TitlePoster';
import { GapsPanel } from '../components/GapsPanel';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Player';
import { Link } from '../router';

type Range = '24h' | '7d' | '30d';
type Tab = 'overview' | 'gaps' | 'sources' | 'index';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'gaps', label: 'Gaps' },
  { id: 'sources', label: 'Sources' },
  { id: 'index', label: 'Index & budget' },
];
/** Hash links (`/insights#gaps`, `#budget`) open the tab that holds their target. */
const TAB_OF_HASH: Record<string, Tab> = {
  gaps: 'gaps',
  sources: 'sources',
  index: 'index',
  budget: 'index',
  'time-to-index': 'index',
  'provisional-share': 'index',
};
const tabFromHash = (): Tab => TAB_OF_HASH[window.location.hash.slice(1)] ?? 'overview';

const ms = (value: number | null) => (value === null ? '–' : `${value} ms`);
const num = (v: number) => v.toLocaleString('en-US');
/** A source below this share of unique preferred wins (with enough answers to judge) is flagged for review. */
const REVIEW_SHARE = 0.005;
const REVIEW_MIN_ANSWERS = 50;
const PRIORITIES = ['Clicks', 'Requested stale', 'Seeds & catalogue', 'Refresh', 'Backfill'];
const PRIORITY_TONES = ['red', 'amber', 'violet', 'mint', 'muted'] as const;

function Bar({
  value,
  behind,
  tone = 'mint',
}: {
  value: number;
  /** A lighter bar behind (the larger share this one is part of). */
  behind?: number;
  tone?: 'mint' | 'amber' | 'red' | 'violet';
}) {
  return (
    <span className="ibar" aria-hidden="true">
      {behind !== undefined && (
        <span className="fill soft" style={{ width: `${Math.max(0, Math.min(100, behind * 100))}%` }} />
      )}
      <span className={`fill ${tone}`} style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }} />
    </span>
  );
}

function Block({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="insight" id={id}>
      <div className="head">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function InsightsPage() {
  const toast = useToast();
  const [range, setRange] = useState<Range>('24h');
  const [data, setData] = useState<InsightsReport>();
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [allTitles, setAllTitles] = useState(false);
  const [allAlerts, setAllAlerts] = useState(false);
  const [allTrailers, setAllTrailers] = useState(false);
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  useEffect(() => {
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const setTab = (next: Tab) => {
    setTabState(next);
    window.history.replaceState(null, '', next === 'overview' ? '/insights' : `/insights#${next}`);
  };

  const load = useCallback(() => {
    api.insights(range).then(setData, (e: ApiError) => setError(e.message));
  }, [range]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);
  // Links like /insights#budget open the fold that holds the target once the page is there.
  const loaded = !!data;
  useEffect(() => {
    if (loaded) revealId(window.location.hash.slice(1));
  }, [loaded, tab]);

  async function test() {
    setSending(true);
    try {
      const r = await api.sendTestAlert();
      toast(
        r.alert.state === 'local'
          ? 'Test alert recorded (no transport configured)'
          : `Test alert: ${r.alert.state}`,
      );
      load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  if (error)
    return (
      <div className="shell page">
        <div className="notice error">{error}</div>
      </div>
    );
  if (!data)
    return (
      <div className="shell page">
        <p className="muted">Loading…</p>
      </div>
    );
  const { coverage: cov, providers: prov, queue: q, aiometadata: aio, alerts, performance: perf } = data;
  const reasons = Object.entries(cov.noneReasons)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const reasonTotal = reasons.reduce((a, [, n]) => a + n, 0);
  const hourly = hourSlots(aio.hours, Date.now());
  const maxHour = Math.max(1, ...hourly.map((h) => h.answers));
  const pauses = Object.entries(prov.pauses).filter(([, s]) => s > 0);
  const backlog = q.byPriority ?? [];
  const backlogTotal = backlog.reduce((a, b) => a + b, 0);
  const maxHost = Math.max(1, ...data.budget.hosts.map((h) => h.requests));
  const wins = prov.uniqueWins;
  const sources = [...prov.health].sort(
    (a, b) =>
      (wins?.byProvider[b.id] ?? 0) - (wins?.byProvider[a.id] ?? 0) ||
      b.ok + b.empty - (a.ok + a.empty) ||
      a.id.localeCompare(b.id),
  );
  const titles = allTitles ? data.topNone : data.topNone.slice(0, 5);
  const alertCount = alerts.last.length;
  const wantedTags = [...new Set(cov.byProfile.map((p) => p.language))];
  const preferredLanguage = wantedTags.length === 1 ? languageName(wantedTags[0]!) : 'the preferred language';
  const showProfiles = data.profileCount > 1 && cov.byProfile.length > 0;

  return (
    <div className="shell page insights">
      <div className="s-title">
        <h1>Insights</h1>
        <div className="period" role="group" aria-label="Range">
          {(['24h', '7d', '30d'] as const).map((r) => (
            <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>
              {r}
            </button>
          ))}
        </div>
      </div>

      <div className="tabs-wrap">
        <div className="tabs" role="tablist" aria-label="Insights sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls="tabpanel"
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>
      <div id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'gaps' && <GapsPanel range={range} />}

        {tab === 'overview' && (
          <>
            <div className="metrics summary" aria-live="polite">
              <span>
                <strong>{pct(data.index.ready)}</strong>Index ready
              </span>
              <span>
                <strong>{pct(coverageShare(cov.results))}</strong>With a trailer
              </span>
              <span>
                <strong>{pct(preferredShare(cov.results))}</strong>In {preferredLanguage}
              </span>
              <span>
                <strong>{num(data.budget.requestsToday)}</strong>of {num(data.budget.requestsCap)} request
                budget today
              </span>
            </div>
            {pauses.length > 0 && (
              <p className="chips" role="status">
                {pauses.map(([name, s]) => (
                  <a
                    href="/insights#budget"
                    className="chip warn"
                    key={name}
                    onClick={(e) => {
                      e.preventDefault();
                      setTab('index');
                      requestAnimationFrame(() => revealId('budget'));
                    }}
                  >
                    <Icon name="alert" /> {upstreamName(name)} paused, resumes in{' '}
                    {Math.max(1, Math.ceil(s / 60))} min
                  </a>
                ))}
              </p>
            )}

            <Block id="coverage" title="Coverage">
              <div className="cols">
                <div className="panel">
                  <h3>By language</h3>
                  <ul className="irows" aria-label="Coverage by language">
                    {cov.byLanguage.map((l) => (
                      <li key={l.key}>
                        <span className="k">{l.key}</span>
                        <Bar value={preferredShare(l.results) ?? 0} behind={coverageShare(l.results) ?? 0} />
                        <span className="v">{pct(preferredShare(l.results))}</span>
                        <small className="sub">
                          {pct(coverageShare(l.results))} with a trailer · {resultSummary(l.results)}
                        </small>
                      </li>
                    ))}
                    {!cov.byLanguage.length && <li className="muted">No lookups in this period.</li>}
                  </ul>
                  {showProfiles && (
                    <>
                      <h3>By profile and type</h3>
                      <ul className="irows" aria-label="Coverage by profile and type">
                        {cov.byProfile.map((p) => (
                          <li key={`${p.profileId}-${p.language}`}>
                            <span className="k">
                              {p.name} <small>{p.language}</small>
                            </span>
                            <Bar
                              value={preferredShare(p.results) ?? 0}
                              behind={coverageShare(p.results) ?? 0}
                            />
                            <span className="v">{pct(preferredShare(p.results))}</span>
                          </li>
                        ))}
                        {cov.byType.map((t) => (
                          <li key={t.key}>
                            <span className="k">{t.key === 'series' ? 'Series' : 'Movies'}</span>
                            <Bar
                              value={preferredShare(t.results) ?? 0}
                              behind={coverageShare(t.results) ?? 0}
                            />
                            <span className="v">{pct(preferredShare(t.results))}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
                <div className="panel">
                  <h3>Why titles end without a trailer</h3>
                  <ul className="irows stacked" aria-label="Reasons for no trailer">
                    {reasons.slice(0, 3).map(([key, n]) => (
                      <li key={key}>
                        <span className="k">{NONE_REASON_LABEL[key] ?? key}</span>
                        <span className="v">{num(n)}</span>
                        <Bar
                          value={reasonTotal ? n / reasonTotal : 0}
                          tone={key === 'provider_failed' ? 'red' : 'amber'}
                        />
                      </li>
                    ))}
                    {!reasons.length && <li className="muted">Every lookup in this period got a trailer.</li>}
                  </ul>
                </div>
              </div>
              {data.topNone.length > 0 && (
                <>
                  <h3>Most asked without a trailer</h3>
                  <ul className="titles" aria-label="Top titles without a trailer">
                    {titles.map((t) => (
                      <li key={`${t.profileId}-${t.imdbId}`}>
                        <TitlePoster poster={t.poster} title={t.title} />
                        <span>
                          <b>{t.title ?? t.imdbId}</b>
                          <small>
                            {t.language} · {NONE_REASON_LABEL[t.reason] ?? t.reason} · asked {t.n}×
                          </small>
                        </span>
                      </li>
                    ))}
                  </ul>
                  {data.topNone.length > 5 && (
                    <button type="button" className="btn quiet" onClick={() => setAllTitles(!allTitles)}>
                      {allTitles ? 'Show fewer' : `Show all ${data.topNone.length}`}
                      <Icon name="down" className={allTitles ? 'up' : ''} />
                    </button>
                  )}
                  <button type="button" className="btn quiet" onClick={() => setTab('gaps')}>
                    Work through them in Gaps
                  </button>
                </>
              )}
            </Block>
          </>
        )}

        {tab === 'index' && (
          <Block id="index" title="Index & budget">
            <div className="cols">
              <div className="panel">
                <h3>
                  Backlog <small>{plural(q.queued, 'title')}</small>
                </h3>
                {backlogTotal > 0 && (
                  <span className="stack" aria-hidden="true">
                    {backlog.map((n, i) =>
                      n ? (
                        <span
                          key={i}
                          className={`fill ${PRIORITY_TONES[i]}`}
                          style={{ width: `${(n / backlogTotal) * 100}%` }}
                        />
                      ) : null,
                    )}
                  </span>
                )}
                {backlog.length > 0 && (
                  <p className="legend">
                    {PRIORITIES.map((label, i) => (
                      <span key={label}>
                        <i className={`dot ${PRIORITY_TONES[i]}`} /> {label} {num(backlog[i] ?? 0)}
                      </span>
                    ))}
                  </p>
                )}
                <small>
                  {num(data.index.answers)} published answers ·{' '}
                  {pct(data.index.answers ? data.index.withTrailers / data.index.answers : null)} with a
                  trailer · {data.index.candidates === null ? '–' : num(data.index.candidates)} source answers
                  stored · {num(q.perHour)} titles per hour
                </small>
                <small id="provisional-share">
                  Provisional (a core source failed):{' '}
                  {pct(data.index.answers ? data.index.provisional / data.index.answers : null)} · Optional
                  source skipped (answer final):{' '}
                  {pct(data.index.answers ? data.index.optionalSkipped / data.index.answers : null)}
                </small>
                <p className="legend" id="time-to-index">
                  {q.timeToIndex.p0.n > 0 ? (
                    <span>
                      A title somebody opened was indexed after {spanLabel(q.timeToIndex.p0.medianMs ?? 0)}{' '}
                      (median), {spanLabel(q.timeToIndex.p0.p95Ms ?? 0)} (95th percentile),{' '}
                      {plural(q.timeToIndex.p0.n, 'title')} in this range.
                    </span>
                  ) : (
                    <span>No title somebody opened was indexed in this range.</span>
                  )}
                </p>
              </div>
              <div className="panel" id="budget">
                <h3>Request budget today</h3>
                <ul className="irows" aria-label="Requests per host today">
                  <li>
                    <span className="k">Indexer requests</span>
                    <Bar
                      value={
                        data.budget.requestsCap ? data.budget.requestsToday / data.budget.requestsCap : 0
                      }
                      tone="violet"
                    />
                    <span className="v">
                      {num(data.budget.requestsToday)} / {num(data.budget.requestsCap)}
                    </span>
                  </li>
                  {data.budget.families
                    .filter((f) => f.cap !== null)
                    .map((f) => (
                      <li key={`cap-${f.name}`}>
                        <span className="k">{upstreamName(f.name)} (own cap)</span>
                        <Bar
                          value={f.cap ? f.used / f.cap : 0}
                          tone={f.cap && f.used >= f.cap ? 'amber' : 'mint'}
                        />
                        <span className="v">
                          {num(f.used)} / {num(f.cap ?? 0)}
                        </span>
                      </li>
                    ))}
                  {data.budget.hosts.slice(0, 8).map((h) => (
                    <li key={h.host}>
                      <span className="k">{h.host}</span>
                      <Bar value={h.requests / maxHost} tone={h.throttled ? 'amber' : 'mint'} />
                      <span className="v">{num(h.requests)}</span>
                      {(h.throttled > 0 || h.errors > 0) && (
                        <small className="sub">
                          {h.throttled ? `${h.throttled} throttled` : ''}
                          {h.throttled && h.errors ? ' · ' : ''}
                          {h.errors ? `${h.errors} failed` : ''}
                        </small>
                      )}
                    </li>
                  ))}
                  {!data.budget.hosts.length && <li className="muted">No upstream requests today.</li>}
                </ul>
                {q.waitingSeconds > 0 && (
                  <small className="warn-text">
                    The indexer waits {Math.ceil(q.waitingSeconds / 60)} min for the id maps.
                  </small>
                )}
              </div>
            </div>
          </Block>
        )}

        {tab === 'sources' && (
          <Block
            id="sources"
            title="Sources"
            aside={
              <Link to="/settings#sources" className="muted">
                Manage in Settings
              </Link>
            }
          >
            <div className="srcs">
              <div className="src-head">
                <span>Source</span>
                <span>
                  Unique preferred wins
                  <small> · {wins ? `${wins.days} days` : '14 days'}</small>
                </span>
                <span>Success</span>
              </div>
              {sources.map((h) => {
                const won = wins?.byProvider[h.id] ?? 0;
                const review =
                  !!wins && wins.preferred >= REVIEW_MIN_ANSWERS && won / wins.preferred < REVIEW_SHARE;
                const bad = (h.errorRate ?? 0) > 0.2;
                return (
                  <details key={h.id} className="src">
                    <summary>
                      <span className="name">
                        <i className={`dot ${bad ? 'red' : (h.errorRate ?? 0) > 0 ? 'amber' : 'mint'}`} />
                        {providerName(h.id)}
                      </span>
                      <span>
                        {wins ? smallShare(won, wins.preferred) : '–'}
                        {review && <span className="pill">review</span>}
                      </span>
                      <span>{pct(h.successRate)}</span>
                      <Icon name="down" className="down" />
                    </summary>
                    <p className="src-more">
                      {h.p50 !== null || h.p95 !== null ? `p50 ${ms(h.p50)} · p95 ${ms(h.p95)} · ` : ''}
                      {num(h.ok + h.empty)} answered · {num(h.failed)} failed · {num(h.timeout)} timed out
                      {wins ? ` · ${num(won)} unique wins of ${num(wins.preferred)}` : ''}
                      {h.lastError && (
                        <small className="error">
                          Last error {relativeTime(h.lastError.at)}: {h.lastError.message}
                        </small>
                      )}
                    </p>
                  </details>
                );
              })}
              {!sources.length && <p className="muted">No source ran in this period.</p>}
            </div>
            <small className="muted">
              {wins
                ? `A unique win is a published answer in the preferred language that only this source could give (${num(wins.preferred)} answers built in the last ${wins.days} days). Below 0.5 % a source is worth a review.`
                : 'Unique preferred wins are being computed.'}
            </small>
          </Block>
        )}

        {tab === 'overview' && (
          <>
            <Fold
              id="activity"
              title="Activity"
              summary={`${alertCount} alert${alertCount === 1 ? '' : 's'} · ${
                data.newTrailers.length ? `${data.newTrailers.length} new trailers` : 'nothing new found'
              }`}
            >
              <h3>Alerts</h3>
              <p className="muted">
                {alerts.transports.length
                  ? `Delivered through ${alerts.transports.join(', ')}.`
                  : 'Alerts are only listed here; to get them elsewhere, set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.'}{' '}
                {alerts.counts['sent'] ?? 0} sent · {alerts.counts['pending'] ?? 0} waiting ·{' '}
                {alerts.counts['failed'] ?? 0} failed · {alerts.counts['local'] ?? 0} recorded.
              </p>
              <ul className="titles" aria-label="Last alerts">
                {newest(alerts.last, allAlerts).map((a) => (
                  <li key={a.id}>
                    <span className="ph" />
                    <span>
                      <b>{stripPrivateUse(a.title)}</b>
                      <small>
                        {a.state} · {relativeTime(a.ts)} · {a.body}
                        {a.lastError ? ` · ${a.lastError}` : ''}
                      </small>
                    </span>
                  </li>
                ))}
                {!alerts.last.length && <li className="muted">No alerts yet.</li>}
              </ul>
              {alerts.last.length > 5 && (
                <button type="button" className="btn quiet" onClick={() => setAllAlerts(!allAlerts)}>
                  {allAlerts ? 'Show fewer' : `Show all ${alerts.last.length}`}
                  <Icon name="down" className={allAlerts ? 'up' : ''} />
                </button>
              )}
              <button className="btn" id="testAlert" onClick={test} disabled={sending}>
                <Icon name="alert" /> Send test alert
              </button>
              <h3>New trailers found</h3>
              <ul className="titles" aria-label="New trailers">
                {newest(data.newTrailers, allTrailers).map((e) => (
                  <li key={e.id}>
                    <span className="ph" />
                    <span>
                      <b>{stripPrivateUse(e.title ?? e.imdbId)}</b>
                      <small>
                        {e.kind.replace('_', ' ')} · {e.provider ? providerName(e.provider) : ''} ·{' '}
                        {stripPrivateUse(e.detail)} · {relativeTime(e.ts)}
                      </small>
                    </span>
                  </li>
                ))}
                {!data.newTrailers.length && (
                  <li className="muted">Nothing new yet. Upcoming and recent titles are refreshed daily.</li>
                )}
              </ul>
              {data.newTrailers.length > 5 && (
                <button type="button" className="btn quiet" onClick={() => setAllTrailers(!allTrailers)}>
                  {allTrailers ? 'Show fewer' : `Show all ${data.newTrailers.length}`}
                  <Icon name="down" className={allTrailers ? 'up' : ''} />
                </button>
              )}
            </Fold>

            <Fold
              id="advanced"
              title="Advanced"
              summary="performance, upstream requests, AIOMetadata traffic"
            >
              <h3>Performance</h3>
              <div className="metrics perf">
                <span>
                  <strong>{ms(perf.meta.p50Ms)}</strong>p50
                </span>
                <span>
                  <strong>{ms(perf.meta.p99Ms)}</strong>p99
                </span>
                <span>
                  <strong>{num(perf.meta.non200)}</strong>non-200 of {num(perf.meta.requests)}
                </span>
                <span className={`tone-${eventLoopTone(perf.eventLoop.p99Ms)}`}>
                  <strong>{durationLabel(perf.eventLoop.p99Ms)}</strong>event loop p99 (worst 10 s window)
                </span>
              </div>
              <p className="muted">
                Meta route as TrailerDock sees it (server side, from request to the last byte). Latency is a
                bucket upper bound (25 % steps). The event loop is sampled in 10 s windows; the figure is the
                slowest window's p99, against a 30 ms target.
                {Object.keys(perf.meta.byStatus).length > 0 &&
                  ` Statuses other than 200: ${Object.entries(perf.meta.byStatus)
                    .map(([code, n]) => `${code} ×${n}`)
                    .join(', ')}.`}
              </p>
              <h3>Upstream requests per day</h3>
              <ul className="days" aria-label="Upstream requests per day">
                {data.upstream.map((d) => (
                  <li key={d.day}>
                    <p className="day-total">
                      <b>{d.day}</b>
                      <span>
                        {num(d.total)} requests
                        {d.throttled ? ` · ${num(d.throttled)} throttled` : ''}
                        {d.errors ? ` · ${num(d.errors)} failed` : ''}
                      </span>
                    </p>
                    <ul className="day-hosts">
                      {d.hosts.slice(0, 6).map((h) => (
                        <li key={h.host}>
                          <span>{h.host}</span>
                          <span>{num(h.requests)}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
                {!data.upstream.length && <li className="muted">No upstream requests recorded yet.</li>}
              </ul>
              <h3>AIOMetadata traffic per hour (UTC)</h3>
              <p className="muted">
                {pct(aio.coldWarm.warmShare)} answered from a warm cache · {num(aio.coldWarm.cold)} cold
                lookups.
              </p>
              {aio.hours.length === 0 && <p className="muted">No traffic recorded yet.</p>}
              <ul className="hours" aria-label="Lookups per hour">
                {hourly.map((h, i) => (
                  <li key={h.hour} title={`${h.hour}:00 UTC: ${h.answers} lookups`}>
                    <span
                      className="col"
                      style={{ height: h.answers ? `${Math.max(3, (h.answers / maxHour) * 100)}%` : '2px' }}
                    />
                    <small>{hourTick(i, hourly.length, h.hour)}</small>
                  </li>
                ))}
              </ul>
              <h3>ID sources</h3>
              <p className="muted">
                {prov.idMap.titles > 0
                  ? `Id map: ${num(prov.idMap.titles)} titles (${prov.idMap.source ?? 'loaded'}${prov.idMap.builtAt ? `, built ${relativeTime(Date.parse(prov.idMap.builtAt))}` : ''}${prov.idMap.partial ? ', partial build' : ''}), checked ${prov.idMap.checkedAt ? relativeTime(prov.idMap.checkedAt) : 'never'}.`
                  : 'Id map: not loaded yet.'}
                {prov.justwatchBreakerOpen && ' JustWatch breaker open.'}
              </p>
            </Fold>
          </>
        )}
      </div>
    </div>
  );
}
