import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq, sql } from 'drizzle-orm'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tmdbPlugin } from '@/plugins/builtin/tmdb'
import {
  spotifyAlbumFixture,
  spotifyAlbumId,
  spotifyTrackId,
  spotifyTokenFixture,
} from '@/plugins/builtin/__tests__/fixtures/spotify'
import { createCatalogEntryFromPlugin } from '@/lib/provider-catalog'
import type { BeginProviderResponseCapture } from '@/lib/provider-response-history'

const database = `manual_add_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const plugins = [spotifyPlugin, tmdbPlugin]
const shorterPageTrackId = 'AAAAAAAAAAAAAAAAAAAAAA'
const relinkedTrackId = 'EEEEEEEEEEEEEEEEEEEEEE'
/** A longer release with the title and artist of the fixture album. */
const extendedAlbumId = 'CCCCCCCCCCCCCCCCCCCCCC'
const extendedTrackId = 'DDDDDDDDDDDDDDDDDDDDDD'
const extendedAlbum = {
  ...spotifyAlbumFixture(),
  id: extendedAlbumId,
  external_ids: { upc: '012345678918' },
  total_tracks: 2,
  tracks: {
    offset: 0,
    total: 2,
    next: null,
    items: [
      ...spotifyAlbumFixture().tracks.items,
      {
        id: extendedTrackId,
        name: 'Second',
        disc_number: 1,
        track_number: 2,
        duration_ms: 181000,
        artists: [{ name: 'Example Artist' }],
      },
    ],
  },
}
const extendedTrack = {
  id: extendedTrackId,
  name: 'Second',
  artists: [{ id: 'BBBBBBBBBBBBBBBBBBBBBB', name: 'Example Artist' }],
  duration_ms: 181000,
  type: 'track',
  album: extendedAlbum,
}
const catalogTrack = {
  id: spotifyTrackId,
  name: 'Opening',
  artists: [{ id: 'BBBBBBBBBBBBBBBBBBBBBB', name: 'Example Artist' }],
  duration_ms: 120500,
  type: 'track',
  album: spotifyAlbumFixture(),
}
const request = vi.fn(async (input: string | URL) => {
  const url = new URL(input)
  if (url.hostname === 'accounts.spotify.com')
    return Response.json(spotifyTokenFixture)
  if (url.pathname === `/v1/albums/${spotifyAlbumId}`)
    return Response.json(spotifyAlbumFixture())
  if (url.pathname === `/v1/albums/${extendedAlbumId}`)
    return Response.json(extendedAlbum)
  if (url.pathname === `/v1/tracks/${extendedTrackId}`)
    return Response.json(extendedTrack)
  if (url.pathname === '/v1/search' && url.searchParams.get('type') === 'album')
    return Response.json({
      albums: { items: [spotifyAlbumFixture()], total: 1, offset: 0 },
    })
  if (
    url.pathname === '/v1/search' &&
    url.searchParams.get('type') === 'track'
  ) {
    expect(url.searchParams.get('market')).toBe('AU')
    expect(url.searchParams.get('limit')).toBe('10')
    const offset = Number(url.searchParams.get('offset'))
    return Response.json({
      tracks: {
        offset,
        total: 11,
        items:
          offset === 0
            ? [{ ...catalogTrack, id: shorterPageTrackId, is_local: true }]
            : url.searchParams.get('q') === 'Relinked'
              ? [
                  {
                    ...catalogTrack,
                    id: relinkedTrackId,
                    linked_from: { id: spotifyTrackId },
                  },
                ]
              : [catalogTrack, catalogTrack],
      },
    })
  }
  if (url.pathname === `/v1/tracks/${spotifyTrackId}`)
    return Response.json(catalogTrack)
  if (url.pathname === `/v1/tracks/${shorterPageTrackId}`)
    return Response.json(catalogTrack)
  const filmId = /^\/3\/movie\/(\d+)$/.exec(url.pathname)?.[1]
  if (filmId)
    return Response.json({
      id: Number(filmId),
      title: 'Example Film',
      imdb_id: 'tt1234567',
      release_date: '2021-01-02',
      credits: { cast: [], crew: [] },
      keywords: { keywords: [] },
    })
  throw new Error('Unexpected mocked request')
})
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
  get providerLookupDb() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => plugins,
  getScrapePlugin: async (id: string) =>
    plugins.find((plugin) => plugin.manifest.id === id) ?? null,
  listProviderCatalog: async () =>
    plugins.map((plugin) => createCatalogEntryFromPlugin(plugin, null)),
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'test-client',
    clientSecret: 'test-secret',
    apiKey: 'test-key',
    market: 'AU',
  }),
}))
vi.mock('@/services/provider-requests', () => ({
  createProviderRequest:
    (
      _plugin: unknown,
      _assertActive: unknown,
      options?: { beginResponseCapture?: BeginProviderResponseCapture },
    ) =>
    async (input: string | URL) => {
      const response = await request(input)
      const capture = options?.beginResponseCapture?.(input)
      if (capture)
        await capture({
          status: response.status,
          receivedAt: new Date().toISOString(),
          contentType: response.headers.get('content-type'),
          body: {
            state: 'captured',
            text: await response.clone().text(),
            redacted: false,
          },
        })
      return response
    },
  recordProviderFailure: async () => {},
  recordProviderSuccess: async () => {},
}))
import {
  addManualMedia,
  readCatalogMembership,
  searchManualMedia,
} from '@/services/manual-add'
import { observePlaybackCatalog } from '@/services/playback-catalog'
import { mergeAlbums } from '@/services/album-merges'
import {
  listSpotifyReleaseReviews,
  readSpotifyReleaseReview,
  chooseSpotifyRelease,
} from '@/services/spotify-release-review'
import {
  addCatalogItem,
  resolveSpotifyAlbumReference,
} from '@/services/spotify-album-reference'
import {
  undoLibraryChange,
  redoLibraryChange,
} from '@/services/library-changes'
import { removeOrphanTracks } from '@/services/album-library-tracks'
import { refreshTrackAddedDates } from '@/services/spotify-playlists'
import { trackSourcesExpression } from '@/services/track-values'

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Live requests forbidden')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: 'fixture-owner',
    name: 'Fixture Owner',
    email: 'owner@example.test',
  })
})
beforeEach(async () => {
  // A cancelled admission still retains the mocked response after its album is deleted.
  await databaseClient.delete(schema.providerSnapshot)
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.mediaItem)
  request.mockClear()
})
afterAll(async () => {
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function releaseConflict() {
  for (const id of ['original', 'alternative']) {
    await databaseClient
      .insert(schema.mediaItem)
      .values({ id, slug: id, title: id, mediaType: 'album', inLibrary: false })
    await databaseClient.insert(schema.album).values({
      mediaItemId: id,
      spotifyUrl: 'spotify:album:' + spotifyAlbumId,
    })
  }
  await databaseClient.insert(schema.providerReference).values([
    {
      id: 'spotify-original',
      mediaItemId: 'original',
      provider: 'spotify',
      referenceType: 'spotify',
      externalId: spotifyAlbumId,
    },
    {
      id: 'spotify-alternative',
      mediaItemId: 'alternative',
      provider: 'spotify',
      referenceType: 'album',
      externalId: spotifyAlbumId,
      metadata: {
        musicBrainzLocal: {
          decidedBy: 'only',
          columns: ['album.spotify_url'],
          source: {
            entityType: 'release',
            mbid: '00000000-0000-4000-8000-000000000001',
          },
        },
      },
    },
  ])
  for (const id of ['first-track', 'second-track', 'outside-track']) {
    await databaseClient.insert(schema.mediaItem).values({
      id,
      slug: id,
      title: id,
      mediaType: 'track',
      inLibrary: id !== 'outside-track',
    })
    await databaseClient.insert(schema.libraryTrack).values({
      mediaItemId: id,
      spotifyAlbumId:
        id === 'first-track'
          ? spotifyAlbumId
          : 'https://open.spotify.com/album/' + spotifyAlbumId,
    })
  }
  const membership = () =>
    readCatalogMembership({
      items: [{ mediaType: 'album', externalId: spotifyAlbumId }],
    })
  const review = () => readSpotifyReleaseReview(spotifyAlbumId, 'first-track')
  const choose = (revision: string, targetId = 'original') =>
    chooseSpotifyRelease(
      spotifyAlbumId,
      { trackId: 'first-track', revision, targetId },
      null,
    )
  return { membership, review, choose }
}

it('blocks Undo after the source of a competing claim changes', async () => {
  const { review, choose } = await releaseConflict()
  const change = await choose((await review()).revision)
  await databaseClient
    .update(schema.providerReference)
    .set({ metadata: { musicBrainzLocal: { decidedBy: 'edition' } } })
    .where(eq(schema.providerReference.id, 'spotify-alternative'))
  await expect(undoLibraryChange(change.id)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
})

it('labels stronger evidence only for a single supported Spotify claim against copied alternatives', async () => {
  const { review } = await releaseConflict()
  const highlighted = async () =>
    (await review()).candidates
      .filter((c) => c.strongerEvidence)
      .map((c) => c.id)
  expect(await highlighted()).toEqual([])
  const observe = (id: string) =>
    databaseClient.insert(schema.catalogObservation).values({
      id: 'observed-' + id,
      mediaItemId: id,
      targetKind: 'album',
      targetId: id,
      provider: 'spotify',
      operation: 'catalog-search',
    })
  await observe('original')
  expect(await highlighted()).toEqual(['original'])
  await observe('alternative')
  await databaseClient
    .update(schema.providerReference)
    .set({ metadata: {} })
    .where(eq(schema.providerReference.id, 'spotify-alternative'))
  expect(await highlighted()).toEqual([])
})

it('withholds a lead for shared independent barcodes without returning their values', async () => {
  const { review, choose } = await releaseConflict()
  await databaseClient.insert(schema.catalogObservation).values({
    id: 'observed-original',
    mediaItemId: 'original',
    targetKind: 'album',
    targetId: 'original',
    provider: 'spotify',
    operation: 'catalog-search',
  })
  const code = '123456789012'
  await databaseClient.insert(schema.providerReference).values([
    {
      id: 'native',
      mediaItemId: 'original',
      provider: 'spotify',
      referenceType: 'upc',
      externalId: code,
    },
    {
      id: 'copied',
      mediaItemId: 'alternative',
      provider: 'musicbrainz',
      referenceType: 'barcode',
      externalId: code,
      metadata: { musicBrainzLocal: { decidedBy: 'only' } },
    },
    {
      id: 'rejected',
      mediaItemId: 'alternative',
      provider: 'spotify',
      referenceType: 'ean',
      externalId: '0' + code,
      metadata: { rejected: true },
    },
  ])
  const before = await review()
  expect(before.candidates[0]?.strongerEvidence).toBe(true)
  expect(before.candidates.some((c) => c.sharedBarcode)).toBe(false)
  await databaseClient.insert(schema.providerReference).values({
    id: 'independent',
    mediaItemId: 'alternative',
    provider: 'sonovault',
    referenceType: 'digital-upc',
    externalId: '00' + code,
    metadata: { verified: true },
  })
  const after = await review()
  expect(after.candidates.every((c) => c.sharedBarcode)).toBe(true)
  expect(after.candidates.some((c) => c.strongerEvidence)).toBe(false)
  expect(JSON.stringify(after)).not.toContain(code)
  expect(after.blocked).toBeNull()
  await expect(choose(before.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await expect(choose(after.revision)).resolves.toMatchObject({
    action: 'spotify-release',
  })
})

it('opens the chosen album after a Spotify parent conflict without adding it', async () => {
  await releaseConflict()
  const input = { trackId: 'first-track', spotifyAlbumId }
  for (const action of [{}, { read: true }, { add: true }]) {
    await expect(
      resolveSpotifyAlbumReference({ ...input, ...action }, 'fixture-owner'),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        data: { action: 'review-spotify-release', spotifyAlbumId },
      },
    })
  }
  const review = await readSpotifyReleaseReview(spotifyAlbumId)
  await chooseSpotifyRelease(
    spotifyAlbumId,
    { targetId: 'alternative', revision: review.revision },
    null,
  )
  expect(await resolveSpotifyAlbumReference(input, 'fixture-owner')).toEqual({
    mediaItemId: 'alternative',
  })
  expect(
    await databaseClient.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(2)
  expect(request).not.toHaveBeenCalled()
})

it('honours the kept album for one release after an owner merge but not after Undo', async () => {
  await releaseConflict()
  const merge = await mergeAlbums(
    {
      albumIds: ['original', 'alternative'],
      targetId: 'original',
      names: [],
      follow: true,
      reviewed: true,
    },
    'fixture-owner',
  )
  expect(
    (await readSpotifyReleaseReview(spotifyAlbumId)).candidates.find(
      (c) => c.id === 'alternative',
    )?.editionOfId,
  ).toBe('original')
  await expect(
    addCatalogItem('alternative', 'fixture-owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await undoLibraryChange(merge.id)
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(request).not.toHaveBeenCalled()
  await redoLibraryChange(merge.id)
  // A source can also be the previous owner of a moved name. It must be
  // one of the editions explicitly moved by this merge.
  await databaseClient.execute(
    sql`update library_change set sources=sources || '[{"id":"unreviewed","title":"Another edition","by":""}]'::jsonb where id=${merge.id}`,
  )
  await databaseClient.insert(schema.mediaItem).values({
    id: 'unreviewed',
    slug: 'unreviewed',
    title: 'Another edition',
    mediaType: 'album',
    inLibrary: false,
  })
  await databaseClient.insert(schema.album).values({
    mediaItemId: 'unreviewed',
    spotifyUrl: spotifyAlbumId,
    editionOfId: 'original',
  })
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await databaseClient
    .delete(schema.mediaItem)
    .where(eq(schema.mediaItem.id, 'unreviewed'))
  await databaseClient
    .update(schema.providerReference)
    .set({ metadata: { rejected: true } })
    .where(eq(schema.providerReference.id, 'spotify-alternative'))
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(request).not.toHaveBeenCalled()
  await databaseClient
    .update(schema.providerReference)
    .set({ metadata: {} })
    .where(eq(schema.providerReference.id, 'spotify-alternative'))
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).resolves.toMatchObject({ mediaItemId: 'original', created: true })
  expect(await databaseClient.$count(schema.spotifyReleaseDecision)).toBe(0)
  expect(
    await databaseClient.$count(
      schema.mediaItem,
      eq(schema.mediaItem.id, 'alternative'),
    ),
  ).toBe(1)
})

it('adds only the chosen album after a separate Add request', async () => {
  await releaseConflict()
  const { revision } = await readSpotifyReleaseReview(spotifyAlbumId)
  await chooseSpotifyRelease(
    spotifyAlbumId,
    { targetId: 'original', revision },
    null,
  )
  expect(request).not.toHaveBeenCalled()
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).resolves.toMatchObject({
    mediaItemId: 'original',
    created: true,
  })
  const albums = await databaseClient
    .select({ id: schema.mediaItem.id, saved: schema.mediaItem.inLibrary })
    .from(schema.mediaItem)
    .where(eq(schema.mediaItem.mediaType, 'album'))
    .orderBy(schema.mediaItem.id)
  expect(albums).toEqual([
    { id: 'alternative', saved: false },
    { id: 'original', saved: true },
  ])
})

it('checks release ownership again before admitting a Spotify album', async () => {
  const { review, choose, membership } = await releaseConflict()
  const data = { action: 'review-spotify-release', spotifyAlbumId }
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).rejects.toMatchObject({
    response: {
      statusCode: 409,
      message: expect.stringContaining('Multiple albums'),
      data,
    },
  })
  expect(request).not.toHaveBeenCalled()
  const change = await choose((await review()).revision)
  const respond = request.getMockImplementation()
  if (!respond) throw new Error('Missing offline provider')
  request.mockImplementationOnce(async (input) => {
    await undoLibraryChange(change.id)
    return respond(input)
  })
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).rejects.toMatchObject({
    response: {
      statusCode: 409,
      message: expect.stringContaining('changed'),
      data,
    },
  })
  expect(request).toHaveBeenCalled()
  expect((await membership()).items[0]?.ambiguous).toBe(true)
  expect(
    await databaseClient.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(2)
})

it('shows the library claimant when Add is blocked on an outside album', async () => {
  const { membership } = await releaseConflict()
  await databaseClient
    .update(schema.mediaItem)
    .set({ inLibrary: true })
    .where(eq(schema.mediaItem.id, 'original'))
  await expect(
    addCatalogItem('alternative', 'fixture-owner'),
  ).rejects.toMatchObject({
    response: {
      statusCode: 409,
      data: { action: 'review-spotify-release', spotifyAlbumId },
    },
  })
  const review = await readSpotifyReleaseReview(spotifyAlbumId)
  expect(review.candidates.find((c) => c.id === 'alternative')?.blocked).toBe(
    'A library album already claims this release.',
  )
  await expect(
    chooseSpotifyRelease(
      spotifyAlbumId,
      { targetId: 'alternative', revision: review.revision },
      null,
    ),
  ).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  expect(await membership()).toMatchObject({
    items: [{ ambiguous: false, mediaItemId: 'original' }],
  })
  expect(request).not.toHaveBeenCalled()
})

it('reviews one Spotify release across tracks and restores the same claims through History', async () => {
  const { membership, review, choose } = await releaseConflict()
  const page = () => listSpotifyReleaseReviews({ page: 1, size: 10 })
  expect(await page()).toMatchObject({
    totalCount: 1,
    items: [
      { spotifyAlbumId, candidateCount: 2, libraryTracks: 2, outsideTracks: 1 },
    ],
  })
  const plan = await review()
  expect(plan).toMatchObject({
    blocked: null,
    libraryTracks: 2,
    outsideTracks: 1,
    candidates: [
      { id: 'original', spotifyReference: true, listsTrack: null },
      {
        id: 'alternative',
        musicBrainzRule: 'only',
        copiedUrl: true,
        spotifyReference: false,
      },
    ],
  })
  await expect(choose(plan.revision, 'not-reviewed')).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  const results = await Promise.allSettled([
    choose(plan.revision),
    choose(plan.revision),
  ])
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  const success = results.find((r) => r.status === 'fulfilled')
  if (!success) throw new Error('Neither release choice succeeded')
  const change = success.value
  expect(change).toMatchObject({
    canUndo: true,
    action: 'spotify-release',
    kind: 'album',
  })
  expect(await membership()).toMatchObject({
    items: [
      {
        ambiguous: false,
        mediaItemId: null,
        releaseDecision: { changeId: change.id, targetId: 'original' },
      },
    ],
  })
  expect(await page()).toMatchObject({ totalCount: 0, items: [] })
  expect(await databaseClient.$count(schema.providerReference)).toBe(2)
  expect(
    await databaseClient.$count(
      schema.mediaItem,
      eq(schema.mediaItem.inLibrary, true),
    ),
  ).toBe(2)
  expect(await undoLibraryChange(change.id)).toMatchObject({ canRedo: true })
  expect(await membership()).toMatchObject({ items: [{ ambiguous: true }] })
  await redoLibraryChange(change.id)
  expect(await membership()).toMatchObject({ items: [{ ambiguous: false }] })
  await expect(
    addCatalogItem('alternative', 'fixture-owner'),
  ).rejects.toMatchObject({
    response: {
      statusCode: 409,
      data: {
        action: 'open-chosen-album',
        targetId: 'original',
        targetTitle: 'original',
        changeId: change.id,
      },
    },
  })
  expect(
    await resolveSpotifyAlbumReference(
      { trackId: 'second-track', spotifyAlbumId },
      'fixture-owner',
    ),
  ).toEqual({ mediaItemId: 'original' })
  expect(request).not.toHaveBeenCalled()
  await databaseClient.insert(schema.mediaItem).values({
    id: 'late',
    slug: 'late',
    title: 'Late',
    mediaType: 'album',
    inLibrary: false,
  })
  await databaseClient
    .insert(schema.album)
    .values({ mediaItemId: 'late', spotifyUrl: spotifyAlbumId })
  expect(await membership()).toMatchObject({
    items: [{ ambiguous: true, releaseConflict: { candidateCount: 3 } }],
  })
  const fresh = await review()
  expect(fresh.previousTargetId).toBe('original')
  await expect(choose(plan.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  const latest = await choose(fresh.revision, 'late')
  await expect(undoLibraryChange(change.id)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await undoLibraryChange(latest.id)
  expect((await review()).previousTargetId).toBe('original')
  expect(request).not.toHaveBeenCalled()
})

it('reopens a reviewed release after an addition gets a new competitor and blocks stale undo', async () => {
  const { review, choose, membership } = await releaseConflict()
  const change = await choose((await review()).revision)
  await databaseClient
    .update(schema.mediaItem)
    .set({ inLibrary: true })
    .where(eq(schema.mediaItem.id, 'original'))
  expect(await membership()).toMatchObject({
    items: [{ ambiguous: false, mediaItemId: 'original' }],
  })
  await databaseClient.insert(schema.mediaItem).values({
    id: 'new-album',
    slug: 'new-album',
    title: 'New',
    mediaType: 'album',
    inLibrary: false,
  })
  await databaseClient
    .insert(schema.album)
    .values({ mediaItemId: 'new-album', spotifyUrl: spotifyAlbumId })
  expect.soft((await membership()).items[0]?.ambiguous).toBe(true)
  await expect(undoLibraryChange(change.id)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  expect((await review()).candidates).toHaveLength(3)
})

it('confirms the matching manual Spotify album, preserves its ID and allows a separate Add', async () => {
  const { membership } = await releaseConflict()
  const plan = () => readSpotifyReleaseReview(spotifyAlbumId)
  const before = await plan()
  const manual = {
    id: 'manual-album',
    mediaItemId: 'original',
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotifyAlbumId,
  }
  await databaseClient.insert(schema.providerReferenceOverride).values({
    ...manual,
    id: 'earlier-choice',
    externalId: extendedAlbumId,
    createdAt: new Date('2020-01-01T00:00:00Z'),
  })
  expect((await plan()).blocked).toMatch(/manual/)
  await databaseClient.insert(schema.providerReferenceOverride).values(manual)
  const review = await plan()
  expect(review.blocked).toBeNull()
  expect(review.candidates.find((c) => c.id === 'original')).toMatchObject({
    manualSpotifyMatch: true,
    blocked: null,
  })
  expect(
    review.candidates.find((c) => c.id === 'alternative')?.blocked,
  ).toMatch(/manually/)
  const choose = (revision: string, targetId = 'original') =>
    chooseSpotifyRelease(spotifyAlbumId, { targetId, revision }, null)
  await expect(choose(before.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await expect(choose(review.revision, 'alternative')).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  const change = await choose(review.revision)
  expect(await membership()).toMatchObject({
    items: [{ mediaItemId: null, releaseDecision: { targetId: 'original' } }],
  })
  await undoLibraryChange(change.id)
  expect((await plan()).blocked).toBeNull()
  await redoLibraryChange(change.id)
  expect(request).not.toHaveBeenCalled()
  await expect(
    addCatalogItem('original', 'fixture-owner'),
  ).resolves.toMatchObject({ mediaItemId: 'original', created: true })
  expect(
    await databaseClient
      .select()
      .from(schema.providerReferenceOverride)
      .where(eq(schema.providerReferenceOverride.id, manual.id)),
  ).toMatchObject([manual])
  expect(await membership()).toMatchObject({
    items: [{ mediaItemId: 'original' }],
  })
  await databaseClient
    .insert(schema.providerReferenceOverride)
    .values({ ...manual, id: 'later-rival', mediaItemId: 'alternative' })
  expect(await membership()).toMatchObject({ items: [{ ambiguous: true }] })
  expect((await plan()).blocked).toMatch(/manually/)
})

it('protects changed tracks, hidden albums, rejected matches and manual release decisions', async () => {
  const { review, choose, membership } = await releaseConflict()
  const plan = await review()
  await databaseClient
    .update(schema.libraryTrack)
    .set({ spotifyAlbumId: null })
    .where(eq(schema.libraryTrack.mediaItemId, 'first-track'))
  await expect(choose(plan.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await databaseClient
    .update(schema.libraryTrack)
    .set({ spotifyAlbumId })
    .where(eq(schema.libraryTrack.mediaItemId, 'first-track'))
  const alternative = eq(schema.mediaItem.id, 'alternative')
  await databaseClient
    .update(schema.mediaItem)
    .set({ metadata: { legacyHidden: true } })
    .where(alternative)
  expect((await review()).blocked).toMatch(/hidden/)
  await expect(choose(plan.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await databaseClient
    .update(schema.mediaItem)
    .set({ metadata: {} })
    .where(alternative)
  await databaseClient.insert(schema.providerReferenceOverride).values({
    id: 'override',
    mediaItemId: 'alternative',
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotifyAlbumId,
  })
  const manual = await review()
  expect(manual.blocked).toBeNull()
  expect(manual.candidates.find((c) => c.id === 'original')?.blocked).toMatch(
    /manually/,
  )
  await expect(choose(manual.revision)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  await databaseClient.insert(schema.providerReferenceOverride).values({
    id: 'other-manual',
    mediaItemId: 'original',
    provider: 'spotify',
    referenceType: 'album',
    externalId: spotifyAlbumId,
  })
  expect((await review()).blocked).toMatch(/manually/)
  await databaseClient.delete(schema.providerReferenceOverride)
  await databaseClient.insert(schema.mediaOverride).values({
    id: 'manual-spotify-url',
    mediaItemId: 'alternative',
    field: 'spotifyUrl',
    value: `https://open.spotify.com/album/${spotifyAlbumId}`,
  })
  const urlReview = await review()
  expect(urlReview.blocked).toBeNull()
  expect(
    urlReview.candidates.find((c) => c.id === 'alternative')
      ?.manualSpotifyMatch,
  ).toBe(true)
  await databaseClient
    .update(schema.mediaOverride)
    .set({ value: extendedAlbumId })
  await expect(choose(urlReview.revision, 'alternative')).rejects.toMatchObject(
    { response: { statusCode: 409 } },
  )
  expect((await review()).blocked).toMatch(/manual/)
  await databaseClient.delete(schema.mediaOverride)
  await databaseClient
    .update(schema.album)
    .set({ spotifyUrl: extendedAlbumId })
    .where(eq(schema.album.mediaItemId, 'alternative'))
  expect((await review()).blocked).toMatch(/different Spotify URL/)
  await databaseClient
    .update(schema.album)
    .set({ spotifyUrl: spotifyAlbumId })
    .where(eq(schema.album.mediaItemId, 'alternative'))
  await databaseClient
    .update(schema.providerReference)
    .set({ metadata: { rejected: true } })
    .where(eq(schema.providerReference.id, 'spotify-alternative'))
  expect((await review()).blocked).toMatch(/rejected/)
  expect(await membership()).toMatchObject({ items: [{ ambiguous: true }] })
  expect(request).not.toHaveBeenCalled()
})

