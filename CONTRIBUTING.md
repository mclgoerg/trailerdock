# Contributing to TrailerDock

Thanks for helping! TrailerDock calls third-party sites on behalf of its users, so the bar for changes is: **polite
upstream behaviour, tested, and language-neutral.**

## Workflow

1. Fork (or branch, if you have access) from `main`. Name branches `feature/...`, `fix/...`, `chore/...` or
   `docs/...`, matching the commit type below.
2. One topic per pull request; keep diffs reviewable. **Everything** lands through a PR: `main` takes no direct
   pushes.
3. **PR titles are checked against [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)**
   (`feat: ...`, `fix: ...`, `chore: ...`, `docs: ...`, `refactor: ...`, `perf: ...`, `test: ...`, `build: ...`,
   `ci: ...`; add `!` after the type for a breaking change). `main` only takes squash merges, so the PR title
   becomes the commit message, and [release-please](https://github.com/googleapis/release-please) parses that
   history to compute the next version and the `CHANGELOG.md` entry. An unconventional title is invisible to both.
4. **Tests are required.** New behaviour comes with a test; a bug fix comes with a test that fails without it.
5. CI must be green. Required checks: `test` (lint, type checks, tests, build), `docker-build`, `validate` (PR title)
   and `dependency-review`.
6. External PRs get a maintainer review; @mclgoerg is requested automatically via CODEOWNERS.

## Releasing (maintainer)

release-please keeps a standing "release PR" up to date on every push to `main` (version in `package.json`, entry in
`CHANGELOG.md`). Merging it is the whole release: it tags `vX.Y.Z`, the image workflow publishes the multi-arch image
to `ghcr.io/mclgoerg/trailerdock` (`X.Y.Z`, `X.Y`, `latest`), and a GitHub Release is created. Every push to `main`
also updates the `edge` image.

## Running locally

```bash
npm ci
cp .env.example .env   # `npm run dev` loads .env (Node's --env-file); the values are only read by the dev server
npm run dev            # API on 127.0.0.1:7000 with HOST=127.0.0.1; AUTH_DISABLED=true opens the UI (refused in production)
npm run dev:web        # in a second terminal: the web UI with hot reload on http://localhost:5173
npm test               # vitest, no network
npm run lint           # ESLint, Prettier, type checks of the server and the web UI
npm run build
```

Browser writes check the request origin, so with `npm run dev:web` set `PUBLIC_URL=http://localhost:5173` in `.env` (the
Vite origin); for the built UI on port 7000 keep `http://localhost:7000`. Keep `HOST=127.0.0.1` while the UI is
unauthenticated. With Docker Compose, a `.env` file only fills `${...}` placeholders in the Compose file; it does not pass
every variable into the container, list them under `environment:`.

Node 24 or newer is required. Run `npm test`, `npm run lint` and `npm run build` before you push.

## Ground rules

- **No network in tests.** Providers are tested against recorded fixtures in `test/fixtures` (text only, see the
  notice there); never commit media files. Record a new fixture once, keep only what the parser needs, and note its
  source in `test/fixtures/README.md`.
- **Be polite to upstream sites.** New requests go through the shared limiter and the daily budgets. A new provider
  needs a documented rate, a per-title request bound and a clear user agent. Do not add scraping that evades blocks,
  logins or paywalls.
- **All languages equally.** Nothing may favour one language: no hard-coded `de`/`en` defaults outside the
  documented fresh-install default, and language data lives in shared tables, not in per-provider copies.
- **Fail closed.** Authentication stays closed unless it is configured; the list of public routes is tested and only
  grows deliberately.
- **Everything is English**: code, comments, docs, UI text and commit messages.
- **Persisted data changes** (database schema, stored answers, answer format version) need a migration and a test.
- **No new runtime dependencies** without discussing them in an issue first.
- No secrets, real profile ids or private addresses in code, tests, docs or issues. Use documentation ranges
  (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) and `example.com`.

## AI-assisted contributions

AI-generated code is welcome (this codebase was built with AI assistance, see the README's AI disclosure), with the
same expectations as any other code: you understood it, you tested it, and you can discuss it in review.

## Security issues

Please do NOT open a public issue: see [SECURITY.md](SECURITY.md).
