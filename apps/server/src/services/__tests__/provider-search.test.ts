import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaPluginTestContext } from '@repo/media-plugin-sdk'

type CreateProviderRequest =
  typeof import('@/services/provider-requests').createProviderRequest

const mocks = vi.hoisted(() => ({
  secrets: vi.fn(),
  request: vi.fn<MediaPluginTestContext['request']>(),
  requestFactory: vi.fn<CreateProviderRequest>(),
  success: vi.fn(),
  failure: vi.fn(),
  safety: vi.fn(),
  account: vi.fn(),
  saved: vi.fn(),
  inserted: new Array<Record<string, unknown>>(),
  albums: vi.fn(),
  tracks: vi.fn(),
  artists: vi.fn(),
  playlists: vi.fn(),
}))
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({ limit: mocks.saved }) }),
      }),
    }),
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        mocks.inserted.push(row)
      },
    }),
  },
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: mocks.secrets,
}))
vi.mock('@/plugins/registry', async () => {
  const { spotifyPlugin } = await import('@/plugins/builtin/spotify')
  return { getScrapePlugin: async () => spotifyPlugin }
})
vi.mock('@/services/provider-requests', () => ({
  createProviderRequest: mocks.requestFactory,
  recordProviderSuccess: mocks.success,
  recordProviderFailure: mocks.failure,
  getProviderSafety: mocks.safety,
}))
vi.mock('@/services/spotify-oauth', () => ({
  getSpotifyAccountStatus: mocks.account,
  spotifyAccountToken: async () => 'fixture-account-token',
}))
vi.mock(import('@/services/manual-add'), async (importOriginal) => ({
  ...(await importOriginal()),
  findCatalogAlbumMembership: mocks.albums,
}))
vi.mock(
  import('@/services/spotify-track-recordings'),
  async (importOriginal) => ({
    ...(await importOriginal()),
    findManualTrackMatches: mocks.tracks,
  }),
)
vi.mock(import('@/services/artist-browse'), async (importOriginal) => ({
  ...(await importOriginal()),
  findSpotifyArtistMembership: mocks.artists,
}))
vi.mock(import('@/services/playlist-directory'), async (importOriginal) => ({
  ...(await importOriginal()),
  findSpotifyPlaylistMembership: mocks.playlists,
}))

import { ProviderRequestError } from '@repo/media-plugin-sdk'
import { ProviderSearchRequestSchema } from '@repo/schemas/provider-search'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import { spotifyCatalogSearchMetadata } from '@/lib/spotify-interactive-search'
import { ServerError } from '@/lib/error'
import {
  PROVIDER_SEARCH_CACHE_MS,
  normalizeSpotifySearch,
  searchProviderCatalog,
} from '../provider-search'

const id = (prefix: string, index = 0) =>
  `${prefix}${String(index).padStart(22 - prefix.length, '0')}`
const performer = { id: id('Performer'), name: 'Fixture Performer' }
const image = (name: string) => [
  { url: `https://i.scdn.co/image/${name}-large`, width: 640, height: 640 },
  { url: `https://i.scdn.co/image/${name}-small`, width: 64, height: 64 },
]
const album = (index: number, name: string) => ({
  id: id('Album', index),
  name,
  artists: [performer],
  images: image(`album${index}`),
  release_date: '2021-04',
  total_tracks: 9,
})
const track = (index: number, name: string) => ({
  type: 'track',
  id: id('Track', index),
  name,
  duration_ms: 181000,
  artists: [performer],
  album: { id: id('Album', 9), name: 'Fixture Release', images: [] },
})
const artist = (index: number, name: string) => ({
  id: id('Artist', index),
  name,
  images: image(`artist${index}`),
})
const playlist = (index: number, name: string) => ({
  id: id('Playlist', index),
  name,
  images: image(`playlist${index}`),
  owner: { id: 'fixture-owner-account', display_name: 'Fixture Listener' },
  items: { total: 12 },
})
const searchBody = {
  albums: { items: [album(0, 'Night Signal')] },
  tracks: { items: [track(0, 'Night Signal Live')] },
  artists: { items: [artist(0, 'The Night Signal')] },
  playlists: { items: [null, playlist(0, 'Midnight Signalling')] },
}

