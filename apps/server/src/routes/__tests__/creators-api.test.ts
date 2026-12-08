import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  enqueue: vi.fn(),
  artist: vi.fn(),
  history: vi.fn(),
  person: vi.fn(),
  albums: vi.fn(),
  mixes: vi.fn(),
  playlists: vi.fn(),
  artists: vi.fn(),
  metadata: vi.fn(),
  browse: vi.fn(),
  count: vi.fn(),
  histogram: vi.fn(),
  facets: vi.fn(),
  diagnostics: vi.fn(),
  metadataBrowse: vi.fn(),
  selection: vi.fn(),
  createSnapshot: vi.fn(),
  listSnapshotPage: vi.fn(),
  tracks: vi.fn(),
  people: vi.fn(),
  films: vi.fn(),
}))
vi.mock('@/env', () => ({ env: { NODE_ENV: 'test' } }))
vi.mock('@/lib/db', () => ({ db: {} }))
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/services/artist-enrichment', () => ({
  enqueueArtistEnrichment: mocks.enqueue,
  prepareArtistEnrichment: vi.fn(),
  runArtistEnrichment: vi.fn(),
}))
vi.mock('@/services/artist-selection', () => ({
  queueArtistSelection: mocks.selection,
}))
vi.mock('@/services/artist-bulk-selection', () => ({
  createArtistSelectionSnapshot: mocks.createSnapshot,
  listArtistSelectionSnapshotPage: mocks.listSnapshotPage,
}))
vi.mock('@/services/artist-browse', () => ({
  listArtistBrowsePage: mocks.browse,
  artistBrowseCounts: mocks.count,
  countArtistBrowse: mocks.count,
  artistListeningHistogram: mocks.histogram,
  listArtistBrowseFacets: mocks.facets,
  listArtistMetadataBrowsePage: mocks.metadataBrowse,
}))
vi.mock('@/services/artist-match-diagnostics', () => ({
  listArtistMatchDiagnostics: mocks.diagnostics,
}))
vi.mock('@/services/creators', () => ({
  getArtist: mocks.artist,
  getArtistHistory: mocks.history,
  getPerson: mocks.person,
  listArtistAlbums: mocks.albums,
  listArtistMixes: mocks.mixes,
  listArtistPlaylists: mocks.playlists,
  listArtists: mocks.artists,
  listArtistMetadata: mocks.metadata,
  listArtistTracks: mocks.tracks,
  listPeople: mocks.people,
  listPersonFilms: mocks.films,
}))
import { artists, people } from '../creators'
import { ServerError } from '@/lib/error'

const app = new Hono().route('/artists', artists).route('/people', people)
app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : c.json({ message: 'Failed' }, 500),
)

