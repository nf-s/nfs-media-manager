import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  albumBrowseFields,
  filmBrowseFields,
  browseFilterFieldLabel,
} from '@repo/schemas/browse'
import { collectionRedirect } from './collection-redirects'
import { libraryViewForPath, switchLibraryHref } from './media-scope'

test('old directories retain scope, selection, order and source filters', () => {
  const url = new URL(
    collectionRedirect({
      mediaType: 'album',
      sortBy: 'albumCount',
      direction: 'desc',
      sources: 'discogs',
      collection: 'example',
      q: 'test',
    }),
    'http://localhost',
  )
  assert.equal(url.pathname, '/playlists')
  assert.equal(url.searchParams.get('directory'), 'collections')
  assert.deepEqual(JSON.parse(url.searchParams.get('types') ?? '[]'), [
    'collection',
    'series',
  ])
  assert.equal(url.searchParams.get('libraryScope'), 'all')
  assert.equal(url.searchParams.get('collection'), 'example')
  assert.equal(url.searchParams.get('collectionSources'), 'discogs')
  assert.equal(url.searchParams.get('sortBy'), 'count')
  assert.equal(url.searchParams.get('direction'), 'desc')
  assert.equal(url.searchParams.get('q'), 'test')
  const track = new URL(
    switchLibraryHref(url.pathname, url.search, 'track'),
    url,
  )
  assert.equal(track.searchParams.has('types'), false)
  assert.equal(track.searchParams.has('collectionSources'), false)
  assert.equal(
    collectionRedirect(
      { view: 'list', tab: 'sources' },
      '/playlists/collections/example',
    ),
    '/playlists/collections/example?view=list&tab=sources&mediaType=film',
  )
  assert.equal(
    libraryViewForPath('/playlists/collections/example', 'film'),
    'film',
  )
  assert.equal(
    libraryViewForPath('/playlists/musicbrainz-series/example/albums/1', null),
    'album',
  )
})

test('both membership fields appear as Playlist in album and film filters', () => {
  for (const fields of [albumBrowseFields, filmBrowseFields])
    for (const key of ['collection', 'playlist'])
      assert.equal(browseFilterFieldLabel(key, fields), 'Playlist')
})
