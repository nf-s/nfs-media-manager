import { beforeEach, expect, it, vi } from 'vitest'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import type { TaskJobContext } from '../jobs'

type Query = PromiseLike<unknown[]> & {
  from: () => Query
  where: () => Query
  orderBy: () => Query
  limit: () => Promise<unknown[]>
}

const mocks = vi.hoisted(() => {
  const events: string[] = []
  const albumCredits = new Map()
  const page: {
    entries: SpotifyListingEntry[]
    total: number
    nextCursor: string | null
    revision: string | null
    creditsCharged: number
    sourceRequestId: null
  } = {
    entries: [],
    total: 1,
    nextCursor: null,
    revision: 'invented-revision',
    creditsCharged: 1,
    sourceRequestId: null,
  }
  return {
    events,
    albumCredits,
    page,
    selects: new Array<unknown[]>(),
    progress: new Array<unknown>(),
    lookUp: vi.fn(async () => {
      events.push('lookup')
      return { credits: albumCredits, outcomes: new Map(), unavailable: null }
    }),
  }
})

function query(result: unknown[]): Query {
  const chain: Query = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => result,
    then: (fulfilled, rejected) =>
      Promise.resolve(result).then(fulfilled, rejected),
  }
  return chain
}

vi.mock('@/lib/db', () => ({
  db: { select: () => query(mocks.selects.shift() ?? []) },
}))
vi.mock('../manual-add', () => ({
  providerOperation: async () => ({ page: mocks.page, budget: null }),
}))
vi.mock('../public-playlist-source', () => ({
  listingRequested: async () => true,
  playlistSources: async () => [],
  publicPlaylistSource: async () => ({
    spotifyId: 'invented-playlist',
    storedSource: { linked: false },
  }),
}))
vi.mock('../public-spotify-playlist-catalog', () => ({
  assertPublicSpotifyReadAllowed: async () => undefined,
}))
vi.mock('../provider-response-history', () => ({
  continueTaskResponseCapture: async () => ({ firstOrdinal: 1 }),
  saveProviderResponseCapture: async () => undefined,
}))
vi.mock('../public-spotify-album-credits', () => ({
  lookUpListingAlbumAnswers: mocks.lookUp,
}))
vi.mock('../public-spotify-recordings', () => ({
  observeSpotifyListingRecordings: async () => {
    throw new Error('Staging is not part of this test')
  },
}))

import { runSpotifyListing } from '../public-spotify-worker'

const listed: SpotifyListingEntry = {
  position: 1,
  spotifyId: 'InventedTrack000000000',
  title: 'Invented song',
  artists: ['Invented Band'],
  album: 'Invented album',
  spotifyAlbumId: 'InventedAlbum000000000',
  artworkUrl: null,
  durationSec: 200,
  isrc: null,
  unavailableReason: null,
}

function context(): TaskJobContext {
  return {
    jobId: 'invented-job',
    requestedByUserId: 'invented-user',
    assertActive: async () => undefined,
    isActive: async () => true,
    log: async () => undefined,
    progress: async () => undefined,
    activity: async () => undefined,
    // Records the transaction opening, then ends the run before it writes.
    checkpoint: async (_write, progress) => {
      mocks.events.push('checkpoint')
      mocks.progress.push(progress)
      throw new Error('Transaction opened')
    },
  }
}

const input = {
  playlistId: 'invented-playlist-id',
  provider: 'groundsocial',
}

beforeEach(() => {
  mocks.events.length = 0
  mocks.progress.length = 0
  mocks.lookUp.mockClear()
  mocks.page.entries = [listed]
  mocks.page.revision = 'invented-revision'
  // The saved progress, then the page's stored response.
  mocks.selects.splice(
    0,
    mocks.selects.length,
    [],
    [{ id: 'invented-response', ordinal: 1 }],
  )
})

it('asks MusicBrainz about a page before the page’s transaction opens', async () => {
  mocks.page.total = 2
  mocks.page.nextCursor = 'next-page'
  const result = await runSpotifyListing(context(), input)
  expect(result).toMatchObject({ outcome: 'failed' })
  expect(mocks.events).toEqual(['lookup', 'checkpoint'])
  expect(mocks.lookUp).toHaveBeenCalledWith([listed])
})

it('asks MusicBrainz about the last page before returning its write', async () => {
  mocks.page.total = 1
  mocks.page.nextCursor = null
  const result = await runSpotifyListing(context(), input)
  expect(result).toMatchObject({ outcome: 'complete' })
  expect(result.persist).toBeTypeOf('function')
  expect(mocks.events).toEqual(['lookup'])
})

