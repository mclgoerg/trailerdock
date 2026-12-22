# TrailerDock with AIOMetadata

The primary chain is TrailerDock → AIOMetadata → any client that reads its metadata, Jellyfin-based (for example Odin) or Stremio-based (for example Stremio or Nuvio). End-to-end playback was tested with Odin. See [clients](clients.md) for how the clients read an addon's answer. The numbers below are AIOMetadata 4.x defaults.

## Connect it

1. In TrailerDock open **Settings** and copy the **manifest URL**.
2. In AIOMetadata: **Configure → Providers → Trailer provider → "Addon"**, paste the URL, save.
3. **AIOMetadata caches trailers per title for 24 hours, empty answers included.** Changing TrailerDock settings does
   not affect titles it already cached; the UI repeats this hint. Do not enable the experimental _stream resource_
   option for AIOMetadata: it would switch AIOMetadata to the stream endpoint (also cached for 24 h).
4. **Test in this order.** A title TrailerDock has not indexed yet is answered with an empty list at once, and
   AIOMetadata then keeps its own trailers for that title (possibly YouTube ones) for the empty-answer TTL. So first
   request the answer directly, for example `curl https://<host>/p/<profileId>/meta/movie/tt0000000.json` (use a real
   IMDb id), repeat it until `trailerStreams` is not empty (the indexer fetches the title right after the first request),
   and only then open the title in your client. Reopening a title right after the first try is not a reliable test:
   a cached empty answer stays until `TRAILER_ADDON_EMPTY_TTL` has passed (24 hours by default, 30 minutes with the
   recommended settings below), and the next lookup then needs a title the providers actually had a trailer for.
5. In the client (tested: Odin) the YouTube app must **not** open for a TrailerDock trailer, and the audio should be in
   the configured language. Direct MP4/HLS URLs play in the client's own player; a source's own multi-audio HLS stream only starts in the
   wanted language when its default audio track is that language (TrailerDock trims the others).

Jellyfin-based clients such as Odin read Jellyfin `RemoteTrailers`, which AIOMetadata builds from `meta.trailerStreams`
(direct URLs first, then YouTube links, at most 8). Stremio-based clients get `meta.trailerStreams` in AIOMetadata's meta
answer. A trailer that comes from TrailerDock never opens the YouTube app: TrailerDock never returns a `ytId`.

## How AIOMetadata asks

- **On a title page** it asks the trailer addon for that title and **waits for the answer** (up to
  `TRAILER_ADDON_TIMEOUT_MS`, default 6000 ms) if it has no cached answer. This first-open wait is what users feel.
- **Daily warm run.** With catalog warming enabled it asks for every catalog title whose cached answer is about to
  lapse, `TRAILER_ADDON_WARM_CONCURRENCY` (default 4) at a time: easily 20,000 titles in one go. **After
  `2 × concurrency` (8) unanswered lookups in a row it gives up for that run.**
- Caching, by the HTTP status the addon returns:

  | Answer                                   | What AIOMetadata does                                                                              |
  | ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
  | `200` with trailers                      | cached for `TRAILER_ADDON_TTL` (default 24 h), or until shortly before an `expire=` in the URLs    |
  | `200`, `trailerStreams: []`              | cached as "empty" for `TRAILER_ADDON_EMPTY_TTL` (default 24 h)                                     |
  | `404`                                    | "missing": cached as empty, like an empty `200`                                                    |
  | any other status, a timeout, or non-JSON | **failed: nothing is cached**, it asks again next time, and the warm run counts it as _unanswered_ |

## Recommended AIOMetadata settings

```
TRAILER_ADDON_EMPTY_TTL=1800      # an empty answer (a title the index did not know yet) is asked again after 30 min
TRAILER_ADDON_TTL=259200          # answers with trailers: 3 days, so the warm run refreshes less
TRAILER_ADDON_TIMEOUT_MS=3000     # a safety cap for hangs and redeploys; an answer from the index takes milliseconds
JELLYFIN_MAX_TRAILERS=8           # at least the profile's "Max trailers per series" (default 8); raise both for long series
OUTBOUND_ALLOWED_PRIVATE_HOSTS=trailerdock   # only with the internal manifest URL below
```

## Internal URL

When both run on one Docker network, use the internal manifest URL, e.g.
`http://trailerdock:7000/p/<profile>/manifest.json`. AIOMetadata refuses private hosts by default, so add the
host to `OUTBOUND_ALLOWED_PRIVATE_HOSTS=trailerdock`. This skips the public hop and TLS setup (observed: 100 to
900 ms on idle connections). **TrailerDock still builds its output URLs from `PUBLIC_URL`** (https), because those
URLs are played by the end user's device, not by AIOMetadata. Changing the manifest URL changes AIOMetadata's cache
key: do it before a warm run, not after.

## The first-open trade-off

The index answers in milliseconds because it never fetches on the request path. The price: the first open of a title the
index never held is answered at once with an empty list (so the client shows its own trailer, once); the indexer fetches the title right away (a person's open goes before everything else) and the next fetch
by AIOMetadata, after `TRAILER_ADDON_EMPTY_TTL`, finds it. A catalog warm run fills the index for every catalog title in
the background; titles reached via search or "Next Up" are indexed by their first open. Avoid redeploying while the app
is in use: TrailerDock drains in-flight requests on `SIGTERM`, but a restart still costs the start-up time.

- **More than 8 trailers in Jellyfin clients:** AIOMetadata's Jellyfin layer shows at most `JELLYFIN_MAX_TRAILERS` (default 8) trailers. For series with many seasons set e.g. `JELLYFIN_MAX_TRAILERS=12` in AIOMetadata and the profile's "Max trailers per series" to the same value.
