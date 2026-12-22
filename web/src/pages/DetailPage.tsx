import { useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import {
  absoluteTime,
  qualityLabel,
  relativeTime,
  sourceLine,
  tracksSummary,
  whySentence,
} from '../lib/format';
import { languageName } from '../lib/lang';
import { backdropUrl, langBadge, logoUrl, providerName } from '../lib/media';
import type { RequestRecord } from '../lib/types';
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

/** A delivered trailer: title, language and quality. Source, evidence and format are in Details. */
function Tile({ record, s, numbered }: { record: RequestRecord; s: Selected; numbered: boolean }) {
  const play = usePlayer();
  const [broken, setBroken] = useState(false);
  const c = s.candidate;
  const img = s.output.thumbnail ?? c.thumbnail ?? backdropUrl(record.imdbId);
  return (
    <article className="tile" data-provider={c.providerId}>
      <button
        className={`thumb cover${broken ? ' empty' : ''}`}
        aria-label={`Play trailer #${s.n}`}
        onClick={() => play(specFor(record, s))}
      >
        {!broken && (
          <img src={img} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
        )}
        {numbered && <span className="number">#{s.n}</span>}
        <span className="tags">
          <b>{langBadge(s.decision.language)}</b>
          {s.decision.height && <b>{s.decision.height}p</b>}
        </span>
        <span className="disc">
          <Icon name="play" fill />
        </span>
      </button>
      <h3>{c.title ?? s.output.title}</h3>
      <p className="info">
        {languageName(s.decision.language)}
        {s.decision.height ? ` · ${qualityLabel(s.decision.height)}` : ''}
      </p>
    </article>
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
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [logoBroken, setLogoBroken] = useState(false);
  const [heroBroken, setHeroBroken] = useState(false);

  useEffect(() => {
    setRecord(undefined);
    setError(undefined);
    setLogoBroken(false);
    setHeroBroken(false);
    let live = true;
    api.request(id).then(
      (r) => live && setRecord(r),
      (e: ApiError) =>
        live && setError(e.status === 404 ? 'This request is no longer in the history.' : e.message),
    );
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
  const first = delivered[0];
  const output = JSON.stringify({ trailerStreams: record.output.trailerStreams }, null, 2);
  const name = record.title ?? record.imdbId;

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
            <ResultStatus result={record.result} />
            {record.year && <span>{record.year}</span>}
            <span>{record.type === 'movie' ? 'Movie' : 'Series'}</span>
            <span title={absoluteTime(record.ts)}>{relativeTime(record.ts)}</span>
          </div>
          <div className="actions">
            <button
              id="mainPlay"
              className="btn"
              disabled={!first}
              onClick={() => first && play(specFor(record, first))}
            >
              <Icon name="play" fill /> Play trailer
            </button>
            {first ? (
              <div className="stream">
                <b>
                  {languageName(first.decision.language)}
                  {first.decision.height ? ` · ${first.decision.height}p` : ''}
                </b>
                {first.candidate.sourceLabel ?? providerName(first.candidate.providerId)}
              </div>
            ) : (
              <div className="stream">
                <b>No trailer delivered</b>
              </div>
            )}
          </div>
          <p className="why-line" id="whyLine">
            {whySentence({
              result: record.result,
              wanted: languageName(record.settings.preferredLanguage.split('-')[0]!),
              chosen: first && {
                language: languageName(first.decision.language.split('-')[0]!),
                provider: first.candidate.sourceLabel ?? providerName(first.candidate.providerId),
                evidence: first.candidate.audio.find((a) => !a.isAudioDescription)?.evidence,
                height: first.decision.height,
              },
              failedProvider: (() => {
                const failed = record.providers.find(
                  (p) => p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout'),
                );
                return failed ? providerName(failed.providerId) : undefined;
              })(),
              fallbackEnabled: record.settings.fallbackEnabled,
            })}
          </p>
        </div>
      </section>

      <div className="shell">
        {delivered.length > 0 && (
          <section>
            <div className="head">
              <h2>
                Delivered trailers <span className="count">{delivered.length}</span>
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
              {delivered.map((s) => (
                <Tile key={s.n} record={record} s={s} numbered={delivered.length > 1} />
              ))}
            </div>
          </section>
        )}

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
