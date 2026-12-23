# Configuration

Everything is configured through environment variables; the web UI is optional. Unset variables take the defaults below.
A wrong value normally stops the start with a message that names the variable. Two exceptions lock the web UI instead (the reason is logged): a `SESSION_SECRET` that is set but shorter than 32 characters in `AUTH_MODE=auto`, and an incomplete OIDC setup in `auto`.

## Environment reference

### Core

| Variable        | Default                                   | Meaning                                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`    | `http://localhost:7000`                   | address of TrailerDock as the **device that plays a trailer** sees it; used in manifest links, `/hls` and `/play` URLs. Use https.                                                                                                             |
| `PORT`, `HOST`  | `7000`, `0.0.0.0`                         | listen address                                                                                                                                                                                                                                 |
| `DATA_DIR`      | `./data` (`/data` in the image)           | SQLite database (settings, cache, history, sessions)                                                                                                                                                                                           |
| `TRUST_PROXY`   | `1`                                       | whose `X-Forwarded-For` is believed: a hop count, `false`, or a comma-separated CIDR list. **Without a reverse proxy set `false`**, otherwise a client can invent its address (and dodge the login limit); behind one, set the proxy's address |
| `LOG_LEVEL`     | `info`                                    | pino level; the decision log is written at `info`                                                                                                                                                                                              |
| `NODE_ENV`      | `development` (`production` in the image) | `production` refuses `AUTH_DISABLED` and `UPSTREAM_RATE_LIMITS=false`                                                                                                                                                                          |
| `TMDB_API_KEY`  | empty                                     | optional (v3 key or v4 read token): localized titles, the original language and release dates                                                                                                                                                  |
| `UI_ENABLED`    | `true`                                    | `false`: no web UI, no API, no sign-in; see [headless mode](#headless-mode)                                                                                                                                                                    |
| `HISTORY_LIMIT` | `3000`                                    | newest requests kept in the history                                                                                                                                                                                                            |

### Authentication

| Variable                                                | Default       | Meaning                                                                                                       |
| ------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------- |
| `AUTH_MODE`                                             | `auto`        | `auto`, `oidc`, `password` or `proxy`; see [authentication](#authentication-modes)                            |
| `SESSION_SECRET`                                        | generated     | 32+ characters; unset: one is generated at the first start and kept in the database                           |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`                         | empty         | OIDC provider and client (`POCKET_ID_HOSTNAME` is a legacy shorthand for `https://<host>` as issuer)          |
| `OIDC_CLIENT_SECRET`                                    | empty         | set for a confidential client; empty makes it a public PKCE client                                            |
| `OIDC_ALLOWED_GROUPS`                                   | `admin`       | comma-separated; one of them must be in the `groups` claim                                                    |
| `ADMIN_PASSWORD_HASH`                                   | empty         | password mode: a scrypt hash from `node dist/cli.js hash-password` (preferred)                                |
| `ADMIN_PASSWORD`                                        | empty         | password mode: the password itself, 12 to 1024 characters (the login form's limit), hashed in memory at start |
| `AUTH_PROXY_TRUSTED`                                    | empty         | proxy mode, **required**: addresses or CIDR ranges of the reverse proxy                                       |
| `AUTH_PROXY_HEADER`                                     | `Remote-User` | proxy mode: the header that carries the signed-in user                                                        |
| `AUTH_PROXY_GROUPS_HEADER`, `AUTH_PROXY_ALLOWED_GROUPS` | empty         | proxy mode: optional groups header; allowed groups default to `OIDC_ALLOWED_GROUPS`                           |
| `AUTH_PROXY_LOGOUT_URL`                                 | empty         | proxy mode: where "Sign out" goes                                                                             |
| `AUTH_DISABLED`                                         | `false`       | development only: opens UI and API without sign-in; refused in production                                     |

### Profiles

See [profiles from the environment](#profiles-from-the-environment-or-a-file). `DEFAULT_LANGUAGE` (default empty, effectively `en-US`) is the language of the profile created at the first start and of
profiles created in the UI without one; `PROFILE_LANGUAGE` wins when both are set.

### Indexer, budgets and id map

| Variable                                              | Default                          | Meaning                                                                                                                                                                                   |
| ----------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INDEX_DAILY_BUDGET`                                  | `3000`                           | upstream requests per UTC day for seeds, catalogue traffic, refreshes and backfill; titles a person asked for always run                                                                  |
| `UPSTREAM_DAILY_CAPS`                                 | empty                            | per-host daily caps that replace the built-in table, e.g. `plex=25000,mubi=5000` (`0` or `off` removes a cap)                                                                             |
| `INDEX_REQUESTS_PER_SEC`                              | `4`                              | upstream requests per second the indexer makes in total                                                                                                                                   |
| `INDEX_CONCURRENCY`                                   | `3`                              | titles the indexer works on at the same time                                                                                                                                              |
| `INDEX_SEED`                                          | `true`                           | once a day, queue what is popular, upcoming or trending in each profile's region (TMDB with a key, else Cinemeta's top lists)                                                             |
| `UPSTREAM_RATE_LIMITS`                                | `true`                           | per-host rate limits; `false` is refused in production                                                                                                                                    |
| `JUSTWATCH_APPLE_FALLBACK`, `FILMSTARTS_AUTOCOMPLETE` | `true`                           | id gap fillers, see [architecture](architecture.md#where-ids-come-from)                                                                                                                   |
| `ID_MAP_REFRESH`                                      | `true`                           | check the central id map once a day and load a new build. With `false` nothing is downloaded, but the snapshot shipped in the image is still loaded into an empty database (a local file) |
| `IDMAP_URL`                                           | the data repo's `latest` release | where the id map comes from (`manifest.json` is its sibling)                                                                                                                              |
| `IDMAP_SELF_BUILD`                                    | `false`                          | build the id map in the instance (about five minutes of paced Wikidata queries a day; scratch files in `DATA_DIR/idmap-build`) instead of downloading it                                  |
| `IDMAP_BUNDLE_DIR`                                    | `/app/idmap-bundle` in the image | snapshot loaded into an empty database before the first download                                                                                                                          |

### Alerts and diagnostics

| Variable                                              | Default   | Meaning                                                                                                           |
| ----------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`              | empty     | Telegram alerts; both or neither. Telegram, ntfy and a webhook can also be set up under Insights, Activity        |
| `OUTBOUND_ALLOWED_PRIVATE_HOSTS`                      | empty     | Private hosts an ntfy or webhook address may point to (`ntfy,192.168.1.10,*.home.arpa`); http is allowed for them |
| `ALERT_PROVIDER_MINUTES`, `ALERT_QUIET_HOURS`         | `15`, `6` | a provider failing this long raises an alert; the same alert is not repeated within the quiet period              |
| `TRACE_HTTP`                                          | `false`   | log one line per outgoing request (host, path, status, ms)                                                        |
| `PROVIDER_BASE_OVERRIDE_<APPLE\|WEBEDIA\|MUBI\|TMDB>` | unset     | test overrides, e.g. `https://127.0.0.1:9` to simulate an outage                                                  |
| `INDEX_INLINE`                                        | `false`   | runs the indexer in the server thread (tests only)                                                                |

## Authentication modes

The web UI and its API fail closed: without a working sign-in they answer 503 and the page lists the options below.
The addon routes (`/p/<profile>/...`, `/hls`, `/play`, `/health`) are always public: the profile id in a manifest URL is
the only credential for `/p`, `/hls` and `/play` use their own unguessable tokens, and `/health` needs none. Treat manifest
URLs as secrets. `AUTH_MODE=auto` takes OIDC when both `OIDC_ISSUER` (or `POCKET_ID_HOSTNAME`) and `OIDC_CLIENT_ID` are
set, else password mode when `ADMIN_PASSWORD_HASH` or `ADMIN_PASSWORD` is set, else stays locked. `proxy` is never chosen
automatically: set `AUTH_MODE=proxy`. A password that is set is validated in every mode, so a too-short one stops the start.

- **Password** (`AUTH_MODE=password`): set `ADMIN_PASSWORD_HASH` or `ADMIN_PASSWORD`. Create a hash with
  `docker run --rm -it ghcr.io/mclgoerg/trailerdock node dist/cli.js hash-password` (it asks without echo, or reads stdin).
  In Compose write each `$` of the hash as `$$`; in a `.env` file put the value in single quotes. The login form has a
  CSRF token and an Origin check, a per-address limit (20 attempts per 10 minutes) and, after repeated failures, a queue that lets one attempt
  through every two seconds for everybody, whatever addresses they come from (nobody is locked out, and a rotating
  `X-Forwarded-For` does not get around it). Sessions last 24 hours at most, and changing the
  password (or the sign-in mode) ends them at the next start.
- **OIDC** (`AUTH_MODE=oidc`): works with any provider (Pocket ID, Authelia, Keycloak, ...). Create a client with the
  callback `https://<host>/auth/callback`, PKCE on, scopes `openid profile email groups`; it may be public (leave
  `OIDC_CLIENT_SECRET` empty) or confidential. The provider must support PKCE with S256 and put the user's groups into a
  `groups` claim; users need a group from `OIDC_ALLOWED_GROUPS`. TrailerDock contacts the provider for discovery, token
  exchange and possibly user info.
- **Proxy** (`AUTH_MODE=proxy`): the reverse proxy authenticates (Authelia, oauth2-proxy, ...) and passes the user in
  `AUTH_PROXY_HEADER`. The header is believed only when the **direct connection** comes from an address in
  `AUTH_PROXY_TRUSTED` (this is separate from `TRUST_PROXY`, which is for client addresses). Read this before using it:
  - **Every address in `AUTH_PROXY_TRUSTED` can sign in as anyone**, by sending the header itself. Trust one address (a
    proxy container with a fixed IP, for example `172.30.0.10`) or a small network that only the proxy and TrailerDock share, never
    a shared bridge network with other containers.
  - Keep TrailerDock's port private: reachable only by the proxy, not published to the internet.
  - The proxy must **overwrite** (not append) the user header and the groups header on every request, and must only let
    authorised users through. With a groups header (`AUTH_PROXY_GROUPS_HEADER`) the allowed groups
    (`AUTH_PROXY_ALLOWED_GROUPS`, default `OIDC_ALLOWED_GROUPS`) are checked; without one, everyone the proxy lets in is an
    administrator.
  - Exclude `/p/`, `/hls/`, `/play/` and `/health` from the proxy's authentication, because clients call them without a login.

## Headless mode

`UI_ENABLED=false` serves only `/p/*`, `/hls/*`, `/play/*` and `/health`; everything else (UI, API, `/auth/*`) is a 404, and
no sign-in is needed. Combine it with [profiles from the environment](#profiles-from-the-environment-or-a-file) for an
instance that is fully controlled by env.

## Profiles from the environment or a file

Any non-empty `PROFILE_*` variable makes a profile **env-managed**: the values are written to the database at every start and
the profile is read-only in the UI (the API answers `409`). Without `PROFILE_ID` the **oldest existing profile is taken
over**; with an ID that does not exist yet, a new profile is created next to the others. **Unset fields are reset to the
defaults**, so adding one `PROFILE_LANGUAGE` to an existing install replaces that profile's providers, add-on URLs and other
UI settings, and the old values are not kept (back up first). The defaults are: fallback off, fallback languages `en`, quality
`1080`, 5 trailers per movie (1 to 10), 8 per series (1 to 20), season fill on, newest season first off, no add-on URLs, both
experimental outputs off, and the providers of the language. Other profiles stay UI-managed; nothing is ever deleted.
Removing or renaming an ID leaves the old profile and its manifest URL in the database and working: delete it in the UI
(it is no longer managed) if it should go. A profile id is the credential of its manifest URL: generate it randomly
(`openssl rand -hex 12`) and never reuse the example values below.

| Variable                                              | Meaning                                                                                                                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PROFILE_ID`                                          | 16 to 64 characters of `A-Za-z0-9_-` (`openssl rand -hex 12`); unset: the oldest profile keeps its id                                                                                                                          |
| `PROFILE_NAME`                                        | display name (up to 60 characters)                                                                                                                                                                                             |
| `PROFILE_LANGUAGE`                                    | preferred language: a language with an optional script and region (`de`, `de-AT`, `pt-BR`, `zh-Hant-TW`)                                                                                                                       |
| `PROFILE_FALLBACK`                                    | `true`/`false`: fall back to other languages when the preferred one has no trailer                                                                                                                                             |
| `PROFILE_FALLBACK_LANGUAGES`                          | comma-separated fallback languages                                                                                                                                                                                             |
| `PROFILE_QUALITY`                                     | `2160`, `1080`, `720` or `best-compatible`                                                                                                                                                                                     |
| `PROFILE_MAX_TRAILERS`, `PROFILE_MAX_TRAILERS_SERIES` | trailers per movie / per series                                                                                                                                                                                                |
| `PROFILE_PROVIDERS`                                   | `default`, a list (`apple-tv,plex`) or changes to the language's defaults (`-plex,+itunes`)                                                                                                                                    |
| `PROFILE_CORE`                                        | deviations from the core providers: `plex=optional,mubi=core`                                                                                                                                                                  |
| `PROFILE_SEASON_FILL`, `PROFILE_LATEST_SEASON_FIRST`  | `true`/`false`: fill seasons without a trailer from other languages; newest season first                                                                                                                                       |
| `PROFILE_UNKNOWN_LAST_RESORT`                         | `true`/`false` (default `false`): a title that would have no trailer gets one whose audio language no source states, named `??` ("Last resort: language unknown")                                                              |
| `PROFILE_ADDON_URLS`                                  | comma-separated https URLs (at most 5) of other Stremio trailer addons; they only run when the `stremio-addon` provider is on, so also set `PROFILE_PROVIDERS=+stremio-addon`. A URL that contains a comma needs `CONFIG_FILE` |
| `PROFILE_OUTPUT_LINKS`, `PROFILE_OUTPUT_STREAM`       | `true`/`false`: the experimental `meta.links` and `stream` outputs                                                                                                                                                             |

Provider ids: `apple-tv`, `webedia`, `mubi`, `plex`, `itunes`, `comingsoon`, `filmweb`, `ecartelera`, `moviejones`, `kinode`,
`mediathek`, `ard`, `stremio-addon`.

For several profiles, or Apple id overrides, point `CONFIG_FILE` at a JSON file (mutually exclusive with `PROFILE_*`).
`settings` uses the settings keys of the API. Replace every `<ID-n>` with its own random id (`openssl rand -hex 12`); the
placeholders are deliberately not valid ids, so the start fails until you do:

```json
{
  "profiles": [
    {
      "id": "<ID-1>",
      "name": "Home",
      "settings": { "preferredLanguage": "fr-FR", "preferredQuality": 1080 }
    },
    { "id": "<ID-2>", "name": "Kids", "settings": { "preferredLanguage": "es-MX", "maxTrailers": 3 } }
  ],
  "appleOverrides": { "tt0000000": "umc.cmc.example" }
}
```

Mount it read-only, for example in Compose: `volumes: ["./trailerdock.json:/config/trailerdock.json:ro"]` with
`CONFIG_FILE: /config/trailerdock.json`. The same rules apply as for `PROFILE_*`: unset settings are reset to the defaults,
and a profile removed from the file stays in the database (and reachable) until you delete it in the UI. Apple id overrides
from the file are applied at every start; an override deleted in the UI comes back at the next start.

## Command line

Run inside the container (`docker exec trailerdock node dist/cli.js <command>`):

| Command                                     | Does                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `profiles`                                  | prints id, name, language, who manages it (UI, env, file) and the manifest URL of each profile |
| `hash-password`                             | prints the value for `ADMIN_PASSWORD_HASH`                                                     |
| `backup`, `verify-backup [file]`            | consistent database copy; restore check in a scratch directory                                 |
| `seed <file> [--profile ID] [--priority N]` | queue a title list (`movie tt0003419` per line) in the indexer                                 |
| `idmap`                                     | shows which id map is loaded                                                                   |
| `baseline [--hours N]`                      | prints the performance baseline (markdown)                                                     |

## Not settable through the environment

Per-host request rates and bursts (fixed table in `src/net/upstreams.ts`; only the daily caps are configurable), answer
freshness and retry timing, the id map refresh time (about 03:30 UTC; only on/off), the scheduled backup (none: use
cron), and title lists for seeding (`cli seed`). The test alert, re-running a title and a manual id map refresh exist only
in the UI.

## Backups and upgrades

Everything the app keeps is in one SQLite database under `DATA_DIR`: profiles and their settings, Apple id overrides, the
index (provider answers and published answers), history, sessions and the generated session secret, the id map and the alert
outbox. The database is the authoritative state; your environment variables and `CONFIG_FILE` are not in it, so keep them
(for example the Compose file) under your own backup. Only the profiles, overrides and settings are precious; the index and
the id map are rebuilt (the id map is downloaded again, the index fills as titles are asked for or seeded).

**Treat backups and logs as sensitive.** The startup log prints every profile's full manifest URL (its credential), and a
backup holds the session secret and the profile ids. Do not paste either into public issues.

The live `*.sqlite*` files are not safe to copy while the server runs (WAL). Make a consistent copy with SQLite's online backup
and back up that file instead; schedule it with cron or a systemd timer, outside the busy hours of your client:

```sh
docker exec trailerdock node dist/cli.js backup           # writes /data/backup/trailerdock.sqlite
docker exec trailerdock node dist/cli.js verify-backup    # restores it into a scratch directory and checks it
```

Exclude `$DATA_DIR/*.sqlite*` (the live files) from file-level backup tools and include `$DATA_DIR/backup/`. To restore, stop the
container and put the file back as `$DATA_DIR/trailerdock.sqlite`.

**Upgrades.** Pull the new image and recreate the container (`docker compose pull && docker compose up -d`). The database
migrates itself at start. Published answers are rebuilt locally from the stored candidates when the answer format
changes. Pin a version tag (for example `0.1.0`) instead of `latest` if you want upgrades to be deliberate; the
[release notes](https://github.com/mclgoerg/trailerdock/releases) lists what changed. There is no scheduled backup inside the app: run `backup` from cron
or a sidecar.
