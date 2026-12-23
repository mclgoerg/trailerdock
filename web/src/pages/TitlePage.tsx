/** `/title/:type/:imdbId`: one indexed title, with what is served, what was found and left out, and the index facts. */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  badgeName,
  ClientList,
  HiddenList,
  SeasonStrip,
  shownFromServed,
  Tile,
  useCurate,
} from '../components/ServedView';
import { Icon, ResultStatus } from '../components/Icon';
import { usePlayer, useToast } from '../components/Player';
import { api, type ApiError } from '../lib/api';
import { absoluteTime, NONE_REASON_LABEL, relativeTime, whySentence } from '../lib/format';
import { languageName } from '../lib/lang';
import { backdropUrl, logoUrl } from '../lib/media';
import {
  blockedCopy,
  dateSpan,
  hiddenSentence,
  markedSentence,
  markText,
  nextCheck,
  nothingFound,
  plainReason,
  shortDate,
} from '../lib/title';
import { onTitleChanged } from '../lib/title-events';
import type { ServedAnswer, TitleInfo } from '../lib/types';
import { Link } from '../router';

/** Rows of "Found, not used" before "Show all". */
const FOUND_SHOWN = 6;

type Found = TitleInfo['found'][number];

function FoundRow({
  f,
  busy,
  onUse,
  onUndo,
  onUnmark,
}: {
  f: Found;
  busy: boolean;
  onUse: () => void;
  onUndo: () => void;
  onUnmark: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const language = f.language === '??' ? 'Language unknown' : f.language && badgeName(f.language);
  return (
    <li className={f.used ? 'used' : ''}>
      <div className="t-pic">
        {f.thumbnail && !broken ? (
          <img
            src={f.thumbnail}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          <Icon name="play" fill />
        )}
      </div>
      <div className="text">
        <b>{f.title ?? (f.gone ? 'A trailer the index no longer holds' : 'Trailer')}</b>
        <small>{[f.source, language, f.height ? `${f.height}p` : ''].filter(Boolean).join(' · ')}</small>
        <small>
          {f.used && !f.reason && <em>Added by you</em>}
          {f.marks ? (
            <>
              {f.used && !f.reason && ' · '}
              {markText(f)}
            </>
          ) : (
            f.reason && plainReason(f.reason, f.language)
          )}
        </small>
      </div>
      <div className="t-mark">
        {f.marks && (
          <button type="button" className="btn quiet" disabled={busy} onClick={onUnmark}>
            Undo mark
          </button>
        )}
        {f.used ? (
          <button type="button" className="btn quiet" disabled={busy} onClick={onUndo}>
            Stop using
          </button>
        ) : (
          f.playable &&
          !f.served &&
          !f.marks?.includes('wrong-title') &&
          !blockedCopy(f.reason) && (
            <button type="button" className="btn quiet" disabled={busy} onClick={onUse}>
              Use it anyway
            </button>
          )
        )}
      </div>
    </li>
  );
}

function Facts({ info, watching, onWatch }: { info: TitleInfo; watching?: boolean; onWatch: () => void }) {
  const [open, setOpen] = useState(false);
  const f = info.facts;
  return (
    <aside className="t-facts">
      <h2>In your index</h2>
      <dl>
        <dt>Asked by your client</dt>
        <dd title={f.lastRequested ? absoluteTime(f.lastRequested) : undefined}>
          {f.requests
            ? `${f.requests.toLocaleString('en-US')}×${f.lastRequested ? `, last ${relativeTime(f.lastRequested)}` : ''}`
            : 'Not yet'}
        </dd>
        {info.released && (
          <>
            <dt>Released</dt>
            <dd>{shortDate(info.released)}</dd>
          </>
        )}
        <dt>In the index since</dt>
        <dd>{f.indexedSince ? shortDate(f.indexedSince) : 'Not yet'}</dd>
        <dt>Sources last checked</dt>
        <dd>{f.checkedFrom && f.checkedTo ? dateSpan(f.checkedFrom, f.checkedTo) : 'Not yet'}</dd>
        <dt>Next check</dt>
        <dd>{nextCheck(f)}</dd>
        <dt>IMDb ID</dt>
        <dd className="mono">{info.imdbId}</dd>
      </dl>
      {watching !== undefined && (
        <label className="t-row">
          <span>
            <b>Tell me about new trailers</b>
            <small>Even when this title is no longer recent</small>
          </span>
          <input type="checkbox" role="switch" checked={watching} onChange={onWatch} />
        </label>
      )}
      <button
        type="button"
        className="t-row"
        aria-expanded={open}
        disabled={!info.requests.length}
        onClick={() => setOpen(!open)}
      >
        <span>
          <b>Requests in History</b>
          <small>{info.requests.length ? 'What was delivered back then' : 'None kept'}</small>
        </span>
        <Icon name={open ? 'down' : 'right'} />
      </button>
      {open && (
        <ul className="t-requests">
          {info.requests.map((r) => (
            <li key={r.id}>
              <Link to={`/history/${r.id}`}>
                <ResultStatus result={r.result} />
                <span title={absoluteTime(r.ts)}>{relativeTime(r.ts)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

export function TitlePage({ type, imdbId }: { type: 'movie' | 'series'; imdbId: string }) {
  const play = usePlayer();
  const toast = useToast();
  const [profileId, setProfileId] = useState(
    () => new URLSearchParams(window.location.search).get('profile') ?? undefined,
  );
  const [info, setInfo] = useState<TitleInfo>();
  const [served, setServed] = useState<ServedAnswer>();
  const [watching, setWatching] = useState<boolean>();
  const [error, setError] = useState<string>();
  const [asking, setAsking] = useState(false);
  const [all, setAll] = useState(false);
  const [logoBroken, setLogoBroken] = useState(false);
  const [heroBroken, setHeroBroken] = useState(false);

  // What comes back for a profile that is no longer selected is dropped.
  const selected = useRef(profileId);
  selected.current = profileId;

  const load = useCallback(async () => {
    const next = await api.title(type, imdbId, profileId);
    const now = await api.answer(type, imdbId, next.profileId).catch(() => undefined);
    if (selected.current !== profileId) return undefined;
    setInfo(next);
    setServed(now);
    return { info: next, served: now };
  }, [type, imdbId, profileId]);

  useEffect(() => {
    let live = true;
    load()
      .then(async (loaded) => {
        if (!loaded) return;
        const watch = await api.watch(type, imdbId, loaded.info.profileId).catch(() => undefined);
        if (live) setWatching(watch?.watching);
      })
      .catch((e: ApiError) => {
        if (live) setError(e.status === 404 ? 'There is no such title or profile.' : e.message);
      });
    return () => {
      live = false;
    };
  }, [load, type, imdbId]);

  const target = info && { type, imdbId, profileId: info.profileId };
  /** A pin, hide or mark also changes what is left unused. */
  const { curating, curate, curateTile, unhide } = useCurate(target, (next) => {
    const stale = () => !!selected.current && selected.current !== next.profileId;
    if (stale()) return;
    setServed(next);
    if (next.current)
      void api.title(type, imdbId, next.profileId).then(
        (i) => {
          if (!stale()) setInfo(i);
        },
        () => {},
      );
  });

  // A write in the player on top of this page shows here at once.
  useEffect(() => onTitleChanged(imdbId, () => void load().catch(() => undefined)), [imdbId, load]);

  if (error) {
    return (
      <div className="shell page">
        <div className="notice error">
          {error} <Link to="/">Back to Home</Link>
        </div>
      </div>
    );
  }
  if (!info || !target) return <div className="shell page muted">Loading…</div>;

  const name = info.title ?? imdbId;
  const used = new Set(info.used);
  const shown = served
    ? shownFromServed({ imdbId, name }, served).map((s) => ({ ...s, added: !!s.key && used.has(s.key) }))
    : [];
  const first = shown[0];
  const hidden = served?.overrides.hidden ?? [];
  const unused = info.found.filter((f) => !f.used && !f.served).length;
  const marked = info.found.some((f) => f.marks);
  const wrongLanguage = served?.overrides.wrongLanguage;

  /**
   * The list is read at once as well: a title without a published answer has nothing to wait for, and it says whether a
   * marked trailer found a place.
   */
  const mark = (key: string, on: boolean) => {
    let full = false;
    void curate(
      async () => {
        await (on ? api.setTitleMark(target, key, 'use') : api.clearTitleMark(target, key, 'use'));
        const loaded = await load();
        full = !!loaded?.info.found.find((f) => f.key === key)?.reason;
      },
      () =>
        !on ? 'No longer used' : full ? 'Marked, but the list is full' : 'Added: it plays after the others',
    );
  };

  const unmark = (f: Found) =>
    void curate(async () => {
      for (const m of f.marks ?? []) await api.clearTitleMark(target, f.key, m);
      await load();
    }, 'Mark removed');

  async function refresh() {
    setAsking(true);
    try {
      const before = { built: served?.builtAt, checked: info!.facts.checkedTo };
      await api.refreshTitle(type, imdbId, info!.profileId);
      toast('Asking the sources');
      // The indexer works through its list: wait a short while, then leave it to the next visit.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const next = await load();
        if (!next || next.served?.builtAt !== before.built || next.info.facts.checkedTo !== before.checked)
          break;
      }
    } catch (e) {
      toast((e as ApiError).message);
    } finally {
      setAsking(false);
    }
  }

  async function toggleWatch() {
    const next = !watching;
    try {
      await api.setWatch(type, imdbId, target!.profileId, next);
      setWatching(next);
    } catch (e) {
      toast((e as ApiError).message);
    }
  }

  const sentence = !info.indexed
    ? 'This title is not in your index yet. It is added when your client asks for it, or ask the sources now.'
    : !served
      ? 'The sources have been asked, but no answer is published for this profile yet.'
      : !first && hidden.length && served.reason !== 'removed_by_you'
        ? hiddenSentence(info.found)
        : !first && NONE_REASON_LABEL[served.reason]
          ? `${NONE_REASON_LABEL[served.reason]}.`
          : (markedSentence(first, wrongLanguage) ??
            whySentence({
              result: served.result,
              wanted: languageName(served.settings.preferredLanguage.split('-')[0]!),
              chosen: first && {
                language: badgeName(first.badge),
                provider: first.source,
                height: first.height,
              },
              items: shown.map((s) => ({
                language: badgeName(s.badge),
                preferred: s.preferred,
                season: s.season,
                provider: s.source,
              })),
              latestSeasonFirst: served.settings.latestSeasonFirst,
              fallbackEnabled: served.settings.fallbackEnabled,
            }));

  return (
    <>
      <section className="hero d-hero cover">
        {!heroBroken && (
          <img
            src={backdropUrl(imdbId)}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setHeroBroken(true)}
          />
        )}
        <div className="shell">
          <Link to="/library" className="back">
            <Icon name="back" /> Library
          </Link>
          <h1>
            {logoBroken ? (
              name
            ) : (
              <img
                src={logoUrl(imdbId)}
                alt={name}
                referrerPolicy="no-referrer"
                onError={() => setLogoBroken(true)}
              />
            )}
          </h1>
          <div className="meta">
            {served && <ResultStatus result={served.result} />}
            {info.year && <span>{info.year}</span>}
            <span>{type === 'movie' ? 'Movie' : 'Series'}</span>
            {served && <span title={absoluteTime(served.builtAt)}>{relativeTime(served.builtAt)}</span>}
            {served && !served.current && <span className="chip warn">Republishing with new settings</span>}
            {served?.provisional && <span className="chip warn">Provisional</span>}
          </div>
          {type === 'series' && <SeasonStrip shown={shown} />}
          <div className="actions t-actions">
            {first && (
              <>
                <button id="mainPlay" className="btn" onClick={() => play(first.spec)}>
                  <Icon name="play" fill /> Play trailer
                </button>
                <div className="stream">
                  <b>
                    {badgeName(first.badge)}
                    {first.height ? ` · ${first.height}p` : ''}
                    {first.season !== undefined ? ` · S${first.season}` : ''}
                  </b>
                  {first.source} · plays first
                </div>
              </>
            )}
            <button type="button" className="btn t-refresh" disabled={asking} onClick={() => void refresh()}>
              <Icon name="refresh" />{' '}
              {asking ? 'Asking…' : info.indexed ? 'Refresh now' : 'Ask the sources now'}
            </button>
            {info.profiles.length > 1 && (
              <select
                className="t-profile"
                aria-label="Profile"
                value={info.profileId}
                onChange={(e) => {
                  window.history.replaceState(null, '', `?profile=${encodeURIComponent(e.target.value)}`);
                  setProfileId(e.target.value);
                }}
              >
                {info.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <p className="why-line" id="whyLine">
            {sentence}
          </p>
        </div>
      </section>

      <div className="shell">
        {shown.length > 0 && (
          <section>
            <div className="head">
              <h2>
                Served now <span className="count">{shown.length}</span>
              </h2>
            </div>
            <div className="t-grid">
              {shown.map((s) => (
                <Tile key={s.n} imdbId={imdbId} s={s} numbered={shown.length > 1} curate={curateTile(s)} />
              ))}
            </div>
          </section>
        )}

        {hidden.length > 0 && <HiddenList hidden={hidden} busy={curating} onUnhide={unhide} />}

        <section className="t-two">
          <div>
            <div className="head">
              <h2>
                Found, not used <span className="count">{unused}</span>
              </h2>
            </div>
            {info.found.length ? (
              <ul className="t-found">
                {(all ? info.found : info.found.slice(0, FOUND_SHOWN)).map((f) => (
                  <FoundRow
                    key={f.key}
                    f={f}
                    busy={curating}
                    onUse={() => mark(f.key, true)}
                    onUndo={() => mark(f.key, false)}
                    onUnmark={() => unmark(f)}
                  />
                ))}
              </ul>
            ) : (
              <p className="muted">{nothingFound(info.indexed, shown.length, hidden.length)}</p>
            )}
            {!all && info.found.length > FOUND_SHOWN && (
              <button type="button" className="btn quiet t-more" onClick={() => setAll(true)}>
                Show all {info.found.length} <Icon name="down" />
              </button>
            )}
          </div>
          <Facts info={info} watching={watching} onWatch={() => void toggleWatch()} />
        </section>

        {shown.length > 0 && (
          <ClientList
            title={name}
            shown={shown}
            curated={hidden.length > 0 || !!served?.overrides.pin || used.size > 0 || marked}
          />
        )}
      </div>
    </>
  );
}
