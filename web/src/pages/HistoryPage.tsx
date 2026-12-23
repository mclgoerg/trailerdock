import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type ApiError } from '../lib/api';
import { absoluteTime, relativeTime } from '../lib/format';
import { langBadge, posterUrl, providerName } from '../lib/media';
import { countOf, groupRepeats, resultCounts, type HistoryGroup } from '../lib/home';
import type { ProviderStatus, RequestSummary, Stats } from '../lib/types';
import { Icon, RESULT_META, ResultStatus } from '../components/Icon';
import { Link, useRouter } from '../router';

const PAGE = 40;
const REFRESH_MS = 10_000;
const RESULTS = ['preferred', 'fallback', 'language-unknown', 'youtube-only', 'none', 'provider-error'];

function Row({ g, showProfile }: { g: HistoryGroup<RequestSummary>; showProfile: boolean }) {
  const { r, n } = g;
  const chosen = r.chosen;
  return (
    <Link to={`/history/${r.id}`} className="hrow" data-result={r.result}>
      <img className="poster" src={posterUrl(r.imdbId)} alt="" loading="lazy" referrerPolicy="no-referrer" />
      <span className="t">
        <b>
          {r.title ?? r.imdbId}
          {r.year ? ` (${r.year})` : ''}
          {n > 1 && (
            <span className="repeat" title={`${countOf(n, 'request')} on this day`}>
              ×{n}
            </span>
          )}
        </b>
        <span className="source">
          {chosen
            ? `${providerName(chosen.providerId)} · ${langBadge(chosen.language)}${chosen.height ? ` · ${chosen.height}p` : ''}`
            : r.type === 'series'
              ? 'Series'
              : 'Movie'}
          {showProfile && r.profileName ? ` · ${r.profileName}` : ''}
        </span>
      </span>
      <ResultStatus result={r.result} />
      <time dateTime={new Date(r.ts).toISOString()} title={absoluteTime(r.ts)}>
        {relativeTime(r.ts)}
        {n > 1 && <small title={absoluteTime(g.first)}>first {relativeTime(g.first)}</small>}
      </time>
      <Icon name="right" />
    </Link>
  );
}

/** `?result=fallback` (links from Home's cause chips) preselects the result filter. */
function resultFromUrl(): string {
  const value = new URLSearchParams(window.location.search).get('result') ?? '';
  return RESULTS.includes(value) || value === 'partial' ? value : '';
}

