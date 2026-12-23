import { useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import {
  absoluteTime,
  NONE_REASON_LABEL,
  clientName,
  qualityLabel,
  relativeTime,
  seasonsText,
  seasonStrip,
  sourceLine,
  tracksSummary,
  whySentence,
  type AnswerItem,
} from '../lib/format';
import { languageName } from '../lib/lang';
import { backdropUrl, langBadge, logoUrl, providerName } from '../lib/media';
import type { OverrideTrailer, RequestRecord, ServedAnswer } from '../lib/types';
import { Fold } from '../components/Fold';
import { LogViewer } from '../components/LogViewer';
import { Icon, ResultStatus } from '../components/Icon';
import { usePlayer, useToast, type PlaySpec } from '../components/Player';
import { Link, useRouter } from '../router';

type Selected = {
  n: number;
  candidate: RequestRecord['candidates'][number]['candidate'];
  decision: Extract<RequestRecord['candidates'][number]['result'], { decision: 'selected' }>;
  output: RequestRecord['output']['trailerStreams'][number];
};

function selectedOf(record: RequestRecord): Selected[] {
  return record.candidates
    .flatMap((c) =>
      c.result.decision === 'selected' ? [{ n: c.result.n, candidate: c.candidate, decision: c.result }] : [],
    )
    .sort((a, b) => a.n - b.n)
    .flatMap((s) => {
      const output = record.output.trailerStreams[s.n - 1];
      return output ? [{ ...s, output }] : [];
    });
}

function specFor(record: RequestRecord, s: Selected): PlaySpec {
  const c = s.candidate;
  const name = record.title ?? record.imdbId;
  return {
    title: `${name} · #${s.n} · ${langBadge(s.decision.language)}`,
    url: s.output.url,
    container: c.container,
    summary: `${s.decision.height ? `${s.decision.height}p · ` : ''}${c.sourceLabel ?? providerName(c.providerId)}${c.container === 'mp4' ? ' · MP4' : ''}`,
    facts: [
      { label: 'Provider', value: c.sourceLabel ?? providerName(c.providerId) },
      {
        label: 'Language',
        value: `${languageName(s.decision.language)} · ${c.audio.find((a) => !a.isAudioDescription)?.evidence ?? 'unknown'}`,
      },
      {
        label: 'Delivery',
        value:
          s.decision.mode === 'hls-trim'
            ? 'trimmed HLS master'
            : s.decision.mode === 'play'
              ? 'stable redirect'
              : 'direct URL',
      },
      ...(s.decision.height ? [{ label: 'Delivered', value: qualityLabel(s.decision.height) }] : []),
    ],
  };
}

/** One trailer of the answer on show, whether it was delivered at request time or is served now. */
interface Shown {
  n: number;
  /** The stream name clients list. */
  name: string;
  /** The source's own title for the trailer. */
  info: string;
  thumb?: string;
  /** Language code for the badge (`DE`). */
  badge: string;
  height?: number;
  season?: number;
  source: string;
  preferred: boolean;
  spec: PlaySpec;
  /** Key for pin and hide (served answer only). */
  key?: string;
  pinned?: boolean;
}

/** `DE`, or what a `??` badge stands for. */
const badgeName = (badge: string): string =>
  badge === '??' ? 'Language unknown' : languageName(badge.toLowerCase());

const preferredBase = (record: RequestRecord) =>
  record.settings.preferredLanguage.split('-')[0]!.toLowerCase();

const seasonOf = (name: string): number | undefined => {
  const season = /^S(\d+) · /.exec(name)?.[1];
  return season ? Number(season) : undefined;
};

function shownFromDelivered(record: RequestRecord): Shown[] {
  return selectedOf(record).map((s) => {
    const c = s.candidate;
    return {
      n: s.n,
      name: s.output.title,
      info: c.title ?? '',
      thumb: s.output.thumbnail ?? c.thumbnail ?? backdropUrl(record.imdbId),
      badge: langBadge(s.decision.language),
      height: s.decision.height,
      season: seasonOf(s.output.title),
      source: c.sourceLabel ?? providerName(c.providerId),
      preferred: s.decision.language.split('-')[0]!.toLowerCase() === preferredBase(record),
      spec: specFor(record, s),
    };
  });
}

function shownFromServed(record: RequestRecord, served: ServedAnswer): Shown[] {
  const name = record.title ?? record.imdbId;
  return served.items.map((item) => {
    const language = (item.language ?? '').toLowerCase();
    const source = item.source ?? '';
    return {
      n: item.n,
      name: item.title,
      info: item.description?.split(' · ')[0] ?? '',
      thumb: item.thumbnail ?? backdropUrl(record.imdbId),
      badge: item.language ?? '',
      height: item.height,
      season: item.season,
      source,
      // Judged by the stored answer, not by the settings the old request ran with.
      preferred: !item.fallback && !item.languageUnknown,
      key: item.key,
      pinned: !!item.key && served.overrides?.pin?.key === item.key,
      spec: {
        title: `${name} · ${item.title}`,
        url: item.url,
        container: item.container,
        summary: `${item.height ? `${item.height}p · ` : ''}${source}${item.container === 'mp4' ? ' · MP4' : ''}`,
        facts: [
          { label: 'Provider', value: source },
          { label: 'Language', value: language ? languageName(language) : 'unknown' },
          { label: 'Answer', value: `served now · #${item.n}` },
          ...(item.height ? [{ label: 'Quality', value: qualityLabel(item.height) }] : []),
        ],
      },
    };
  });
}

/** A trailer: stream name, source title, language and quality badges. */
function Tile({
  record,
  s,
  numbered,
  curate,
}: {
  record: RequestRecord;
  s: Shown;
  numbered: boolean;
  /** Pin and hide (the served answer only). */
  curate?: { busy: boolean; onPin: () => void; onHide: () => void };
}) {
  const play = usePlayer();
  const [broken, setBroken] = useState(false);
  return (
    <article className={`tile${s.pinned ? ' pinned' : ''}`}>
      <button
        className={`thumb cover${broken ? ' empty' : ''}`}
        aria-label={`Play trailer #${s.n}`}
        onClick={() => play(s.spec)}
      >
        {!broken && (
          <img
            src={s.thumb ?? backdropUrl(record.imdbId)}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        )}
        {numbered && <span className="number">#{s.n}</span>}
        {s.pinned && (
          <span className="pinned-badge">
            <Icon name="pin" /> Pinned
          </span>
        )}
        <span className="tags">
          <b>{s.badge}</b>
          {s.height && <b>{s.height}p</b>}
        </span>
        <span className="disc">
          <Icon name="play" fill />
        </span>
      </button>
      <h3>{s.name}</h3>
      {s.info && <p className="info">{s.info}</p>}
      {curate && s.key && (
        <div className="tile-acts">
          <button type="button" className="btn quiet" disabled={curate.busy} onClick={curate.onPin}>
            <Icon name="pin" /> {s.pinned ? 'Unpin' : 'Pin first'}
          </button>
          <button type="button" className="btn quiet" disabled={curate.busy} onClick={curate.onHide}>
            <Icon name="eyeoff" /> Hide
          </button>
        </div>
      )}
    </article>
  );
}

/** Seasons 1 to N with the language of their trailer; a season without one is marked empty. */
function SeasonStrip({ shown }: { shown: Shown[] }) {
  const strip = seasonStrip(shown.map((s) => ({ season: s.season, language: s.badge })));
  if (!strip.length) return null;
  return (
    <ul className="seasons" aria-label="Trailer language per season">
      {strip.map(({ season, language }) => {
        const item = shown.find((s) => s.season === season);
        return (
          <li key={season} className={language ? '' : 'empty'}>
            S{season}{' '}
            {language ? <b className={item?.preferred ? 'pref' : 'fill'}>{language}</b> : <i>none</i>}
          </li>
        );
      })}
    </ul>
  );
}

/** The trailers a person hid for this title: "2 hidden · Show", each with Unhide. */
function HiddenList({
  hidden,
  busy,
  onUnhide,
}: {
  hidden: OverrideTrailer[];
  busy: boolean;
  onUnhide: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="hidden-line">
      <span>
        <Icon name="eyeoff" /> {hidden.length} hidden
      </span>
      <button type="button" className="linkbtn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close' : 'Show'}
      </button>
      {open && (
        <ul>
          {hidden.map((h) => (
            <li key={h.key}>
              <span>
                <b>{h.title ?? 'A trailer the index no longer holds'}</b>
                <small>{[h.source, h.height ? `${h.height}p` : ''].filter(Boolean).join(' · ')}</small>
              </span>
              <button type="button" className="btn quiet" disabled={busy} onClick={() => onUnhide(h.key)}>
                Unhide
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const capitalize = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** Episode pages ("folge 10") may be previews that spoil the season. */
const EPISODE_TITLE = /\b(?:folge|episode|épisode|episodio|aflevering)\s*\d+/i;

/** The names as a client lists them (cut at about 28 characters, as Odin does), the play order and what to watch for. */
function ClientList({
  record,
  shown,
  curated,
}: {
  record: RequestRecord;
  shown: Shown[];
  /** The title has a pin or hidden trailers. */
  curated: boolean;
}) {
  const cut = shown.filter((s) => s.name.length > 28).length;
  const first = shown[0];
  const episodeSeasons = shown.filter((s) => s.season !== undefined && EPISODE_TITLE.test(s.info));
  return (
    <section>
      <div className="head">
        <h2>As your client shows it</h2>
      </div>
      <div className="d-client">
        <div className="d-client-list" role="list" aria-label="Stream names as a client lists them">
          <small>Trailers · {record.title ?? record.imdbId}</small>
          {shown.map((s, i) => (
            <div key={s.n} role="listitem" title={s.name}>
              <i>{i + 1}</i>
              {clientName(s.name)}
            </div>
          ))}
        </div>
        <ul className="d-client-notes">
          {first && (
            <li>
              <b>
                Your client plays #{first.n} first
                {first.season !== undefined ? `: S${first.season}` : ''}{' '}
                {first.badge === '??' ? 'in an unknown language' : `in ${badgeName(first.badge)}`}.
              </b>
            </li>
          )}
          {cut > 0 && (
            <li>
              <b>Some clients, such as Odin, cut names after about 28 characters.</b>
              <small>
                {cut} of {shown.length} {cut === 1 ? 'is' : 'are'} longer, so the source name may be cut off.
              </small>
            </li>
          )}
          {curated && (
            <li>
              <b>Pins and hides are kept for this title across refreshes.</b>
              <small>
                Stored per profile. AIOMetadata may show the previous list until its trailer cache expires (24
                hours by default).
              </small>
            </li>
          )}
          {episodeSeasons.length > 0 && (
            <li className="warn">
              <b>
                {capitalize(seasonsText(episodeSeasons.map((s) => s.season!)))}{' '}
                {new Set(episodeSeasons.map((s) => s.season)).size === 1 ? 'comes' : 'come'} from episode
                pages ("
                {EPISODE_TITLE.exec(episodeSeasons[0]!.info)![0]}").
              </b>
              <small>These may be episode previews rather than season trailers.</small>
            </li>
          )}
        </ul>
      </div>
    </section>
  );
}

/** Per provider what it said for this request; sources with the same note are listed together. */
function SourcesSaid({ record, atRequest }: { record: RequestRecord; atRequest: boolean }) {
  const rows: { names: string[]; note: string; status: string; ids: string[] }[] = [];
  for (const p of record.providers) {
    if (p.kind !== 'direct') continue;
    const note =
      p.error ??
      (p.notes.length
        ? p.notes.join(' · ')
        : p.status === 'ok'
          ? `${p.count} candidate${p.count === 1 ? '' : 's'}`
          : 'Nothing found');
    const text = capitalize(note);
    const same =
      p.status === 'skipped' ? rows.find((r) => r.status === 'skipped' && r.note === text) : undefined;
    if (same) {
      same.names.push(providerName(p.providerId));
      same.ids.push(p.providerId);
    } else
      rows.push({ names: [providerName(p.providerId)], note: text, status: p.status, ids: [p.providerId] });
  }
  const kind = record.type === 'series' ? 'show' : 'movie';
  return (
    <section className="sources-said">
      <h2>{atRequest ? `At the request, ${relativeTime(record.ts)}` : 'What each source said'}</h2>
      <ul>
        {rows.map((r) => (
          <li key={r.ids.join()} className={r.status === 'failed' || r.status === 'timeout' ? 'bad' : ''}>
            <Icon name="miss" />
            <div>
              <b>{r.names.join(', ')}</b>
              <small>{r.note}</small>
            </div>
            {r.ids.includes('apple-tv') && (
              <Link
                className="btn"
                to={`/settings?override=${record.imdbId}&kind=${kind}#overrides`}
                title="Opens the Apple ID override with this title filled in"
              >
                Set Apple id
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Per delivered trailer: source, language evidence, container and what it was made from. */
function DeliveredFacts({ delivered }: { delivered: Selected[] }) {
  if (!delivered.length) return null;
  return (
    <ul className="dfacts" aria-label="Delivered trailers in detail">
      {delivered.map((s) => {
        const c = s.candidate;
        const evidence = c.audio.find((a) => !a.isAudioDescription)?.evidence ?? 'unknown';
        return (
          <li key={s.n}>
            <b>
              #{s.n} {c.sourceLabel ?? providerName(c.providerId)}
            </b>
            <small>
              <span className="evidence">{evidence}</span> ·{' '}
              {c.container === 'hls' ? 'HLS' : (c.container ?? 'file').toUpperCase()}
              {s.decision.mode === 'hls-trim' ? ' · trimmed' : ''} · {sourceLine(c, s.decision)}
            </small>
          </li>
        );
      })}
    </ul>
  );
}

function Why({ record }: { record: RequestRecord }) {
  const max = Math.max(1, ...record.providers.map((p) => p.durationMs));
  return (
    <details className="fold" id="why">
      <summary>
        Why this choice <Icon name="down" className="down" />
      </summary>
      <div className="logic">
        <div>
          <h3>Provider timeline</h3>
          <div className="timeline">
            {record.providers.map((p) => (
              <p
                key={p.providerId}
                className={
                  p.status === 'failed'
                    ? 'bad'
                    : p.status === 'timeout'
                      ? 'warn'
                      : p.status === 'empty' || p.status === 'skipped'
                        ? 'idle'
                        : ''
                }
              >
                <b>{providerName(p.providerId)}</b>
                <small>
                  {p.status === 'failed' ? 'provider_failed' : p.status}
                  {p.cached ? ' · cached' : ''}
                  {p.incomplete ? ' · incomplete' : ''} · {p.count} candidate{p.count === 1 ? '' : 's'}
                </small>
                <span className="muted" title={`${p.durationMs} ms`}>
                  {p.durationMs} ms{max > 1 && p.durationMs === max ? '' : ''}
                </span>
                {p.error && <small className="note error">{p.error}</small>}
                {p.notes.map((n, i) => (
                  <small className="note" key={i}>
                    {n}
                  </small>
                ))}
              </p>
            ))}
          </div>
        </div>
        <div>
          <h3>Candidate decisions</h3>
          <div id="list">
            {record.candidates.map(({ candidate: c, result }) => (
              <div className="decision" key={c.id}>
                <b>{c.sourceLabel ?? providerName(c.providerId)}</b>
                <small>
                  {c.container ?? (c.ytId ? 'YouTube' : '')}
                  {c.height ? ` · ${c.height}p` : ''}
                </small>
                {result.decision === 'selected' ? (
                  <span className="status">
                    <Icon name="check" /> #{result.n}
                  </span>
                ) : (
                  <span className="status s-none">
                    <Icon name="miss" /> Dropped
                  </span>
                )}
                <small className="why muted">
                  {c.title ? `${c.title} · ` : ''}
                  {result.decision === 'selected'
                    ? `${result.mode} · ${result.language}${result.height ? ` · delivered ${qualityLabel(result.height)}` : ''}`
                    : result.reason}
                </small>
                {(c.audio.length > 0 || c.hls?.multiAudio) && (
                  <details className="tracks why">
                    <summary>
                      {tracksSummary(c.audio, c.hls)} <Icon name="down" className="down" />
                    </summary>
                    <p>
                      {c.audio
                        .map(
                          (a) =>
                            `${a.lang}${a.isDefault ? ' (default)' : ''}${a.isAudioDescription ? ' (audio description)' : ''}`,
                        )
                        .join(' · ')}
                    </p>
                  </details>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </details>
  );
}

export function DetailPage({ id }: { id: string }) {
  const { navigate } = useRouter();
  const play = usePlayer();
  const toast = useToast();
  const [record, setRecord] = useState<RequestRecord>();
  const [served, setServed] = useState<ServedAnswer>();
  const [view, setView] = useState<'served' | 'delivered'>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [curating, setCurating] = useState(false);
  const [logoBroken, setLogoBroken] = useState(false);
  const [heroBroken, setHeroBroken] = useState(false);

  useEffect(() => {
    setRecord(undefined);
    setServed(undefined);
    setView(undefined);
    setError(undefined);
    setLogoBroken(false);
    setHeroBroken(false);
    let live = true;
    api
      .request(id)
      .then(async (r) => {
        // What the index serves now; a failure only means the switch is not offered.
        const now = await api.answer(r.type, r.imdbId, r.profileId).catch(() => undefined);
        if (live) {
          setServed(now);
          setRecord(r);
        }
      })
      .catch((e: ApiError) => {
        if (live) setError(e.status === 404 ? 'This request is no longer in the history.' : e.message);
      });
    return () => {
      live = false;
    };
  }, [id]);

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${what} copied`);
    } catch {
      toast('Copy failed: select the text instead');
    }
  };

  if (error) {
    return (
      <div className="shell page">
        <div className="notice error">
          {error} <Link to="/history">Back to history</Link>
        </div>
      </div>
    );
  }
  if (!record) return <div className="shell page muted">Loading…</div>;

  const delivered = selectedOf(record);
  const deliveredShown = shownFromDelivered(record);
  const servedShown = served ? shownFromServed(record, served) : [];
  // Both are offered only when they differ; then what is served now is the default (the history may be outdated).
  const differs =
    !!served && deliveredShown.map((s) => s.name).join('\n') !== servedShown.map((s) => s.name).join('\n');
  const showing = differs ? (view ?? 'served') : 'delivered';
  const shown = showing === 'served' ? servedShown : deliveredShown;
  const result = showing === 'served' && served ? served.result : record.result;
  const when = showing === 'served' && served ? served.builtAt : record.ts;
  const first = shown[0];
  const output = JSON.stringify({ trailerStreams: record.output.trailerStreams }, null, 2);
  const name = record.title ?? record.imdbId;
  // What the sentence is judged by: the profile's settings now for what is served now, else the request's own.
  const cfg = showing === 'served' && served ? served.settings : record.settings;
  const wanted = languageName(cfg.preferredLanguage.split('-')[0]!);

  async function rerun() {
    setBusy(true);
    try {
      navigate(`/history/${(await api.rerun(id)).id}`);
    } catch (e) {
      toast((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  /** The existing lookup (it asks the sources, like a request would), then the new record is shown. */
  async function lookUp() {
    setBusy(true);
    try {
      navigate(`/history/${(await api.resolve(record!.imdbId, record!.type, record!.profileId)).id}`);
    } catch (e) {
      toast((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  const canCurate = !!served && (showing === 'served' || !differs);
  // The tiles carry the keys of the served answer (when what is delivered is what is served, the two lists are the same).
  const tiles: Shown[] = canCurate
    ? shown.map((s, i) => ({ ...s, key: servedShown[i]?.key, pinned: servedShown[i]?.pinned }))
    : shown;
  const target = { profileId: record.profileId, type: record.type, imdbId: record.imdbId };

  /** Writes an override, then reloads what is served: the indexer rebuilds the answer from the stored candidates. */
  async function curate(run: () => Promise<unknown>, done: string) {
    setCurating(true);
    try {
      await run();
      toast(done);
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const now = await api.answer(record!.type, record!.imdbId, record!.profileId).catch(() => undefined);
        if (now) setServed(now);
        if (!now || now.current) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch (e) {
      toast((e as ApiError).message);
    } finally {
      setCurating(false);
    }
  }
  const curateTile = (s: Shown) => ({
    busy: curating,
    onPin: () =>
      void curate(
        () =>
          s.pinned
            ? api.clearTitleOverride(target, 'pin', s.key)
            : api.setTitleOverride(target, { action: 'pin', key: s.key }),
        s.pinned ? 'Unpinned: back to the automatic order' : `Pinned: #${s.n} goes first`,
      ),
    onHide: () =>
      void curate(() => api.setTitleOverride(target, { action: 'hide', key: s.key }), `Hidden: ${s.name}`),
  });
  const hiddenTrailers = canCurate ? (served?.overrides?.hidden ?? []) : [];

  const items: AnswerItem[] = shown.map((s) => ({
    language: badgeName(s.badge),
    preferred: s.preferred,
    season: s.season,
    provider: s.source,
  }));
  const firstDelivered = delivered[0];
  const sentence = whySentence({
    result,
    wanted,
    chosen:
      showing === 'delivered' && firstDelivered
        ? {
            language: badgeName(langBadge(firstDelivered.decision.language)),
            provider:
              firstDelivered.candidate.sourceLabel ?? providerName(firstDelivered.candidate.providerId),
            evidence: firstDelivered.candidate.audio.find((a) => !a.isAudioDescription)?.evidence,
            height: firstDelivered.decision.height,
          }
        : first && {
            language: badgeName(first.badge),
            provider: first.source,
            height: first.height,
          },
    items,
    latestSeasonFirst: cfg.latestSeasonFirst,
    failedProvider: (() => {
      const failed = record.providers.find(
        (p) => p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout'),
      );
      return failed ? providerName(failed.providerId) : undefined;
    })(),
    fallbackEnabled: cfg.fallbackEnabled,
  });

  return (
    <>
      <section className="hero d-hero cover">
        {!heroBroken && (
          <img
            src={backdropUrl(record.imdbId)}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setHeroBroken(true)}
          />
        )}
        <div className="shell">
          <Link to="/history" className="back">
            <Icon name="back" /> History
          </Link>
          {differs && (
            <div className="viewswitch" role="group" aria-label="Which answer to show">
              <button aria-pressed={showing === 'served'} onClick={() => setView('served')}>
                Served now · {servedShown.length}
              </button>
              <button aria-pressed={showing === 'delivered'} onClick={() => setView('delivered')}>
                Delivered {relativeTime(record.ts)} · {deliveredShown.length}
              </button>
            </div>
          )}
          <h1>
            {logoBroken ? (
              name
            ) : (
              <img
                src={logoUrl(record.imdbId)}
                alt={name}
                referrerPolicy="no-referrer"
                onError={() => setLogoBroken(true)}
              />
            )}
          </h1>
          <div className="meta">
            <ResultStatus result={result} />
            {record.year && <span>{record.year}</span>}
            <span>{record.type === 'movie' ? 'Movie' : 'Series'}</span>
            <span title={absoluteTime(when)}>{relativeTime(when)}</span>
            {showing === 'served' && served && !served.current && (
              <span className="chip warn">Republishing with new settings</span>
            )}
            {showing === 'served' && served?.provisional && <span className="chip warn">Provisional</span>}
          </div>
          {record.type === 'series' && <SeasonStrip shown={shown} />}
          <div className="actions">
            {first ? (
              <button id="mainPlay" className="btn" onClick={() => play(first.spec)}>
                <Icon name="play" fill /> Play trailer
              </button>
            ) : (
              <button id="mainPlay" className="btn" disabled={busy} onClick={lookUp}>
                <Icon name="refresh" /> {busy ? 'Looking up…' : 'Look up again now'}
              </button>
            )}
            {first ? (
              <div className="stream">
                <b>
                  {badgeName(first.badge)}
                  {first.height ? ` · ${first.height}p` : ''}
                  {first.season !== undefined ? ` · S${first.season}` : ''}
                </b>
                {first.source} · plays first
              </div>
            ) : (
              <div className="stream">
                <b>No trailer {showing === 'served' ? 'served' : 'delivered'}</b>
                Asks the sources again, like a request would
              </div>
            )}
          </div>
          <p className="why-line" id="whyLine">
            {!first && served?.reason && NONE_REASON_LABEL[served.reason]
              ? `${NONE_REASON_LABEL[served.reason]}.`
              : sentence}
          </p>
        </div>
      </section>

      <div className="shell">
        {shown.length > 0 && (
          <section>
            <div className="head">
              <h2>
                {showing === 'served' ? 'Served now' : 'Delivered trailers'}{' '}
                <span className="count">{shown.length}</span>
              </h2>
              <div className="arrows detail-arrows">
                <button
                  aria-label="Previous trailers"
                  onClick={(e) =>
                    (
                      e.currentTarget.closest('section')?.querySelector('.rail') as HTMLElement | null
                    )?.scrollBy({ left: -300, behavior: 'smooth' })
                  }
                >
                  <Icon name="left" />
                </button>
                <button
                  aria-label="Next trailers"
                  onClick={(e) =>
                    (
                      e.currentTarget.closest('section')?.querySelector('.rail') as HTMLElement | null
                    )?.scrollBy({ left: 300, behavior: 'smooth' })
                  }
                >
                  <Icon name="right" />
                </button>
              </div>
            </div>
            <div className="rail detail-rail">
              {tiles.map((s) => (
                <Tile
                  key={s.n}
                  record={record}
                  s={s}
                  numbered={shown.length > 1}
                  curate={canCurate ? curateTile(s) : undefined}
                />
              ))}
            </div>
          </section>
        )}

        {hiddenTrailers.length > 0 && (
          <HiddenList
            hidden={hiddenTrailers}
            busy={curating}
            onUnhide={(key) =>
              void curate(() => api.clearTitleOverride(target, 'hide', key), 'Unhidden: it takes part again')
            }
          />
        )}

        {shown.length > 0 && (
          <ClientList
            record={record}
            shown={shown}
            curated={canCurate && (hiddenTrailers.length > 0 || !!served?.overrides?.pin)}
          />
        )}
        {shown.length === 0 && <SourcesSaid record={record} atRequest={delivered.length > 0} />}

        <Why record={record} />

        <Fold title="Details" id="technical" summary="sources, JSON, text log">
          <div className="settings-used" style={{ marginBottom: 18 }}>
            <span>IMDb ID</span>
            <b className="mono">{record.imdbId}</b>
            <span>Requested</span>
            <b>{absoluteTime(record.ts)}</b>
            <span>Preferred language</span>
            <b>
              {record.settings.preferredLanguage} · {languageName(record.settings.preferredLanguage)}
            </b>
            <span>Fallback</span>
            <b>
              {record.settings.fallbackEnabled
                ? `on (${record.settings.fallbackLanguages.join(', ')})`
                : 'off'}
            </b>
            <span>Quality</span>
            <b>{qualityLabel(record.settings.preferredQuality)}</b>
            <span>Profile</span>
            <b>{record.profileName}</b>
          </div>
          <DeliveredFacts delivered={delivered} />
          <div className="codegrid">
            <div>
              <div className="head">
                <h3>Final JSON</h3>
                <button onClick={() => copy(output, 'JSON')} aria-label="Copy final JSON">
                  <Icon name="copy" /> Copy
                </button>
              </div>
              <pre id="json" tabIndex={0}>
                {output}
              </pre>
              <small className="muted">Cache-Control: {record.output.cacheControl}</small>
            </div>
            <div>
              <div className="head">
                <h3>Text log</h3>
              </div>
              <LogViewer log={record.log} rawUrl={api.logUrl(record.id)} onCopy={copy} />
            </div>
          </div>
          <div className="tools">
            <button
              className="btn"
              id="run"
              onClick={rerun}
              disabled={busy}
              title="Runs the selection again with the profile's current settings; provider answers come from the cache"
            >
              <Icon name="refresh" /> {busy ? 'Running…' : 'Re-run with current settings'}
            </button>
            <a className="btn" id="download" href={api.logUrl(record.id)} download>
              <Icon name="download" /> Download text log
            </a>
          </div>
        </Fold>
      </div>
    </>
  );
}
