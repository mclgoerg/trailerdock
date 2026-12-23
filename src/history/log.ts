import { redactText } from '../log/redact.js';
import type { Candidate } from '../providers/types.js';
import { describeAudio } from '../selection/select.js';
import type { CandidateRecord, ProviderRunSummary, RequestRecord } from './types.js';

function candidateLine(c: Candidate, decision: string): string {
  const parts = [`cand ${c.id}`, c.providerId];
  if (c.ytId) parts.push(`ytId=${c.ytId}`);
  else parts.push(c.container ?? 'file');
  if (c.height) parts.push(`${c.height}p`);
  if (c.title) parts.push(`"${c.title}"`);
  if (c.audio.length) {
    parts.push(`audio=${describeAudio(c.audio)}`);
    const evidence = [...new Set(c.audio.filter((a) => !a.isAudioDescription).map((a) => a.evidence))];
    parts.push(`evidence=${evidence.join('/') || 'none'}`);
  } else {
    parts.push('audio=none');
  }
  const all = [...new Set(Object.values(c.hls?.trimmable ?? {}).flat())];
  if (c.hls?.multiAudio) {
    parts.push(
      all.length
        ? `multi-audio default=${c.hls.defaultLang ?? '?'} trimmable to ${all.join(',')}`
        : `multi-audio default=${c.hls.defaultLang ?? '?'} not trimmable`,
    );
  }
  if (c.expiresAt) parts.push(`expires=${new Date(c.expiresAt * 1000).toISOString()}`);
  return `${parts.join(' ')} -> ${decision}`;
}

function providerLine(p: ProviderRunSummary): string {
  const bits = [`provider ${p.providerId}`, p.status === 'failed' ? 'provider_failed' : p.status];
  if (p.status !== 'skipped') bits.push(`${p.durationMs}ms`);
  bits.push(`candidates=${p.count}`);
  const tags = [
    p.kind === 'discovery' ? 'discovery' : '',
    p.cached ? 'cached' : '',
    p.stale ? 'stale' : '',
  ].filter(Boolean);
  if (tags.length) bits.push(`(${tags.join(', ')})`);
  if (p.timing) {
    const t = p.timing;
    bits.push(
      `ttfb=${t.ttfbMs}ms max=${t.ttfbMaxMs}ms reqs=${t.requests}${t.queueMaxMs >= 50 ? ` queued=${t.queueMaxMs}ms` : ''}`,
    );
  }
  if (p.error) bits.push(`reason: ${p.error}`);
  return bits.join(' ');
}

export interface LogInput {
  id: string;
  ts: number;
  profileName: string;
  imdbId: string;
  type: string;
  title?: string;
  settings: RequestRecord['settings'];
  providers: ProviderRunSummary[];
  candidates: CandidateRecord[];
  /** Final URLs per selected item, aligned with `select` lines. */
  urls: Map<number, string>;
  /** Effective heights per selected item (a trimmed master is capped at the preferred quality). */
  heights: Map<number, number | undefined>;
  result: string;
  partial: boolean;
  trailerCount: number;
  idsError?: string;
  /** Time to resolve the external ids (Wikidata, Cinemeta, Apple search), in ms. */
  idsMs?: number;
  /** Wall time of the whole resolve, in ms. */
  totalMs?: number;
  cache?: 'hit' | 'miss' | 'stale';
}

/** Human-readable decision log. Every line is redacted; the same lines go to stdout. */
export function renderLog(input: LogInput): string[] {
  const s = input.settings;
  const lines: string[] = [
    `${new Date(input.ts).toISOString()} req=${input.id} ${input.imdbId} ${input.type} ${input.title ? `"${input.title}" ` : ''}profile=${input.profileName} lang=${s.preferredLanguage} fallback=${s.fallbackEnabled ? `on(${s.fallbackLanguages.join(',')})` : 'off'}${input.type === 'series' ? ` fill-seasons=${s.fillMissingSeasons ? 'on' : 'off'}` : ''} quality=${s.preferredQuality}`,
  ];
  if (input.idsMs !== undefined) lines.push(`ids resolved in ${input.idsMs}ms`);
  if (input.idsError) lines.push(`ids warning: ${input.idsError}`);
  for (const p of input.providers) {
    lines.push(providerLine(p));
    for (const note of p.notes) lines.push(`  note ${p.providerId}: ${note}`);
  }
  for (const c of input.candidates) {
    const d = c.result;
    lines.push(
      candidateLine(
        c.candidate,
        d.decision === 'selected'
          ? `selected #${d.n} ${d.mode} ${d.language}${d.note ? ` (${d.note})` : ''}`
          : `dropped: ${d.reason}`,
      ),
    );
  }
  const selected = input.candidates
    .filter((c) => c.result.decision === 'selected')
    .sort((a, b) =>
      a.result.decision === 'selected' && b.result.decision === 'selected' ? a.result.n - b.result.n : 0,
    );
  if (selected.length) {
    lines.push(
      'select ' +
        selected
          .map((c) => {
            const d = c.result as Extract<CandidateRecord['result'], { decision: 'selected' }>;
            return `#${d.n} ${c.candidate.id} ${input.urls.get(d.n) ?? ''} ${d.language}${input.heights.get(d.n) ? ` ${input.heights.get(d.n)}p` : ''}`.replace(
              /\s+/g,
              ' ',
            );
          })
          .join(' ; '),
    );
  }
  lines.push(
    `result ${input.result}${input.partial ? ' (provisional: a provider failed or answered incompletely)' : ''} (${input.trailerCount} trailer${input.trailerCount === 1 ? '' : 's'})${input.totalMs !== undefined ? ` total=${input.totalMs}ms` : ''}${input.cache ? ` cache=${input.cache}` : ''}`,
  );
  return lines.map((line) => redactText(line));
}
