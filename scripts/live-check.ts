/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Live acceptance checks (brief section 10) against a running instance:
 *
 *   npm run live-check -- --base https://trailerdock.example --profile <profileId> [--language fr-FR]
 *   npm run live-check -- --base http://127.0.0.1:7000 --profile <id> --api-open      # dev instance with AUTH_DISABLED
 *
 * `--language` is the preferred language of the profile (default `de-DE`). A2 to A4 and A8 expect trailers in that language for
 * four well-known titles, so they hold for languages the sources cover for them (de, fr, es, it, ...), not for every language.
 * A1–A4, A9, A10 need only the public routes. A6–A8 change settings through the API, so they run only with
 * `--api-open` (a throw-away instance with AUTH_DISABLED, never production). The history (decision log) is read from
 * `docker logs <container>` when `--docker <name>` is given. Output: one line per check plus a JSON summary.
 * Playback checks with ffprobe or mpv are run separately.
 */
import { execFileSync } from 'node:child_process';
import { languageName as nameOf } from '../src/addon/output.js';

interface Args {
  base: string;
  profile: string;
  apiOpen: boolean;
  docker?: string;
  language: string;
  only?: string[];
}

function parseArgs(argv: string[]): Args {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const base = get('base');
  const profile = get('profile');
  if (!base || !profile) {
    console.error(
      'usage: live-check --base <url> --profile <profileId> [--api-open] [--language <tag>] [--docker <container>] [--only A1,A2]',
    );
    process.exit(2);
  }
  return {
    base: base.replace(/\/+$/, ''),
    profile,
    apiOpen: argv.includes('--api-open'),
    docker: get('docker'),
    language: get('language') ?? 'de-DE',
    only: get('only')?.split(','),
  };
}

const args = parseArgs(process.argv.slice(2));
const results: { id: string; status: 'PASS' | 'FAIL' | 'SKIP'; note: string }[] = [];
const manifestBase = `${args.base}/p/${args.profile}`;
/** The profile language: `de-DE` → `de`, badge `DE`, name `German` (as the addon output spells it). */
const base = args.language.split('-')[0]!.toLowerCase();
const badge = base.toUpperCase();
const languageName = nameOf(args.language);
// The language the settings checks switch to: any other well-covered language.
const otherLanguage = base === 'fr' ? 'de-DE' : 'fr-FR';
const otherBase = otherLanguage.split('-')[0]!;

const record = (id: string, ok: boolean | 'skip', note: string) => {
  const status = ok === 'skip' ? 'SKIP' : ok ? 'PASS' : 'FAIL';
  results.push({ id, status, note });
  console.log(`${status.padEnd(4)} ${id.padEnd(6)} ${note}`);
};
/** `--only A1,A9` runs exactly those checks (A1 does not pull in A10). */
const wanted = (id: string) => !args.only || args.only.includes(id);

async function json<T = any>(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body, headers: res.headers };
}

const meta = (type: string, id: string) =>
  json<{ meta: { trailerStreams: { title: string; url: string; description?: string }[] } }>(
    `${manifestBase}/meta/${type}/${id}.json`,
  );
