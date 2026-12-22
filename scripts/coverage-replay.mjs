// Per-language coverage replay against a development instance (AUTH_DISABLED=true, real upstreams, a copy of the
// production database so ids are cached). One profile per language; one title at a time (the server's own limiters keep
// the upstream rates polite). A title counts as covered when the answer holds a trailer in the profile's language
// (fallback languages are off), i.e. result class `preferred`.
//
//   BASE=http://127.0.0.1:7019 node scripts/coverage-replay.mjs titles.json "apple-tv,mubi,plex" de-DE:55 fr-FR:20 ...
//
// titles.json: [{ "imdb_id": "tt...", "type": "movie|series", "title": "..." }, ...]. `lang:N` replays the first N titles.
// The second argument is the enabled-provider list of the run; the output is one JSON line per language.
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7019';
const [file, providers, ...langs] = process.argv.slice(2);
const titles = JSON.parse(readFileSync(file, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function profileFor(language, providers) {
  const name = `replay-${language}-${providers.length}`;
  const list = (await (await fetch(`${BASE}/api/profiles`)).json()).profiles;
  const existing = list.find((p) => p.name === name);
  const settings = { preferredLanguage: language, enabledProviders: providers.split(',') };
  if (existing) {
    const res = await fetch(`${BASE}/api/profiles/${existing.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-trailerdock': '1' },
      body: JSON.stringify({ name, settings }),
    });
    if (!res.ok) throw new Error(`profile update ${res.status}`);
    return existing.id;
  }
  const res = await fetch(`${BASE}/api/profiles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trailerdock': '1' },
    body: JSON.stringify({ name, settings }),
  });
  if (!res.ok) throw new Error(`profile create ${res.status} ${await res.text()}`);
  const created = await res.json();
  return created.id ?? created.profile?.id;
}

async function lookup(profile, { imdb_id: id, type }) {
  // A 503 means "not complete yet": the server keeps working; ask again twice at most after its Retry-After.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(`${BASE}/p/${profile}/meta/${type}/${id}.json`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 503) {
      await sleep(Math.min(20, Number(res.headers.get('retry-after') ?? 5)) * 1000);
      continue;
    }
    const body = await res.json();
    const streams = body?.meta?.trailerStreams ?? [];
    return { n: streams.length, status: res.status };
  }
  return { n: 0, status: 503 };
}

/**
 * The first lookup of a cold title is answered at the deadline (2 s) with what is ready; slower providers finish in the
 * background and fill the cache. The second lookup, a few seconds later, is the complete answer. Titles are asked one
 * at a time, well apart, so the server never sees a burst (which would answer cold titles empty).
 */
async function settled(profile, title) {
  await lookup(profile, title);
  await sleep(4000);
  const second = await lookup(profile, title);
  await sleep(1500);
  return second;
}

for (const spec of langs) {
  const [language, count] = spec.split(':');
  const profile = await profileFor(language, providers);
  const subset = titles.slice(0, Number(count ?? titles.length));
  let covered = 0;
  let unanswered = 0;
  const missing = [];
  for (const t of subset) {
    const r = await settled(profile, t);
    if (r.status === 503) unanswered += 1;
    if (r.n > 0) covered += 1;
    else missing.push(t.imdb_id);
  }
  console.log(
    JSON.stringify({
      language,
      providers: providers.split(',').length,
      titles: subset.length,
      covered,
      unanswered,
      missing,
    }),
  );
}
