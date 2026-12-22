## What & why

<!-- One or two sentences. The PR title becomes the squash-commit line and must be a Conventional Commit. -->

## Checklist

- [ ] Tests added or updated, and `npm test`, `npm run lint` and `npm run build` pass locally
- [ ] User-visible text is English, and new settings are documented (README env table / docs)
- [ ] No network in tests: new provider behaviour comes with a recorded fixture (`test/fixtures`)
- [ ] Persisted data change (database, stored answers)? A migration and a test are included
- [ ] Upstream politeness untouched (rate limits, daily budgets, no new unbounded request paths)
- [ ] Auth change? The public route allowlist test still passes and the fail-closed default is intact
- [ ] README or docs updated if behaviour or setup changed
