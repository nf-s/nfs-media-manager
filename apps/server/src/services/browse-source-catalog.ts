type Source = {
  id: string
  label: string
  description: string
  actionLabel?: string
}

const source = (
  id: string,
  label: string,
  description: string,
  actionLabel?: string,
): Source => ({
  id,
  label,
  description,
  ...(actionLabel && { actionLabel }),
})

export const browseSourceCatalog = {
  tracks: [
    source(
      'spotify',
      'Spotify',
      'Search unmatched recordings without an active search.',
      'Search Spotify tracks',
    ),
    source(
      'tidal',
      'TIDAL',
      'Match recordings by ISRC without an existing or active TIDAL match.',
      'Match on TIDAL',
    ),
    source(
      'sonovault',
      'Sonovault',
      'Look up recordings due for a paid lookup by Spotify track ID or ISRC.',
      'Look up on Sonovault',
    ),
    source(
      'lastfm',
      'Last.fm',
      'Read listener and scrobble counts for recordings with an artist credit.',
      'Read Last.fm counts',
    ),
  ],
  albums: [
    source(
      'spotify',
      'Spotify',
      'Read album and track details by ID or artist and title.',
    ),
    source(
      'musicbrainz',
      'MusicBrainz API',
      'Read release-group relationships and album tags.',
    ),
    source('discogs', 'Discogs', 'Read release and master details.'),
    source(
      'lastfm',
      'Last.fm',
      'Read album metadata and tags for a credited release.',
    ),
    source(
      'tidal',
      'TIDAL',
      'Match a release using a UPC or saved TIDAL identity.',
    ),
    source(
      'serply',
      'Serply (Rate Your Music)',
      'Look up ratings and tags for credited releases.',
    ),
    source(
      'sonovault',
      'Sonovault',
      'Look up releases due for a paid lookup using album tracks or a known Sonovault release ID.',
      'Look up on Sonovault',
    ),
  ],
  artists: [
    source(
      'spotify',
      'Spotify',
      'Read artist profiles using a saved identity, recording credits or a name match.',
    ),
    source('lastfm', 'Last.fm', 'Read artist profiles and tags.'),
    source(
      'musicbrainz',
      'MusicBrainz API',
      'Read artist identities and profile details.',
    ),
    source('discogs', 'Discogs', 'Read artist profiles and credits.'),
  ],
  films: [
    source(
      'tmdb',
      'TMDb',
      'Read film details, credits and keywords by TMDb or IMDb ID.',
    ),
    source('omdb', 'OMDb', 'Read film metadata and ratings by IMDb ID.'),
    source(
      'mdblist',
      'MDBList',
      'Read film ratings and keywords by IMDb or TMDb ID.',
    ),
  ],
  mixes: [
    source(
      'rinse',
      'Rinse FM',
      'Read the selected episodes again from their saved station pages.',
      'Refresh station metadata',
    ),
    source(
      'lotradio',
      'The Lot Radio',
      'Read the selected episodes again from their saved station pages.',
      'Refresh station metadata',
    ),
  ],
  'albums/collections': [
    source(
      'musicbrainz',
      'MusicBrainz',
      'Read complete series membership from a verified MusicBrainz series.',
      'Scrape collection with MusicBrainz',
    ),
    source(
      'discogs',
      'Discogs',
      'Read current membership from a verified Discogs list.',
      'Scrape collection with Discogs',
    ),
  ],
  sync: [
    source(
      'spotify',
      'Spotify',
      'Sync imported Spotify playlists and Liked Songs that have no active sync.',
      'Sync now',
    ),
  ],
}
