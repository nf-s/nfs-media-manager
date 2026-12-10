import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { albumBrowseFields, type BrowseField } from '@repo/schemas/browse'
import { AlbumListItemSchema } from '@repo/schemas/media'
import { MediaBrowseValue, MediaHeadlineRating } from './media-browse-cells'

const timestamp = '2026-01-01T00:00:00.000Z'
const album = AlbumListItemSchema.parse({
  id: 'album-1',
  slug: 'synthetic-album',
  mediaType: 'album',
  title: 'Synthetic album',
  originalTitle: null,
  summary: null,
  artworkUrl: null,
  releaseDate: '2020-02-02',
  sourceLabel: null,
  metadata: { browse: { ratingRymValue: 3.85 } },
  tags: [],
  credits: [
    { id: 'artist-1', name: 'Example artist', role: 'artist', billingOrder: 0 },
    { id: null, name: 'Named guest', role: 'artist', billingOrder: 1 },
  ],
  links: [],
  providerReferences: [],
  playlists: [],
  createdAt: timestamp,
  updatedAt: timestamp,
  dateAdded: null,
  durationSec: null,
  spotifyUrl: null,
  trackCount: 10,
})

function field(key: string): BrowseField {
  const found = albumBrowseFields.find((field) => field.key === key)
  assert.ok(found, `${key} is an album Browse field`)
  return found
}

test('the Artists cell opens each artist, and filters by a name-only one', () => {
  const html = renderToStaticMarkup(
    <MediaBrowseValue
      item={album}
      field={field('artist')}
      onFilter={() => undefined}
      filterHref={(filter) => `/albums?filters=${JSON.stringify([filter])}`}
    />,
  )
  assert.match(html, /href="\/artists\/artist-1"[^>]*>Example artist</)
  assert.match(
    html,
    /&quot;field&quot;:&quot;artist&quot;,&quot;value&quot;:&quot;Named guest&quot;/,
  )
})

test('a rating cell shows the score; the headline rating names its source', () => {
  const cell = renderToStaticMarkup(
    <MediaBrowseValue
      item={album}
      field={field('ratingRymValue')}
      onFilter={() => undefined}
    />,
  )
  assert.equal(cell, '<span class="ds-mono">3.85</span>')
  const headline = renderToStaticMarkup(<MediaHeadlineRating item={album} />)
  assert.match(headline, /RYM/)
  assert.match(headline, /3\.85/)
})
