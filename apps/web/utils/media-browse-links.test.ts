import assert from 'node:assert/strict'
import { test } from 'node:test'
import { albumBrowseFields } from '@repo/schemas/browse'
import { serviceLinks } from '../components/service-icon-links'
import { albumSpotifyDestination } from './album-links'
import { albumReferenceLinks } from './media-browse-links'
import { getDetailProviderLinks } from './provider-ratings'

const group = '00000000-0000-4000-8000-000000000101'
const reference = (
  provider: string,
  referenceType: string,
  externalId: string,
) => ({
  provider,
  referenceType,
  externalId,
  isPrimary: false,
  metadata: null,
})
// Working IDs as the local MusicBrainz ID pass writes them: ordinary references.
const album = {
  spotifyUrl: null,
  links: [],
  providerReferences: [
    reference('spotify', 'album', 'HarbourLights000000001'),
    reference('applemusic', 'album', '1000000001'),
    reference('deezer', 'album', '2000000001'),
    reference('tidal', 'album', '4000000202'),
    reference('discogs', 'master', '5000001'),
    reference('musicbrainz', 'release-group', group),
  ],
}

function header(links: Parameters<typeof getDetailProviderLinks>[2]) {
  return getDetailProviderLinks(
    albumBrowseFields,
    {},
    links,
    albumSpotifyDestination(album),
    album.providerReferences,
  )
}
const headerUrls = (links: Parameters<typeof getDetailProviderLinks>[2]) =>
  serviceLinks(header(links).links).map((link) => link.url)

test('the album header did not show references without a saved link', () => {
  assert.deepEqual(headerUrls(album.links), [])
})

test('the album header shows each working ID the pass wrote', () => {
  assert.deepEqual(
    headerUrls([
      ...album.links,
      ...albumReferenceLinks(album.providerReferences),
    ]).sort(),
    [
      'https://music.apple.com/album/1000000001',
      'https://musicbrainz.org/release-group/' + group,
      'https://open.spotify.com/album/HarbourLights000000001',
      'https://tidal.com/browse/album/4000000202',
      'https://www.deezer.com/album/2000000001',
      'https://www.discogs.com/master/5000001',
    ].sort(),
  )
  // A rated provider opens from its rating and keeps its logo link.
  assert.ok(
    header(albumReferenceLinks(album.providerReferences)).ratings.some(
      (rating) => rating.href === 'https://www.discogs.com/master/5000001',
    ),
  )
})

test('IDs another provider derived open on their own service', () => {
  const release = '00000000-0000-4000-8000-000000000102'
  assert.deepEqual(
    albumReferenceLinks([
      reference('musicbrainz-core', 'release-group', group),
      reference('musicbrainz-core', 'tidal-album', '4000000203'),
      reference('musicbrainz-core', 'spotify-album', 'HarbourLights000000002'),
      reference('musicbrainz-core', 'discogs-master', '5000002'),
      reference('sonovault', 'discogs-release', '6000001'),
      reference('sonovault', 'musicbrainz-release', release),
      reference('sonovault', 'beatport-release', '7000001'),
      reference('sonovault', 'digital-upc', '000000000001'),
      reference('sonovault', 'discogs-release', 'not-a-number'),
    ]).map(({ provider, url }) => `${provider} ${url}`),
    [
      `musicbrainz https://musicbrainz.org/release-group/${group}`,
      'tidal https://tidal.com/browse/album/4000000203',
      'spotify https://open.spotify.com/album/HarbourLights000000002',
      'discogs https://www.discogs.com/master/5000002',
      'discogs https://www.discogs.com/release/6000001',
      `musicbrainz https://musicbrainz.org/release/${release}`,
      'beatport https://www.beatport.com/release/-/7000001',
    ],
  )
})

test("a service's own ID wins over one another provider derived for it", () => {
  const links = albumReferenceLinks([
    reference('musicbrainz-core', 'tidal-album', '4000000203'),
    reference('tidal', 'album', '4000000999'),
  ])
  assert.deepEqual(
    serviceLinks(links).map((link) => link.url),
    ['https://tidal.com/browse/album/4000000999'],
  )
})

test('reference links name the service and skip malformed IDs', () => {
  assert.deepEqual(
    albumReferenceLinks([
      reference('deezer', 'album', '2000000001'),
      reference('deezer', 'album', 'not-a-number'),
      reference('applemusic', 'track', '1000000002'),
    ]),
    [
      {
        provider: 'deezer',
        label: 'Deezer',
        url: 'https://www.deezer.com/album/2000000001',
      },
    ],
  )
})
