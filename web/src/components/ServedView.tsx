/** The trailers of an answer as the request page and the title page show them: tiles, season strip, hidden list, client view. */
import { useState } from 'react';
import { api, type ApiError } from '../lib/api';
import { clientName, qualityLabel, seasonsText, seasonStrip } from '../lib/format';
import { languageName } from '../lib/lang';
import { backdropUrl } from '../lib/media';
import type { OverrideTrailer, ServedAnswer } from '../lib/types';
import { Icon } from './Icon';
import { usePlayer, useToast, type PlaySpec } from './Player';

/** One trailer of the answer on show, whether it was delivered at request time or is served now. */
export interface Shown {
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
  /** Marked "use it anyway" (the title page). */
  added?: boolean;
}

/** `DE`, or what a `??` badge stands for. */
export const badgeName = (badge: string): string =>
  badge === '??' ? 'Language unknown' : languageName(badge.toLowerCase());

export const seasonOf = (name: string): number | undefined => {
  const season = /^S(\d+) · /.exec(name)?.[1];
  return season ? Number(season) : undefined;
};

export function shownFromServed(title: { imdbId: string; name: string }, served: ServedAnswer): Shown[] {
  const { name } = title;
  return served.items.map((item) => {
    const language = (item.language ?? '').toLowerCase();
    const source = item.source ?? '';
    return {
      n: item.n,
      name: item.title,
      info: item.description?.split(' · ')[0] ?? '',
      thumb: item.thumbnail ?? backdropUrl(title.imdbId),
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
export function Tile({
  imdbId,
  s,
  numbered,
  curate,
}: {
  imdbId: string;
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
            src={s.thumb ?? backdropUrl(imdbId)}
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
        {!s.pinned && s.added && <span className="pinned-badge">Added by you</span>}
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

export const capitalize = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** Seasons 1 to N with the language of their trailer; a season without one is marked empty. */
export function SeasonStrip({ shown }: { shown: Shown[] }) {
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
export function HiddenList({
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

/** Episode pages ("folge 10") may be previews that spoil the season. */
const EPISODE_TITLE = /\b(?:folge|episode|épisode|episodio|aflevering)\s*\d+/i;

/** The names as a client lists them (cut at about 28 characters), the play order and what to watch for. */
export function ClientList({
  title,
  shown,
  curated,
}: {
  title: string;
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
          <small>Trailers · {title}</small>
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
              <b>Some clients cut names after about 28 characters.</b>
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

/**
 * Pin, hide and marks for the served answer: writes, then reloads until the indexer has rebuilt the answer from the stored
 * candidates.
 */
export function useCurate(
  target: { type: 'movie' | 'series'; imdbId: string; profileId: string } | undefined,
  onServed: (served: ServedAnswer) => void,
) {
  const toast = useToast();
  const [curating, setCurating] = useState(false);

  /** `done` as a function is asked after the write, when the toast depends on what came of it. */
  async function curate(run: () => Promise<unknown>, done: string | (() => string)) {
    setCurating(true);
    try {
      await run();
      toast(typeof done === 'function' ? done() : done);
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const now = await api.answer(target!.type, target!.imdbId, target!.profileId).catch(() => undefined);
        if (now) onServed(now);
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
            ? api.clearTitleOverride(target!, 'pin', s.key)
            : api.setTitleOverride(target!, { action: 'pin', key: s.key }),
        s.pinned ? 'Unpinned: back to the automatic order' : `Pinned: #${s.n} goes first`,
      ),
    onHide: () =>
      void curate(() => api.setTitleOverride(target!, { action: 'hide', key: s.key }), `Hidden: ${s.name}`),
  });
  const unhide = (key: string) =>
    void curate(() => api.clearTitleOverride(target!, 'hide', key), 'Unhidden: it takes part again');
  return { curating, curate, curateTile, unhide };
}
