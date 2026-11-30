import { expect, it } from 'vitest'
import {
  musicResponseEndpoint,
  readMusicDiscoveries,
  spotifyReleaseObservation,
} from './music-provider-discoveries'
import { SpotifyAlbumSchema } from './spotify-api'

it('keeps the field names of both Spotify barcodes for replay', () => {
  const external_ids = { upc: '123456789012', ean: '9876543210987' }
  const album = SpotifyAlbumSchema.parse({
    id: 'A'.repeat(22),
    name: 'Copper Window',
    artists: [{ name: 'Relay Room' }],
    external_ids,
    images: [],
  })
  expect(spotifyReleaseObservation(album, 1, 'saved_album').details).toEqual(
    external_ids,
  )
})

it('keeps Discogs editions and track mentions separate without inventing recording IDs', () => {
  const endpoint = musicResponseEndpoint({
    provider: 'discogs',
    method: 'GET',
    phase: 'media',
    status: 200,
    requestUrl: 'https://api.discogs.com/masters/123',
  })
  if (!endpoint) throw new Error('Expected the Discogs endpoint')
  const [result] = readMusicDiscoveries(endpoint, {
    id: 123,
    title: 'Fixture Master',
    main_release: 456,
    artists: [{ id: 78, name: 'Fixture Artist' }],
    tracklist: [
      { title: 'Disc One', type_: 'heading', position: '' },
      { title: 'Track A', type_: 'track', position: 'A1' },
      { title: 'Track A', type_: 'track', position: 'A2' },
    ],
  })
  expect(result).toMatchObject({
    referenceType: 'master',
    externalId: '123',
    children: [
      {
        referenceType: 'release',
        externalId: '456',
        relationship: 'main_release',
      },
      { kind: 'track', ordinal: 1, details: { nativePosition: 'A1' } },
      { kind: 'track', ordinal: 2, details: { nativePosition: 'A2' } },
    ],
  })
  expect(result?.children?.[1]?.externalId).toBeUndefined()
})

it('excludes private Spotify and Last.fm paths before decoding catalog data', () => {
  expect(
    musicResponseEndpoint({
      provider: 'lastfm',
      method: 'GET',
      phase: 'task',
      status: 200,
      requestUrl:
        'https://ws.audioscrobbler.com/2.0/?method=user.getRecentTracks',
    }),
  ).toBeUndefined()
  expect(
    musicResponseEndpoint({
      provider: 'spotify',
      method: 'GET',
      phase: 'task',
      status: 200,
      requestUrl: 'https://api.spotify.com/v1/me/albums',
    }),
  ).toBeUndefined()
})

it('recovers the typed TIDAL album link from a saved MusicBrainz release relationship', () => {
  const mbid = '6ad14002-2cd6-40e7-81c9-c0b1da5061be'
  const endpoint = musicResponseEndpoint({
    provider: 'musicbrainz',
    method: 'GET',
    phase: 'media',
    status: 200,
    requestUrl: 'https://musicbrainz.org/ws/2/release/' + mbid,
  })
  if (!endpoint) throw new Error('Expected the MusicBrainz release endpoint')
  const [release] = readMusicDiscoveries(endpoint, {
    id: mbid,
    title: 'Copper Window',
    relations: [
      {
        type: 'streaming',
        url: { resource: 'https://listen.tidal.com/browse/album/800002' },
      },
      {
        type: 'streaming',
        url: { resource: 'https://tidal.com/browse/track/800002' },
      },
      {
        type: 'streaming',
        url: { resource: 'https://tidal.com.invalid/album/800002' },
      },
    ],
  })
  expect(release?.children).toHaveLength(1)
  expect(release?.children?.[0]).toMatchObject({
    provider: 'tidal',
    kind: 'album',
    referenceType: 'album',
    externalId: '800002',
    ordinal: 1,
    relationship: 'streaming',
  })
})
