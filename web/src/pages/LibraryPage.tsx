import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { api, type ApiError } from '../lib/api';
import {
  appendItems,
  countStates,
  MAX_PAGE,
  mergeReload,
  newTrailerNote,
  parseView,
  releaseDate,
  releaseDetail,
  releaseSummary,
  rowLine,
  SORT_LABELS,
  splitUpcoming,
  viewUrl,
  type LibraryPageData,
  type LibrarySort,
  type LibraryState,
  type LibraryTab,
  type LibraryView,
  type NewTrailersData,
  type ReleasesData,
} from '../lib/library';
import { languageName } from '../lib/lang';
import { providerName } from '../lib/media';
import { relativeTime } from '../lib/format';
import { Icon } from '../components/Icon';
import { PosterCard, TitleRow, UpcomingCard } from '../components/LibraryCards';
import { useRouter } from '../router';

const SEARCH_DELAY_MS = 250;
const RECENT_PAGE = 48;

/** What a history entry showed, so that Back from a title page returns to the same place. */
interface Place {
  url: string;
  data: unknown;
  extra: unknown;
  scrollY: number;
}
const places = new Map<string, Place>();
const MAX_PLACES = 20;

const savedKey = (): string | undefined => (window.history.state as { library?: string } | null)?.library;

/** A key in the state of the current history entry. */
function entryKey(): string {
  const state = window.history.state as { library?: string } | null;
  if (state?.library) return state.library;
  const library = Math.random().toString(36).slice(2);
  window.history.replaceState({ ...state, library }, '');
  return library;
}

/**
 * The data of one tab and view: loaded, or after Back shown as it was and then reloaded quietly (`reload`, which gets
 * what is shown); `extra` is what the tab has unfolded.
 */
function useTabData<T, E>(
  url: string,
  load: () => Promise<T>,
  initialExtra: E,
  reload: (shown: T) => Promise<T> = load,
) {
  const [restored] = useState(() => {
    const place = places.get(savedKey() ?? '');
    return place?.url === url ? place : undefined;
  });
  const [state, setState] = useState<{ url: string; data?: T }>({
    url,
    data: restored?.data as T | undefined,
  });
  const [extra, setExtra] = useState<E>((restored?.extra as E) ?? initialExtra);
  const [error, setError] = useState<string>();
  const shown = useRef(restored ? { url, data: restored.data as T } : undefined);
  const current = useRef(url);
  current.current = url;

  useEffect(() => {
    const back = shown.current?.url === url ? shown.current.data : undefined;
    (back === undefined ? load() : reload(back)).then(
      (data) => {
        if (current.current !== url) return;
        shown.current = undefined;
        setState({ url, data });
        setError(undefined);
      },
      // A failed quiet reload leaves the restored page as it is.
      (e: ApiError) => back === undefined && current.current === url && setError(e.message),
    );
    // `url` names everything `load` and `reload` read, so they are left out.
  }, [url]);

  useLayoutEffect(() => {
    if (restored) window.scrollTo(0, restored.scrollY);
  }, [restored]);

  /** Changes the data of `forUrl`; dropped when the view has moved on meanwhile. */
  const setData = useCallback(
    (forUrl: string, update: (data: T) => T) =>
      setState((s) => (s.url === forUrl && s.data ? { ...s, data: update(s.data) } : s)),
    [],
  );
  /** On a click on a title: the scroll position is gone once the next page renders. */
  const remember = useCallback(
    (event: MouseEvent) => {
      if (!state.data || !(event.target as Element).closest('a[href^="/title/"]')) return;
      const key = entryKey();
      places.delete(key);
      places.set(key, { url: state.url, data: state.data, extra, scrollY: window.scrollY });
      if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
    },
    [state, extra],
  );
  return { data: state.data, stale: state.url !== url, setData, extra, setExtra, error, remember };
}

function Tabs({ view, tabs }: { view: LibraryView; tabs?: LibraryPageData['tabs'] }) {
  const { navigate } = useRouter();
  const entries: [LibraryTab, string, string | undefined][] = [
    ['all', 'All titles', tabs?.titles.toLocaleString('en-US')],
    ['releases', 'Releases', tabs && `${tabs.comingUp.toLocaleString('en-US')} coming up`],
    ['new', 'New trailers', tabs?.newTrailers.toLocaleString('en-US')],
  ];
  return (
    <nav className="tabs" aria-label="Library">
      {entries.map(([tab, label, count]) => {
        const to = viewUrl({
          tab,
          sort: 'asked',
          q: '',
          ...(view.profile ? { profile: view.profile } : {}),
        });
        return (
          <a
            key={tab}
            href={to}
            aria-current={view.tab === tab ? 'page' : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              navigate(to, { replace: true });
            }}
          >
            {label}
            {count && <small>{count}</small>}
          </a>
        );
      })}
    </nav>
  );
}

