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
    revision: string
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
    checkpoint: async () => {
      mocks.events.push('checkpoint')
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
  mocks.lookUp.mockClear()
  mocks.page.entries = [listed]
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