function respond(...bodies: Response[]) {
  mocks.request.mockResolvedValueOnce(Response.json(spotifyTokenFixture))
  for (const body of bodies) mocks.request.mockResolvedValueOnce(body)
}

function searchRequests() {
  return mocks.request.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter((url) => url.hostname === 'api.spotify.com')
}

const search = (q: string, libraryScope?: 'library' | 'all') =>
  searchProviderCatalog(
    ProviderSearchRequestSchema.parse({ provider: 'spotify', q, libraryScope }),
    'fixture-user',
  )

function savedRow(index = 0) {
  const row = mocks.inserted[index]
  if (!row) throw new Error('Expected a saved response')
  return {
    snapshotId: row['id'],
    payload: row['payload'],
    createdAt: row['createdAt'],
  }
}

describe('provider catalog search', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.inserted.length = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('Live requests forbidden')
      }),
    )
    // Saves each response through the recorder the caller passes, as the
    // limiter does, then refuses a failed one.
    mocks.requestFactory.mockImplementation(
      (_plugin, _assertActive, configuration) =>
        async (input, init, options) => {
          const finish = configuration?.beginResponseCapture?.(
            input,
            init,
            options,
          )
          const response = await mocks.request(input, init, options)
          await finish?.({
            status: response.status,
            receivedAt: new Date().toISOString(),
            contentType: response.headers.get('content-type'),
            body: { state: 'captured', text: await response.clone().text() },
          })
          if (!response.ok)
            throw new ProviderRequestError(
              `Provider request failed (HTTP ${response.status})`,
              response.status === 429 ? 'rate-limit' : 'request-failed',
              null,
              true,
            )
          return response
        },
    )
    mocks.secrets.mockReturnValue({
      clientId: 'fixture-client',
      clientSecret: 'fixture-secret',
      market: 'AU',
    })
    mocks.account.mockResolvedValue({ connected: false })
    mocks.safety.mockResolvedValue({ cooldownUntil: null })
    mocks.saved.mockResolvedValue([])
    mocks.albums.mockResolvedValue(new Map())
    mocks.tracks.mockResolvedValue(new Map())
    mocks.artists.mockResolvedValue(new Map())
    mocks.playlists.mockResolvedValue(new Map())
  })
  afterEach(() => vi.unstubAllGlobals())

  it('sends one search for every kind, saves it with no item and ranks one list', async () => {
    respond(Response.json(searchBody))
    const result = await search('night signal')
    expect(searchRequests()).toHaveLength(1)
    const [url] = searchRequests()
    expect(url?.pathname).toBe('/v1/search')
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
      q: 'night signal',
      type: 'album,track,artist,playlist',
      limit: '10',
      market: 'AU',
    })
    expect(result).toEqual({
      provider: 'spotify',
      query: 'night signal',
      status: 'ok',
      retryAt: null,
      cached: false,
      snapshotId: expect.any(String),
      results: [
        {
          kind: 'album',
          id: id('Album', 0),
          title: 'Night Signal',
          url: `https://open.spotify.com/album/${id('Album', 0)}`,
          artworkUrl: 'https://i.scdn.co/image/album0-large',
          artists: ['Fixture Performer'],
          artistCredits: [performer],
          releaseDate: '2021-04',
          trackCount: 9,
        },
        {
          kind: 'track',
          id: id('Track', 0),
          title: 'Night Signal Live',
          url: `https://open.spotify.com/track/${id('Track', 0)}`,
          artworkUrl: null,
          artists: ['Fixture Performer'],
          artistCredits: [performer],
          albumId: id('Album', 9),
          albumName: 'Fixture Release',
        },
        {
          kind: 'artist',
          id: id('Artist', 0),
          title: 'The Night Signal',
          url: `https://open.spotify.com/artist/${id('Artist', 0)}`,
          artworkUrl: 'https://i.scdn.co/image/artist0-large',
        },
        {
          kind: 'playlist',
          id: id('Playlist', 0),
          title: 'Midnight Signalling',
          url: `https://open.spotify.com/playlist/${id('Playlist', 0)}`,
          artworkUrl: 'https://i.scdn.co/image/playlist0-large',
          trackCount: 12,
        },
      ],
    })
    expect(mocks.inserted).toHaveLength(1)
    const [saved] = mocks.inserted
    expect(saved).toMatchObject({
      mediaItemId: null,
      provider: 'spotify',
      source: 'direct-response',
      normalizedData: spotifyCatalogSearchMetadata(
        'fixture-user',
        'night signal',
        'AU',
      ),
    })
    const text = JSON.stringify(saved?.['payload'])
    expect(text).toContain('Midnight Signalling')
    expect(text).not.toContain('fixture-secret')
    expect(text).not.toContain(spotifyTokenFixture.access_token)
    expect(text).not.toContain('fixture-owner-account')
    expect(text).not.toContain('Fixture Listener')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects text shorter than two characters', () => {
    for (const q of ['n', ' n ', ''])
      expect(
        ProviderSearchRequestSchema.safeParse({ provider: 'spotify', q })
          .success,
      ).toBe(false)
    expect(
      ProviderSearchRequestSchema.safeParse({ provider: 'tidal', q: 'night' })
        .success,
    ).toBe(false)
  })

  it('answers a repeat from the saved response without a request, and reads it as the live answer', async () => {
    respond(Response.json(searchBody))
    const live = await search('night signal')
    mocks.request.mockReset()
    mocks.saved.mockResolvedValue([savedRow()])
    const repeat = await search('  Night   SIGNAL ')
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.inserted).toHaveLength(1)
    expect(repeat).toEqual({
      ...live,
      query: 'Night   SIGNAL',
      cached: true,
    })
  })

  it('reads the same search from text differing only in case and spacing', () => {
    const key = (text: string, market?: string, user = 'fixture-user') =>
      spotifyCatalogSearchMetadata(user, text, market).searchKey
    expect(key('  Night   SIGNAL ', 'AU')).toBe(key('night signal', 'AU'))
    expect(key('night signal', 'AU')).not.toBe(key('night signal', 'NZ'))
    expect(key('night signal', 'AU')).not.toBe(key('night signals', 'AU'))
    expect(
      spotifyCatalogSearchMetadata('fixture-user', 'night signal', 'AU')
        .ownerKey,
    ).not.toBe(
      spotifyCatalogSearchMetadata('fixture-other', 'night signal', 'AU')
        .ownerKey,
    )
  })

  it('does not use an expired or unsuccessful saved response', async () => {
    respond(Response.json(searchBody))
    await search('night signal')
    const saved = savedRow()
    const expired = {
      ...saved,
      createdAt: new Date(Date.now() - PROVIDER_SEARCH_CACHE_MS - 1000),
    }
    const failed = {
      ...saved,
      payload: {
        ...JSON.parse(JSON.stringify(saved.payload)),
        response: {
          status: 500,
          receivedAt: null,
          contentType: 'application/json',
          body: { state: 'captured', text: '{}' },
        },
      },
    }
    for (const row of [expired, failed]) {
      mocks.request.mockReset()
      mocks.saved.mockResolvedValueOnce([row])
      respond(Response.json(searchBody))
      expect((await search('night signal')).cached).toBe(false)
      expect(searchRequests()).toHaveLength(1)
    }
  })

  it('skips null and malformed entries without failing the search', () => {
    const candidates = normalizeSpotifySearch({
      albums: {
        items: [
          null,
          { id: 'short', name: 'Bad Album' },
          { ...album(1, 'No Credits'), artists: [], release_date: 'soon' },
          album(1, 'Duplicate'),
        ],
      },
      tracks: { items: [{ type: 'track', id: null }, 7, track(1, 'Kept')] },
      artists: 'unexpected',
      playlists: {
        items: [
          null,
          {
            ...playlist(1, 'Old Count'),
            items: undefined,
            tracks: { total: 3 },
          },
          { ...playlist(2, 'Odd Images'), images: 'none', items: 'many' },
        ],
      },
    })
    expect(candidates.map(({ result }) => result)).toEqual([
      expect.objectContaining({
        kind: 'album',
        title: 'No Credits',
        artists: [],
        releaseDate: null,
      }),
      expect.objectContaining({ kind: 'track', title: 'Kept' }),
      expect.objectContaining({
        kind: 'playlist',
        title: 'Old Count',
        trackCount: 3,
      }),
      expect.objectContaining({
        kind: 'playlist',
        title: 'Odd Images',
        artworkUrl: null,
        trackCount: null,
      }),
    ])
    expect(candidates.map(({ position }) => position)).toEqual([2, 2, 1, 2])
    expect(JSON.stringify(candidates)).not.toContain('Fixture Listener')
    expect(normalizeSpotifySearch(null)).toEqual([])
  })

  it('ranks by title match, then Spotify position, then kind', async () => {
    respond(
      Response.json({
        albums: {
          items: [album(0, 'Unrelated'), album(1, 'Signal of the Night')],
        },
        tracks: {
          items: [track(0, 'Night Signals'), track(1, 'Night Signal')],
        },
        artists: {
          items: [artist(0, 'Midnight Signaller'), artist(1, 'NIGHT-SIGNAL!')],
        },
        playlists: {
          items: [playlist(0, 'Nights, Signals'), playlist(1, 'Nîght sígnal')],
        },
      }),
    )
    const { results } = await search('night signal')
    expect(results.map(({ kind, title }) => `${kind}: ${title}`)).toEqual([
      // The same title, in Spotify's order for each kind.
      'track: Night Signal',
      'artist: NIGHT-SIGNAL!',
      'playlist: Nîght sígnal',
      // The title starts with the text.
      'track: Night Signals',
      // Each word starts a word of the title; position 0, then kind.
      'playlist: Nights, Signals',
      'album: Signal of the Night',
      // Each word inside the title.
      'artist: Midnight Signaller',
      'album: Unrelated',
    ])
  })

  it('leaves out library items of every kind, and known outside items only for all', async () => {
    const body = {
      albums: {
        items: [
          album(0, 'Night A'),
          album(1, 'Night B'),
          album(2, 'Night C'),
          album(3, 'Night D'),
        ],
      },
      tracks: {
        items: [
          track(0, 'Night E'),
          { ...track(1, 'Night F'), linked_from: { id: id('Linked') } },
          track(2, 'Night G'),
          track(3, 'Night H'),
        ],
      },
      artists: {
        items: [
          artist(0, 'Night I'),
          artist(1, 'Night J'),
          artist(2, 'Night K'),
        ],
      },
      playlists: {
        items: [
          playlist(0, 'Night L'),
          playlist(1, 'Night M'),
          playlist(2, 'Night N'),
        ],
      },
    }
    mocks.albums.mockResolvedValue(
      new Map([
        [
          id('Album', 0),
          { id: 'album-member', hidden: false, inLibrary: true },
        ],
        [
          id('Album', 1),
          { id: 'album-outside', hidden: false, inLibrary: false },
        ],
        [id('Album', 2), { id: null, hidden: false, inLibrary: true }],
      ]),
    )
    mocks.tracks.mockResolvedValue(
      new Map([
        [id('Track', 0), { id: 'track-hidden', hidden: true, inLibrary: true }],
        [id('Linked'), { id: 'track-member', hidden: false, inLibrary: true }],
        [
          id('Track', 2),
          { id: 'track-outside', hidden: false, inLibrary: false },
        ],
      ]),
    )
    mocks.artists.mockResolvedValue(
      new Map([
        [id('Artist', 0), { inLibrary: true, known: true }],
        [id('Artist', 1), { inLibrary: false, known: true }],
      ]),
    )
    mocks.playlists.mockResolvedValue(
      new Map([
        [id('Playlist', 0), { inLibrary: true, known: true }],
        [id('Playlist', 1), { inLibrary: false, known: true }],
      ]),
    )
    respond(Response.json(body))
    const library = await search('night')
    expect(library.results.map(({ title }) => title)).toEqual([
      'Night E',
      'Night B',
      'Night J',
      'Night M',
      'Night C',
      'Night G',
      'Night K',
      'Night N',
      'Night D',
      'Night H',
    ])
    expect(mocks.albums).toHaveBeenCalledExactlyOnceWith([
      id('Album', 0),
      id('Album', 1),
      id('Album', 2),
      id('Album', 3),
    ])
    expect(mocks.tracks).toHaveBeenCalledExactlyOnceWith([
      id('Track', 0),
      id('Track', 1),
      id('Linked'),
      id('Track', 2),
      id('Track', 3),
    ])
    mocks.saved.mockResolvedValue([savedRow()])
    const all = await search('night', 'all')
    expect(all.cached).toBe(true)
    expect(all.results.map(({ title }) => title)).toEqual([
      'Night K',
      'Night N',
      'Night D',
      'Night H',
    ])
  })

  it('asks no provider for kinds that are absent', async () => {
    respond(Response.json({ artists: { items: [artist(0, 'Night')] } }))
    await search('night')
    expect(mocks.artists).toHaveBeenCalledExactlyOnceWith([id('Artist', 0)])
    for (const lookup of [mocks.albums, mocks.tracks, mocks.playlists])
      expect(lookup).toHaveBeenCalledExactlyOnceWith([])
  })

  it('says Spotify is not connected without credentials or an account', async () => {
    mocks.secrets.mockReturnValue({ clientId: 'fixture-client' })
    expect(await search('night')).toEqual({
      provider: 'spotify',
      query: 'night',
      status: 'not-connected',
      retryAt: null,
      cached: false,
      results: [],
    })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.saved).not.toHaveBeenCalled()
  })

  it('says a market is needed for app credentials without one', async () => {
    mocks.secrets.mockReturnValue({
      clientId: 'fixture-client',
      clientSecret: 'fixture-secret',
    })
    expect(await search('night')).toMatchObject({
      status: 'market-required',
      results: [],
    })
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('searches with a connected account when no market is set', async () => {
    mocks.secrets.mockReturnValue({ clientId: 'fixture-client' })
    mocks.account.mockResolvedValue({ connected: true })
    mocks.request.mockResolvedValueOnce(Response.json(searchBody))
    expect((await search('night signal')).status).toBe('ok')
    expect(searchRequests()).toHaveLength(1)
    expect(searchRequests()[0]?.searchParams.has('market')).toBe(false)
  })

  it('reports a cooldown with its end and sends nothing', async () => {
    const retryAt = Date.parse('2030-01-02T03:04:05.000Z')
    mocks.requestFactory.mockImplementation(() => async () => {
      throw new ProviderRequestError(
        'Provider cooldown is active.',
        'cooldown',
        retryAt,
        true,
      )
    })
    expect(await search('night')).toEqual({
      provider: 'spotify',
      query: 'night',
      status: 'cooldown',
      retryAt: '2030-01-02T03:04:05.000Z',
      cached: false,
      results: [],
    })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.inserted).toEqual([])
  })

  it('reports a rate limit as a cooldown and keeps the refused response', async () => {
    mocks.safety.mockResolvedValue({
      cooldownUntil: '2030-01-02T03:04:05.000Z',
    })
    respond(Response.json({ error: { status: 429 } }, { status: 429 }))
    expect(await search('night')).toMatchObject({
      status: 'cooldown',
      retryAt: '2030-01-02T03:04:05.000Z',
    })
    expect(mocks.inserted).toHaveLength(1)
    expect(mocks.inserted[0]?.['payload']).toMatchObject({
      response: { status: 429 },
    })
  })

  it('surfaces a provider failure as an error after keeping its response', async () => {
    respond(Response.json({ error: { status: 503 } }, { status: 503 }))
    const error = await search('night').catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ServerError)
    expect(error instanceof ServerError && error.response).toMatchObject({
      statusCode: 422,
      message: 'Provider request failed (HTTP 503)',
    })
    expect(mocks.inserted).toHaveLength(1)
    expect(mocks.failure).toHaveBeenCalledOnce()
  })
})