function StateChips({
  counts,
  language,
  value,
  onChange,
}: {
  counts: LibraryPageData['counts'];
  language: string;
  value: LibraryState | undefined;
  onChange: (state: LibraryState | undefined) => void;
}) {
  const chips: [LibraryState | undefined, string, number][] = [
    [undefined, 'All', counts.all],
    ['preferred', `In ${language}`, counts.preferred],
    ['fallback', 'Fallback', counts.fallback],
    ['unknown', 'Language unknown', counts.unknown],
    ['none', 'No trailer', counts.none],
  ];
  return (
    <div className="seg" role="group" aria-label="Trailer">
      {chips
        .filter(([state, , n]) => state !== 'unknown' || n > 0 || value === 'unknown')
        .map(([state, label, n]) => (
          <button
            key={label}
            type="button"
            className={state}
            aria-pressed={value === state}
            onClick={() => onChange(state)}
          >
            {state && <i className="dot" />}
            {label} <b>{n.toLocaleString('en-US')}</b>
          </button>
        ))}
    </div>
  );
}

const nameOf = (tag: string) => languageName(tag.split('-')[0]!);

interface TabProps {
  view: LibraryView;
  update: (change: Partial<LibraryView>) => void;
}

function ProfileSelect({
  data,
  update,
}: {
  data: Pick<LibraryPageData, 'profile' | 'profiles'> | undefined;
  update: TabProps['update'];
}) {
  if (!data || data.profiles.length < 2) return null;
  return (
    <select
      aria-label="Profile"
      value={data.profile.id}
      onChange={(e) => update({ profile: e.target.value })}
    >
      {data.profiles.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function AllTitles({ view, update }: TabProps) {
  const url = viewUrl(view);
  const { data, stale, setData, error, remember } = useTabData<LibraryPageData, null>(
    url,
    () => api.library(view),
    null,
    async (shown) =>
      mergeReload(
        shown,
        await api.library(view, undefined, Math.max(1, Math.min(MAX_PAGE, shown.items.length))),
      ),
  );
  const [text, setText] = useState(view.q);
  const [busy, setBusy] = useState(false);
  const [moreError, setMoreError] = useState<string>();
  const typed = useRef(view.q);

  useEffect(() => {
    if (text === typed.current) return;
    const t = window.setTimeout(() => {
      typed.current = text;
      update({ q: text.trim() });
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [text, update]);
  // The URL can change without typing (the navigation link clears the search).
  useEffect(() => {
    if (view.q !== typed.current.trim()) {
      typed.current = view.q;
      setText(view.q);
    }
  }, [view.q]);

  async function more() {
    if (!data?.next) return;
    setBusy(true);
    try {
      const page = await api.library(view, data.next);
      setData(url, (d) => ({ ...page, items: appendItems(d.items, page.items) }));
      setMoreError(undefined);
    } catch (e) {
      setMoreError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div onClickCapture={remember}>
      <Tabs view={view} tabs={data?.tabs} />
      <div className="lbar">
        <label className="searchbox">
          <Icon name="search" />
          <input
            type="search"
            maxLength={100}
            aria-label="Search the library"
            placeholder={
              data
                ? `Search ${data.tabs.titles.toLocaleString('en-US')} titles or an IMDb ID`
                : 'Search titles or an IMDb ID'
            }
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <ProfileSelect update={update} data={data} />
        <select
          aria-label="Type"
          value={view.type ?? ''}
          onChange={(e) => update({ type: (e.target.value || undefined) as LibraryView['type'] })}
        >
          <option value="">All types</option>
          <option value="movie">Movies</option>
          <option value="series">Series</option>
        </select>
        <select
          aria-label="Sort"
          value={view.sort}
          onChange={(e) => update({ sort: e.target.value as LibrarySort })}
        >
          {Object.entries(SORT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {(error ?? moreError) && <div className="notice error">{error ?? moreError}</div>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && (
        <div aria-busy={stale}>
          <StateChips
            counts={data.counts}
            language={nameOf(data.profile.language)}
            value={view.state}
            onChange={(state) => update({ state })}
          />
          {data.items.length ? (
            <ul className="pgrid">
              {data.items.map((item) => (
                <PosterCard key={`${item.imdbId}/${item.type}`} item={item} />
              ))}
            </ul>
          ) : (
            <div className="empty">
              {view.q || view.state || view.type ? 'No titles match.' : 'The index has no titles yet.'}
            </div>
          )}
          {data.next && !stale && (
            <div className="more">
              <button type="button" className="btn" disabled={busy} onClick={() => void more()}>
                Show more <Icon name="down" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Releases({ view, update }: TabProps) {
  const url = `releases:${view.profile ?? ''}`;
  const { data, extra, setExtra, error, remember } = useTabData(url, () => api.releases(view.profile), {
    unfolded: false,
    recent: RECENT_PAGE,
  });
  if (!data)
    return (
      <>
        <Tabs view={view} />
        {error ? <div className="notice error">{error}</div> : <p className="muted">Loading…</p>}
      </>
    );
  const language = nameOf(data.profile.language);
  const coming = splitUpcoming(data.upcoming);
  const rows = data.upcoming.filter(
    (i) => coming.rows.includes(i) || (extra.unfolded && coming.folded.includes(i)),
  );
  const recent = data.recent.filter((i) => !view.state || i.state === view.state);
  const row = (i: ReleasesData['recent'][number]) => (
    <TitleRow
      key={`${i.imdbId}/${i.type}`}
      item={i}
      date={releaseDate(i.released!, `${i.released!.slice(0, 4)}-01-01`)}
      detail={releaseDetail(i.released!, data.today)}
      line={rowLine(i)}
    />
  );
  return (
    <div onClickCapture={remember}>
      <Tabs view={view} tabs={data.tabs} />
      {data.profiles.length > 1 && (
        <div className="lbar">
          <ProfileSelect update={update} data={data} />
        </div>
      )}
      <section>
        <div className="rhead">
          <h2>Coming up</h2>
          <small>{releaseSummary(data.upcoming, language, true)}</small>
        </div>
        {!data.upcoming.length && (
          <div className="empty">No title in the index has a later release date.</div>
        )}
        <div className="ugrid">
          {coming.featured.map((i) => (
            <UpcomingCard key={`${i.imdbId}/${i.type}`} item={i} today={data.today} />
          ))}
        </div>
        <ul className="tlist">{rows.map(row)}</ul>
        {coming.folded.length > 0 && (
          <div className="more start">
            <button
              type="button"
              className="btn"
              aria-expanded={extra.unfolded}
              onClick={() => setExtra({ ...extra, unfolded: !extra.unfolded })}
            >
              {extra.unfolded ? 'Show fewer' : `${coming.folded.length} more without a trailer`}{' '}
              <Icon name="down" />
            </button>
          </div>
        )}
      </section>
      <section>
        <div className="rhead">
          <h2>Out in the last 30 days</h2>
          <small>{releaseSummary(data.recent, language, false)}</small>
        </div>
        <StateChips
          counts={countStates(data.recent)}
          language={language}
          value={view.state}
          onChange={(state) => update({ state })}
        />
        {!recent.length && <div className="empty">No titles match.</div>}
        <ul className="tlist">{recent.slice(0, extra.recent).map(row)}</ul>
        {recent.length > extra.recent && (
          <div className="more">
            <button
              type="button"
              className="btn"
              onClick={() => setExtra({ ...extra, recent: extra.recent + RECENT_PAGE })}
            >
              Show more <Icon name="down" />
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

function NewTrailers({ view, update }: TabProps) {
  const { data, error, remember } = useTabData(view.profile ?? '', () => api.newTrailers(view.profile), null);
  return (
    <div onClickCapture={remember}>
      <Tabs view={view} tabs={data?.tabs} />
      {data && data.profiles.length > 1 && (
        <div className="lbar">
          <ProfileSelect update={update} data={data} />
        </div>
      )}
      {error && <div className="notice error">{error}</div>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && !data.items.length && (
        <div className="empty">No new trailers were found in the last 30 days.</div>
      )}
      <ul className="tlist">
        {data?.items.map((i: NewTrailersData['items'][number]) => (
          <TitleRow
            key={`${i.imdbId}/${i.type}`}
            item={i}
            date={new Date(i.ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
            detail={relativeTime(i.ts)}
            line={newTrailerNote(i.kind, i.provider && providerName(i.provider))}
          />
        ))}
      </ul>
    </div>
  );
}

export function LibraryPage() {
  const { search, navigate } = useRouter();
  const view = parseView(search);
  const latest = useRef(view);
  latest.current = view;
  const update = useCallback(
    (change: Partial<LibraryView>) => navigate(viewUrl({ ...latest.current, ...change }), { replace: true }),
    [navigate],
  );
  return (
    <div className="shell page library">
      <h1 className="page-title">Library</h1>
      {view.tab === 'releases' ? (
        <Releases view={view} update={update} />
      ) : view.tab === 'new' ? (
        <NewTrailers view={view} update={update} />
      ) : (
        <AllTitles view={view} update={update} />
      )}
    </div>
  );
}