function entries(
  first: number,
  count: number,
  dateOffset = 0,
): SpotifyListingEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const position = first + index
    return {
      ...listed,
      position,
      spotifyId: `invented-track-${position + dateOffset}`,
      addedAt: new Date(
        Date.UTC(2025, 0, 1, 0, -(position + dateOffset)),
      ).toISOString(),
    }
  })
}

function savedRows(
  rows: SpotifyListingEntry[],
  total: number,
  revision: string | null,
) {
  return [
    [
      {
        relationshipRole: 'playlist_preview',
        details: {
          version: 'previous-job',
          loaded: rows.length,
          total,
          nextCursor: 'previous-cursor',
          revision,
          seen: ['previous-cursor'],
          pages: 1,
          credits: 1,
          estimated: false,
          responseId: 'previous-response',
          spotifyId: 'invented-playlist',
        },
      },
    ],
    rows.map((details) => ({ position: details.position, details })),
  ]
}

it('finishes a bounded Groundsocial preview after its first 100 rows', async () => {
  mocks.page.entries = entries(1, 100)
  mocks.page.total = 900
  mocks.page.nextCursor = 'next-page'
  const result = await runSpotifyListing(context(), {
    ...input,
    read: { action: 'load', limit: 100 },
  })
  expect(result).toMatchObject({
    outcome: 'complete',
    options: { progress: { pagesRead: 1, totalPages: 1 } },
  })
  expect(mocks.events).toEqual(['lookup'])
})

it('keeps a short nonterminal page within the paid limit and leaves the next cursor available', async () => {
  mocks.page.entries = entries(1, 50)
  mocks.page.total = 250
  mocks.page.nextCursor = 'next-page'
  const result = await runSpotifyListing(context(), {
    ...input,
    read: { action: 'load', limit: 100 },
  })
  expect(result).toMatchObject({
    outcome: 'complete',
    options: { progress: { pagesRead: 1, totalPages: 1 } },
  })
  expect(result.persist).toBeTypeOf('function')
  expect(mocks.progress).toEqual([])
})

it('reserves only one additional Social Fetch page for a 100-row preview', async () => {
  mocks.page.entries = entries(1, 50)
  mocks.page.total = 900
  mocks.page.nextCursor = 'next-page'
  await runSpotifyListing(context(), {
    ...input,
    provider: 'social-fetch',
    read: { action: 'load', limit: 100 },
  })
  expect(mocks.progress).toEqual([{ pagesRead: 1, totalPages: 2 }])
})

it.each(['groundsocial', 'social-fetch'])(
  'continues %s from its saved cursor without a revision',
  async (provider) => {
    const nextPageSize = provider === 'social-fetch' ? 50 : 100
    mocks.page.entries = entries(101, nextPageSize)
    mocks.page.revision = null
    mocks.page.total = 300
    mocks.page.nextCursor = 'next-page'
    mocks.selects.splice(1, 0, ...savedRows(entries(1, 100), 300, null))
    const result = await runSpotifyListing(context(), {
      ...input,
      provider,
      read: { action: 'more', limit: 100, version: 'previous-job' },
    })
    if (provider === 'groundsocial') {
      expect(result).toMatchObject({ outcome: 'complete' })
      expect(result.options?.progress).toEqual({ pagesRead: 1, totalPages: 1 })
    } else {
      expect(mocks.progress).toEqual([{ pagesRead: 1, totalPages: 2 }])
    }
    expect(mocks.lookUp).toHaveBeenCalledWith(mocks.page.entries)
  },
)

it('stops a sync at a reliable overlap before its limit', async () => {
  mocks.page.entries = entries(1, 100, -10)
  mocks.page.total = 310
  mocks.page.nextCursor = 'next-page'
  mocks.selects.splice(1, 0, ...savedRows(entries(1, 150), 300, 'old-revision'))
  const result = await runSpotifyListing(context(), {
    ...input,
    read: { action: 'sync', limit: 200, version: 'previous-job' },
  })
  expect(result).toMatchObject({
    outcome: 'complete',
    options: { progress: { pagesRead: 1, totalPages: 1 } },
  })
})

it('ends sync at its limit when the checkpoint has not been reached', async () => {
  mocks.page.entries = entries(1, 100, -150)
  mocks.page.total = 450
  mocks.page.nextCursor = 'next-page'
  mocks.selects.splice(1, 0, ...savedRows(entries(1, 150), 300, 'old-revision'))
  const result = await runSpotifyListing(context(), {
    ...input,
    read: { action: 'sync', limit: 100, version: 'previous-job' },
  })
  expect(result).toMatchObject({
    outcome: 'complete',
    options: { progress: { pagesRead: 1, totalPages: 1 } },
  })
})
