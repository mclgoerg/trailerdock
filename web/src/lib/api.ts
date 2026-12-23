import type { GapsReport } from './gaps';
import type {
  AddonStat,
  InsightsReport,
  LanguageCoverage,
  Stats,
  Override,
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
  sendTestAlert: () => call<{ alert: { state: string } }>('POST', '/api/alerts/test', {}),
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
  resolve: (imdbId: string, type: 'movie' | 'series', quiet?: boolean) =>
    call<RequestRecord>('POST', '/api/resolve', { imdbId, type, ...(quiet ? { quiet } : {}) }),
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
  logUrl: (id: string) => `/api/requests/${id}/log.txt`,
};
