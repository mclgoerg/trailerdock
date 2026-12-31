# Architecture

How TrailerDock works inside: the index-first request path, the scheduler, politeness towards upstream sites, id sources and selection. For setup see the [README](../README.md) and [configuration](configuration.md).

## How answers are made (index-first)

The request path of the meta route does **no live work**: it reads the local SQLite index and answers. There is no
deadline, no id resolution, no `503` and no burst mode.

- **Hit:** the published answer for the profile (selection and output were done when the indexer wrote it). A hit makes
  zero network calls; the server-side p99 is a few milliseconds.
- **Miss** (a title the index does not hold): **`200` with an empty `trailerStreams`** and the title goes to the indexer.
  AIOMetadata keeps an empty answer for `TRAILER_ADDON_EMPTY_TTL` (recommended 1800 s), so a title nobody asked about
  before shows the client's own trailer once and TrailerDock's from the next fetch. Every other failure of the read (a
  locked or unreadable database) is the same empty `200`.
- **Stale or out of date:** an answer past its freshness (stage TTLs: 1 day for recent titles up to 30 days for old ones),
  or made with other profile settings, is served as is and the title is queued (a local rebuild after a settings change; a
  provider that was never fetched for the title sends it to the indexer instead).
- **No published answer, but stored candidates** (a new profile): the selection runs on the request path from the stored
  candidates (CPU only) and the indexer stores what it handed out.
- **Provisional answers** (a provider failed or answered incompletely) with trailers carry a lowercase
  `expire=<now + 15 min>` on TrailerDock's own `/hls` and `/play` URLs (direct URLs are routed through `/play` for that),
  which AIOMetadata's cache honours: it keeps them for minutes, not 24 hours.

The indexer runs in a **worker thread** with its own write connection (WAL); the serving thread opens the database
read-only with a 50 ms busy timeout and sends statistics, requested titles and metrics to the indexer in small batches
(a buffer with a soft bound: over it, statistics are dropped first and a miss is kept, so a burst of distinct misses can exceed the bound briefly). The indexer fetches through the providers,
limiters and caches, stores per title and provider the candidates with their own freshness (`idx_candidates`: one
provider that is broken only delays itself), then publishes the answer of every profile (`idx_answers`, per settings
fingerprint). A failed refresh never replaces a good stored answer.

**One scheduler** (persistent work list in SQLite, `INDEX_CONCURRENCY` titles at a time) orders the work:

| Priority | Work                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------- |
| 0        | a click: a person opened a title the index did not know (newest first)                                                 |
| 1        | a person opened a title whose answer is stale (newest first)                                                           |
| 2        | seeds (`node dist/cli.js seed <file>`: `movie tt0003419` per line) and catalogue traffic                               |
| 3        | refresh due: stale titles that a warm run touched, and recent titles (the title watch: upcoming or released ≤ 60 days) |
| 4        | backfill: providers a title was never fetched from (after a settings change)                                           |