export function HistoryPage() {
  const { navigate } = useRouter();
  const [items, setItems] = useState<RequestSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [result, setResult] = useState(resultFromUrl);
  const [provider, setProvider] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [auto, setAuto] = useState(true);
  const [group, setGroup] = useState(true);
  const [stats, setStats] = useState<Stats>();
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [profileCount, setProfileCount] = useState(1);
  const [error, setError] = useState<string>();
  const [lookupError, setLookupError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [imdb, setImdb] = useState('');
  const [kind, setKind] = useState<'movie' | 'series'>('movie');
  const [busy, setBusy] = useState(false);
  const filters = useRef<HTMLDialogElement>(null);
  const lookup = useRef<HTMLDialogElement>(null);
  // Read once, before the URL is rewritten to the result filter.
  const entry = useRef(new URLSearchParams(window.location.search));
  const live = useRef(true);

  const load = useCallback(async () => {
    try {
      const r = await api.requests({ result, provider, limit });
      if (!live.current) return;
      setItems(r.items);
      setTotal(r.total);
      setError(undefined);
    } catch (e) {
      if (live.current) setError((e as ApiError).message);
    } finally {
      if (live.current) setLoading(false);
    }
  }, [result, provider, limit]);

  useEffect(() => {
    live.current = true;
    void api
      .providers()
      .then((p) => live.current && setProviders(p))
      .catch(() => undefined);
    void api
      .stats('7d')
      .then((st) => live.current && setStats(st))
      .catch(() => undefined);
    void api
      .profiles()
      .then((p) => live.current && setProfileCount(p.length))
      .catch(() => undefined);
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    void load();
    if (!auto) return;
    const t = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [load, auto]);

  // Keep the URL in step with the result filter, so a cause chip link and the back button agree.
  useEffect(() => {
    const url = result ? `/history?result=${result}` : '/history';
    if (window.location.pathname + window.location.search !== url) window.history.replaceState(null, '', url);
  }, [result]);

  // `?lookup=tt…&type=series` (Home's "Look up") opens the lookup dialog prefilled; the parameters are dropped after.
  useEffect(() => {
    const params = entry.current;
    const id = params.get('lookup') ?? '';
    if (!/^tt\d{5,12}$/.test(id)) return;
    setImdb(id);
    setKind(params.get('type') === 'series' ? 'series' : 'movie');
    lookup.current?.showModal();
  }, []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((r) => `${r.title ?? ''} ${r.imdbId}`.toLowerCase().includes(q)) : items;
  }, [items, query]);
  const groups = useMemo(() => groupRepeats(shown, group), [shown, group]);
  const counts = stats ? resultCounts(stats) : undefined;
  const active = (result ? 1 : 0) + (provider ? 1 : 0);

  async function resolveNow(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setLookupError(undefined);
    try {
      const record = await api.resolve(imdb.trim(), kind);
      lookup.current?.close();
      navigate(`/history/${record.id}`);
    } catch (err) {
      setLookupError((err as ApiError).issues?.[0]?.message ?? (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shell page history">
      <div className="head">
        <h1 className="page-title">History</h1>
        <button
          type="button"
          id="lookupBtn"
          className="btn"
          onClick={() => {
            setLookupError(undefined);
            lookup.current?.showModal();
          }}
        >
          <Icon name="plus" /> Look up
        </button>
      </div>
      <div className="filters">
        <label className="searchbox">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Search history"
            placeholder="Search title or IMDb ID"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <button
          type="button"
          id="filtersBtn"
          className="btn"
          aria-haspopup="dialog"
          onClick={() => filters.current?.showModal()}
        >
          <Icon name="sliders" /> Filters
          {active > 0 && <span className="count">{active}</span>}
        </button>
      </div>
      <nav className="quick" aria-label="Result">
        {[['', 'All'], ...RESULTS.map((r) => [r, RESULT_META[r]?.label ?? r])].map(([value, label]) => {
          const n = counts?.[value!];
          // A rare result with no requests in the last 7 days is left out unless it is the one selected.
          if (value && n === 0 && value !== result) return null;
          return (
            <button
              key={value}
              type="button"
              className={`${value ? `s-${value}` : ''}${result === value ? ' on' : ''}`}
              aria-pressed={result === value}
              title="Counts of the last 7 days"
              onClick={() => setResult(value!)}
            >
              {value && <i className="dot" />}
              {label}
              {n !== undefined && <b>{n.toLocaleString('en-US')}</b>}
            </button>
          );
        })}
        <label className="group">
          <input type="checkbox" role="switch" checked={group} onChange={(e) => setGroup(e.target.checked)} />
          Group repeats
        </label>
      </nav>
      {active > 0 && (
        <p className="chips applied" aria-label="Applied filters">
          {result && (
            <button
              type="button"
              className="chip"
              onClick={() => setResult('')}
              aria-label="Clear result filter"
            >
              {RESULT_META[result]?.label ?? result} <Icon name="x" />
            </button>
          )}
          {provider && (
            <button
              type="button"
              className="chip"
              onClick={() => setProvider('')}
              aria-label="Clear provider filter"
            >
              {providerName(provider)} <Icon name="x" />
            </button>
          )}
        </p>
      )}
      {query && (
        <small id="matches" role="status">
          {shown.length} of {items.length} loaded match “{query}”
        </small>
      )}
      {error && <div className="notice error">{error}</div>}
      {!loading && !shown.length && (
        <div className="empty">
          {result || provider || query ? 'No requests match these filters.' : 'No requests yet.'}
        </div>
      )}
      <div id="rows">
        {groups.map((g, i) => (
          <Fragment key={g.r.id}>
            {(i === 0 || groups[i - 1]!.day !== g.day) && <h2 className="day">{g.day}</h2>}
            <Row g={g} showProfile={profileCount > 1} />
          </Fragment>
        ))}
      </div>
      {items.length < total && !query && (
        <button id="more" className="btn" onClick={() => setLimit(limit + PAGE)}>
          Show more ({total - items.length} older) <Icon name="down" />
        </button>
      )}
      <small id="summary" role="status">
        {total} request{total === 1 ? '' : 's'} · the last 2000 are kept
      </small>

      <dialog
        ref={filters}
        className="sheet"
        aria-labelledby="filtersTitle"
        onClick={(e) => e.target === filters.current && filters.current.close()}
      >
        <div className="head">
          <h2 id="filtersTitle">Filters</h2>
          <button
            type="button"
            className="square"
            aria-label="Close"
            onClick={() => filters.current?.close()}
          >
            <Icon name="x" />
          </button>
        </div>
        <label className="field">
          Result
          <select aria-label="Result" value={result} onChange={(e) => setResult(e.target.value)}>
            <option value="">All results</option>
            {RESULTS.map((r) => (
              <option key={r} value={r}>
                {RESULT_META[r]?.label ?? r}
              </option>
            ))}
            {result === 'partial' && <option value="partial">{RESULT_META['partial']!.label}</option>}
          </select>
        </label>
        <label className="field">
          Provider
          <select aria-label="Provider" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">All providers</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {providerName(p.id)}
              </option>
            ))}
          </select>
        </label>
        <label className="srow auto">
          <span>
            Refresh automatically
            <small>Every 10 seconds while this page is open.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            id="auto"
            checked={auto}
            onChange={(e) => setAuto(e.target.checked)}
          />
        </label>
        <div className="flex buttons">
          <button
            type="button"
            className="btn"
            disabled={!active}
            onClick={() => {
              setResult('');
              setProvider('');
            }}
          >
            Clear
          </button>
          <button type="button" className="btn primary" onClick={() => filters.current?.close()}>
            Show {total} request{total === 1 ? '' : 's'}
          </button>
        </div>
      </dialog>

      <dialog
        ref={lookup}
        aria-labelledby="lookupTitle"
        onClick={(e) => e.target === lookup.current && lookup.current.close()}
      >
        <form onSubmit={resolveNow}>
          <div className="head">
            <h2 id="lookupTitle">Look up a title</h2>
            <button
              type="button"
              className="square"
              aria-label="Close"
              onClick={() => lookup.current?.close()}
            >
              <Icon name="x" />
            </button>
          </div>
          <p className="muted">
            Looks the title up now with the first profile's settings and opens the result. Titles that are not
            in the index yet are fetched from the sources.
          </p>
          <div className="lookup-fields">
            <input
              placeholder="IMDb ID, e.g. tt16311594"
              value={imdb}
              onChange={(e) => setImdb(e.target.value)}
              aria-label="IMDb ID to look up"
              pattern="tt\d{5,12}"
              required
              autoFocus
            />
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as 'movie' | 'series')}
              aria-label="Type"
            >
              <option value="movie">Movie</option>
              <option value="series">Series</option>
            </select>
          </div>
          {lookupError && (
            <small className="error" role="alert">
              {lookupError}
            </small>
          )}
          <div className="flex buttons">
            <button type="button" className="btn" onClick={() => lookup.current?.close()}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy}>
              {busy ? 'Looking up…' : 'Look up'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
