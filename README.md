# TrailerDock

Self-hosted trailer addon. For a title (IMDb id) it asks several providers, picks trailers by **audio language** and
quality, and returns **directly playable** https MP4/HLS URLs, never YouTube ids.

- **Language first:** a multi-audio HLS trailer (Apple TV) is trimmed to a master that starts in the wanted language; a
  source that cannot be trimmed is only used when its default audio already is that language.
- **Every decision is explained:** a web UI (home, history, detail with an inline player, insights, settings) and a text
  decision log on stdout.
- **Fast and polite:** answers come from a local index in milliseconds; upstream sites are asked at conservative rates
  with daily budgets.
- **Controllable by env:** the UI is optional (`UI_ENABLED=false`), and profiles can be set by environment variables or a file.
- **Any language:** profiles work for de, en, fr, es, it, pt-BR and more; see [language coverage](#language-coverage).

![Home](docs/images/home.png)

## Quick start

**1. Try it locally** (a browser on the same machine; nothing is exposed):

```sh
docker run -d --name trailerdock -p 127.0.0.1:7000:7000 -v trailerdock-data:/data \
  -e PUBLIC_URL=http://localhost:7000 \
  -e TRUST_PROXY=false \
  -e DEFAULT_LANGUAGE=en-US \
  -e ADMIN_PASSWORD='<a new password of 12+ characters>' \
  ghcr.io/mclgoerg/trailerdock:latest
curl http://localhost:7000/health          # {"status":"ok"}
```

Open <http://localhost:7000>, sign in with the password, and copy the manifest URL from **Settings**. The image is
multi-arch (amd64, arm64) and published as `latest`, `vX.Y.Z`, `X.Y.Z`, `X.Y` and `edge`. To build it yourself instead:
`docker build -t trailerdock .` and use `trailerdock` as the image name.

**2. Run it for real.** The device that plays a trailer (the client app on a phone or TV) fetches `/hls` and `/play` URLs from
TrailerDock itself, so it must be able to reach it:

- Give TrailerDock a public https address, for example `https://trailerdock.example.com`: DNS, TLS termination in a reverse
  proxy, and the proxy reaching the container's port 7000. Do not publish port 7000 to the internet directly.
- Set `PUBLIC_URL` to exactly that address (it is the origin of the login form, the manifest and every playback URL) and
  `TRUST_PROXY` to the proxy's address, so the real client address is used (`false` if there is no proxy).
- Use a long password (or `ADMIN_PASSWORD_HASH`, see [authentication](docs/configuration.md#authentication-modes)). Without
  a login the UI stays locked (503); the addon routes work regardless.
- [compose.example.yaml](compose.example.yaml) is a starting point. `TMDB_API_KEY` is optional (localized titles, the
  original language, release dates).

The manifest URL of each profile (`https://<host>/p/<profileId>/manifest.json`) is in Settings, in the startup log and
printed by `docker exec trailerdock node dist/cli.js profiles`. **It is the profile's credential: do not share it.**

![Settings](docs/images/settings.png)

## Clients

- **Any client behind AIOMetadata** (the primary setup): TrailerDock is AIOMetadata's trailer addon, so every client that
  gets its metadata from AIOMetadata receives the trailers: Jellyfin-based clients such as Odin through Jellyfin
  `RemoteTrailers`, Stremio-based clients such as Stremio or Nuvio through `meta.trailerStreams`. In AIOMetadata choose
  _Trailer provider → Addon_ and paste the manifest URL. AIOMetadata caches answers per title for 24 hours. Tested end to
  end with Odin; whether a client plays a direct trailer URL in its own player depends on the client (current Nuvio
  releases only use YouTube ids, development branches read direct URLs). See [docs/aiometadata.md](docs/aiometadata.md).
- **Directly as a Stremio addon** (without AIOMetadata): experimental, see [docs/clients.md](docs/clients.md).
- Details of how clients read an addon: [docs/clients.md](docs/clients.md).

## Configuration

The full reference with every variable is in [docs/configuration.md](docs/configuration.md). The most used:

| Variable                                    | Default                 | Meaning                                                        |
| ------------------------------------------- | ----------------------- | -------------------------------------------------------------- |
| `PUBLIC_URL`                                | `http://localhost:7000` | external https address, as seen by the playing device          |
| `DATA_DIR`                                  | `/data` in the image    | SQLite database; the only state                                |
| `TRUST_PROXY`                               | `1`                     | whose `X-Forwarded-For` is believed (hop count or CIDR list)   |
| `AUTH_MODE`                                 | `auto`                  | `oidc`, `password` or `proxy`; `auto` picks what is configured |
| `PROFILE_*`, `CONFIG_FILE`                  | unset                   | profiles from env or a JSON file (read-only in the UI)         |
| `UI_ENABLED`                                | `true`                  | `false`: only the addon routes and `/health`                   |
| `INDEX_DAILY_BUDGET`, `UPSTREAM_DAILY_CAPS` | `3000`, built-in table  | upstream request budgets                                       |
| `TMDB_API_KEY`                              | empty                   | optional titles, original language and dates                   |

**Authentication.** The UI fails closed until a login is configured.

- **Password:** `ADMIN_PASSWORD_HASH` or `ADMIN_PASSWORD`; login form with CSRF and Origin checks and rate limits.
- **OIDC:** `OIDC_ISSUER`, `OIDC_CLIENT_ID`, optional `OIDC_CLIENT_SECRET`; any provider (Pocket ID, Authelia, Keycloak, ...).
- **Proxy:** the reverse proxy authenticates; `AUTH_PROXY_HEADER` is believed only from `AUTH_PROXY_TRUSTED` addresses.

**Headless.** `UI_ENABLED=false` with `PROFILE_*` or `CONFIG_FILE` gives a UI-less instance that env fully controls. Only
`/p/*`, `/hls/*`, `/play/*` and `/health` exist; everything else is a 404.

**Command line.** `node dist/cli.js profiles` lists profiles and manifest URLs; `hash-password`, `backup`,
`verify-backup`, `seed`, `idmap` and `baseline` are described in the reference.

## Language coverage

Profiles take a language with an optional script and region (`de`, `pt-BR`, `zh-Hant-TW`; at most 35 characters). The settings picker groups languages by how well the providers serve them; the hint is computed
from the provider registry. _Measured_ levels come from live runs on 2026-12-22, the rest is a judgement from the sources.

| Level   | Languages                                                                                                     | Basis                       |
| ------- | ------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Well    | de, en, fr, es (Spain), it, pt-BR                                                                             | measured on a live instance |
| Partial | pl, ja                                                                                                        | measured                    |
| Partial | nl, tr, es-MX and other Latin American Spanish, fr-CA                                                         | best effort (sources)       |
| Limited | ar, bg, cs, da, el, et, fi, he, hi, hr, hu, id, ko, lt, lv, nb, pt-PT, ro, ru, sk, sl, sr, sv, th, uk, vi, zh | best effort (sources)       |

"Limited" means mostly Apple TV and MUBI market files, so many titles have no trailer in that language. Existing
profiles with a dropped tag (`pt`, `zh-Hans`, `zh-Hant`) keep working.

![Detail](docs/images/detail.png)

## Providers and legal note

Apple TV, Webedia (Filmstarts, AlloCiné, SensaCine, AdoroCinema, Beyazperde), MUBI, Plex/IVA, iTunes previews, per-language
portals (ComingSoon.it, Filmweb, eCartelera), German fallbacks (moviejones.de, kino.de, MediathekViewWeb, ARD Mediathek) and
any compatible Stremio trailer addon. None needs an API key. Details and the language evidence of each:
[docs/providers.md](docs/providers.md).

TrailerDock fetches public pages and APIs of third-party sites and keeps within their limits: every host has a request
rate, some a daily cap, and a host is paused after a 429 or a bot challenge. The indexer's background work also has a daily
budget (titles a person asked for are exempt). TrailerDock **never stores or hosts media**: `/play` redirects to the
source's own file and `/hls` serves a trimmed playlist whose segments stay on the source's CDN. You are responsible for
complying with the terms of the sites it reads from.

## Id map, backups, privacy

- Titles are found by IMDb id. The **central id map** is built daily from Wikidata (CC0) by
  [mclgoerg/trailerdock-data](https://github.com/mclgoerg/trailerdock-data); instances download it, a snapshot ships in the
  image. No instance queries Wikidata unless `IDMAP_SELF_BUILD=true`.
- All state is one SQLite database in `DATA_DIR`. Back it up with `node dist/cli.js backup` (there is no scheduled backup
  in the app); upgrades are a new image on the same volume. See [Backups and upgrades](docs/configuration.md#backups-and-upgrades).
- **No telemetry.** The server's outgoing requests go to the providers and id sources, the id map download, your OIDC
  provider if you use one, and Telegram if you configure it. Your browser and playing devices additionally load posters and
  the media itself from the sources. **Logs and backups are sensitive:** the startup log prints each profile's manifest URL
  (its credential) and a backup holds the session secret.

## Development

Node 24 or newer (CI and the image use 26): `npm ci`, `npm run dev` (loads `.env`; API on :7000), `npm run dev:web` (Vite on :5173), `npm test`,
`npm run lint`, `npm run build`; setup details are in [CONTRIBUTING.md](CONTRIBUTING.md). Internals (index-first request path,
scheduler, budgets): [docs/architecture.md](docs/architecture.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md),
security reports: [SECURITY.md](SECURITY.md).

## AI disclosure

TrailerDock was built with AI assistance (Anthropic's Claude via Claude Code), directed and reviewed by the maintainer, and
verified against real clients (Odin via AIOMetadata) and a production instance before release. Independent of how the code
was written, key safety properties are covered by tests: the list of public routes is an allowlist, the configured secrets
(API keys, session secret, OIDC client secret, Telegram token) are redacted from logs in the cases tested, and the per-host
rate limits and the indexer's daily budget are unit-tested. TrailerDock never hosts media.

## License

[MIT](LICENSE). Ported code and third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
