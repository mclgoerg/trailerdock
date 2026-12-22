# Providers

TrailerDock fetches public pages and APIs of third-party sites and keeps within their limits: per-host request rates, daily caps for the indexer, and pauses after a 429 or a bot challenge (see [architecture](architecture.md#rate-limits-and-budgets)). It never stores or hosts media. `/play/...` answers with a redirect to the source's own file; `/hls/...` serves a trimmed copy of the source's playlist whose segments stay on the source's CDN. You are responsible for complying with each site's terms.

## Matrix

None needs an API key or an account (TMDB is optional: it adds localized titles, the original language, release dates and seed lists). Plex/IVA is an unofficial API reached with an anonymous Plex token: it is the largest localized source and on by default, and a profile can switch it off in Settings. A new profile enables exactly the providers that
cover its language; existing profiles got the newer ones once, per their language. **Fallback** providers run only when
the other providers found no trailer that starts in the preferred language. **Requested only** providers (and Webedia)
run only for titles a person asked for, never for catalogue traffic (bot protection or a strict API rate).

English profiles do not get moviejones.de and kino.de by default (German portals; you can enable them in Settings or with `PROFILE_PROVIDERS`).

| Provider         | Languages                                            | Key                         | Language evidence                                                                                                                  | Notes                                                                                                      |
| ---------------- | ---------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Apple TV         | all (storefront per language)                        | none                        | `track` (HLS audio renditions)                                                                                                     | id map or override; HLS trimmed to the language                                                            |
| Webedia          | fr, de, es, pt, tr                                   | none                        | `label` (DF/VF/OmU tags)                                                                                                           | AlloCiné id; Cloudflare: requested titles only, 0.1 request/s, 800 a day                                   |
| MUBI             | all (country per language)                           | none                        | `market-code` only (the file's market code is a guess, never proof of the audio); a track or label from another source always wins | MUBI id; used only where no source with a track or label has the language; ranked below every other source |
| Plex / IVA       | de, fr, es, it, nl, en (the only ones IVA localizes) | none (anonymous Plex token) | `label` ("German Trailer 2"); `mdhd` is undetermined                                                                               | IMDb id only; one request per wanted language; 1080p MP4, signed link re-resolved on play                  |
| iTunes previews  | all (storefront per language)                        | none                        | `track` (`mdhd` matches the storefront)                                                                                            | fallback, requested only; SD; needs the iTunes id (Wikidata P6398); 20 calls a minute at most              |
| ComingSoon.it    | it                                                   | none                        | `label` ("in Italiano")                                                                                                            | fallback, requested only; ids P7132 / P11871; SD, HD when it exists                                        |
| Filmweb          | pl                                                   | none                        | `label` (dubbing / lektor / napisy), `url-code` (a `dubbing`/`lektor` file name); "(polski)" alone is a subtitled version          | fallback, requested only; VP9 WebM or HEVC MP4, ranked last for `best-compatible`                          |
| eCartelera       | es                                                   | none                        | `label` ("Tráiler español", VOSE)                                                                                                  | fallback, requested only; exact title and year match                                                       |
| moviejones.de    | de, en                                               | none                        | `url-code` (`_dt`), `label`                                                                                                        | fallback, requested only; films; exact title and year match                                                |
| kino.de          | de, en                                               | none                        | `label` ("Trailer deutsch")                                                                                                        | fallback, requested only; films; up to 1080p; MP4 served as `binary/octet-stream`                          |
| MediathekViewWeb | de                                                   | none                        | `label`, `url-code` (`_originalversion_`)                                                                                          | fallback, requested only; ARD/ZDF/arte etc.; films and series; audio description dropped                   |
| ARD Mediathek    | de                                                   | none                        | `label` (`audios[].languageCode`)                                                                                                  | fallback, requested only; exact title; only worldwide-readable paths; depublication date caps the link     |

The ids of iTunes, ComingSoon.it and Filmweb come from the id map (Wikidata P6398, P7132, P11871, P5032).

### Core and optional providers

An answer is **final** once every _core_ provider of the profile that ran has completed: it found trailers, found none, or
confirmed the title is absent. A core provider that failed or answered partly makes the answer **provisional**: its URLs expire
after 15 minutes so AIOMetadata asks again soon, and the indexer fetches the title again. Every other provider is _optional_: a
timeout, a failure, a partial answer, a paused host or a used-up daily budget (JustWatch's id fallback included) never makes an
answer provisional and causes no early re-ask. The skip is noted in the answer's decision log, and the source is asked again
when the title is refreshed anyway. A title that still lacks its Apple id because JustWatch's daily budget ran out is tried again
after midnight UTC.

The default core set depends on the profile language:

| Language                    | Core providers                                   |
| --------------------------- | ------------------------------------------------ |
| de                          | Apple TV, Plex / IVA, MUBI, Webedia (Filmstarts) |
| en                          | Apple TV, Plex / IVA                             |
| fr                          | Apple TV, Plex / IVA, Webedia (AlloCiné)         |
| es                          | Apple TV, Plex / IVA, Webedia (SensaCine)        |
| it, nl                      | Apple TV, Plex / IVA                             |
| pl                          | Apple TV, Filmweb                                |
| pt (pt-BR)                  | Apple TV, MUBI, Webedia (AdoroCinema)            |
| tr                          | Apple TV, Webedia (Beyazperde)                   |
| every other language (ja …) | Apple TV                                         |

Plex / IVA is asked, enabled and core only for the languages it localizes (de, fr, es, it, nl, en): a request in any other
language answers with the same English extras. A new profile enables the providers that cover its language (Webedia only where
it has a site, so not for en, it, pl or ja); the ones MUBI and the fallback packs add stay optional unless the table says otherwise.

A core provider that cannot answer for a title (no id for it, a fallback or requested-only source that did not run) is simply
not part of that answer's completeness. In **Settings → Providers** every enabled provider has a _Core_ / _Optional_ switch; the
profile stores only the deviations from its language's defaults (`coreOverrides`), so changing the language brings the new
defaults unless a provider was set explicitly. The table lives in `src/providers/tier.ts`. Insights shows the provisional share
(a core provider failed) next to the share of answers where an optional source was skipped.

## Apple notes

- Store titles carry one localized trailer per storefront; Apple Originals use UHD masters with many audio
  languages where only the original language is `DEFAULT=YES`. Without a language preference players start in
  that default, which is why TrailerDock serves its own trimmed master.
- The trimmed master keeps the requested audio language, one CDN pathway and the variants up to the profile's
  quality, typically about a tenth of the original size (`src/hls/rewrite.ts`).
- The page URL answers with a redirect to a slug URL; the fetcher follows redirects.

## Id mapping

Titles are found by IMDb id. The id map links it to provider ids through Wikidata (IMDb P345, Apple P9586/P9751,
AlloCiné P1265/P1267, MUBI P7299, iTunes P6398, ComingSoon.it P7132/P11871, Filmweb P5032, TMDB P4947/P4983, plus the
original language P364). TVDB and TVmaze ids come from the Wikidata-Fetcher files (see
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)). New titles may lack an Apple id; TrailerDock then fills it from
JustWatch or falls back to the other providers.
