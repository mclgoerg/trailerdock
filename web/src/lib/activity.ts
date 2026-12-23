/** Pure helpers of the Insights Activity tab: repeated alerts in one row, in plain words. */
import { plural } from './gaps.js';
import { providerName, upstreamName } from './media.js';
import { relativeTime } from './format.js';

export interface ActivityAlert {
  id: number;
  ts: number;
  kind: string;
  key: string;
  title: string;
  body: string;
  state: string;
  lastError?: string;
}

export interface ActivityTrailer {
  ts: number;
  imdbId: string;
  type: 'movie' | 'series';
  title: string | null;
  poster: string | null;
  kind: string;
  provider: string | null;
  source: string | null;
  detail: string;
}

export interface ActivityReport {
  profileId: string;
  core: string[];
  alerts: ActivityAlert[];
  trailers: ActivityTrailer[];
  trailerTotal: number;
  runs: { count: number; last: { at: number; lookups: number; misses: number } | null };
}

export interface NotifyView {
  channels: {
    id: 'telegram' | 'ntfy' | 'webhook';
    set: boolean;
    source: 'env' | 'ui' | null;
    host?: string;
  }[];
  events: { sources: boolean; first: boolean; pauses: boolean };
  envAlsoPauses: boolean;
  envWithoutFirst: boolean;
}

export interface AttentionItem {
  key: string;
  icon: 'clock' | 'alert' | 'check';
  tone: 'amber' | 'red' | 'mint';
  title: string;
  count: number;
  text: string;
  /** The alerts behind the row, newest first. */
  details: ActivityAlert[];
}

export const shortDate = (ts: number): string =>
  new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

const times = (count: number, ts: number) =>
  count === 1 ? `Once, on ${shortDate(ts)}.` : `${count} times, last on ${shortDate(ts)}.`;

function describe(alerts: ActivityAlert[], core: string[], now: number): AttentionItem {
  const [latest] = alerts as [ActivityAlert];
  const count = alerts.length;
  const base = { key: latest.key, count, details: alerts };
  const target = latest.key.slice(latest.key.indexOf(':') + 1);
  if (latest.kind === 'cloudflare') {
    // The title names the addon when only one was configured.
    const addon = /^addon \(([^)]+)\):/.exec(latest.title)?.[1];
    const name = addon ?? upstreamName(target);
    const minutes = /\((\d+) min left\)/.exec(latest.body)?.[1];
    const paused = minutes && minutes !== '0' ? `Paused for ${plural(Number(minutes), 'minute')}` : 'Paused';
    return {
      ...base,
      icon: 'clock',
      tone: 'amber',
      title: `${name} ${name.endsWith('addons') ? 'slow' : 'slows'} us down`,
      text: `${paused}${count > 1 ? ' each time, last' : ','} ${relativeTime(latest.ts, now)}. Other sources keep working.`,
    };
  }
  if (latest.kind === 'provider_down') {
    const minutes = /for (\d+) min/.exec(latest.title)?.[1];
    return {
      ...base,
      icon: 'alert',
      tone: 'red',
      title: `${/^Provider stremio-addon \(([^)]+)\)/.exec(latest.title)?.[1] ?? providerName(target)} failed${minutes ? ` for ${plural(Number(minutes), 'minute')}` : ''}`,
      text: `${times(count, latest.ts)} ${
        core.includes(target)
          ? 'Core source: answers stay provisional until it is back.'
          : 'Optional source: answers do not wait for it.'
      }`,
    };
  }
  if (latest.kind === 'justwatch_breaker')
    return {
      ...base,
      icon: 'alert',
      tone: 'amber',
      title: 'JustWatch is skipped for a while',
      text: `${times(count, latest.ts)} Its answers changed shape; Apple ids come from the id map only.`,
    };
  if (latest.kind === 'idmap_stale')
    return {
      ...base,
      icon: 'alert',
      tone: 'red',
      title: 'The id map is not updating',
      text: `${times(count, latest.ts)} The last good map stays in use.`,
    };
  return { ...base, icon: 'alert', tone: 'amber', title: latest.title, text: times(count, latest.ts) };
}

/** One row per condition (the alert key), newest first; the client's catalog runs close the list. */
export function attentionItems(
  report: Pick<ActivityReport, 'alerts' | 'core' | 'runs'>,
  now = Date.now(),
): AttentionItem[] {
  const groups = new Map<string, ActivityAlert[]>();
  for (const a of [...report.alerts].sort((x, y) => y.ts - x.ts))
    groups.set(a.key, [...(groups.get(a.key) ?? []), a]);
  const items = [...groups.values()].map((g) => describe(g, report.core, now));
  const { last, count } = report.runs;
  if (last)
    items.push({
      key: 'catalog-runs',
      icon: 'check',
      tone: 'mint',
      title: 'Your client refreshed its catalogs',
      count,
      text: `Last run on ${shortDate(last.at)}: ${last.lookups.toLocaleString('en-US')} lookups, ${
        last.misses ? `${last.misses.toLocaleString('en-US')} not in the index yet` : 'all answered'
      }.`,
      details: [],
    });
  return items;
}

/** Events are recorded per source, so "first" means the first one this source found. */
export function changeLabel(
  e: Pick<ActivityTrailer, 'kind' | 'detail' | 'provider'> & { source?: string | null },
): string {
  // One provider id stands for every addon URL a person added: its name alone says nothing.
  const source =
    e.provider === 'stremio-addon' ? (e.source ?? 'a generic addon') : e.provider && providerName(e.provider);
  const from = source ? ` from ${source}` : '';
  if (e.kind === 'better_language') return `Better language${from}`;
  if (e.kind === 'better_evidence') return `Surer language${from}`;
  if (e.kind === 'higher_quality') return `Higher quality${from}`;
  return `${/^\d+ trailer\(s\) in a wanted language/.test(e.detail) ? 'First one' : 'One more'}${from}`;
}