const api = (method: string, path: string, body?: unknown) =>
  json(`${args.base}${path}`, {
    method,
    headers: { 'X-TrailerDock': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function dockerLogs(): string {
  if (!args.docker) return '';
  return execFileSync('docker', ['logs', '--since', '10m', args.docker], {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const decisionLines = (imdb: string) => {
  const lines: string[] = [];
  for (const raw of dockerLogs().split('\n')) {
    try {
      const m = JSON.parse(raw).msg as string;
      if (typeof m === 'string' && (m.includes(imdb) || /^(provider|cand|select|result| {2}note) /.test(m)))
        lines.push(m);
    } catch {
      /* not a JSON log line */
    }
  }
  return lines;
};

/** Our own trimmed masters (`/hls/<token>.m3u8`, possibly with a `?expire=` query: the path alone decides); reachable through `--base` even when
 * the advertised PUBLIC_URL differs. */
const isOwnHls = (url: string): boolean => /^\/hls\/[A-Za-z0-9_-]{22}\.m3u8$/.test(new URL(url).pathname);
const isMasterOk = (text: string) => text.startsWith('#EXTM3U');
const audioOf = (text: string) => [...text.matchAll(/^#EXT-X-MEDIA:TYPE=AUDIO,(.*)$/gm)].map((m) => m[1]!);

async function a1() {
  const res = await json(`${manifestBase}/manifest.json`);
  const m = res.body;
  const ok =
    res.status === 200 &&
    m.id === 'dev.trailerdock' &&
    m.resources?.[0]?.name === 'meta' &&
    JSON.stringify(m.resources?.[0]?.types) === '["movie","series"]' &&
    m.behaviorHints?.trailerProvider === true &&
    m.catalogs?.length === 0 &&
    res.headers.get('access-control-allow-origin') === '*';
  record(
    'A1',
    ok,
    `manifest ${res.status} "${m.name}" resources=${JSON.stringify((m.resources ?? []).map((r: any) => r.name))}`,
  );
}

async function a2() {
  const r = await meta('movie', 'tt33764258');
  const items = r.body.meta?.trailerStreams ?? [];
  const german = items.every(
    (i) =>
      i.title.startsWith(`Trailer · ${badge} · `) &&
      new RegExp(`${languageName} audio \\((label|track|url-code)\\)`).test(i.description ?? ''),
  );
  const mp4 = items.filter((i) => /^https:\/\/[^?]+\.mp4(\?|$)/.test(i.url));
  const provisional = items.some((i) => /[?&]expire=\d+/.test(i.url));
  const noYt = !JSON.stringify(r.body).match(/youtube|ytId/i);
  let history = 'history not checked (no --docker)';
  let yt = true;
  if (args.docker) {
    const lines = decisionLines('tt33764258').join('\n');
    yt = new RegExp(`dropped: ${base} YouTube trailer found – not directly playable`).test(lines);
    history = yt
      ? 'history shows the YouTube hit as not directly playable'
      : 'history lacks the YouTube diagnostic';
  }
  record(
    'A2',
    r.status === 200 && items.length > 0 && german && mp4.length > 0 && !provisional && noYt && yt,
    `${items.length} items, every one in ${languageName}: ${german}, ${mp4.length} direct MP4 (${[...new Set(mp4.map((i) => new URL(i.url).hostname))].join(', ')}), provisional: ${provisional}; ${history}`,
  );
}

async function a3() {
  const r = await meta('movie', 'tt15398776');
  const first = r.body.meta?.trailerStreams?.[0];
  const ok =
    !!first &&
    /^https:\/\/play(-edge)?\.itunes\.apple\.com\/[^?]*\.m3u8\?/.test(first.url) &&
    new RegExp(`^Trailer · ${badge} · Apple TV · \\d+p$`).test(first.title) &&
    new RegExp(`^Apple TV · ${languageName} audio \\(track\\) · \\d+p$`).test(first.description ?? '');
  let history = ', history not checked (no --docker)';
  let preferred = true;
  if (args.docker) {
    preferred = /result preferred/.test(decisionLines('tt15398776').join('\n'));
    history = preferred ? ', result preferred' : ', result NOT preferred';
  }
  record(
    'A3',
    ok && preferred,
    `first: ${first?.title} | ${first?.description} | ${first?.url.slice(0, 60)}${history}`,
  );
}

async function a4() {
  for (const [type, imdb, name] of [
    ['movie', 'tt16311594', 'F1'],
    ['series', 'tt11280740', 'Severance'],
  ] as const) {
    const r = await meta(type, imdb);
    const first = r.body.meta?.trailerStreams?.[0];
    if (!first || !isOwnHls(first.url)) {
      record(`A4-${name}`, false, `first item is not /hls: ${first?.url}`);
      continue;
    }
    const served = await fetch(first.url.replace(/^https?:\/\/[^/]+/, args.base), {
      signal: AbortSignal.timeout(20000),
    });
    const text = await served.text();
    const media = audioOf(text);
    const onlyPreferred =
      media.length > 0 &&
      media.every(
        (a) =>
          new RegExp(`LANGUAGE="${base}"`).test(a) && /DEFAULT=YES/.test(a) && !/describes-video/.test(a),
      );
    const noEnglish = base === 'en' || !/LANGUAGE="en/.test(text);
    record(
      `A4-${name}`,
      served.status === 200 && isMasterOk(text) && onlyPreferred && noEnglish,
      `${first.url} → ${served.status} ${served.headers.get('content-type')}; ${media.length} audio rendition(s), all ${base}/DEFAULT=YES/no AD: ${onlyPreferred}; ${(text.match(/#EXT-X-STREAM-INF/g) ?? []).length} variants`,
    );
  }
}

async function a6() {
  if (!args.apiOpen)
    return record(
      'A6',
      'skip',
      'needs an instance started with PROVIDER_BASE_OVERRIDE_APPLE=https://127.0.0.1:9 (run against the dev container)',
    );
  const r = await meta('movie', 'tt16311594');
  const items = r.body.meta?.trailerStreams ?? [];
  const lines = args.docker ? decisionLines('tt16311594').join('\n') : '';
  const failed = !args.docker || /provider apple-tv provider_failed/.test(lines);
  record(
    'A6',
    items.length > 0 && !items.some((i) => i.url.includes('/hls/')) && failed,
    `${items.length} items without Apple (${items.map((i) => new URL(i.url).hostname).join(', ')}); apple-tv provider_failed in the decision log: ${failed}`,
  );
}

async function a7a8() {
  if (!args.apiOpen) return record('A7/A8', 'skip', 'needs --api-open (settings API)');
  const profile = (await api('GET', `/api/profiles/${args.profile}`)).body;
  const original = profile.settings;
  const save = (change: object) =>
    api('PUT', `/api/profiles/${args.profile}`, { settings: { ...original, ...change } });
  try {
    // F1's Apple master really has a Japanese track, so ja-JP would (correctly) be a hit; ko-KR is missing everywhere.
    await save({ preferredLanguage: 'ko-KR', fallbackEnabled: false });
    const none = await meta('movie', 'tt16311594');
    record(
      'A7a',
      none.body.meta.trailerStreams.length === 0,
      `ko-KR, fallback off → ${none.body.meta.trailerStreams.length} items (cache-control ${none.headers.get('cache-control')})`,
    );
    await save({ preferredLanguage: 'ko-KR', fallbackEnabled: true, fallbackLanguages: ['en'] });
    const fb = await meta('movie', 'tt16311594');
    const list = (await api('GET', '/api/requests?limit=1')).body;
    record(
      'A7b',
      fb.body.meta.trailerStreams.length > 0 && list.items?.[0]?.result === 'fallback',
      `ko-KR, fallback en → ${fb.body.meta.trailerStreams.length} items, result ${list.items?.[0]?.result}`,
    );
    await save({ preferredLanguage: args.language, fallbackEnabled: false });
    const own = await meta('movie', 'tt16311594');
    await save({ preferredLanguage: otherLanguage });
    const other = await meta('movie', 'tt16311594');
    const ownUrl = own.body.meta.trailerStreams[0]?.url;
    const otherUrl = other.body.meta.trailerStreams[0]?.url;
    let otherMaster = '';
    if (otherUrl?.includes('/hls/'))
      otherMaster = await (await fetch(otherUrl.replace(/^https?:\/\/[^/]+/, args.base))).text();
    record(
      'A8',
      !!otherUrl && otherUrl !== ownUrl && new RegExp(`LANGUAGE="${otherBase}(-[A-Z]+)?"`).test(otherMaster),
      `${args.language} ${ownUrl?.split('/').pop()} vs ${otherLanguage} ${otherUrl?.split('/').pop()}; ${otherBase} master languages: ${[...new Set([...otherMaster.matchAll(/LANGUAGE="([^"]+)"/g)].map((m) => m[1]))].join(',')}`,
    );
  } finally {
    await api('PUT', `/api/profiles/${args.profile}`, { settings: original });
  }
}

async function a9(urls: string[]) {
  const failures: string[] = [];
  const kinds = new Set<string>();
  for (const url of urls) {
    const target = isOwnHls(url) ? url.replace(/^https?:\/\/[^/]+/, args.base) : url;
    try {
      const res = await fetch(target, {
        headers: { Range: 'bytes=0-1023' },
        redirect: 'follow',
        signal: AbortSignal.timeout(25000),
      });
      const type = res.headers.get('content-type') ?? '';
      const ok =
        (res.status === 200 || res.status === 206) && (/^video\//.test(type) || /mpegurl/i.test(type));
      if (ok && /mpegurl/i.test(type)) {
        const text = await res.text();
        if (!isMasterOk(text)) failures.push(`${target}: not a playlist`);
      } else await res.body?.cancel();
      if (!ok) failures.push(`${target}: ${res.status} ${type}`);
      else kinds.add(new URL(target).hostname.replace(/^.*?\.(?=[^.]+\.[^.]+$)/, ''));
    } catch (error) {
      failures.push(`${target}: ${(error as Error).message}`);
    }
  }
  record(
    'A9',
    failures.length === 0,
    `${urls.length} URLs checked (${[...kinds].join(', ')})${failures.length ? `; failures: ${failures.join(' | ')}` : ''}`,
  );
}

async function a10() {
  const login = await json(`${args.base}/auth/login`);
  const location = login.headers.get('location') ?? '';
  let target: URL | undefined;
  try {
    target = new URL(location);
  } catch {
    /* relative or empty */
  }
  const ui = await json(`${args.base}/`);
  const apiRes = await json(`${args.base}/api/requests`);
  const profilesRes = await json(`${args.base}/api/profiles`);
  const unconfigured = login.status === 503;
  const pkce =
    !!target &&
    ['code_challenge', 'state', 'nonce'].every((k) => target!.searchParams.has(k)) &&
    target.searchParams.get('code_challenge_method') === 'S256' &&
    target.searchParams.get('response_type') === 'code';
  record(
    'A10a',
    unconfigured ? ui.status === 503 : login.status === 302 && pkce,
    unconfigured
      ? 'OIDC not configured: UI 503'
      : `login → ${login.status} ${target?.host}${target?.pathname}; PKCE S256/state/nonce present: ${pkce}; client_id ${target?.searchParams.get('client_id') ? 'set' : 'missing'}`,
  );
  record(
    'A10b',
    ui.status === (unconfigured ? 503 : 302) &&
      (unconfigured ? true : (ui.headers.get('location') ?? '').startsWith('/auth/login')),
    `GET / → ${ui.status} ${ui.headers.get('location') ?? ''}`,
  );
  record(
    'A10c',
    [401, 503].includes(apiRes.status) && [401, 503].includes(profilesRes.status),
    `/api/requests → ${apiRes.status}, /api/profiles → ${profilesRes.status}`,
  );
  const bad = await json(`${args.base}/auth/callback?code=x&state=not-a-real-state`);
  record(
    'A10d',
    unconfigured ? bad.status === 503 : bad.status === 400,
    `callback with a bad state → ${bad.status}`,
  );
  if (!unconfigured && login.status === 302 && target) {
    const noCookie = await json(
      `${args.base}/auth/callback?code=x&state=${target.searchParams.get('state')}`,
    );
    record(
      'A10e',
      noCookie.status === 400,
      `callback with a valid state but without the browser's flow cookie → ${noCookie.status}`,
    );
  }
  const pub = await Promise.all([
    json(`${manifestBase}/manifest.json`),
    json(`${args.base}/health`),
    json(`${args.base}/play/AAAAAAAAAAAAAAAAAAAAAA`),
    json(`${args.base}/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8`),
  ]);
  record(
    'A10f',
    pub[0].status === 200 && pub[1].status === 200 && pub[2].status === 404 && pub[3].status === 404,
    `public routes: manifest ${pub[0].status}, health ${pub[1].status}, play(unknown) ${pub[2].status}, hls(unknown) ${pub[3].status}`,
  );
}

const collected: string[] = [];
if (wanted('A1')) await a1();
if (wanted('A2')) await a2();
if (wanted('A3')) await a3();
if (wanted('A4')) await a4();
if (wanted('A6')) await a6();
if (wanted('A7') || wanted('A8')) await a7a8();
if (wanted('A9')) {
  for (const [type, imdb] of [
    ['movie', 'tt33764258'],
    ['movie', 'tt15398776'],
    ['movie', 'tt16311594'],
    ['series', 'tt11280740'],
  ] as const) {
    const r = await meta(type, imdb);
    collected.push(...(r.body.meta?.trailerStreams ?? []).map((i) => i.url));
  }
  await a9([...new Set(collected)]);
}
if (wanted('A10')) await a10();

console.log(JSON.stringify({ base: args.base, results }, null, 1));
process.exit(results.some((r) => r.status === 'FAIL') ? 1 : 0);
