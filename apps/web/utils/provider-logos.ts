import { providerIconUrl } from './provider-ratings'

/**
 * The local logo file of each provider and service, used as a one-colour
 * shape by `ProviderMark`. See `public/icons/logos/README.md`.
 */
const logos: Readonly<Record<string, string>> = {
  spotify: '/icons/services/spotify.svg',
  tidal: '/icons/logos/tidal.svg',
  applemusic: '/icons/logos/applemusic.svg',
  // Soundcharts names the platform this way.
  'apple-music': '/icons/logos/applemusic.svg',
  deezer: '/icons/logos/deezer.svg',
  bandcamp: '/icons/logos/bandcamp.svg',
  beatport: '/icons/logos/beatport.svg',
  lastfm: '/icons/logos/lastfm.png',
  musicbrainz: '/icons/logos/musicbrainz.svg',
  'musicbrainz-core': '/icons/logos/musicbrainz.svg',
  discogs: '/icons/ratings/discogs.png',
  rym: '/icons/logos/rym.png',
  // Serply reads Rate Your Music.
  serply: '/icons/logos/rym.png',
  sonovault: '/icons/logos/sonovault.svg',
  soundcharts: '/icons/logos/soundcharts.svg',
  groundsocial: '/icons/logos/groundsocial.svg',
  'social-fetch': '/icons/logos/socialfetch.svg',
  sonos: '/icons/logos/sonos.svg',
  nts: '/icons/logos/nts.png',
  rinse: '/icons/logos/rinse.png',
  lotradio: '/icons/logos/lotradio.png',
  imdb: '/icons/ratings/imdb.svg',
  'imdb-personal': '/icons/ratings/imdb.svg',
  'imdb-ratings': '/icons/ratings/imdb.svg',
  'imdb-watchlist': '/icons/ratings/imdb.svg',
  omdb: '/icons/logos/omdb.svg',
  mdblist: '/icons/logos/mdblist.svg',
  tmdb: '/icons/ratings/tmdb.svg',
  rottentomatoes: '/icons/ratings/rottentomatoes.svg',
  metacritic: '/icons/ratings/metacritic.svg',
  trakt: '/icons/ratings/trakt.svg',
  letterboxd: '/icons/logos/letterboxd.svg',
  youtube: '/icons/logos/youtube.svg',
  // Kodi NFO files.
  nfo: '/icons/logos/kodi.svg',
  'google-custom-search': '/icons/logos/google.svg',
}

/**
 * A provider's logo, or the icon a plugin supplies with its fields. Undefined
 * for a provider with neither, which `ProviderMark` shows as a globe.
 */
export function providerLogoUrl(provider: string, iconUrl?: string) {
  return logos[provider] ?? providerIconUrl(provider, iconUrl)
}