- **Clicks and catalogue traffic are told apart.** A miss that arrives during a sustained high request rate (more than 25
  lookups in 30 s: AIOMetadata's warm run) is catalogue traffic and gets priority 2 (a stale answer: 3); a miss at a low
  rate is a click (0, a stale answer: 1). The first lookups of a run look like clicks until the rate shows it; they are
  moved down when it does, and clicks that waited longer than 10 minutes move down at a restart. The classification
  only changes the order of the work: every request still gets its immediate answer from the index.
- **Webedia (Filmstarts, AlloCiné) and the fallback portals run for titles a person asked for (priority 0 and 1)**, never
  for seeds, catalogue traffic, refreshes or backfill: those would multiply requests against small sites.
- **A source that cannot be asked** (its host is paused after a 429 or a Cloudflare challenge, or its daily budget is used
  up) is skipped, not failed, and the title is published with what the other sources found. What happens next depends on
  the source: an _optional_ source is simply asked again when the title is refreshed anyway (no extra retry). When a
  _core_ source was unavailable the answer is provisional and the title returns to the list after 1 h, 4 h, then 24 h
  (dropped after five such runs). A title a person asked for that only lacks an Apple id because JustWatch's daily budget
  ran out waits for the next UTC day, up to seven times, without becoming provisional. Catalogue work (priority 2 to 4) is
  done at once: its next regular refresh asks again, and the answer's decision log names the reason.
- **Budget:** `INDEX_DAILY_BUDGET` counts the upstream requests of the indexer per UTC day. When it is used up, only
  titles a person asked for (priority 0 and 1) still run until midnight UTC; seeds, catalogue traffic, refreshes and
  backfill wait. Per-host caps always apply (next section).

Measurements: Insights ("Performance", "Index & budget": backlog by priority, requests used today against the budget and
each host's own cap, and how long titles people opened waited until the index knew them) and `node dist/cli.js baseline`;
`scripts/replay.mjs` replays a title list against the meta route the way AIOMetadata's warm run does. Backups:
`node dist/cli.js backup` writes a consistent copy to `$DATA_DIR/backup/trailerdock.sqlite` (the live `*.sqlite*` files
are not safe to copy while the server runs; exclude them from file backups), `verify-backup` restores it into a scratch
directory.

## What TrailerDock answers

- A complete answer is a `200` with the trailers (or, when nothing exists or the index does not know the title yet, a
  `200` with an empty list). AIOMetadata never sees a `503`, so its warm run cannot give up.
- **Trailer start** usually needs no live fetch: the indexer prewarms the trimmed HLS master of an `/hls` URL when it
  makes the answer (best effort: not for every sibling profile) and the master is cached for 24 h. After a cache miss, or
  for a `/play` redirect of an expired link, TrailerDock may have to ask the source once at playback time.
- **Language of a multi-audio HLS source.** A source whose master cannot be trimmed is only returned as is when its default
  audio track is the wanted language. **Formats:** MP4 and HLS from most sources; Filmweb also returns WebM (VP9), ranked
  last for compatibility.

- **Stream names** lead with what differs, because clients (Odin, for example) show only the name and truncate it at about 25 to
  30 characters: `Trailer 3 · DE · Filmstarts`, `Teaser · DE · Apple TV`, `Final Trailer · FR · Plex`. Kind and number
  are read from the source title without a language list (`Trailer (2)`, `Bande-annonce 3`, `Teaser`, `Tráiler final`);
  the dub tags (DF, VF, OmU) are not part of the name. The quality is added only where two names would be alike. The
  `description` carries the long form (source title, source, audio language and evidence, quality).
- **Duplicates.** The same file or the same Apple asset (`a=` and `id=` of the preview URL) is returned once, also when
  a generic addon such as Trailerio lists it next to the Apple provider.
- **Series: one trailer per season.** A series answer holds at most one trailer per season (kind order: trailer, final
  trailer, teaser, clip; then the better language evidence and quality) plus one series-level trailer; a season gets a
  second trailer only while slots are left. The profile setting `maxTrailersSeries` (default 8, the number AIOMetadata's
  Jellyfin layer shows) limits it; movies keep `maxTrailers`. With more seasons than slots the series-level trailer stays
  and the seasons the order starts with are kept. To find a trailer for every season, Webedia (Filmstarts, AlloCiné, SensaCine, AdoroCinema) reads the
  listing titles first and fetches one video page per season plus the series-level page (at most nine); a season the
  listing's newest videos do not cover is read from its own season index page first (at most 14 requests per run, the listing
  included); a season's second page is only fetched when the first gave nothing usable. A generic addon's entries are chosen the same way.
- **Series order** is spoiler-safe by default, because AIOMetadata asks at series level without a season or the viewing
  progress: the series-level trailer first, then season 1 and ascending by season. The season is read from the source
  title in any language (Staffel, Season, Saison, Temporada, Stagione, Sezon, Seizoen, `S2`, "Season Two", シーズン2, ...)
  and shown as a prefix (`S1 · Trailer · DE · Filmstarts`). The profile option `latestSeasonFirst` reverses it
  (newest season first, series-level last).
- **Series: fill missing seasons with other languages.** The profile option `fillMissingSeasons` (default on, series only)
  gives a season that has no trailer in the preferred language one in the title's original language, then in the
  fallback languages (the stream name shows the language: `S1 · Trailer · EN · Filmstarts`). A season that has a
  preferred-language trailer keeps it, and the order stays spoiler-safe. The option is independent of the global
  fallback switch: a series with no preferred-language trailer at all still follows `fallbackEnabled` (off: nothing). The
  answer counts as `preferred` when the preferred language is present at all, and as `fallback` otherwise. Webedia
  (Filmstarts) then also picks the original-language (OV) page of a season that has no dubbed one, still one page per
  season within the same budget.

## Rate limits and budgets

One table (`src/net/upstreams.ts`), enforced at the HTTP layer: every upstream request passes its host's limiter. Each
host has a rate (concurrent requests, minimum gap, sustained requests per second with a burst for one lookup), some a daily
cap, and every host is **paused** when it answers 429 (or with a long `Retry-After`) or serves a Cloudflare challenge page
(`cf-mitigated`, or an HTML 403/429/503 from `server: cloudflare`). While a host is paused or out of budget, its sources
are skipped (see "How answers are made"). A pause survives a restart.

| Host                  | Rate (burst) | Daily cap | After a 429 or challenge   |
| --------------------- | ------------ | --------- | -------------------------- |
| Webedia (Filmstarts…) | 0.1/s (6)    | 800       | paused for 24 h            |
| Apple TV pages        | 2/s (4)      | -         | 10 min, doubling up to 2 h |
| Apple CDN (playlists) | 4/s (8)      | -         | 10 min, doubling up to 2 h |
| Plex / IVA            | 2/s (4)      | -         | 10 min, doubling up to 2 h |
| MUBI                  | 2/s (4)      | -         | 10 min, doubling up to 2 h |
| JustWatch             | 1/s (2)      | 100       | 10 min, doubling up to 2 h |
| TMDB                  | 15/s (20)    | -         | 10 min, doubling up to 2 h |
| other portals, addons | 0.3 to 3/s   | -         | 10 min, doubling up to 2 h |
| Cinemeta              | 8/s (16)     | -         | 10 min, doubling up to 2 h |
| Id map (GitHub)       | 1/s (4)      | -         | counted, never held back   |

On top of that the indexer makes at most `INDEX_REQUESTS_PER_SEC` (default 4) requests per second in total (one fair queue in
front of the hosts; a request waits for its turn and never times out in it; the requests of a title a person asked for go
first, there and in the host queues) and
`INDEX_DAILY_BUDGET` (default 3000) requests per day for priority 2 and below. Defaults are conservative for a new install;
raise both on an address of your own. `UPSTREAM_DAILY_CAPS` (for example `plex=25000`) sets or changes the daily cap of any host. A title whose core provider hit its cap waits for the next UTC day (once, no retries meanwhile, its answer provisional); an optional provider at its cap is just skipped. The caps and the requests used today are on Insights. Only the Webedia video pages
that can matter are fetched (the listing's titles skip non-trailers and languages nobody asked for; a film takes at most eight
video pages, a series one page per season plus the series-level one, at most nine). Listing and video pages are cached in memory, ids for weeks, trimmed HLS masters for a day;
each generic addon runs under its own time budget (2.8 s a request, 20 s a run with the queue waits). A file host linked in an addon's answer that serves a challenge or a 429 is paused on its own (10 min, doubling up to 2 h, in memory); the addon keeps running and only that host's entries are left out. More titles at once
(`INDEX_CONCURRENCY`) make the host queues longer: the waits and provider timeouts are sized for about eight. The serving thread (playback, look-ups from the UI) keeps the per-host
rates and honours the pauses the indexer persisted (a host that answered 429 or a challenge is left alone by playback too), but
has no daily budgets and never spends JustWatch's requests; apart from that, a person playing a trailer is not refused. A request
the limiters refuse is not a failure of the provider: the title is deferred and fetched again a few minutes later.

`scripts/replay.mjs` replays a list of IMDb ids the way AIOMetadata's warm worker asks (fixed concurrency) and reports
latency, status codes and the share answered from the index.

## Where ids come from

IMDb id -> the **central id map** (Apple TV movie/show, AlloCiné film/series, MUBI, iTunes, ComingSoon.it, Filmweb, TMDB, TVDB and
TVmaze ids). It is built daily from Wikidata (CC0) and the Wikidata-Fetcher files by the public repo
[mclgoerg/trailerdock-data](https://github.com/mclgoerg/trailerdock-data) and published as `idmap.tsv.gz` with a manifest. An
instance downloads it once a day (only when the manifest's checksum changed), verifies the checksum and the counts, refuses a
build in which a column lost more than 20 % of its ids, swaps it into SQLite atomically and keeps the last good map. A snapshot
ships in the image (release images always carry a verified one; a local `docker build` may lack it when GitHub is unreachable),
and is loaded into an empty database at start, also with `ID_MAP_REFRESH=false` (which only turns the daily download off). Without a
snapshot the first download fills it. **No instance queries Wikidata, QLever or the query
service**; `IDMAP_SELF_BUILD=true` is the exception that builds the map locally. The id map has no titles, but one
language: the work's **original language** (Wikidata P364 as an ISO 639-1 code). **Cinemeta** gives title, year, release date
and the production country, and with `TMDB_API_KEY` **TMDB** adds localized titles, the original language and the release
date. The original language (it drives the season fill for series and the "unmarked = original" rule of some providers) is
the id map's (Wikidata P364), else TMDB's, else a guess from Cinemeta's first country (only countries with one clear main
language, e.g. Poland -> `pl`; marked as a guess internally). When TMDB and the id map name different languages the id map wins and the
conflict is noted in the decision log. Missing ids are filled in: the **Apple id** from JustWatch's public
GraphQL (exact IMDb match only; `JUSTWATCH_APPLE_FALLBACK=false` turns it off) and the **AlloCiné/Filmstarts id** from
Filmstarts' autocomplete (exact title and year; `FILMSTARTS_AUTOCOMPLETE=false`). Both are unofficial endpoints: results
are cached for weeks, failures are never cached as "not found". A manual Apple id override always wins. Ids belong to
the title: they are the same whatever language a profile wants.

## New trailers

Provider answers are refreshed by release stage: **upcoming titles and titles released within 60 days daily**, up to 180
days every two days, up to two years weekly, older monthly. The release date comes from TMDB or Cinemeta.
Titles in the first group are watched: the scheduler takes them into its work list (priority 3) at least once a day and
refetches the provider answers that went stale. A refresh that yields a new trailer, a better language, stronger language evidence or a higher
quality than before is recorded as a "new trailer found" event. For these titles TrailerDock's own `/hls` and `/play`
URLs carry a lowercase `expire=` of 24 h (direct URLs are routed through `/play` for that), so AIOMetadata's 3 day
cache asks again sooner.

## Insights and alerts

The **Insights** page (admin) opens with three numbers (index ready, coverage in the wanted language, request budget used
today) and three open sections, from small aggregate tables that stay cheap whatever the history holds:

- **Coverage** over 24 h, 7 d and 30 d: the share of preferred / fallback answers by profile language (by profile and type
  when there is more than one profile); the top reasons **why** titles end without a trailer (no ids, no source has a
  trailer, only YouTube, only other languages, a provider failed) and the most asked titles without one.
- **Index & budget**: the indexer's backlog by priority (clicks, requested stale, seeds and catalogue, refresh,
  backfill), how long titles people opened waited until the index knew them (median and 95th percentile), published
  answers, and today's upstream requests against the daily budget (`INDEX_DAILY_BUDGET`), per host family with its own
  cap and per host name; pauses show here and in the status line on Home.
- **Sources**: per source its **unique preferred wins** over 14 days (published answers in the preferred language that
  only this source could give; below 0.5 % it is flagged for review) and its success rate; latency and the last error
  open per row.
- **Activity**: what needs attention (repeated alerts in one row), new trailers found, and the notification channels.
- Closed by default: **Advanced**
  (meta-route p50/p99, non-200s, event loop, upstream requests per day, AIOMetadata traffic per hour, id sources).

**Alerts** go through a notifier with a persistent outbox in SQLite (dedup per key and a quiet period,
`ALERT_QUIET_HOURS`; retries with backoff; given up after five attempts, per channel, so a channel that worked is not
sent to twice). Events: a Cloudflare challenge or a 24 h stop of a host, a provider failing for more than
`ALERT_PROVIDER_MINUTES`, the JustWatch breaker, an id map that could not be refreshed for three days, the end of a
catalog run, the first trailer of a title a client asked for, and every new trailer of a watched title.

**Channels** are Telegram, ntfy (topic URL) and a webhook (JSON `{event, key, title, message, at}`), set up under
Insights, Activity; Telegram can also come from `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. Without a channel nothing
is sent. Tokens and addresses are stored in the database (and therefore in its backups), are write-only in the API and
never logged. Addresses must be public https unless the host is in `OUTBOUND_ALLOWED_PRIVATE_HOSTS`; the check covers
DNS answers, and redirects are not followed.

Trailer messages are decided when the indexer republishes an answer after a fetch. A trailer counts only when its source
had already answered before that fetch (generic addons: per host) and the previous answer had the same settings, format
and title overrides. So a settings change, a source asked for the first time and a source recovering from an outage stay
silent, and a watched title takes its first answer as the baseline. Messages are per profile; at most ten go out per
hour.
`GET`, `PUT` and `DELETE /api/watch/:type/:imdbId?profile=` switch a title's watch.

## How a title is resolved

IMDb id → id map (Apple/AlloCiné/MUBI/iTunes/ComingSoon/Filmweb ids, original language) plus Cinemeta and TMDB (titles, year, original language) → providers in parallel (own
timeout and rate limit, cached by release stage), then the fallback providers when nothing preferred was found → selection: language match with evidence (`track` > `label` > `url-code` >
`provider-default` > `market-code`), starts-in-language rule, dedupe, order, limit → answer. Providers and their language evidence: [providers](providers.md). Ported code and licenses: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

Titles the id map does not map to Apple TV (new releases) can be added by hand under **Settings → Apple id overrides**.

## Scripts

The acceptance scripts are for maintainers and assume a prepared instance; they are not part of the test suite.

- `npm run live-check -- --base https://<host> --profile <profileId> [--language fr-FR] [--docker <container>] [--only A1,A2]`
  runs acceptance checks against a running instance. `--language` must be the profile's language (default `de-DE`); the
  language checks expect trailers in it for four well-known titles (Oppenheimer, F1, Severance, The Odyssey), so they only hold
  for languages the sources cover for those titles. Use `--only` to select checks. Check A10 expects the OIDC redirect or a
  locked UI, so with password, proxy or headless mode it reports a failure that is not one; leave it out with `--only`.
  A4 compares whole URLs and may flag a valid `.m3u8?expire=...` link. With `--api-open` against a throw-away
  `AUTH_DISABLED` instance it also runs A6 to A8 (they change settings).
- `scripts/replay.mjs` replays a list of IMDb ids against the meta route the way AIOMetadata's warm run does.
- `scripts/ui-acceptance.mjs` is a scripted UI run for one scenario: German audio of F1 and a Filmstarts result. It needs
  a development instance (`AUTH_DISABLED=true`) with history for four test titles, a separately installed `playwright-core`
  and Chromium with H.264/AAC at `/usr/bin/chromium` (Playwright's bundled Chromium lacks the codecs). Pass `BASE` and `OUT`.
  It is not a general UI check.
