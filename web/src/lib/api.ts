import type { GapsReport } from './gaps';
import type { ProviderStats } from './providers';
import type { HomeReport } from './home';
import type {
  AddonStat,
  ConnectInfo,
  PreviewAnswer,
  InsightsReport,
  LanguageCoverage,
  Stats,
  Override,
  ServedAnswer,
  TitleOverridesView,
  TitleInfo,
  Profile,
  ProviderStatus,
  RequestRecord,
  RequestSummary,
  SessionInfo,
  ValidationIssue,
} from './types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues: ValidationIssue[] = [],
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(method !== 'GET' ? { 'X-TrailerDock': '1' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401) {
    window.location.href = `/auth/login?return_to=${encodeURIComponent(window.location.pathname)}`;
    throw new ApiError(401, 'Signing in…');
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      res.status === 503
        ? 'The server is not configured for sign-in.'
        : (data?.error ?? `HTTP ${res.status}`),
      data?.issues ?? [],
    );
  }
  return data as T;
}

export const api = {
  session: () => call<SessionInfo>('GET', '/api/session'),
  insights: (range: '24h' | '7d' | '30d') => call<InsightsReport>('GET', `/api/insights?range=${range}`),
  providerStats: (language: string) =>
    call<ProviderStats>('GET', `/api/provider-stats?language=${encodeURIComponent(language)}`),
  preview: (body: { imdbId: string; type?: 'movie' | 'series'; settings: unknown; profileId: string }) =>
    call<PreviewAnswer>('POST', '/api/preview', body),
  connect: () => call<ConnectInfo>('GET', '/api/connect'),
  sendTestAlert: () => call<{ alert: { state: string } }>('POST', '/api/alerts/test', {}),
  home: (profile?: string) =>
    call<HomeReport>('GET', `/api/home${profile ? `?profile=${encodeURIComponent(profile)}` : ''}`),
  stats: (range: '24h' | '7d') => call<Stats>('GET', `/api/stats?range=${range}`),
  providers: () => call<{ providers: ProviderStatus[] }>('GET', '/api/providers').then((r) => r.providers),
  profiles: () => call<{ profiles: Profile[] }>('GET', '/api/profiles').then((r) => r.profiles),
  createProfile: (name: string, language?: string) =>
    call<Profile>('POST', '/api/profiles', {
      name,
      ...(language ? { settings: { preferredLanguage: language } } : {}),
    }),
  languageCoverage: (tags: string[]) =>
    call<{ languages: LanguageCoverage[] }>(
      'GET',
      `/api/language-coverage?tags=${encodeURIComponent(tags.join(','))}`,
    ).then((r) => r.languages),
  saveProfile: (id: string, body: { name?: string; settings: unknown }) =>
    call<Profile>('PUT', `/api/profiles/${id}`, body),
  deleteProfile: (id: string) => call<void>('DELETE', `/api/profiles/${id}`),
  requests: (query: { result?: string; provider?: string; limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') params.set(k, String(v));
    return call<{ items: RequestSummary[]; total: number }>('GET', `/api/requests?${params}`);
  },
  request: (id: string) => call<RequestRecord>('GET', `/api/requests/${id}`),
  rerun: (id: string) => call<RequestRecord>('POST', `/api/requests/${id}/rerun`),
  /** `quiet`: a re-run from a worklist that still finds nothing is not counted as another ask. */
  resolve: (imdbId: string, type: 'movie' | 'series', profileId?: string, quiet?: boolean) =>
    call<RequestRecord>('POST', '/api/resolve', {
      imdbId,
      type,
      ...(profileId ? { profileId } : {}),
      ...(quiet ? { quiet } : {}),
    }),
  /** What the index serves now for a title; undefined when nothing is published for the profile. */
  answer: (type: 'movie' | 'series', imdbId: string, profileId: string) =>
    call<ServedAnswer>(
      'GET',
      `/api/answers/${type}/${imdbId}?profile=${encodeURIComponent(profileId)}`,
    ).catch((e: ApiError) => {
      if (e.status === 404) return undefined;
      throw e;
    }),
  addonStats: () => call<{ addons: AddonStat[] }>('GET', '/api/addon-stats').then((r) => r.addons),
  overrides: () => call<{ overrides: Override[] }>('GET', '/api/overrides').then((r) => r.overrides),
  setOverride: (o: Override) =>
    call<Override>('PUT', `/api/overrides/${o.imdbId}`, { appleId: o.appleId, kind: o.kind }),
  deleteOverride: (imdbId: string) => call<void>('DELETE', `/api/overrides/${imdbId}`),
  gaps: (range: string) => call<GapsReport>('GET', `/api/gaps?range=${range}`),
  muteTitle: (g: { profileId: string; type: string; imdbId: string }) =>
    call<void>('PUT', `/api/muted/${g.profileId}/${g.type}/${g.imdbId}`),
  unmuteTitle: (g: { profileId: string; type: string; imdbId: string }) =>
    call<void>('DELETE', `/api/muted/${g.profileId}/${g.type}/${g.imdbId}`),
  /** Pin, hide or allow-unknown for a title (the answer is rebuilt from the stored candidates; nothing is fetched). */
  setTitleOverride: (
    t: { profileId: string; type: string; imdbId: string },
    body: { action: 'pin' | 'hide' | 'allow-unknown'; key?: string },
  ) => call<TitleOverridesView>('PUT', `/api/title-overrides/${t.profileId}/${t.type}/${t.imdbId}`, body),
  clearTitleOverride: (
    t: { profileId: string; type: string; imdbId: string },
    action: 'pin' | 'hide' | 'allow-unknown',
    key?: string,
  ) =>
    call<void>(
      'DELETE',
      `/api/title-overrides/${t.profileId}/${t.type}/${t.imdbId}?action=${action}${key ? `&key=${encodeURIComponent(key)}` : ''}`,
    ),
  title: (type: 'movie' | 'series', imdbId: string, profileId?: string) =>
    call<TitleInfo>(
      'GET',
      `/api/title/${type}/${imdbId}${profileId ? `?profile=${encodeURIComponent(profileId)}` : ''}`,
    ),
  refreshTitle: (type: 'movie' | 'series', imdbId: string, profileId: string) =>
    call<void>('POST', `/api/title/${type}/${imdbId}/refresh`, { profileId }),
  /** "Use it anyway" (`use`) and its undo. */
  setTitleMark: (t: { profileId: string; type: string; imdbId: string }, key: string, mark: 'use') =>
    call<void>('PUT', `/api/title-marks/${t.profileId}/${t.type}/${t.imdbId}`, { key, mark }),
  clearTitleMark: (t: { profileId: string; type: string; imdbId: string }, key: string, mark: 'use') =>
    call<void>(
      'DELETE',
      `/api/title-marks/${t.profileId}/${t.type}/${t.imdbId}?key=${encodeURIComponent(key)}&mark=${mark}`,
    ),
  /** Undefined when this build has no watch switch (404). */
  watch: (type: 'movie' | 'series', imdbId: string, profileId: string) =>
    call<{ watching: boolean }>(
      'GET',
      `/api/watch/${type}/${imdbId}?profile=${encodeURIComponent(profileId)}`,
    ).catch((e: ApiError) => {
      if (e.status === 404) return undefined;
      throw e;
    }),
  setWatch: (type: 'movie' | 'series', imdbId: string, profileId: string, watching: boolean) =>
    call<void>(
      watching ? 'PUT' : 'DELETE',
      `/api/watch/${type}/${imdbId}?profile=${encodeURIComponent(profileId)}`,
    ),
  logUrl: (id: string) => `/api/requests/${id}/log.txt`,
};
