# Fixtures

Recorded once on 2026-12-20; unit tests never use the network.

| File | Source |
|---|---|
| `apple/oppenheimer.master.m3u8` | `og:video` of `tv.apple.com/de/movie/umc.cmc.5gylew9icuhfiifdv3oxwxen8` (store title, single `de-DE` audio, content steering) |
| `apple/f1.master.m3u8` | `tv.apple.com/de/movie/umc.cmc.3t6dvnnr87zwd4wmvpdx5came` (`/hls/subscription/` UHD master, 12 languages, `en` default, audio description) |
| `apple/severance.master.m3u8` | `tv.apple.com/de/show/umc.cmc.1srk2goyh2q2zdxcx605w8vtx` (same structure as F1) |

## Notice

Everything here is text (HTML, JSON, HLS playlists) recorded from public pages and APIs for interoperability tests.
No media files are stored; the MP4 header used by the MUBI tests is generated in `test/helpers/mp4.ts`. Rights to the
recorded text stay with the original sites. Tests never use the network.
