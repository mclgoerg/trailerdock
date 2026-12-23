# Clients

How the clients that show trailers talk to an addon, and what TrailerDock returns for each. Findings were checked
against the clients' public sources in December 2026; client behaviour can change.

## Clients behind AIOMetadata (primary)

```
TrailerDock (meta.trailerStreams | meta.links | streams[])
  -> AIOMetadata (trailer addon projection)
     -> Stremio layer -> meta.trailerStreams       -> Stremio-based clients (Stremio, Nuvio, ...)
     -> Jellyfin layer -> RemoteTrailers [{Name, Url}] -> Jellyfin-based clients (Odin, ...)
```

- Every client that gets its metadata from AIOMetadata receives TrailerDock's trailers; the client only decides how it
  plays them. End-to-end playback was tested with Odin (a Jellyfin client; libmpv and Media3 ExoPlayer incl. HLS), which
  reads only Jellyfin `RemoteTrailers`.
- Direct http(s) MP4 or m3u8 URLs play in the app. YouTube URLs are handed to the YouTube app, which is why
  TrailerDock never returns a `ytId`.
- AIOMetadata is configured with `trailerProvider: 'addon'` and the profile's manifest URL (it ends in
  `/manifest.json`). It reads the manifest; a `stream` resource makes it call `stream/{type}/{imdb}.json`,
  otherwise `meta/{type}/{imdb}.json`. Lookup is by IMDb id with a short timeout.
- It reads `meta.trailerStreams[]` (`title`, `url`, `ytId`, `thumbnail`, `description`) and `meta.links[]`
  (`trailers`), sorts direct URLs first, and does no language filtering. That is why TrailerDock selects the
  language server-side.
- It caches answers per title for about a day, including empty ones. It honours only a lowercase `expire=` query
  parameter, so signed links with `Expires=` may be served from its cache after they expired.

## Stremio-based clients (playback not verified)

TrailerDock returns trailer entries that carry a direct `url` and no YouTube id (`meta.trailerStreams`). Whether a client
shows such an entry depends on its version, whether it gets the entry through AIOMetadata or from TrailerDock directly. Read from the clients' public sources in December 2026, not tested end to end:

- **Stremio:** the core library's meta item has a `trailerStreams` field, so the data model supports it. No Stremio
  client was tested with TrailerDock.
- **NuvioTV 1.1.1 (release):** its trailer stream DTO reads only `ytId`, so a direct `url` entry is not used.
- **NuvioMobile 1.0.1 (release):** reads the legacy `meta.trailers` list instead of `trailerStreams`.
- **Development branches** of both apps (NuvioTV commit `822bb29`, NuvioMobile commit `333093a`) do read direct URLs from
  `trailerStreams`, so a later release may work. Check the app's current release notes.
- The optional `meta.links` and `stream` outputs are marked **experimental** in the UI: no client reading them has been
  verified. AIOMetadata 4.3.2 does not deduplicate between `meta.links` and `meta.trailerStreams`, so enabling both
  shows entries twice.

## Other trailer addons

- Streailer returns a stream resource with `ytId` only: not usable for direct playback.
- Trailerio returns `meta.links[{trailers, provider}]`, with sources that are effectively English.
