import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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

test('Playlist Explore shows costs and blocks only the busy or over-budget provider', () => {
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
  assert.match(blocked, /<button(?![^>]*disabled)[^>]*>Read TIDAL</)
  assert.match(blocked, /<button[^>]*disabled=""[^>]*>Read Last\.fm</)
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
  assert.match(running, /<button[^>]*disabled=""[^>]*>Read TIDAL</)
  assert.match(running, /<button(?![^>]*disabled)[^>]*>Read Last\.fm</)
  assert.match(running, /Running, 1 of 2. Open job/)
  assert.match(running, /href="[^"]*read-id/)
})

test('queued Explore reads and matches share provider holds and cooldowns', () => {
  const client = new QueryClient()
  const job = {
    status: 'queued',
    createdAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    errorMessage: null,
  }
  try {
    client.setQueryData(['providers', 'overview', 'all'], {
      providers: [
        {
          id: 'lastfm',
          queue: { reason: 'paused', detail: 'Reading paused', until: null },
        },
        {
          id: 'spotify',
          queue: { reason: 'paused', detail: 'Matching paused', until: null },
        },
        {
          id: 'tidal',
          queue: { reason: 'concurrency', detail: 'Worker busy', until: null },
        },
        {
          id: 'sonovault',
          queue: {
            reason: 'cooldown',
            detail: 'Source on cooldown',
            until: '2099-01-02T14:20:00.000Z',
          },
        },
      ],
    })
    client.setQueryData(
      ['playlist', data.playlistId, 'explore', data.kind, 'tracks', 1],
      {
        ...data,
        rows: [],
        tidal: { ...data.tidal, job: { ...job, jobId: 'read-tidal' } },
        lastfm: { ...data.lastfm, job: { ...job, jobId: 'read-lastfm' } },
        matchJobs: [
          {
            ...job,
            jobId: 'match-spotify',
            provider: 'spotify',
            progress: null,
          },
          {
            ...job,
            jobId: 'match-sonovault',
            provider: 'sonovault',
            progress: { done: 0, total: 20 },
          },
        ],
      },
    )
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <DetailInspectorProvider>
          <explore.default
            target={{ kind: 'playlist', id: data.playlistId }}
            name="Synthetic playlist"
          />
        </DetailInspectorProvider>
      </QueryClientProvider>,
    )
    assert.match(html, /Waiting\. Open job: Read Last\.fm lists/)
    assert.match(html, /Queued\. Open job: Read TIDAL lists/)
    assert.match(html, /Waiting\. Open job: Spotify playlist match/)
    assert.match(
      html,
      /Until [^"]+, 0 of 20\. Open job: Sonovault playlist match/,
    )
    assert.equal(client.getQueryCache().getAll().length, 2)
  } finally {
    client.clear()
  }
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

test('Playlist Explore quotes show eligible rows, skipped reasons and the fallback ceiling', () => {
  const quote = {
    rows: 3,
    skipped: 7,
    sonovault: 2,
    spotify: 1,
    spotifyMax: 3,
    catalogueMax: 4,
    issuedAt: 1,
    signature: 'a'.repeat(64),
    skips: {
      matched: 1,
      pending: 1,
      core: 1,
      recent: 1,
      ambiguous: 1,
      unavailable: 1,
      duplicate: 1,
    },
  }
  const html = renderToStaticMarkup(<explore.PlaylistMatchCost quote={quote} />)
  assert.match(html, /3 unplayable suggestions in ranks 1–100/)
  assert.match(
    html,
    /1 already matched .*1 in Core.*1 pending.*1 recent miss.*1 ambiguous library match.*1 without search details.*1 duplicate/,
  )
  assert.match(html, /Sonovault 2 credits · Spotify 1 to 3 searches/)
  assert.match(
    html,
    /Up to 4 catalogue requests including Spotify fallback, plus authentication/,
  )
  assert.doesNotMatch(html, /aaaaa/)
  const empty = renderToStaticMarkup(
    <explore.PlaylistMatchCost
      quote={{
        ...quote,
        rows: 0,
        sonovault: 0,
        spotify: 0,
        spotifyMax: 0,
        catalogueMax: 0,
      }}
    />,
  )
  assert.match(empty, /Nothing to look up/)
  assert.doesNotMatch(empty, /catalogue requests/)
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