it('folds a duplicate address without merging records or adding the album', async () => {
  const { membership } = await releaseConflict()
  await databaseClient
    .insert(schema.catalogMediaAlias)
    .values({ aliasId: 'alternative', mediaItemId: 'original' })
  expect(await membership()).toMatchObject({
    items: [{ ambiguous: false, mediaItemId: null }],
  })
  expect(
    (await listSpotifyReleaseReviews({ page: 1, size: 10 })).totalCount,
  ).toBe(0)
  expect(await databaseClient.$count(schema.album)).toBe(2)
  expect(request).not.toHaveBeenCalled()
})

describe('manual additions through the canonical persistence path', () => {
  it('distinguishes eligible outside albums, ambiguous identities and library members', async () => {
    const identity = {
      mediaType: 'album',
      externalId: spotifyAlbumId,
    } satisfies Parameters<typeof readCatalogMembership>[0]['items'][number]
    const outsideId = 'fixture-outside-album'
    const duplicateId = 'fixture-outside-album-duplicate'
    async function insertOutside(id: string) {
      await databaseClient.insert(schema.mediaItem).values({
        id,
        mediaType: 'album',
        slug: id,
        title: 'Example Album',
        inLibrary: false,
      })
      await databaseClient.insert(schema.album).values({
        mediaItemId: id,
        spotifyUrl: `https://open.spotify.com/album/${spotifyAlbumId}`,
      })
    }
    const read = () => readCatalogMembership({ items: [identity] })
    const search = () =>
      searchManualMedia({
        mediaType: 'album',
        q: 'Example Album',
        exactMembership: true,
      })
    await insertOutside(outsideId)
    expect(await read()).toEqual({
      items: [{ ...identity, mediaItemId: null, ambiguous: false }],
    })
    const single = await search()
    expect(single.items[0]).toMatchObject({
      mediaItemId: null,
      catalogMediaItemId: outsideId,
    })
    expect(single.items[0]?.membershipAmbiguous).toBeUndefined()

    await databaseClient
      .update(schema.mediaItem)
      .set({ metadata: { legacyHidden: true } })
      .where(eq(schema.mediaItem.id, outsideId))
    expect(await read()).toEqual({
      items: [
        {
          ...identity,
          mediaItemId: null,
          ambiguous: true,
          releaseConflict: { candidateCount: 1, hidden: true },
        },
      ],
    })
    expect((await search()).items[0]).toMatchObject({
      mediaItemId: null,
      membershipAmbiguous: true,
    })

    await databaseClient
      .update(schema.mediaItem)
      .set({ metadata: {} })
      .where(eq(schema.mediaItem.id, outsideId))
    await insertOutside(duplicateId)
    expect(await read()).toEqual({
      items: [
        {
          ...identity,
          mediaItemId: null,
          ambiguous: true,
          releaseConflict: { candidateCount: 2, hidden: false },
        },
      ],
    })
    expect((await search()).items[0]).toMatchObject({
      mediaItemId: null,
      membershipAmbiguous: true,
    })
    await expect(addManualMedia(identity)).rejects.toMatchObject({
      response: { statusCode: 409 },
    })

    await databaseClient
      .update(schema.mediaItem)
      .set({ inLibrary: true })
      .where(eq(schema.mediaItem.id, outsideId))
    expect(await read()).toEqual({
      items: [{ ...identity, mediaItemId: outsideId, ambiguous: false }],
    })
    expect((await search()).items[0]).toMatchObject({ mediaItemId: outsideId })
  })

  it('looks up catalog identities independently without requesting the provider', async () => {
    const added = await addManualMedia({
      mediaType: 'track',
      externalId: spotifyTrackId,
    })
    await databaseClient.insert(schema.mediaItem).values({
      id: 'url-only-album',
      mediaType: 'album',
      title: 'Example Release',
      slug: 'url-only-album',
    })
    await databaseClient.insert(schema.album).values({
      mediaItemId: 'url-only-album',
      spotifyUrl: `https://open.spotify.com/album/${spotifyAlbumId}`,
    })
    request.mockClear()
    expect(
      await readCatalogMembership({
        items: [
          { mediaType: 'track', externalId: spotifyTrackId },
          { mediaType: 'album', externalId: spotifyAlbumId },
          { mediaType: 'album', externalId: extendedAlbumId },
        ],
      }),
    ).toEqual({
      items: [
        {
          mediaType: 'track',
          externalId: spotifyTrackId,
          mediaItemId: added.mediaItemId,
          ambiguous: false,
        },
        {
          mediaType: 'album',
          externalId: spotifyAlbumId,
          mediaItemId: 'url-only-album',
          ambiguous: false,
        },
        {
          mediaType: 'album',
          externalId: extendedAlbumId,
          mediaItemId: null,
          ambiguous: false,
        },
      ],
    })
    expect(
      await addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId }),
    ).toEqual({ mediaItemId: 'url-only-album', created: false })
    expect(request).not.toHaveBeenCalled()
  })

  it('serializes concurrent album additions and retains original metadata on repeat', async () => {
    const results = await Promise.all([
      addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId }),
      addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId }),
    ])
    const first = results[0]
    if (!first) throw new Error('Missing add result')
    expect(results.map((result) => result.mediaItemId)).toEqual([
      first.mediaItemId,
      first.mediaItemId,
    ])
    expect(results.filter((result) => result.created)).toHaveLength(1)
    const items = await databaseClient.select().from(schema.mediaItem)
    expect(items.map((item) => item.mediaType).sort()).toEqual([
      'album',
      'track',
    ])
    const [storedAlbum] = await databaseClient.select().from(schema.album)
    expect(storedAlbum?.dateAdded).toBeInstanceOf(Date)
    const snapshots = await databaseClient
      .select()
      .from(schema.providerSnapshot)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.source).toBe('manual-add')
    const [albumEntry] = await databaseClient.select().from(schema.track)
    expect(albumEntry?.trackMediaItemId).toBe(
      items.find((item) => item.mediaType === 'track')?.id,
    )
    await databaseClient
      .update(schema.mediaItem)
      .set({ title: 'Corrected title' })
      .where(eq(schema.mediaItem.id, first.mediaItemId))
    request.mockClear()
    expect(
      await addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId }),
    ).toEqual({ mediaItemId: first.mediaItemId, created: false })
    expect(request).not.toHaveBeenCalled()
    const [item] = await databaseClient
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, first.mediaItemId))
    expect(item?.title).toBe('Corrected title')
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      snapshots,
    )
    expect(
      (await databaseClient.select().from(schema.album))[0]?.dateAdded,
    ).toEqual(storedAlbum?.dateAdded)
  })

  it('reconciles a film by its shared IMDb identifier and never overwrites existing state', async () => {
    const first = await addManualMedia({ mediaType: 'film', externalId: '701' })
    expect(first.created).toBe(true)
    await databaseClient
      .update(schema.mediaItem)
      .set({ title: 'Corrected title' })
      .where(eq(schema.mediaItem.id, first.mediaItemId))
    await databaseClient
      .update(schema.film)
      .set({ watched: true })
      .where(eq(schema.film.mediaItemId, first.mediaItemId))
    const beforeFilm = await databaseClient.select().from(schema.film)
    const snapshots = await databaseClient
      .select()
      .from(schema.providerSnapshot)
    expect(snapshots[0]?.source).toBe('manual-add')
    expect(
      await addManualMedia({ mediaType: 'film', externalId: '702' }),
    ).toEqual({ mediaItemId: first.mediaItemId, created: false })
    expect(await databaseClient.select().from(schema.mediaItem)).toHaveLength(1)
    expect(
      (await databaseClient.select().from(schema.mediaItem))[0]?.title,
    ).toBe('Corrected title')
    expect(await databaseClient.select().from(schema.film)).toEqual(beforeFilm)
    expect(await databaseClient.select().from(schema.providerSnapshot)).toEqual(
      snapshots,
    )
    expect(await databaseClient.select().from(schema.scrapeJob)).toHaveLength(0)
  })
})