function enqueue(body: unknown) {
  return app.request('/artists/fixture/enrichment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function createSelection(body: unknown) {
  return app.request('/artists/metadata/selections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('creator API', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.session.mockResolvedValue({
      user: { id: 'user-1', email: 'owner@example.test', role: 'admin' },
      session: { id: 'session-1', userId: 'user-1' },
    })
  })

  it('queues an owner request to verify the current provider snapshot', async () => {
    expect(
      (
        await enqueue({
          provider: 'spotify',
          verifySnapshotId: 'snapshot-fixture',
        })
      ).status,
    ).toBe(200)
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        artistId: 'fixture',
        provider: 'spotify',
        verifySnapshotId: 'snapshot-fixture',
      },
      'user-1',
    )
  })

  it('rejects unauthenticated and invalid verification requests before queueing', async () => {
    for (const body of [
      {
        provider: 'spotify',
        verifySnapshotId: 'snapshot',
        providerArtistId: 'artist',
      },
      {
        provider: 'spotify',
        verifySnapshotId: 'snapshot',
        match: { origin: 'identifier' },
      },
      { provider: 'discogs', verifySnapshotId: 'snapshot' },
      { provider: 'spotify', verifySnapshotId: '  ' },
    ])
      expect((await enqueue(body)).status).toBe(422)
    mocks.session.mockResolvedValue(null)
    expect(
      (await enqueue({ provider: 'lastfm', verifySnapshotId: 'snapshot' }))
        .status,
    ).toBe(401)
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('authenticates both directories, related pages, and enrichment', async () => {
    mocks.session.mockResolvedValue(null)
    for (const path of [
      '/artists',
      '/artists/metadata',
      '/artists/fields',
      '/artists/facets',
      '/artists/browse-page',
      '/artists/browse-count',
      '/artists/match-diagnostics',
      '/artists/metadata/browse-page',
      '/artists/metadata/browse-count',
      '/artists/metadata/selections/fixture-selection',
      '/artists/fixture',
      '/artists/fixture/albums',
      '/artists/fixture/tracks',
      '/artists/fixture/mixes',
      '/artists/fixture/playlists',
      '/artists/fixture/history',
      '/people',
      '/people/fixture',
      '/people/fixture/films',
    ])
      expect((await app.request(path)).status).toBe(401)
    expect((await enqueue({ provider: 'spotify' })).status).toBe(401)
    expect((await createSelection({ query: {} })).status).toBe(401)
    expect(
      (
        await app.request('/artists/enrichment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            artistIds: ['fixture'],
            providers: ['spotify'],
          }),
        })
      ).status,
    ).toBe(401)
    for (const mock of Object.values(mocks).filter(
      (mock) => mock !== mocks.session,
    ))
      expect(mock).not.toHaveBeenCalled()
  })

  it('routes artist match diagnostics before the artist ID route', async () => {
    const diagnostics = {
      items: [],
      providers: [{ key: 'spotify', label: 'Spotify' }],
      totalCount: 0,
      pageCount: 0,
    }
    mocks.diagnostics.mockResolvedValue(diagnostics)
    const response = await app.request(
      '/artists/match-diagnostics?page=3&size=10&q=fixture&sortBy=spotify&direction=desc',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: diagnostics })
    expect(mocks.diagnostics).toHaveBeenCalledExactlyOnceWith({
      page: 3,
      size: 10,
      q: 'fixture',
      sortBy: 'spotify',
      direction: 'desc',
    })
    expect(mocks.artist).not.toHaveBeenCalled()
  })

  it('validates metadata filters and routes the directory before artist IDs', async () => {
    for (const query of [
      'sortBy=lastScrapedAt',
      'provider=invalid/provider',
      'playlistIds=invalid',
      `freshness=${encodeURIComponent(JSON.stringify([{ provider: 'invalid/provider', mode: 'never' }]))}`,
    ])
      expect((await app.request(`/artists/metadata?${query}`)).status).toBe(422)
    mocks.metadata.mockResolvedValue({ items: [] })
    const params = new URLSearchParams({
      playlistIds: JSON.stringify(['playlist-a', 'playlist-b']),
      freshness: JSON.stringify([{ provider: 'spotify', mode: 'never' }]),
      provider: 'spotify',
      sortBy: 'lastScrapedAt',
      size: '2',
    })
    expect((await app.request(`/artists/metadata?${params}`)).status).toBe(200)
    expect(mocks.artist).not.toHaveBeenCalled()
    expect(mocks.metadata).toHaveBeenCalledExactlyOnceWith({
      filters: [],
      ranges: [],
      playlistIds: ['playlist-a', 'playlist-b'],
      freshness: [{ provider: 'spotify', mode: 'never' }],
      provider: 'spotify',
      sortBy: 'lastScrapedAt',
      size: 2,
      page: 1,
      direction: 'asc',
    })
  })

  it('validates shared artist search and routes split pages before artist IDs', async () => {
    mocks.browse.mockResolvedValue({
      items: [],
      page: 1,
      size: 50,
      hasMore: false,
    })
    mocks.metadataBrowse.mockResolvedValue({
      items: [],
      page: 1,
      size: 50,
      hasMore: false,
    })
    mocks.count.mockResolvedValue({ totalCount: 0 })
    mocks.facets.mockResolvedValue([])
    for (const path of [
      '/fields',
      '/facets',
      '/browse-page',
      '/browse-count',
      '/metadata/browse-page',
      '/metadata/browse-count',
    ])
      expect((await app.request('/artists' + path)).status).toBe(200)
    expect(mocks.artist).not.toHaveBeenCalled()
    for (const path of [
      '/browse-page',
      '/browse-count',
      '/metadata/browse-page',
      '/metadata/browse-count',
    ]) {
      for (const input of [
        { filters: [{ field: 'watched', value: 'yes' }] },
        { ranges: [{ field: 'rating', min: 1 }] },
        { limitResults: 0 },
        { sortBy: 'watched' },
      ]) {
        const params = new URLSearchParams(
          Object.entries(input).map(([key, value]) => [
            key,
            typeof value === 'object' ? JSON.stringify(value) : String(value),
          ]),
        )
        expect(
          (await app.request('/artists' + path + '?' + params)).status,
        ).toBe(422)
      }
    }
    const filters = [
      { field: 'playlist', value: 'Fixture favorites', mode: 'required' },
    ]
    const ranges = [{ field: 'albumCount', min: 2, includeMissing: false }]
    const params = new URLSearchParams({
      filters: JSON.stringify(filters),
      ranges: JSON.stringify(ranges),
      limitResults: '10',
    })
    expect((await app.request('/artists/browse-page?' + params)).status).toBe(
      200,
    )
    expect(mocks.browse).toHaveBeenLastCalledWith(
      expect.objectContaining({ filters, ranges, limitResults: 10 }),
    )
  })

  it('validates listening rules and the histogram period before artist IDs', async () => {
    mocks.browse.mockResolvedValue({
      items: [],
      page: 1,
      size: 50,
      hasMore: false,
    })
    const histogram = { edges: [0, 1], counts: [3, 2] }
    mocks.histogram.mockResolvedValue(histogram)
    const listening = {
      match: 'any',
      rules: [
        { period: { kind: 'rolling', amount: 2, unit: 'years' }, max: 9 },
      ],
    }
    const period = { kind: 'dates', from: '2025-01-01' }
    const response = await app.request(
      '/artists/listening-histogram?' +
        new URLSearchParams({
          period: JSON.stringify(period),
          listening: JSON.stringify(listening),
          q: 'fixture',
        }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: histogram })
    expect(mocks.histogram).toHaveBeenLastCalledWith(
      expect.objectContaining({ period, listening, q: 'fixture' }),
    )
    expect(mocks.artist).not.toHaveBeenCalled()
    const invalid: Record<string, string>[] = [
      {},
      { period: JSON.stringify({ kind: 'rolling', amount: 0, unit: 'days' }) },
      {
        period: JSON.stringify({ kind: 'all' }),
        listening: JSON.stringify({ match: 'all', rules: [{ period }] }),
      },
    ]
    for (const input of invalid)
      expect(
        (
          await app.request(
            '/artists/listening-histogram?' + new URLSearchParams(input),
          )
        ).status,
      ).toBe(422)
    expect(
      (
        await app.request(
          '/artists/browse-page?' +
            new URLSearchParams({
              listening: JSON.stringify(listening),
              listeningSort: JSON.stringify(period),
              sortBy: 'listeningScrobbles',
            }),
        )
      ).status,
    ).toBe(200)
    expect(mocks.browse).toHaveBeenLastCalledWith(
      expect.objectContaining({
        listening,
        listeningSort: period,
        sortBy: 'listeningScrobbles',
      }),
    )
  })

  it('requires bounded explicit artist and provider selections', async () => {
    const request = (body: unknown) =>
      app.request('/artists/enrichment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    for (const body of [
      { artistIds: [], providers: ['spotify'] },
      { artistIds: ['fixture'], providers: ['invalid/provider'] },
      {
        artistIds: Array.from({ length: 101 }, (_, i) => `artist-${i}`),
        providers: ['spotify'],
      },
      { artistIds: ['fixture'], providers: ['spotify'], all: true },
      { artistIds: ['fixture'], providers: ['spotify'], batchId: 'invalid' },
    ])
      expect((await request(body)).status).toBe(422)
    expect(mocks.selection).not.toHaveBeenCalled()
    mocks.selection.mockResolvedValue({ jobs: [], skipped: [] })
    expect(
      (await request({ artistIds: ['fixture'], providers: ['spotify'] }))
        .status,
    ).toBe(200)
    expect(mocks.selection).toHaveBeenCalledExactlyOnceWith(
      {
        artistIds: ['fixture'],
        providers: ['spotify'],
        confirmBroadRun: false,
      },
      'user-1',
    )
    const batchId = '0c46c034-3934-4013-8abc-2070f506076f'
    expect(
      (
        await request({
          artistIds: ['fixture'],
          providers: ['spotify'],
          batchId,
        })
      ).status,
    ).toBe(200)
    expect(mocks.selection).toHaveBeenLastCalledWith(
      {
        artistIds: ['fixture'],
        providers: ['spotify'],
        confirmBroadRun: false,
        batchId,
      },
      'user-1',
    )
  })

  it('validates artist selection snapshot requests and binds them to the owner', async () => {
    for (const body of [
      {},
      { query: { sortBy: 'lastScrapedAt' } },
      { query: { ranges: [{ field: 'rating', min: 1 }] } },
      { query: {}, providers: ['spotify'] },
    ])
      expect((await createSelection(body)).status).toBe(422)
    expect(mocks.createSnapshot).not.toHaveBeenCalled()
    const snapshot = {
      id: 'fixture-selection',
      totalCount: 200,
      expiresAt: '2027-01-01T00:00:00.000Z',
    }
    mocks.createSnapshot.mockResolvedValue(snapshot)
    const created = await createSelection({
      query: { playlistIds: ['fixture'] },
    })
    expect(created.status).toBe(200)
    expect(await created.json()).toMatchObject({ data: snapshot })
    expect(mocks.createSnapshot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ playlistIds: ['fixture'] }),
      'user-1',
    )

    const path = '/artists/metadata/selections/fixture-selection'
    expect((await app.request(`${path}?size=101`)).status).toBe(422)
    expect((await app.request(`${path}?ids=invalid`)).status).toBe(422)
    const ids = ['artist-2', 'artist-3']
    const query = new URLSearchParams({ ids: JSON.stringify(ids) })
    expect((await app.request(`${path}?after=artist-1&${query}`)).status).toBe(
      422,
    )
    expect(mocks.listSnapshotPage).not.toHaveBeenCalled()
    const page = {
      ids: ['artist-2'],
      nextCursor: 'artist-2',
      totalCount: snapshot.totalCount,
      expiresAt: snapshot.expiresAt,
    }
    mocks.listSnapshotPage.mockResolvedValue(page)
    const read = await app.request(`${path}?after=artist-1&size=1`)
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ data: page })
    expect(mocks.listSnapshotPage).toHaveBeenCalledExactlyOnceWith(
      'fixture-selection',
      { after: 'artist-1', size: 1 },
      'user-1',
    )
    const intersection = { ...page, nextCursor: null }
    mocks.listSnapshotPage.mockResolvedValue(intersection)
    const selected = await app.request(`${path}?${query}`)
    expect(selected.status).toBe(200)
    expect(await selected.json()).toMatchObject({ data: intersection })
    expect(mocks.listSnapshotPage).toHaveBeenLastCalledWith(
      'fixture-selection',
      { ids, size: 100 },
      'user-1',
    )
    expect(mocks.selection).not.toHaveBeenCalled()
  })

  it('validates the film role and uses scoped directory query defaults', async () => {
    expect(
      (await app.request('/people/fixture/films?role=writer')).status,
    ).toBe(422)
    expect(mocks.films).not.toHaveBeenCalled()
    mocks.films.mockResolvedValue({ items: [] })
    expect(
      (await app.request('/people/fixture/films?role=director&size=3')).status,
    ).toBe(200)
    expect(mocks.films).toHaveBeenCalledWith('fixture', {
      role: 'director',
      page: 1,
      size: 3,
      sortBy: 'title',
      direction: 'asc',
    })
  })

  it('pages an artist’s mixes newest first and validates the Mixes sorts', async () => {
    for (const query of ['sortBy=viewCount', 'sortBy=relevance', 'size=101'])
      expect(
        (await app.request(`/artists/fixture/mixes?${query}`)).status,
      ).toBe(422)
    expect(mocks.mixes).not.toHaveBeenCalled()
    const page = { items: [], totalCount: 0, page: 2, size: 5, pageCount: 0 }
    mocks.mixes.mockResolvedValue(page)
    const response = await app.request(
      '/artists/fixture/mixes?page=2&size=5&q=warehouse',
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: page })
    expect(mocks.mixes).toHaveBeenCalledWith('fixture', {
      q: 'warehouse',
      page: 2,
      size: 5,
      sortBy: 'publishedAt',
      direction: 'desc',
    })
    mocks.mixes.mockRejectedValue(
      new ServerError({ statusCode: 404, message: 'Artist not found' }),
    )
    expect((await app.request('/artists/missing/mixes')).status).toBe(404)
  })

  it('queues only a single provider for the selected artist and owner', async () => {
    for (const body of [
      { provider: 'invalid/provider' },
      { provider: 'spotify', force: true },
      {
        provider: 'spotify',
        providerArtistId: 'fixture-provider-id',
        match: { origin: 'identifier', jobId: 'fixture-job' },
      },
    ])
      expect((await enqueue(body)).status).toBe(422)
    expect(mocks.enqueue).not.toHaveBeenCalled()
    mocks.enqueue.mockResolvedValue({ id: 'fixture-job' })
    expect(
      (
        await enqueue({
          provider: 'spotify',
          providerArtistId: ' fixture-provider-id ',
          match: { origin: 'job-candidates', jobId: 'failed-job' },
        })
      ).status,
    ).toBe(200)
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        artistId: 'fixture',
        provider: 'spotify',
        providerArtistId: 'fixture-provider-id',
        match: { origin: 'job-candidates', jobId: 'failed-job' },
      },
      'user-1',
    )
  })
})
