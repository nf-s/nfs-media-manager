# One-colour logos

Service and provider logos are drawn in one muted ink by the shared `ProviderMark`, which uses each file only as a shape (a CSS mask). Most logos come straight from the files in [ratings](../ratings/README.md) and [services](../services/README.md). The files here are one-colour versions of logos whose colour file loses its inner mark as a plain shape, and one-colour marks for services with no colour file here:

- `lastfm.png`: derived from `/img/lastfm.png`, with the white letters cut out of the disc.
- `rym.png`: traced from `../ratings/sonemic.png`: the disc with the light sky removed and the edges between its colour bands and the dot cut out.
- `youtube.svg`: the local geometric YouTube mark from `../ratings/youtube.svg`, with the play triangle cut out.
- `letterboxd.svg`: the local three-circle Letterboxd mark from `../ratings/letterboxd.svg`, with the overlaps cut out.
- `tidal.svg`: a local geometric rendering of TIDAL's four-diamond mark, three diamonds over one.
- `omdb.svg`: a local geometric rendering of OMDb's film-reel favicon.
- `applemusic.svg`, `bandcamp.svg`, `beatport.svg`, `deezer.svg`, `google.svg`, `kodi.svg`, `mdblist.svg`, `musicbrainz.svg`, `sonos.svg`, `soundcharts.svg`: unchanged from [Simple Icons](https://simpleicons.org) 16.40.0 (npm package `simple-icons`, CC0-1.0), downloaded 2026-12-09.
- `nts.png`, `rinse.png`, `lotradio.png`: traced to one colour (dark pixels kept) from each site's own icon, downloaded 2026-12-09: `nts.live/apple-touch-icon.png`, `rinse.fm/favicon/apple-touch-icon.png` and `thelotradio.com/favicon.ico`.
- `sonovault.svg`, `groundsocial.svg`, `socialfetch.svg`: each site's own SVG icon (`sonovault.now/icon.svg`, `groundsocial.dev/icon.svg`, `socialfetch.dev/favicon.svg`), downloaded 2026-12-09, with the background tile removed and every part filled in one colour.

They are served locally, with no requests to brand hosts. Trademarks remain their owners'.