describe('manual Spotify tracks', () => {
  it('finds a saved album recording from device metadata before Spotify has been linked', async () => {
    await addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId })
    await addManualMedia({ mediaType: 'track', externalId: spotifyTrackId })
    const [track] = await databaseClient.select().from(schema.libraryTrack)
    if (!track) throw new Error('Missing fixture track')
    await databaseClient
      .update(schema.libraryTrack)
      .set({ spotifyTrackId: null, spotifyUrl: null })
      .where(eq(schema.libraryTrack.mediaItemId, track.mediaItemId))
    const outsideId = 'fixture-outside-spotify-track'
    await databaseClient.insert(schema.mediaItem).values({
      id: outsideId,
      mediaType: 'track',
      title: 'Opening',
      slug: outsideId,
      inLibrary: false,
    })
    await databaseClient.insert(schema.libraryTrack).values({
      mediaItemId: outsideId,
      spotifyTrackId,
    })
    request.mockClear()

    const identity = {
      mediaType: 'track',
      externalId: spotifyTrackId,
    } satisfies Parameters<typeof readCatalogMembership>[0]['items'][number]
    const recording = {
      title: 'Opening',
      artists: ['Example Artist'],
      spotifyAlbumId,
      albumName: 'Example Album',
    }
    expect(await readCatalogMembership({ items: [identity] })).toEqual({
      items: [{ ...identity, ambiguous: false, mediaItemId: null }],
    })
    expect(
      await readCatalogMembership({ items: [{ ...identity, recording }] }),
    ).toEqual({
      items: [
        { ...identity, ambiguous: false, mediaItemId: track.mediaItemId },
      ],
    })
    expect(
      await readCatalogMembership({
        items: [
          {
            ...identity,
            recording: { ...recording, spotifyAlbumId: extendedAlbumId },
          },
        ],
      }),
    ).toEqual({
      items: [{ ...identity, ambiguous: false, mediaItemId: null }],
    })
    expect(request).not.toHaveBeenCalled()
    expect(
      (await searchManualMedia({ mediaType: 'track', q: 'Opening', page: 2 }))
        .items,
    ).toMatchObject([
      {
        externalId: spotifyTrackId,
        mediaItemId: track.mediaItemId,
        catalogMediaItemId: outsideId,
      },
    ])
  })

  it('pages through catalog results and uses exact library IDs', async () => {
    const search = { mediaType: 'track', q: 'Opening' } satisfies Parameters<
      typeof searchManualMedia
    >[0]
    expect(await searchManualMedia(search)).toEqual({
      items: [],
      page: 1,
      hasMore: true,
    })
    const expectedItem = {
      externalId: spotifyTrackId,
      title: 'Opening',
      subtitle: 'Example Artist · Example Album',
      releaseDate: '2020-05',
      artworkUrl: 'https://i.scdn.co/image/example',
      url: `https://open.spotify.com/track/${spotifyTrackId}`,
      mediaItemId: null,
      catalogMediaItemId: expect.any(String),
    }
    const discovery = await searchManualMedia({ ...search, page: 2 })
    expect(discovery).toEqual({
      items: [expectedItem],
      page: 2,
      hasMore: false,
    })
    await addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId })
    const [albumTrack] = await databaseClient.select().from(schema.libraryTrack)
    expect(albumTrack?.spotifyTrackId).toBe(spotifyTrackId)
    expect(albumTrack?.mediaItemId).toBe(discovery.items[0]?.catalogMediaItemId)
    expect((await searchManualMedia({ ...search, page: 2 })).items).toEqual([
      { ...expectedItem, mediaItemId: albumTrack?.mediaItemId },
    ])
    request.mockClear()
    expect(
      await addManualMedia({ mediaType: 'track', externalId: spotifyTrackId }),
    ).toEqual({ mediaItemId: albumTrack?.mediaItemId, created: false })
    expect(request).not.toHaveBeenCalled()
    expect((await searchManualMedia({ ...search, page: 2 })).items).toEqual([
      { ...expectedItem, mediaItemId: albumTrack?.mediaItemId },
    ])
  })

  it('reads the artists of a track that playback recorded by artist name alone', async () => {
    // What the queue and the player send for a track played from a provider row.
    const {
      items: [observed],
    } = await observePlaybackCatalog({
      operation: 'playback-queue',
      items: [
        {
          kind: 'track',
          spotifyId: spotifyTrackId,
          title: 'Opening',
          album: { title: 'Example Album', spotifyId: spotifyAlbumId },
          artists: [{ name: 'Example Artist' }],
        },
      ],
    })
    if (!observed) throw new Error('Missing playback observation')
    const { id } = observed.item
    expect(observed.item.inLibrary).toBe(false)
    expect(await databaseClient.select().from(schema.mediaCredit)).toEqual([])
    request.mockClear()

    expect(
      await addManualMedia({ mediaType: 'track', externalId: spotifyTrackId }),
    ).toEqual({ mediaItemId: id, created: true })
    expect(
      request.mock.calls.map(([input]) => new URL(input).pathname),
    ).toContain(`/v1/tracks/${spotifyTrackId}`)
    const credits = await databaseClient
      .select({ name: schema.artist.name })
      .from(schema.mediaCredit)
      .innerJoin(
        schema.artist,
        eq(schema.artist.id, schema.mediaCredit.artistId),
      )
      .where(eq(schema.mediaCredit.mediaItemId, id))
    expect(credits).toEqual([{ name: 'Example Artist' }])
    const [item] = await databaseClient
      .select({ inLibrary: schema.mediaItem.inLibrary })
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, id))
    expect(item?.inLibrary).toBe(true)
  })

  it('recognizes a saved recording under the original ID of a relinked Spotify result', async () => {
    const saved = await addManualMedia({
      mediaType: 'track',
      externalId: spotifyTrackId,
    })
    const result = await searchManualMedia({
      mediaType: 'track',
      q: 'Relinked',
      page: 2,
      exactMembership: true,
    })
    expect(result.items).toMatchObject([
      { externalId: relinkedTrackId, mediaItemId: saved.mediaItemId },
    ])
  })

  it('stores one track under concurrent adds and preserves it during membership cleanup', async () => {
    const input = {
      mediaType: 'track',
      externalId: spotifyTrackId,
    } satisfies Parameters<typeof addManualMedia>[0]
    const outcomes = await Promise.all([
      addManualMedia(input),
      addManualMedia(input),
    ])
    const [first] = outcomes
    if (!first) throw new Error('Missing track outcome')
    expect(outcomes.filter((result) => result.created)).toHaveLength(1)
    expect(
      outcomes.every((result) => result.mediaItemId === first.mediaItemId),
    ).toBe(true)
    const [stored] = await databaseClient.select().from(schema.libraryTrack)
    expect(stored).toMatchObject({
      mediaItemId: first.mediaItemId,
      spotifyTrackId,
      spotifyAlbumId,
      albumName: 'Example Album',
      durationSec: 121,
      dateAdded: expect.any(Date),
    })
    expect(await databaseClient.select().from(schema.mediaCredit)).toHaveLength(
      1,
    )
    expect(await databaseClient.select().from(schema.album)).toHaveLength(0)
    expect(
      await databaseClient.select().from(schema.playlistItem),
    ).toHaveLength(0)
    const [item] = await databaseClient
      .select({
        title: schema.mediaItem.title,
        releaseDate: schema.mediaItem.releaseDate,
        sources: trackSourcesExpression(
          sql`media_item.id`,
          sql`media_item.metadata`,
        ),
      })
      .from(schema.mediaItem)
    expect(item).toMatchObject({
      title: 'Opening',
      releaseDate: new Date('2020-05-01'),
      sources: ['spotify-search'],
    })
    const removeAndRefresh = () =>
      databaseClient.transaction(async (tx) => {
        await removeOrphanTracks(tx)
        await refreshTrackAddedDates(tx)
      })
    const playlistId = 'example-playlist'
    await databaseClient.insert(schema.playlist).values({
      id: playlistId,
      kind: 'playlist',
      source: 'spotify',
      name: 'Example playlist',
    })
    const playlistDate = new Date('2021-01-01')
    await databaseClient.insert(schema.playlistItem).values({
      playlistId,
      mediaItemId: first.mediaItemId,
      position: 1,
      addedAt: playlistDate,
    })
    await removeAndRefresh()
    expect(
      (await databaseClient.select().from(schema.libraryTrack))[0]?.dateAdded,
    ).toEqual(playlistDate)
    await databaseClient.delete(schema.playlist)
    await removeAndRefresh()
    expect(await databaseClient.select().from(schema.libraryTrack)).toEqual([
      stored,
    ])
    request.mockClear()
    expect(await addManualMedia(input)).toEqual({
      mediaItemId: first.mediaItemId,
      created: false,
    })
    expect(request).not.toHaveBeenCalled()
    await databaseClient
      .update(schema.mediaItem)
      .set({
        metadata: { legacyHidden: true },
      })
      .where(eq(schema.mediaItem.id, first.mediaItemId))
    await expect(addManualMedia(input)).rejects.toMatchObject({
      response: { statusCode: 409 },
    })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([null, new Date('2021-01-01')])(
    'reuses an unambiguous recording on the corresponding library album with added date %s',
    async (previousDate) => {
      await addManualMedia({ mediaType: 'album', externalId: spotifyAlbumId })
      await addManualMedia({ mediaType: 'track', externalId: spotifyTrackId })
      const [albumTrack] = await databaseClient
        .select()
        .from(schema.libraryTrack)
      if (!albumTrack) throw new Error('Missing album track')
      await databaseClient
        .update(schema.libraryTrack)
        .set({
          spotifyTrackId: null,
          spotifyUrl: null,
          dateAdded: previousDate,
        })
        .where(eq(schema.libraryTrack.mediaItemId, albumTrack.mediaItemId))
      const beforeCredits = await databaseClient
        .select()
        .from(schema.mediaCredit)
      expect(
        await addManualMedia({
          mediaType: 'track',
          externalId: spotifyTrackId,
        }),
      ).toEqual({
        mediaItemId: albumTrack.mediaItemId,
        created: false,
      })
      const tracks = await databaseClient.select().from(schema.libraryTrack)
      expect(tracks).toHaveLength(1)
      expect(tracks[0]).toMatchObject({
        mediaItemId: albumTrack.mediaItemId,
        spotifyTrackId,
        dateAdded: previousDate ?? expect.any(Date),
      })
      const [recording] = await databaseClient
        .select()
        .from(schema.mediaItem)
        .where(eq(schema.mediaItem.id, albumTrack.mediaItemId))
      expect(recording?.releaseDate).toEqual(new Date('2020-05-01'))
      expect(await databaseClient.select().from(schema.mediaCredit)).toEqual(
        beforeCredits,
      )
      expect(
        (await databaseClient.select().from(schema.track))[0]?.trackMediaItemId,
      ).toBe(albumTrack.mediaItemId)
    },
  )

  it('links an imported track to its Spotify album when the album is added', async () => {
    const added = await addManualMedia({
      mediaType: 'track',
      externalId: spotifyTrackId,
    })
    const [before] = await databaseClient.select().from(schema.libraryTrack)
    expect(before).toMatchObject({
      mediaItemId: added.mediaItemId,
      spotifyAlbumId,
      albumMediaItemId: null,
    })
    const albumAdded = await addManualMedia({
      mediaType: 'album',
      externalId: spotifyAlbumId,
    })
    expect(albumAdded.created).toBe(true)
    const tracks = await databaseClient.select().from(schema.libraryTrack)
    expect(tracks).toHaveLength(1)
    expect(tracks[0]).toMatchObject({
      mediaItemId: added.mediaItemId,
      albumMediaItemId: albumAdded.mediaItemId,
      albumLinkStrategy: 'album-track-list',
    })
    expect(
      (await databaseClient.select().from(schema.track)).map((row) => ({
        album: row.albumMediaItemId,
        track: row.trackMediaItemId,
      })),
    ).toEqual([{ album: albumAdded.mediaItemId, track: added.mediaItemId }])
  })

  it('adds a release as its own album when the library has another release of the same name', async () => {
    const single = await addManualMedia({
      mediaType: 'album',
      externalId: spotifyAlbumId,
    })
    const added = await addManualMedia({
      mediaType: 'track',
      externalId: extendedTrackId,
    })
    expect(
      (await databaseClient.select().from(schema.libraryTrack)).find(
        (row) => row.mediaItemId === added.mediaItemId,
      ),
    ).toMatchObject({
      spotifyAlbumId: extendedAlbumId,
      albumName: 'Example Album',
      albumMediaItemId: null,
    })
    const extended = await addManualMedia({
      mediaType: 'album',
      externalId: extendedAlbumId,
    })
    expect(
      (await databaseClient.select().from(schema.track))
        .filter((row) => row.externalId === spotifyTrackId)
        .map((row) => row.albumMediaItemId)
        .sort(),
    ).toEqual([single.mediaItemId, extended.mediaItemId].sort())
    expect(extended.created).toBe(true)
    expect(extended.mediaItemId).not.toBe(single.mediaItemId)
    expect(
      (await databaseClient.select().from(schema.libraryTrack)).find(
        (row) => row.mediaItemId === added.mediaItemId,
      ),
    ).toMatchObject({
      albumMediaItemId: extended.mediaItemId,
      albumLinkStrategy: 'album-track-list',
    })
    const references = await databaseClient
      .select({
        album: schema.providerReference.mediaItemId,
        externalId: schema.providerReference.externalId,
      })
      .from(schema.providerReference)
      .where(eq(schema.providerReference.referenceType, 'album'))
    expect(
      references.sort((a, b) => a.externalId.localeCompare(b.externalId)),
    ).toEqual([
      { album: single.mediaItemId, externalId: spotifyAlbumId },
      { album: extended.mediaItemId, externalId: extendedAlbumId },
    ])
    request.mockClear()
    expect(
      await addManualMedia({ mediaType: 'album', externalId: extendedAlbumId }),
    ).toEqual({ mediaItemId: extended.mediaItemId, created: false })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a provider response with a different track ID', async () => {
    await expect(
      addManualMedia({
        mediaType: 'track',
        externalId: shorterPageTrackId,
      }),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    expect(
      await databaseClient.select().from(schema.libraryTrack),
    ).toHaveLength(0)
  })
})
