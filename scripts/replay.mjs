// Replays a title list against the meta route like AIOMetadata's warm run and prints what it saw.
// Usage: BASE=http://trailerdock:7000 PROFILE=<id> FILE=titles.txt CONCURRENCY=4 [LIMIT=500] node scripts/replay.mjs
// FILE has one title per line: `movie tt0003419` or `series tt0903747`. No dependencies (runs in node:24-alpine).
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const BASE = process.env.BASE ?? 'http://trailerdock:7000';
const PROFILE = process.env.PROFILE;
const FILE = process.env.FILE ?? '/titles.txt';
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 4);
const LIMIT = Number(process.env.LIMIT ?? 0);
if (!PROFILE) throw new Error('PROFILE is required');

let titles = readFileSync(FILE, 'utf8')
  .split('\n')
  .map((l) => l.trim().split(/\s+/))
  .filter((p) => p.length === 2);
if (LIMIT) titles = titles.slice(0, LIMIT);

const rows = [];
const queue = [...titles];
const started = Date.now();
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let item; (item = queue.shift());) {
      const [type, id] = item;
      const t0 = performance.now();
      let status;
      let trailers = 0;
      let index = '';
      try {
        const res = await fetch(`${BASE}/p/${PROFILE}/meta/${type}/${id}.json`);
        status = res.status;
        index = res.headers.get('x-index') ?? '';
        if (res.ok) trailers = (await res.json())?.meta?.trailerStreams?.length ?? 0;
        else await res.arrayBuffer();
      } catch {
        status = 0;
      }
      rows.push({ ms: performance.now() - t0, status, trailers, index, id });
    }
  }),
);
const wall = Date.now() - started;
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
const at = (q) => Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] * 10) / 10;
const count = (pick) => rows.reduce((m, r) => ((m[pick(r)] = (m[pick(r)] ?? 0) + 1), m), {});
console.log(
  JSON.stringify(
    {
      titles: rows.length,
      concurrency: CONCURRENCY,
      wallSeconds: Math.round(wall / 100) / 10,
      perSecond: Math.round((rows.length / wall) * 10000) / 10,
      non200: rows.filter((r) => r.status !== 200).length,
      statuses: count((r) => r.status),
      withTrailers: rows.filter((r) => r.trailers > 0).length,
      empty: rows.filter((r) => r.status === 200 && r.trailers === 0).length,
      indexHeader: count((r) => r.index || '-'),
      slowest: [...rows]
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5)
        .map((r) => `${r.id} ${Math.round(r.ms)} ms ${r.index || r.status}`),
      clientMs: { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: Math.round(ms[ms.length - 1]) },
    },
    null,
    2,
  ),
);
