# Security policy

TrailerDock is a self-hosted service with an admin web UI and unauthenticated addon routes. Security reports are
taken seriously.

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting**:
[Report a vulnerability](https://github.com/mclgoerg/trailerdock/security/advisories/new) ("Security" tab -> "Report a
vulnerability" works the same way). Do not open a public issue for security problems.

You can expect an initial response within a week. Please include steps to reproduce, the version or image tag, and
the auth mode in use (OIDC, password, proxy or UI disabled).

## Supported versions

Only the latest release (the `latest` image) and the `main` branch receive fixes.

## Scope notes

- The addon routes (`/p/<profile>/...`, `/hls/...`, `/play/...`, `/health`) are public by design; the profile id in the
  manifest URL is the credential of `/p` (`/hls` and `/play` use their own tokens, `/health` needs none). Treat manifest
  URLs as secrets: the startup log prints them, so treat logs and backups as sensitive too. Reports that need a leaked
  profile id are out of scope.
- Proxy mode trusts the identity header of every address in `AUTH_PROXY_TRUSTED`; a too wide range there is a
  configuration error, not a vulnerability.
- The web UI and its API fail closed: without a configured login they answer 503. Reports assuming an instance
  deliberately opened with `AUTH_DISABLED` (development only, refused in production) are out of scope.
- In scope, always: authentication or session bypass (OIDC, password and proxy modes), CSRF, SSRF through provider
  or addon URLs, path traversal, a way to make an instance send unbounded or disguised requests to third-party
  sites, and disclosure of secrets (session secret, API keys, password hash).
- Weaknesses in the third-party sites TrailerDock reads from are not vulnerabilities of this project.
