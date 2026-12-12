import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PlaylistExploreSchema } from '@repo/schemas/playlist-explore'
import {
  playlistExplorePage,
  playlistExploreRows,
} from '@/utils/playlist-explore'
import {
  getSimilarBrowseValues,
  similarBrowseRow,
  similarEvidenceField,
  similarTrackPlayback,
} from '@/utils/similar-track-browse'
import { DetailInspectorProvider } from './detail-inspector-context'

require.extensions['.css'] = (module) => {
  module.exports = {}
}
let explore: typeof import('./playlist-explore')
let similar: typeof import('./similar-items')
before(async () => {
  explore = await import('./playlist-explore')
  similar = await import('./similar-items')
})

const source = { read: 2, missing: 1, skipped: 1, job: null, progress: null }
const data = PlaylistExploreSchema.parse({
  kind: 'playlist',
  playlistId: 'test',
  page: 1,
  size: 100,
  total: 1,
  tracks: ['First', 'Second', 'Third', 'Fourth'].map((title, position) => ({
    position,
    title,
    artists: ['Duo'],
    trackId: null,
    tidal: position < 2 ? 'read' : position === 2 ? 'missing' : 'skipped',
    lastfm: position < 2 ? 'read' : 'missing',
  })),
  tidal: source,
  lastfm: {
    ...source,
    missing: 2,
    skipped: 0,
    budget: {
      budget: { period: 'month', limit: 100 },
      used: 98,
      remaining: 2,
      resetsAt: '2026-02-01T00:00:00.000Z',
    },
  },
  rows: [
    {
      primary: 'tidal',
      tidal: {
        tidalId: '188',
        title: 'Signal',
        version: null,
        artists: ['Duo'],
        code: null,
        durationSec: 320,
        releaseDate: null,
        url: 'https://tidal.com/browse/track/188',
        state: 'unsearched',
        library: null,
        spotify: null,
      },
      lastfm: null,
      evidence: {
        tracks: 1,
        sources: 2,
        links: 2,
        tidal: [{ track: 1, position: 4 }],
        lastfm: [{ track: 1, position: 12 }],
      },
    },
  ],
})

test('Playlist Explore shows cost and skips before Read lists, and respects budget and progress', () => {
  function render(value: typeof data) {
    return renderToStaticMarkup(
      <DetailInspectorProvider>
        <explore.PlaylistExploreControls
          data={value}
          busy={false}
          onRead={() => assert.fail('Read on render')}
        />
      </DetailInspectorProvider>,
    )
  }
  const idle = render(data)
  assert.match(
    idle,
    /TIDAL 1 request · Last.fm 2 requests · 1 without a TIDAL ID · Last.fm 2 left this month/,
  )
  assert.doesNotMatch(idle, /disabled=/)
  const blocked = render({ ...data, lastfm: { ...data.lastfm, missing: 3 } })
  assert.match(blocked, /disabled="".*Read lists/)
  assert.match(blocked, /more Last.fm requests/)
  const running = render({
    ...data,
    tidal: {
      ...source,
      job: {
        jobId: 'read-id',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
        errorMessage: null,
      },
      progress: { done: 1, total: 2 },
    },
  })
  assert.match(running, /disabled="".*Read lists/)
  assert.match(running, /Running, 1 of 2. Open job/)
  assert.match(running, /href="[^"]*read-id/)
})

test('Evidence counts distinct playlist tracks and lists both provider positions, without a false track seed', () => {
  const { items, evidence } = playlistExploreRows(data)
  const item = items[0]
  const entry = evidence.get('188')
  assert.ok(item && entry)
  const row = { ...similarBrowseRow(item), explore: entry }
  assert.equal(getSimilarBrowseValues(row)[similarEvidenceField.key], 1)
  assert.equal(similarTrackPlayback(data.playlistId, row).similar, undefined)
  const html = renderToStaticMarkup(
    <similar.ExploreEvidenceDetails evidence={entry} />,
  )
  assert.match(html, /Playlist tracks<\/dt><dd>1/)
  assert.match(html, /TIDAL lists.*Duo – Second.*Position 4/)
  assert.match(html, /Last.fm lists.*Duo – Second.*Position 12/)
  assert.doesNotMatch(html, /Duo – First/)
})

test('Playlist Explore validates ranked page numbers independently of Browse', () => {
  for (const value of ['0', 'NaN', '1.5', '1001'])
    assert.equal(
      playlistExplorePage(new URLSearchParams({ explorePage: value })),
      1,
    )
  assert.equal(
    playlistExplorePage(new URLSearchParams('page=1&explorePage=2')),
    2,
  )
})
