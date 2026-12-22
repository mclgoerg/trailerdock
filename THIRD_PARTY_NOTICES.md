# Third-party notices

## trailers-ng

Parts of TrailerDock are ported to TypeScript and extended from
[trailers-ng](https://github.com/skoruppa/trailers-ng) (MIT).

- Source commit: `96e9f351905433a401e6b4219220598daffbd0f0` (HEAD of the default branch, 2026-12-20)

### Ported files

| TrailerDock file            | trailers-ng source                                                      | Changes                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/probe/hls.ts`          | `src/hls.js` (`describePlaylist`, attribute parsing)                    | TypeScript; full master parser with audio renditions, variants, DRM detection                                                              |
| `src/hls/rewrite.ts`        | `src/hls.js` (`playlistForLanguage`)                                    | TypeScript; exact-over-base language match, one CDN pathway, quality cap, codec filter, I-frame/steering removal, counts                   |
| `src/net/limiter.ts`        | `src/limiter.js`                                                        | TypeScript; injectable clock; typed wait error                                                                                             |
| `src/net/http.ts`           | `src/http.js` (decodeHtml, httpsUrl, 429 retry, timeout)                | TypeScript; host allowlist on every redirect hop, size cap, per-host limiter, public-host guard                                            |
| `src/cache/store.ts`        | `src/cache.js` (`createCachedLookup`)                                   | SQLite store instead of Worker/memory layers; stale-while-revalidate and in-flight dedupe kept                                             |
| `src/providers/apple-tv.ts` | `src/providers/apple.js`, storefront map of `src/config.js`             | TypeScript; region-aware storefronts, track-level audio evidence, DRM check, trimmability probe                                            |
| `src/providers/webedia.ts`  | `src/providers/webedia.js`                                              | TypeScript; JSON-LD `@graph`, Filmstarts series path, evidence levels, nominal height                                                      |
| `src/providers/mubi.ts`     | `src/providers/mubi.js`                                                 | TypeScript; region-aware country, `url-code` and `market-code` evidence (the file's market code is a guess; `mdhd` does not confirm a dub) |
| `src/providers/filmweb.ts`  | `src/providers/filmweb.js`                                              | TypeScript; id or exact title/year search, label tag table, VP9/HEVC codec marking, shared limiter and caches                              |
| `src/selection/dedupe.ts`   | `src/select.js` (`sameTrailer`, merge of missing thumbnail/description) | TypeScript; URL normalisation ignoring signatures and expiry                                                                               |

### License text

MIT License

Copyright (c) 2026 skoruppa

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Inter (web UI font)

Bundled via `@fontsource-variable/inter` (dev dependency, embedded in the web build; also in `web/dist/licenses.txt`). Licensed under the SIL Open
Font License 1.1.

    Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) Inter-Italic[opsz,wght].ttf: Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)

    This Font Software is licensed under the SIL Open Font License, Version 1.1.
    This license is copied below, and is also available with a FAQ at:
    http://scripts.sil.org/OFL


    -----------------------------------------------------------
    SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
    -----------------------------------------------------------

    PREAMBLE
    The goals of the Open Font License (OFL) are to stimulate worldwide
    development of collaborative font projects, to support the font creation
    efforts of academic and linguistic communities, and to provide a free and
    open framework in which fonts may be shared and improved in partnership
    with others.

    The OFL allows the licensed fonts to be used, studied, modified and
    redistributed freely as long as they are not sold by themselves. The
    fonts, including any derivative works, can be bundled, embedded,
    redistributed and/or sold with any software provided that any reserved
    names are not used by derivative works. The fonts and derivatives,
    however, cannot be released under any other type of license. The
    requirement for fonts to remain under this license does not apply
    to any document created using the fonts or their derivatives.

    DEFINITIONS
    "Font Software" refers to the set of files released by the Copyright
    Holder(s) under this license and clearly marked as such. This may
    include source files, build scripts and documentation.

    "Reserved Font Name" refers to any names specified as such after the
    copyright statement(s).

    "Original Version" refers to the collection of Font Software components as
    distributed by the Copyright Holder(s).

    "Modified Version" refers to any derivative made by adding to, deleting,
    or substituting -- in part or in whole -- any of the components of the
    Original Version, by changing formats or by porting the Font Software to a
    new environment.

    "Author" refers to any designer, engineer, programmer, technical
    writer or other person who contributed to the Font Software.

    PERMISSION & CONDITIONS
    Permission is hereby granted, free of charge, to any person obtaining
    a copy of the Font Software, to use, study, copy, merge, embed, modify,
    redistribute, and sell modified and unmodified copies of the Font
    Software, subject to the following conditions:

    1) Neither the Font Software nor any of its individual components,
    in Original or Modified Versions, may be sold by itself.

    2) Original or Modified Versions of the Font Software may be bundled,
    redistributed and/or sold with any software, provided that each copy
    contains the above copyright notice and this license. These can be
    included either as stand-alone text files, human-readable headers or
    in the appropriate machine-readable metadata fields within text or
    binary files as long as those fields can be easily viewed by the user.

    3) No Modified Version of the Font Software may use the Reserved Font
    Name(s) unless explicit written permission is granted by the corresponding
    Copyright Holder. This restriction only applies to the primary font name as
    presented to the users.

    4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
    Software shall not be used to promote, endorse or advertise any
    Modified Version, except to acknowledge the contribution(s) of the
    Copyright Holder(s) and the Author(s) or with their explicit written
    permission.

    5) The Font Software, modified or unmodified, in part or in whole,
    must be distributed entirely under this license, and must not be
    distributed under any other license. The requirement for fonts to
    remain under this license does not apply to any document created
    using the Font Software.

    TERMINATION
    This license becomes null and void if any of the above conditions are
    not met.

    DISCLAIMER
    THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
    EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
    OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
    COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
    INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
    DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
    FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
    OTHER DEALINGS IN THE FONT SOFTWARE.

## React, React DOM, Scheduler (web UI)

Bundled in the web build (installed as dev dependencies, shipped inside the built JavaScript). MIT License, Copyright (c) Meta
Platforms, Inc. and affiliates. The full text is in `web/dist/licenses.txt` of the image (served as `/licenses.txt` with the UI) and
in each package's `LICENSE`.

## hls.js (web UI player)

Bundled in the web build. Apache License 2.0, Copyright (c) 2017 Dailymotion (http://www.dailymotion.com). Parts derive
from the HLS library for video.js, also Apache 2.0, Copyright (c) 2013-2015 Brightcove. hls.js's `LICENSE` and the full
Apache License 2.0 text (`licenses/Apache-2.0.txt`) are in `web/dist/licenses.txt` of the image.

## Licence texts in the image

The image contains TrailerDock's `LICENSE` and this file in `/app`, and `web/dist/licenses.txt` with the notices of the
packages bundled into the web UI (generated by `scripts/collect-licenses.mjs`; CI checks that it is there).

## Central id map (trailerdock-data, Wikidata, Wikidata-Fetcher)

TrailerDock downloads `idmap.tsv.gz` once a day from the public data repository
[mclgoerg/trailerdock-data](https://github.com/mclgoerg/trailerdock-data) (`src/ids/idmap.ts`). The file contains
identifiers only: IMDb, Apple TV, AlloCiné, MUBI, iTunes, ComingSoon.it, Filmweb, TMDB, TVDB and TVmaze ids. Its data
comes from [Wikidata](https://www.wikidata.org) (CC0 1.0) and, for the TVDB/TVmaze ids and part of the TMDB ids, from the
files of [0xConstant1/Wikidata-Fetcher](https://github.com/0xConstant1/Wikidata-Fetcher), released under the Unlicense
(public domain):

> This is free and unencumbered software released into the public domain. Anyone is free to copy, modify, publish,
> use, compile, sell, or distribute this software, either in source code form or as a compiled binary, for any
> purpose, commercial or non-commercial, and by any means. For more information, see <https://unlicense.org>.

The files of `0xConstant1/dins-mappings` are deliberately **not** used: that repository has no licence.

`scripts/build-idmap.mjs` is a copy of the data repository's build script (MIT, same author as TrailerDock). It runs
only when `IDMAP_SELF_BUILD=true`, and then queries Wikimedia's query service and QLever (University of Freiburg) with
a few paced queries a day. A normal instance sends no request to Wikidata, QLever or the Wikidata Query Service.

## JustWatch, Filmstarts

TrailerDock queries JustWatch's public GraphQL endpoint (Apple TV Store ids) and Filmstarts' autocomplete (AlloCiné
ids). These are unofficial or rate-limited endpoints used with caches, exact-match rules
and feature flags; no data from them is redistributed.
