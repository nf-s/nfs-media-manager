import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import type { JsonValue } from '@repo/schemas/common'
import type { ProviderResponseBody } from '@repo/schemas/provider-response'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import {
  LASTFM_SIMILAR_HOPS_TASK,
  LASTFM_SIMILAR_TASK,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  TIDAL_SIMILAR_HOPS_TASK,
  TIDAL_SIMILAR_TASK,
  TIDAL_TRACK_MATCH_TASK,
  TidalSuggestionSchema,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import {
  withCloudQueue,
  type RuntimeQueue,
  type TidalSaveMessage,
} from '@/lib/runtime'
import {
  clearTidalTokenCache,
  TidalSimilarDocumentSchema,
} from '@/lib/tidal-api'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'

const database = `tidal_similar_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
let catalogLockStatements: number | undefined
let orderedRead: string[] | undefined
const databaseClient = drizzle(pool, {
  schema,
  logger: {
    logQuery(statement: string) {
      if (orderedRead) {
        if (statement.includes("->>'task' in ('tidal-similar')"))
          orderedRead.push('status')
        if (statement.includes('left join "tidal_similar"'))
          orderedRead.push('list')
      }
      if (
        catalogLockStatements !== undefined &&
        statement.includes('pg_advisory_xact_lock(614106)')
      )
        catalogLockStatements++
    },
  },
})
const request = vi.fn<typeof fetch>()
let spotifyMarket: string | undefined
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'tidal' ? tidalPlugin : id === 'spotify' ? spotifyPlugin : null,
  listLoadedScrapePlugins: async () => [tidalPlugin, spotifyPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: (provider: string) =>
    provider === 'tidal'
      ? {
          clientId: 'offline-fixture-client',
          clientSecret: 'offline-fixture-secret',
        }
      : {
          clientId: 'offline-spotify-client',
          clientSecret: 'offline-spotify-secret',
          ...(spotifyMarket ? { market: spotifyMarket } : {}),
        },
}))

import {
  bulkCancelJobs,
  getJob,
  processQueuedJobs,
  recoverInterruptedSimilarReads,
} from '@/services/jobs'
import * as albumCatalogue from '@/services/album-catalogue'
import { getCloudProviderDispatchPolicy } from '@/services/cloud-job-store'
import {
  dismissCoreMatch,
  readMusicBrainzCoreStates,
} from '@/services/musicbrainz-core-state'
import { repairTidalSimilarReferences } from '@/services/tidal-similar-reference-repair'
import { observeCatalogMedia } from '@/services/catalog-discoveries'
import { readProviderResponseAttempt } from '@/services/provider-response-history'
import {
  libraryItemsByCode,
  similarTrackDetails,
} from '@/services/similar-library-matches'
import {
  ProviderTaskReplayStepsSchema,
  replayProviderTask,
} from '@/services/provider-task-replay'
import {
  backfillTidalSimilarDiscoveries,
  executeTidalSimilarSave,
  getTidalSimilar,
  refreshTidalSimilar,
  suggestionsNeedingSpotify,
} from '@/services/tidal-similar'
import { addTidalSimilarToLibrary } from '@/services/tidal-similar-library'
import { similarSuggestions } from '@/services/tidal-similar-lookup'
import {
  acceptTidalTrackMatch,
  getTidalTrackMatch,
} from '@/services/tidal-track-match'
import { loadTracks } from '@/services/tracks'

const userId = 'fixture-owner'
const albumId = 'album-seed'
const trackId = 'track-seed'
const spotifyId = (n: number) => `fixturespotify${String(n).padStart(8, '0')}`
const isrc = (n: number) => `QZFX2${2800000 + n}`

const artist = (id: string, name: string) => ({
  id,
  type: 'artists',
  attributes: { name },
})
const link = (kind: string, id: string) => [
  {
    href: `https://tidal.com/browse/${kind}/${id}`,
    meta: { type: 'TIDAL_SHARING' },
  },
]
const tidalAlbum = (id: string, title: string, barcodeId: string | null) => ({
  id,
  type: 'albums',
  attributes: {
    title,
    ...(barcodeId ? { barcodeId } : {}),
    albumType: 'ALBUM',
    releaseDate: '2023-04-01',
    duration: 'PT40M',
    externalLinks: link('album', id),
  },
  relationships: { artists: { data: [{ id: '700001', type: 'artists' }] } },
})
const tidalTrack = (id: string, title: string, code: string) => ({
  id,
  type: 'tracks',
  attributes: {
    title,
    isrc: code,
    duration: 'PT5M48S',
    externalLinks: link('track', id),
  },
  relationships: {
    artists: {
      data: [
        { id: '700001', type: 'artists' },
        { id: '700002', type: 'artists' },
      ],
    },
  },
})
const similar = (items: { id: string; type: string }[]) => ({
  data: items.map(({ id, type }) => ({ id, type })),
  included: [
    ...items,
    artist('700001', 'Halcyon Grid'),
    artist('700002', 'Vela Rooms'),
  ],
  links: { self: '/similar' },
})

const externalAlbumGenre = {
  id: 'synthetic-album-genre',
  type: 'genres',
  attributes: { genreName: 'Ambient' },
}
const concreteBloom = tidalAlbum('810003', 'Concrete Bloom', '000000000055')
const externalAlbum = {
  ...concreteBloom,
  relationships: {
    ...concreteBloom.relationships,
    genres: { data: [{ id: externalAlbumGenre.id, type: 'genres' }] },
  },
}

// Albums: one in the library by UPC (13 digits there, 12 here), one on
// Spotify, one Spotify does not have and one without a barcode.
const albumList = similar([
  tidalAlbum('810001', 'Pressure Systems', '000000000031'),
  tidalAlbum('810002', 'Night Shift Utopia', '0000000000048'),
  externalAlbum,
  tidalAlbum('810004', 'Tunnel Vision EP', null),
])
const similarAlbums = {
  ...albumList,
  included: [...albumList.included, externalAlbumGenre],
}
// Tracks: one in the library by ISRC reference, one whose Spotify tracks
// include a library track, one on Spotify only and one Spotify lacks.
const similarTracks = similar([
  tidalTrack('820001', 'Glass Arcade', isrc(1)),
  tidalTrack('820002', 'Afterhours Telex', isrc(2)),
  tidalTrack('820003', 'Halogen', isrc(3)),
  tidalTrack('820004', 'Lantern Code', isrc(4)),
])

const spotifyTrack = (
  n: number,
  code: string,
  albumType: 'album' | 'single' | 'compilation',
  releaseDate: string,
) => ({
  type: 'track',
  id: spotifyId(n),
  name: `Spotify ${n}`,
  duration_ms: 348000,
  artists: [{ id: spotifyId(900), name: 'Halcyon Grid' }],
  album: {
    id: spotifyId(n + 100),
    name: `Release ${n}`,
    album_type: albumType,
    release_date: releaseDate,
    images: [{ url: `https://i.scdn.co/image/fixture${n}` }],
  },
  external_ids: { isrc: code },
})
const trackSearches = new Map<string, unknown[]>([
  [
    isrc(2),
    [
      spotifyTrack(21, isrc(2), 'compilation', '2019-01-01'),
      spotifyTrack(22, isrc(2), 'album', '2021-01-01'),
    ],
  ],
  [
    isrc(3),
    [
      spotifyTrack(31, isrc(3), 'compilation', '2018-01-01'),
      spotifyTrack(32, isrc(3), 'album', '2022-05-01'),
      spotifyTrack(33, isrc(3), 'single', '2021-03-01'),
      // Another recording on the same page is left out.
      spotifyTrack(34, isrc(9), 'single', '2010-01-01'),
    ],
  ],
  [isrc(4), []],
])
const albumSearches = new Map<string, unknown[]>([
  [
    '0000000000048',
    [
      {
        id: spotifyId(48),
        name: 'Night Shift Utopia',
        artists: [{ id: spotifyId(901), name: 'Vela Rooms' }],
        images: [{ url: 'https://i.scdn.co/image/fixture48' }],
        total_tracks: 9,
        genres: [' House ', 'house', 'Deep House'],
      },
    ],
  ],
  ['000000000055', []],
])

/** The seed's similar tracks page by page, by the `page[cursor]` asked for. */
let seedTrackPages: ((cursor: string | null) => Response) | null = null

function mockProviders(tracks = similarTracks) {
  request.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === 'https://auth.tidal.com/v1/oauth2/token')
      return Response.json({
        access_token: 'offline-fixture-token',
        expires_in: 14400,
        token_type: 'Bearer',
      })
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    // TIDAL has no album with the unmatched album's UPC.
    if (
      url.pathname === '/v2/albums' &&
      url.searchParams.get('filter[barcodeId]') === '000000000066'
    )
      return Response.json({ data: [], links: { self: '/albums' } })
    if (url.pathname === '/v2/albums/800001/relationships/similarAlbums')
      return Response.json(similarAlbums)
    if (url.pathname === '/v2/tracks/800002/relationships/similarTracks')
      return seedTrackPages
        ? seedTrackPages(url.searchParams.get('page[cursor]'))
        : Response.json(tracks)
    // A TIDAL ID that no longer exists.
    if (url.pathname === '/v2/tracks/899999/relationships/similarTracks')
      return Response.json(
        { errors: [{ status: '404', code: 'NOT_FOUND' }] },
        { status: 404 },
      )
    // A track match by ISRC: TIDAL has the Sonovault track's recording as
    // 800002, two tracks for isrc(62) and nothing for isrc(61).
    if (url.pathname === '/v2/tracks' && url.searchParams.has('filter[isrc]'))
      return Response.json({
        data:
          url.searchParams.get('filter[isrc]') === isrc(60)
            ? [{ ...tidalTrack('800002', 'Signal Fade', isrc(60)) }]
            : url.searchParams.get('filter[isrc]') === isrc(62)
              ? [
                  tidalTrack('800003', 'Twin Signal', isrc(62)),
                  tidalTrack('800004', 'Twin Signal', isrc(62)),
                ]
              : [],
        included: [],
        links: { self: '/tracks' },
      })
    if (url.href.startsWith('https://api.spotify.com/v1/search')) {
      const query = url.searchParams.get('q') ?? ''
      const [field, code = ''] = query.split(':')
      if (field === 'isrc' && trackSearches.has(code))
        return Response.json({
          tracks: { items: trackSearches.get(code), offset: 0, total: 1 },
        })
      if (field === 'upc' && albumSearches.has(code))
        return Response.json({
          albums: { items: albumSearches.get(code), offset: 0, total: 1 },
        })
    }
    throw new Error(`Unexpected request ${url.href}`)
  })
}

const reference = (
  id: string,
  mediaItemId: string,
  provider: string,
  referenceType: string,
  externalId: string,
  metadata: Record<string, string> = {},
) => ({ id, mediaItemId, provider, referenceType, externalId, metadata })

/** A Sonovault record's TIDAL link, as the Sonovault lookup stores it. */
const sonovaultTidal = (
  id: string,
  mediaItemId: string,
  tidalId: string,
  verified: boolean,
  responseId = 'fixture-sonovault-response',
) => ({
  id,
  mediaItemId,
  provider: 'sonovault',
  referenceType: 'tidal-track',
  externalId: tidalId,
  metadata: {
    url: `https://tidal.com/browse/track/${tidalId}`,
    verified,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    responseId,
    jobId: 'fixture-sonovault-job',
    inputType: 'spotify_id',
  },
})

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient
    .insert(schema.user)
    .values({ id: userId, name: 'Fixture Owner', email: 'owner@example.test' })
})
beforeEach(async () => {
  vi.restoreAllMocks()
  clearTidalTokenCache()
  spotifyMarket = 'AU'
  seedTrackPages = null
  request.mockReset()
  mockProviders()
  await databaseClient.delete(schema.scrapeJob)
  await databaseClient.delete(schema.mediaItem)
  await databaseClient.delete(schema.playlist)
  await databaseClient.delete(schema.artist)
  await databaseClient.delete(schema.tagAlias)
  await databaseClient.delete(schema.tagAncestor)
  await databaseClient.delete(schema.tag)
  await databaseClient.delete(schema.spotifyCodeLookup)
  await databaseClient.delete(schema.providerRequestState)
  await databaseClient.delete(schema.providerRequestEvent)
  const albums = [
    [albumId, 'Afterglow Circuit'],
    ['album-library', 'Pressure Systems'],
    ['album-unmatched', 'Second Floor'],
  ] as const
  await databaseClient.insert(schema.mediaItem).values([
    ...albums.map(([id, title]) => ({
      id,
      slug: id,
      title,
      mediaType: 'album' as const,
    })),
    ...[
      [trackId, 'Signal Fade'],
      ['track-library', 'Glass Arcade'],
      ['track-spotify-library', 'Afterhours Telex (Album)'],
      ['track-unmatched', 'Wet Pavement'],
      ['track-sonovault', 'Signal Fade (Single)'],
    ].map(([id, title]) => ({
      id,
      slug: id,
      title,
      mediaType: 'track' as const,
    })),
  ])
  await databaseClient.insert(schema.album).values(
    albums.map(([id]) => ({
      mediaItemId: id,
      trackCount: 9,
      ...(id === 'album-library'
        ? { spotifyUrl: `https://open.spotify.com/album/${spotifyId(31)}` }
        : {}),
    })),
  )
  await databaseClient
    .insert(schema.libraryTrack)
    .values([
      { mediaItemId: trackId },
      { mediaItemId: 'track-library', spotifyTrackId: spotifyId(11) },
      { mediaItemId: 'track-spotify-library', spotifyTrackId: spotifyId(22) },
      { mediaItemId: 'track-unmatched' },
      { mediaItemId: 'track-sonovault', isrc: isrc(60) },
    ])
  await databaseClient.insert(schema.providerReference).values([
    reference('r1', albumId, 'tidal', 'album', '800001'),
    reference('r2', 'album-library', 'spotify', 'upc', '0000000000031', {
      sourceProvider: 'spotify',
    }),
    reference('r3', trackId, 'tidal', 'track', '800002'),
    reference('r4', 'track-library', 'spotify', 'isrc', isrc(1)),
  ])
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

/** Runs the queued Spotify and Sonovault lookups, waiting out each provider's spacing. */
async function runQueued() {
  for (let round = 0; round < 20; round += 1) {
    const [queued] = await databaseClient
      .select({ provider: schema.scrapeJob.provider })
      .from(schema.scrapeJob)
      .where(eq(schema.scrapeJob.status, 'queued'))
      .limit(1)
    if (!queued) return
    const [gate] = await databaseClient
      .select({ nextAllowedAt: schema.providerRequestState.nextAllowedAt })
      .from(schema.providerRequestState)
      .where(eq(schema.providerRequestState.provider, queued.provider))
    const wait = (gate?.nextAllowedAt?.getTime() ?? 0) - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait + 50))
    await processQueuedJobs()
  }
  throw new Error('Queued jobs did not finish')
}

const tidalPaths = () =>
  request.mock.calls.flatMap(([input]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.hostname === 'openapi.tidal.com'
      ? [
          `${url.pathname}${url.searchParams.has('filter[isrc]') ? `?isrc=${url.searchParams.get('filter[isrc]')}` : ''}`,
        ]
      : []
  })

const similarJobs = (task: string, itemKey: string, id: string) =>
  databaseClient
    .select({
      status: schema.scrapeJob.status,
      options: schema.scrapeJob.options,
    })
    .from(schema.scrapeJob)
    .where(
      sql`${schema.scrapeJob.options}->>'task' = ${task} and ${schema.scrapeJob.options}->>${itemKey} = ${id}`,
    )
    .orderBy(schema.scrapeJob.createdAt)

const searches = () =>
  request.mock.calls.flatMap(([input]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.pathname === '/v1/search'
      ? [url.searchParams.get('q') ?? '']
      : []
  })

function mockCore(records: Record<string, JsonValue>, lane = 'albums') {
  const read = vi.fn(
    async (keys: readonly string[]) =>
      new Map(
        keys.flatMap((key) => {
          const value = records[key]
          return value
            ? [
                [
                  key,
                  {
                    revision: 'fixture-core',
                    snapshotDate: '2026-11-28',
                    value,
                  },
                ],
              ]
            : []
        }),
      ),
  )
  vi.spyOn(
    albumCatalogue,
    'musicBrainzCatalogueBatchLookup',
  ).mockImplementation((requested = 'albums') =>
    requested === lane ? read : undefined,
  )
  return read
}

const coreId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function coreAlbum(input: {
  tidalId: string
  title: string
  barcode?: string
  spotify?: string
}) {
  const editionId = coreId(Number(input.tidalId))
  const groupId = coreId(Number(input.tidalId) + 100)
  const shared = {
    title: input.title,
    'artist-credit': [{ artist: { id: coreId(1), name: 'Halcyon Grid' } }],
  }
  const relation = (service: 'tidal' | 'spotify', id: string) => ({
    type: service === 'tidal' ? 'streaming' : 'free streaming',
    'type-id':
      service === 'tidal'
        ? '320adf26-96fa-4183-9045-1f5f32f833cb'
        : '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
    'target-type': 'url',
    direction: 'forward',
    url: {
      resource:
        service === 'tidal'
          ? `https://tidal.com/browse/album/${id}`
          : `https://open.spotify.com/album/${id}`,
    },
  })
  return {
    editionId,
    records: {
      [`tidal:${input.tidalId}`]: {
        kind: 'candidates',
        groupIds: [groupId],
        editionIds: [editionId],
        truncated: false,
      },
      [`group:${groupId}`]: {
        kind: 'group',
        group: { ...shared, id: groupId },
      },
      [`edition:${editionId}`]: {
        kind: 'edition',
        groupId,
        edition: {
          ...shared,
          id: editionId,
          barcode: input.barcode ?? null,
          relations: [
            relation('tidal', input.tidalId),
            ...(input.spotify ? [relation('spotify', input.spotify)] : []),
          ],
        },
      },
    } satisfies Record<string, JsonValue>,
  }
}

describe('TIDAL Similar Core matching', () => {
  it('reuses a corroborated album before Spotify, retains its position and respects dismissal on replay', async () => {
    const input = { kind: 'albums', id: albumId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const id = 'album-unmatched'
    const { editionId, records } = coreAlbum({
      tidalId: '810002',
      title: 'Night Shift Utopia',
      barcode: '0000000000048',
      spotify: spotifyId(48),
    })
    const lookup = mockCore(records)
    await databaseClient
      .update(schema.mediaItem)
      .set({ title: 'Night Shift Utopia' })
      .where(eq(schema.mediaItem.id, id))
    await databaseClient
      .update(schema.album)
      .set({ spotifyUrl: `https://open.spotify.com/album/${spotifyId(48)}` })
      .where(eq(schema.album.mediaItemId, id))
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'core-fixture-native',
          'album-library',
          'tidal',
          'album',
          '810001',
        ),
      )

    const first = await refreshTidalSimilar(input, userId)
    expect(first.job?.status).toBe('succeeded')
    expect(first.items.map(({ tidalId }) => tidalId)).toEqual([
      '810001',
      '810002',
      '810003',
      '810004',
    ])
    expect(first.items[1]).toMatchObject({
      catalogMediaItemId: id,
      catalogCoreMatched: true,
      library: { id },
      libraryMatch: { basis: 'musicbrainz-core', value: editionId },
    })
    expect(lookup.mock.calls).toContainEqual([
      expect.arrayContaining(['tidal:810002', 'tidal:810003']),
    ])
    expect(lookup.mock.calls.flat(2)).not.toContain('tidal:810001')
    expect(
      await databaseClient.query.catalogObservation.findFirst({
        where: and(
          eq(schema.catalogObservation.targetId, id),
          eq(schema.catalogObservation.operation, 'similar'),
        ),
      }),
    ).toMatchObject({
      subjectId: albumId,
      position: 2,
      jobId: first.job?.jobId,
      responseId: expect.any(String),
      details: {
        musicbrainzCore: {
          revision: 'fixture-core',
          matchedBy: 'streaming-link',
        },
      },
    })
    await runQueued()
    expect(searches()).toEqual(['upc:000000000055'])
    expect(
      await addTidalSimilarToLibrary({ ...input, tidalId: '810002' }),
    ).toEqual({ id })

    await refreshTidalSimilar(input, userId)
    expect(tidalPaths()).toEqual(
      Array(2).fill('/v2/albums/800001/relationships/similarAlbums'),
    )
    const state = (
      await readMusicBrainzCoreStates(databaseClient, { mediaItemIds: [id] })
    ).media.get(id)
    if (!state) throw new Error('Missing fixture Core match')
    await databaseClient.transaction((tx) =>
      dismissCoreMatch(tx, { kind: 'album', id }, state.updatedAt),
    )
    expect(
      (await getTidalSimilar(input)).items[1]?.catalogMediaItemId,
    ).toBeUndefined()
    expect((await getTidalSimilar(input)).items[1]?.library).toBeNull()

    const beforeReplay = request.mock.calls.length
    await backfillTidalSimilarDiscoveries({ limit: 1, apply: true })
    const replayed = (await getTidalSimilar(input)).items[1]
    expect(replayed?.catalogMediaItemId).toEqual(expect.any(String))
    expect(replayed?.catalogMediaItemId).not.toBe(id)
    expect(replayed?.library).toBeNull()
    await backfillTidalSimilarDiscoveries({ limit: 1, apply: true })
    expect((await getTidalSimilar(input)).items[1]?.catalogMediaItemId).toBe(
      replayed?.catalogMediaItemId,
    )
    expect(
      (
        await readMusicBrainzCoreStates(databaseClient, { mediaItemIds: [id] })
      ).media.get(id)?.status,
    ).toBe('dismissed')
    expect(
      await addTidalSimilarToLibrary({ ...input, tidalId: '810002' }),
    ).toEqual({ id: replayed?.catalogMediaItemId })
    expect(request.mock.calls).toHaveLength(beforeReplay)
  }, 30000)

  it('keeps conflicting Core owners unresolved and passes a miss through the existing lookup', async () => {
    const { editionId, records } = coreAlbum({
      tidalId: '810003',
      title: 'Concrete Bloom',
      barcode: '000000000055',
      spotify: spotifyId(77),
    })
    mockCore(records)
    await databaseClient
      .update(schema.album)
      .set({ spotifyUrl: `https://open.spotify.com/album/${spotifyId(77)}` })
      .where(eq(schema.album.mediaItemId, 'album-unmatched'))
    await databaseClient
      .insert(schema.providerReference)
      .values([
        reference(
          'fixture-mb-release',
          'album-library',
          'musicbrainz',
          'release',
          editionId,
        ),
        reference(
          'fixture-shared-upc-a',
          'album-library',
          'spotify',
          'upc',
          '000000000055',
        ),
        reference(
          'fixture-shared-upc-b',
          'album-unmatched',
          'spotify',
          'upc',
          '000000000055',
        ),
      ])
    const input = { kind: 'albums', id: albumId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const result = await refreshTidalSimilar(input, userId)
    expect(result.items[2]).toMatchObject({
      library: null,
      libraryMatch: null,
      catalogMediaItemId: expect.any(String),
    })
    expect(result.items[2]?.catalogCoreMatched).toBeUndefined()
    expect(['album-library', 'album-unmatched']).not.toContain(
      result.items[2]?.catalogMediaItemId,
    )
    await runQueued()
    expect(searches()).toEqual(['upc:0000000000048'])
    const refs = await databaseClient
      .select({ id: schema.providerReference.mediaItemId })
      .from(schema.providerReference)
      .where(
        and(
          eq(schema.providerReference.provider, 'tidal'),
          eq(schema.providerReference.referenceType, 'album'),
          eq(schema.providerReference.externalId, '810003'),
        ),
      )
    expect(refs).toEqual([{ id: result.items[2]?.catalogMediaItemId }])
    const fresh = await refreshTidalSimilar(input, userId)
    expect(fresh.items[2]).toMatchObject({
      library: null,
      catalogMediaItemId: result.items[2]?.catalogMediaItemId,
    })
  }, 30000)

  it('retains an offline Spotify relationship on a new shadow without searching or upgrading it to a native match', async () => {
    const { records } = coreAlbum({
      tidalId: '810002',
      title: 'Night Shift Utopia',
      barcode: '0000000000048',
      spotify: spotifyId(48),
    })
    mockCore(records)
    const input = { kind: 'albums', id: albumId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const result = await refreshTidalSimilar(input, userId)
    const id = result.items[1]?.catalogMediaItemId
    if (!id) throw new Error('Missing Core shadow album')
    expect(result.items[1]).toMatchObject({ library: null, spotify: null })
    expect(
      await databaseClient.query.mediaItem.findFirst({
        where: eq(schema.mediaItem.id, id),
      }),
    ).toMatchObject({ inLibrary: false })
    const refs = await databaseClient
      .select()
      .from(schema.providerReference)
      .where(eq(schema.providerReference.mediaItemId, id))
    expect(refs).toContainEqual(
      expect.objectContaining({
        provider: 'musicbrainz-core',
        referenceType: 'spotify-album',
        externalId: spotifyId(48),
      }),
    )
    expect(refs.some((ref) => ref.provider === 'spotify')).toBe(false)
    await runQueued()
    expect(searches()).toEqual(['upc:000000000055'])
    const again = await refreshTidalSimilar(input, userId)
    expect(again.items[1]?.catalogMediaItemId).toBe(id)
    await runQueued()
    expect(searches()).toEqual(['upc:000000000055'])
  }, 30000)

  it('adds an existing shadow album from a legacy saved page with no requests to providers', async () => {
    const tidalId = '810004'
    const id = 'fixture-existing-shadow'
    const { editionId, records } = coreAlbum({
      tidalId,
      title: 'Tunnel Vision EP',
    })
    mockCore(records)
    await databaseClient.insert(schema.mediaItem).values({
      id,
      slug: id,
      title: 'Tunnel Vision EP',
      mediaType: 'album',
      inLibrary: false,
    })
    await databaseClient.insert(schema.album).values({ mediaItemId: id })
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'fixture-shadow-release',
          id,
          'musicbrainz',
          'release',
          editionId,
        ),
      )
    await databaseClient.insert(schema.tidalSimilar).values({
      mediaItemId: albumId,
      kind: 'album',
      readAt: new Date('2026-11-28'),
      items: similarSuggestions(
        'album',
        '800001',
        TidalSimilarDocumentSchema.parse(similarAlbums),
      ),
    })
    const input = { kind: 'albums', id: albumId, tidalId } satisfies Parameters<
      typeof addTidalSimilarToLibrary
    >[0]
    expect(await addTidalSimilarToLibrary(input)).toEqual({ id })
    expect(await addTidalSimilarToLibrary(input)).toEqual({ id })
    expect((await getTidalSimilar(input)).items[3]).toMatchObject({
      library: { id },
      libraryMatch: { basis: 'musicbrainz-core', value: editionId },
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('resolves a typed recording without Spotify or genre enrichment requests', async () => {
    const id = 'track-spotify-library'
    await databaseClient
      .update(schema.mediaItem)
      .set({ title: 'Afterhours Telex' })
      .where(eq(schema.mediaItem.id, id))
    const tidalId = '820002'
    const recording = coreId(820002)
    const code = isrc(2)
    mockProviders(similar([tidalTrack(tidalId, 'Afterhours Telex', code)]))
    mockCore(
      {
        ['tidal-track:' + tidalId]: {
          kind: 'identities',
          ids: [recording],
          truncated: false,
        },
        ['isrc:' + code]: {
          kind: 'identities',
          ids: [recording],
          truncated: false,
        },
        ['recording:' + recording]: {
          kind: 'recording',
          id: recording,
          name: 'Afterhours Telex',
          aliases: [],
          artists: ['Halcyon Grid', 'Vela Rooms'],
          durationMs: 348000,
          isrcs: [code],
          services: [
            { provider: 'tidal', id: tidalId },
            { provider: 'spotify', id: spotifyId(22) },
          ],
        },
      },
      'core-entities',
    )
    const input = { kind: 'tracks', id: trackId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const result = await refreshTidalSimilar(input, userId)
    expect(result.items[0]).toMatchObject({
      catalogMediaItemId: id,
      catalogCoreMatched: true,
      library: { id },
      libraryMatch: { basis: 'musicbrainz-core', value: recording },
    })
    expect(result.lookupJob).toBeNull()
    expect(request.mock.calls).toHaveLength(2)
    expect(searches()).toEqual([])
  }, 30000)
})

describe('TIDAL similar items in the request, with offline HTTP', () => {
  it('recovers only inactive, in-request Similar Tracks jobs', async () => {
    const old = new Date(Date.now() - 60 * 60_000)
    const read = {
      provider: 'tidal',
      scope: { mediaItemIds: [trackId], mediaType: 'track', limit: 1 },
      status: 'running',
      startedAt: old,
      updatedAt: old,
      options: { task: TIDAL_SIMILAR_TASK, kind: 'track' },
    } satisfies typeof schema.scrapeJob.$inferInsert
    await databaseClient.insert(schema.scrapeJob).values([
      { ...read, id: 'active', updatedAt: new Date() },
      { ...read, id: 'queued', status: 'queued' },
      { ...read, id: 'done', status: 'succeeded' },
      { ...read, id: 'album', options: { ...read.options, kind: 'album' } },
      {
        ...read,
        id: 'lookup',
        provider: 'spotify',
        options: { ...read.options, task: SPOTIFY_SIMILAR_LOOKUP_TASK },
      },
      {
        ...read,
        id: 'lastfm',
        provider: 'lastfm',
        options: { ...read.options, task: LASTFM_SIMILAR_TASK },
      },
      {
        ...read,
        id: 'tidal-hops',
        options: { ...read.options, task: TIDAL_SIMILAR_HOPS_TASK },
      },
      {
        ...read,
        id: 'lastfm-hops',
        provider: 'lastfm',
        options: { ...read.options, task: LASTFM_SIMILAR_HOPS_TASK },
      },
    ])
    await recoverInterruptedSimilarReads()
    const rows = await databaseClient.select().from(schema.scrapeJob)
    expect(
      Object.fromEntries(rows.map((row) => [row.id, row.status])),
    ).toMatchObject({
      active: 'running',
      queued: 'queued',
      done: 'succeeded',
      album: 'running',
      lookup: 'running',
      lastfm: 'failed',
      'tidal-hops': 'failed',
      'lastfm-hops': 'failed',
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('closes an abandoned read once, keeps its receipts and lets the next read finish', async () => {
    const input = { kind: 'tracks', id: trackId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const read = await refreshTidalSimilar(input, userId)
    if (!read.job) throw new Error('Missing read')
    const id = read.job.jobId
    const old = new Date(Date.now() - 60 * 60_000)
    await databaseClient.delete(schema.tidalSimilar)
    await databaseClient
      .update(schema.scrapeJob)
      .set({
        status: 'running',
        startedAt: old,
        updatedAt: old,
        finishedAt: null,
      })
      .where(eq(schema.scrapeJob.id, id))
    const calls = request.mock.calls.length
    // A new receipt still shows activity even if the stage has not changed.
    await recoverInterruptedSimilarReads()
    expect((await getJob(id))?.status).toBe('running')
    await databaseClient
      .update(schema.providerResponse)
      .set({ receivedAt: old })
      .where(eq(schema.providerResponse.jobId, id))
    const writer = await pool.connect()
    try {
      await writer.query('begin')
      await writer.query('select id from scrape_job where id = $1 for update', [
        id,
      ])
      await recoverInterruptedSimilarReads()
      expect((await getJob(id))?.status).toBe('running')
    } finally {
      await writer.query('rollback')
      writer.release()
    }
    await recoverInterruptedSimilarReads()
    await recoverInterruptedSimilarReads()
    const recovered = await getJob(id)
    expect(recovered?.status).toBe('failed')
    expect(recovered?.finishedAt).toBeTruthy()
    expect(recovered?.logs.filter((log) => log.level === 'error')).toHaveLength(
      1,
    )
    expect(recovered?.logs.at(-1)?.metadata).toMatchObject({
      reason: 'worker_interrupted',
    })
    const preview = await getTidalSimilar(input)
    expect(preview.job?.status).toBe('failed')
    expect(preview.items.map((item) => item.tidalId)).toEqual(
      read.items.map((item) => item.tidalId),
    )
    expect(request.mock.calls).toHaveLength(calls)
    const next = await refreshTidalSimilar(input, userId)
    expect(next.job?.jobId).not.toBe(id)
    expect(next.job?.status).toBe('succeeded')
  })

  it('shows the provider response while a playlist write holds the catalog lock', async () => {
    const input = { kind: 'tracks', id: trackId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const writer = await pool.connect()
    await writer.query('begin')
    await writer.query('select pg_advisory_xact_lock(614106)')
    catalogLockStatements = 0
    const refresh = refreshTidalSimilar(input, userId)
    try {
      await vi.waitFor(
        async () => {
          const captured = await databaseClient
            .select({ id: schema.providerResponse.id })
            .from(schema.providerResponse)
            .where(eq(schema.providerResponse.provider, 'tidal'))
          expect(captured).not.toHaveLength(0)
        },
        { timeout: 10_000 },
      )
      const preview = await getTidalSimilar(input)
      expect(preview.job?.status).toBe('running')
      expect(preview.readAt).toBeNull()
      expect(preview.items.map((item) => item.tidalId)).toEqual(
        similarTracks.data.map((row) => row.id),
      )
    } finally {
      await writer.query('rollback')
      writer.release()
      try {
        await refresh
        expect(catalogLockStatements).toBe(1)
      } finally {
        catalogLockStatements = undefined
      }
    }
    const saved = await getTidalSimilar(input)
    expect(saved.job?.status).toBe('succeeded')
    expect(saved.readAt).not.toBeNull()
    expect(saved.savedReadCreatedAt).toBe(saved.job?.createdAt)
    if (!saved.job) throw new Error('Expected a completed read')
    await databaseClient.delete(schema.tidalSimilar)
    const latest = eq(schema.scrapeJob.id, saved.job.jobId)
    await databaseClient
      .update(schema.scrapeJob)
      .set({ status: 'failed' })
      .where(latest)
    const failed = await getTidalSimilar(input)
    expect(failed.items.map((row) => row.tidalId)).toEqual(
      saved.items.map((row) => row.tidalId),
    )
    await databaseClient
      .update(schema.scrapeJob)
      .set({ status: 'cancelled' })
      .where(latest)
    expect((await getTidalSimilar(input)).items).toEqual([])
    await databaseClient
      .update(schema.scrapeJob)
      .set({ status: 'failed' })
      .where(latest)
    await databaseClient
      .update(schema.providerReference)
      .set({ externalId: '800009' })
      .where(eq(schema.providerReference.id, 'r3'))
    expect((await getTidalSimilar(input)).items).toEqual([])
    expect(tidalPaths()).toHaveLength(1)
  })

  it('presents saved results while a writer prevents linking a library match', async () => {
    const input = { kind: 'tracks', id: trackId } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const saved = await refreshTidalSimilar(input, userId)
    const first = saved.items[0]
    if (!first) throw new Error('Missing fixture track')
    await databaseClient
      .delete(schema.providerReference)
      .where(
        and(
          eq(schema.providerReference.mediaItemId, 'track-library'),
          eq(schema.providerReference.provider, 'tidal'),
        ),
      )
    const providerCalls = request.mock.calls.length
    const writer = await pool.connect()
    await writer.query('begin')
    await writer.query('select pg_advisory_xact_lock(614106)')
    const pending = getTidalSimilar(input)
    const deadline = new AbortController()
    try {
      const busy = await Promise.race([
        pending,
        delay(3_000, null, { signal: deadline.signal }),
      ])
      expect(busy?.readAt).toBe(saved.readAt)
      expect(busy?.items.map(({ tidalId }) => tidalId)).toEqual(
        saved.items.map(({ tidalId }) => tidalId),
      )
      expect(busy?.items[0]?.library?.id).toBe('track-library')
      expect((await getTidalTrackMatch('track-library')).match).toBeNull()
    } finally {
      deadline.abort()
      await writer.query('rollback')
      writer.release()
      await pending
    }
    await getTidalSimilar(input)
    expect((await getTidalTrackMatch('track-library')).match).toMatchObject({
      tidalTrackId: first.tidalId,
    })
    expect(request.mock.calls).toHaveLength(providerCalls)
  })

  it('recovers earlier lists without replacing choices or choosing between editions', async () => {
    const recorded = await refreshTidalSimilar(
      { kind: 'tracks', id: trackId },
      userId,
    )
    const first = recorded.items[0]
    if (!first) throw new Error('Missing fixture track')
    const readMatch = async () =>
      (await getTidalTrackMatch('track-library')).match
    const clear = () =>
      databaseClient
        .delete(schema.providerReference)
        .where(
          and(
            eq(schema.providerReference.mediaItemId, 'track-library'),
            eq(schema.providerReference.provider, 'tidal'),
          ),
        )
    await clear()
    expect(await readMatch()).toBeNull()
    await getTidalSimilar({ kind: 'tracks', id: trackId })
    expect(await readMatch()).toMatchObject({ tidalTrackId: first.tidalId })
    await clear()
    await databaseClient
      .update(schema.tidalSimilar)
      .set({ items: [], scrapeJobId: null })
      .where(eq(schema.tidalSimilar.mediaItemId, trackId))
    expect(
      (await repairTidalSimilarReferences(databaseClient, false)).writes,
    ).toBeGreaterThan(0)
    expect(await readMatch()).toBeNull()
    await repairTidalSimilarReferences(databaseClient, true)
    expect(await readMatch()).toMatchObject({
      tidalTrackId: first.tidalId,
      source: 'tidal-similar',
    })
    expect(
      (await repairTidalSimilarReferences(databaseClient, true)).writes,
    ).toBe(0)
    await clear()
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'other-edition',
          'track-unmatched',
          'spotify',
          'isrc',
          isrc(1),
        ),
      )
    await repairTidalSimilarReferences(databaseClient, true)
    expect(await readMatch()).toBeNull()
    await databaseClient
      .delete(schema.providerReference)
      .where(eq(schema.providerReference.id, 'other-edition'))
    await databaseClient
      .update(schema.tidalSimilar)
      .set({
        items: [{ ...first, tidalId: '99999', catalogMediaItemId: undefined }],
      })
      .where(eq(schema.tidalSimilar.mediaItemId, trackId))
    expect(
      (await repairTidalSimilarReferences(databaseClient, true)).disputedCodes,
    ).toBe(1)
    expect(await readMatch()).toBeNull()
  })

  it('reads similar albums, maps them to the library and Spotify, and keeps the responses', async () => {
    await databaseClient.insert(schema.tag).values([
      {
        id: 'fixture-album-genre',
        mediaType: 'album',
        name: 'Synth Pop',
        kind: 'genre',
      },
      {
        id: 'fixture-hidden-genre',
        mediaType: 'album',
        name: 'Hidden Genre',
        kind: 'genre',
        hidden: true,
      },
      {
        id: 'fixture-collection-tag',
        mediaType: 'album',
        name: 'Do not include',
        kind: 'general',
      },
    ])
    await databaseClient
      .insert(schema.mediaItemTag)
      .values(
        [
          'fixture-album-genre',
          'fixture-hidden-genre',
          'fixture-collection-tag',
        ].map((tagId) => ({ mediaItemId: 'album-library', tagId })),
      )
    const read = await refreshTidalSimilar(
      { kind: 'albums', id: albumId },
      userId,
    )
    // The TIDAL read is done; only the Spotify lookup is queued.
    expect(read).toMatchObject({
      kind: 'album',
      matched: true,
      readAt: expect.any(String),
      job: { status: 'succeeded', steps: ['tidal'] },
      lookupJob: { status: 'queued' },
      lookupJobs: { sonovault: null, spotify: { status: 'queued' } },
    })
    expect(read.items).toHaveLength(4)
    expect(read.items[0]).toMatchObject({
      genres: ['Synth Pop'],
      genreSource: 'library',
    })
    expect(read.items[2]).toMatchObject({
      genres: ['Ambient'],
      genreSource: 'tidal',
    })
    expect(read.items[3]).toMatchObject({ genres: [], genreSource: null })
    await runQueued()
    const result = await getTidalSimilar({ kind: 'albums', id: albumId })
    expect(result.job?.status).toBe('succeeded')
    expect(result.lookupJob?.status).toBe('succeeded')
    expect(result.readAt).toEqual(expect.any(String))
    expect(
      result.items.map(({ tidalId, state, artists }) => ({
        tidalId,
        state,
        artists,
      })),
    ).toEqual([
      { tidalId: '810001', state: 'library', artists: ['Halcyon Grid'] },
      { tidalId: '810002', state: 'spotify', artists: ['Halcyon Grid'] },
      { tidalId: '810003', state: 'none', artists: ['Halcyon Grid'] },
      { tidalId: '810004', state: 'unsearched', artists: ['Halcyon Grid'] },
    ])
    expect(result.items[0]?.library).toEqual({
      id: 'album-library',
      title: 'Pressure Systems',
      artworkUrl: null,
      spotifyId: spotifyId(31),
      album: null,
      albumName: null,
      trackCount: 9,
    })
    expect(
      (await getTidalSimilar({ kind: 'albums', id: 'album-library' })).matched,
    ).toBe(true)
    expect(
      await databaseClient.query.providerReference.findFirst({
        where: and(
          eq(schema.providerReference.mediaItemId, 'album-library'),
          eq(schema.providerReference.referenceType, 'album'),
          eq(schema.providerReference.provider, 'tidal'),
        ),
      }),
    ).toMatchObject({ externalId: '810001' })
    expect(result.items[0]?.libraryMatch).toEqual({
      basis: 'upc',
      value: '000000000031',
    })
    expect(result.items[1]?.spotify).toEqual({
      spotifyId: spotifyId(48),
      url: `https://open.spotify.com/album/${spotifyId(48)}`,
      title: 'Night Shift Utopia',
      artists: ['Vela Rooms'],
      albumName: null,
      spotifyAlbumId: spotifyId(48),
      artworkUrl: 'https://i.scdn.co/image/fixture48',
      durationSec: null,
      trackCount: 9,
      genres: ['House', 'Deep House'],
    })
    expect(result.items[1]).toMatchObject({
      genres: ['House', 'Deep House'],
      genreSource: 'spotify',
    })
    expect(result.items[2]).toMatchObject({
      url: 'https://tidal.com/browse/album/810003',
      spotify: null,
      library: null,
    })
    // The library album and the album without a barcode are not searched;
    // a UPC is searched as TIDAL wrote it.
    expect(searches()).toEqual(['upc:0000000000048', 'upc:000000000055'])

    if (!result.job || !result.lookupJob) throw new Error('Missing jobs')
    const job = await getJob(result.job.jobId)
    expect(job?.provider).toBe('tidal')
    expect(job?.scope).toEqual({
      mediaType: 'album',
      mediaItemIds: [albumId],
      limit: 1,
    })
    const tidalResponses = await readProviderResponseAttempt({
      jobId: result.job.jobId,
      attempt: 1,
    })
    expect(tidalResponses.map(({ capture }) => capture.request.url)).toEqual([
      'https://openapi.tidal.com/v2/albums/800001/relationships/similarAlbums',
    ])
    const lookupJob = await getJob(result.lookupJob.jobId)
    expect(lookupJob?.provider).toBe('spotify')
    const spotifyResponses = await readProviderResponseAttempt({
      jobId: result.lookupJob.jobId,
      attempt: 1,
    })
    expect(spotifyResponses).toHaveLength(2)
    expect(JSON.stringify([tidalResponses, spotifyResponses])).not.toMatch(
      /offline-fixture-(secret|token)|offline-spotify-secret|fake-access-token/,
    )

    const jobs = await databaseClient
      .select({
        provider: schema.scrapeJob.provider,
        options: schema.scrapeJob.options,
      })
      .from(schema.scrapeJob)
      .where(
        inArray(schema.scrapeJob.id, [
          result.job.jobId,
          result.lookupJob.jobId,
        ]),
      )
    const tidalJob = jobs.find(({ provider }) => provider === 'tidal')
    const spotifyJob = jobs.find(({ provider }) => provider === 'spotify')
    if (!tidalJob || !spotifyJob) throw new Error('Missing jobs')
    const tidalReplay = await replayProviderTask(
      TIDAL_SIMILAR_TASK,
      'tidal',
      ProviderTaskReplayStepsSchema.parse(tidalJob.options.providerReplaySteps),
      tidalResponses.map(({ capture }) => capture),
    )
    expect(tidalReplay).toEqual([
      expect.arrayContaining([expect.objectContaining({ tidalId: '810001' })]),
    ])
    const spotifyReplay = await replayProviderTask(
      SPOTIFY_SIMILAR_LOOKUP_TASK,
      'spotify',
      ProviderTaskReplayStepsSchema.parse(
        spotifyJob.options.providerReplaySteps,
      ),
      spotifyResponses.map(({ capture }) => capture),
    )
    expect(spotifyReplay).toHaveLength(2)
  }, 30000)

  it('uses exact Spotify album membership and separately identifies artist genres', async () => {
    await databaseClient.insert(schema.artist).values({
      id: 'fixture-artist',
      name: 'Halcyon Grid',
    })
    await databaseClient.insert(schema.artistProviderSnapshot).values({
      id: 'fixture-artist-snapshot',
      artistId: 'fixture-artist',
      provider: 'fixture',
      payload: {},
      normalizedData: { tags: ['Acid House', 'Not a genre'] },
    })
    await databaseClient.insert(schema.artistProviderCurrentState).values({
      artistId: 'fixture-artist',
      provider: 'fixture',
      latestSnapshotId: 'fixture-artist-snapshot',
    })
    await databaseClient.insert(schema.tag).values([
      {
        id: 'fixture-artist-genre',
        mediaType: 'album',
        name: 'Acid House',
        kind: 'genre',
      },
      {
        id: 'fixture-artist-tag',
        mediaType: 'album',
        name: 'Not a genre',
        kind: 'general',
      },
      {
        id: 'fixture-track-genre',
        mediaType: 'album',
        name: 'Deep House',
        kind: 'subgenre',
      },
      {
        id: 'fixture-unverified-genre',
        mediaType: 'album',
        name: 'Unverified',
        kind: 'genre',
      },
    ])
    await databaseClient
      .update(schema.libraryTrack)
      .set({ spotifyAlbumId: spotifyId(48) })
      .where(eq(schema.libraryTrack.mediaItemId, 'track-library'))
    await databaseClient.insert(schema.trackTag).values([
      {
        mediaItemId: 'track-library',
        tagId: 'fixture-track-genre',
        sonovault: true,
        verified: true,
      },
      {
        mediaItemId: 'track-library',
        tagId: 'fixture-unverified-genre',
        sonovault: true,
        verified: false,
      },
    ])
    await refreshTidalSimilar({ kind: 'albums', id: albumId }, userId)
    await runQueued()
    // Lookup results saved before genre hydration have no genres property.
    await databaseClient
      .update(schema.spotifyCodeLookup)
      .set({ result: sql`${schema.spotifyCodeLookup.result} - 'genres'` })
      .where(eq(schema.spotifyCodeLookup.code, '48'))
    const result = await getTidalSimilar({ kind: 'albums', id: albumId })
    expect(result.items[1]).toMatchObject({
      state: 'spotify',
      genres: ['Deep House'],
      genreSource: 'album-tracks',
      genreArtist: null,
    })
    expect(result.items[3]).toMatchObject({
      genres: ['Acid House'],
      genreSource: 'artist',
      genreArtist: { id: 'fixture-artist', name: 'Halcyon Grid' },
    })
    // A TIDAL reference without a barcode still marks the suggestion as saved.
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'fixture-tidal-only',
          'album-unmatched',
          'tidal',
          'album',
          '810004',
        ),
      )
    const added = await getTidalSimilar({ kind: 'albums', id: albumId })
    expect(added.items[3]).toMatchObject({
      state: 'library',
      library: { id: 'album-unmatched' },
      genres: ['Acid House'],
      genreSource: 'artist',
    })
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'fixture-tidal-no-upc',
          'album-unmatched',
          'tidal',
          'album',
          '810002',
        ),
      )
    await databaseClient
      .delete(schema.spotifyCodeLookup)
      .where(eq(schema.spotifyCodeLookup.code, '48'))
    expect(
      await suggestionsNeedingSpotify(
        databaseClient,
        'album',
        result.items.filter(({ tidalId }) => tidalId === '810002'),
      ),
    ).toEqual([])
  }, 30000)

  it('reads Browse metadata for library tracks and discoveries in one batch', async () => {
    const libraryId = 'track-library'
    const discoveryId = 'track-unmatched'
    const playlist = { id: 'fixture-playlist', name: 'Late Night' }
    const dateAdded = '2024-02-03T04:05:06.789Z'
    const listenedAt = new Date('2023-10-05T11:21:34.000Z')
    const scrobbleName = {
      username: 'fixture-listener',
      artistKey: 'fixture-artist',
      trackKey: 'fixture-track',
    }
    await databaseClient
      .update(schema.mediaItem)
      .set({ inLibrary: false })
      .where(eq(schema.mediaItem.id, discoveryId))
    await databaseClient
      .update(schema.libraryTrack)
      .set({
        dateAdded: new Date(dateAdded),
        scrobbleCount: 3,
        lastListenedAt: listenedAt,
      })
      .where(inArray(schema.libraryTrack.mediaItemId, [libraryId, discoveryId]))
    await databaseClient
      .insert(schema.playlist)
      .values({ ...playlist, kind: 'playlist' })
    await databaseClient.insert(schema.playlistItem).values([
      { playlistId: playlist.id, mediaItemId: libraryId },
      {
        playlistId: playlist.id,
        mediaItemId: discoveryId,
        admitsToLibrary: false,
      },
    ])
    await databaseClient.insert(schema.trackFact).values({
      mediaItemId: libraryId,
      provider: 'sonovault',
      bpm: 113.5,
      keyCamelot: '7B',
      verified: true,
      fetchedAt: new Date(dateAdded),
    })
    await databaseClient.insert(schema.tag).values([
      { id: 'fixture-child', mediaType: 'album', name: 'Deep House' },
      { id: 'fixture-ancestor', mediaType: 'album', name: 'House' },
      { id: 'fixture-alias', mediaType: 'album', name: 'Former House' },
    ])
    await databaseClient.insert(schema.tagAlias).values({
      sourceTagId: 'fixture-alias',
      targetTagId: 'fixture-ancestor',
    })
    await databaseClient.insert(schema.tagAncestor).values({
      mediaType: 'album',
      descendantKey: 'deep house',
      ancestorKey: 'house',
    })
    await databaseClient.insert(schema.trackTag).values({
      mediaItemId: libraryId,
      tagId: 'fixture-child',
      owner: 'added',
    })
    await databaseClient.insert(schema.lastfmScrobble).values({
      ...scrobbleName,
      id: 'fixture-listen',
      artistName: 'Fixture artist',
      trackName: 'Fixture track',
      listenedAt,
    })
    await databaseClient.insert(schema.lastfmTrackLink).values({
      ...scrobbleName,
      trackMediaItemId: libraryId,
      strategy: 'exact',
    })

    const trackIds = [libraryId, discoveryId, trackId]
    const browseTracks = await loadTracks(trackIds)
    expect(browseTracks).toHaveLength(trackIds.length)
    const headers = await similarTrackDetails(databaseClient, trackIds)
    expect(headers.get(libraryId)?.browseMetadata).toBeUndefined()
    expect(headers.get(libraryId)).toMatchObject({
      dateAdded,
      playlists: [playlist],
      scrobbles: 3,
    })
    const reads = vi.spyOn(databaseClient, 'execute')
    const similarTracks = await similarTrackDetails(
      databaseClient,
      trackIds,
      true,
    )
    const statementCount = reads.mock.calls.length
    reads.mockRestore()
    expect(statementCount).toBe(1)
    expect(similarTracks.get(libraryId)).toMatchObject({
      browseMetadata: true,
      inLibrary: true,
      dateAdded,
      playlists: [playlist],
      scrobbles: 3,
      bpm: 113.5,
      musicalKey: '7B',
      lastListenedAt: listenedAt.toISOString(),
      listeningTimes: [listenedAt.getTime()],
      tagFilterNames: {
        'deep house': {
          matches: ['deep house', 'former house', 'house'],
          suggestedParents: ['house'],
        },
      },
    })
    expect(similarTracks.get(discoveryId)).toMatchObject({
      inLibrary: false,
      dateAdded: null,
      playlists: [playlist],
      scrobbles: 3,
    })
    expect(similarTracks.get(trackId)).toMatchObject({
      browseMetadata: true,
      playlists: [],
      scrobbles: 0,
      listeningTimes: [],
      tagFilterNames: {},
    })
    for (const {
      id,
      dateAdded,
      playlists,
      scrobbles,
      bpm,
      musicalKey,
      lastListenedAt,
      sources,
      providers,
      trackTags,
      albumTags,
      artistTags,
    } of browseTracks) {
      expect(similarTracks.get(id)).toMatchObject({
        dateAdded,
        playlists,
        scrobbles,
        bpm,
        musicalKey,
        lastListenedAt,
        sources,
        providers,
        trackTags,
        albumTags,
        artistTags,
      })
    }
  })

  it('chooses Spotify tracks by library, then the earliest release that is not a compilation', async () => {
    const shadowTrack = await databaseClient.transaction((tx) =>
      observeCatalogMedia(
        tx,
        {
          kind: 'track',
          title: 'Spotify 33',
          provider: 'spotify',
          referenceType: 'track',
          externalId: spotifyId(33),
        },
        {
          provider: 'spotify',
          operation: 'playback-queue',
          occurrenceKey: 'sparse-33',
        },
      ),
    )
    await refreshTidalSimilar({ kind: 'tracks', id: trackId }, userId)
    await runQueued()
    const result = await getTidalSimilar({ kind: 'tracks', id: trackId })
    expect(
      result.items.map(({ title, state, library, spotify }) => ({
        title,
        state,
        library: library?.id ?? null,
        spotify: spotify?.spotifyId ?? null,
      })),
    ).toEqual([
      {
        title: 'Glass Arcade',
        state: 'library',
        library: 'track-library',
        spotify: null,
      },
      {
        title: 'Afterhours Telex',
        state: 'library',
        library: 'track-spotify-library',
        spotify: spotifyId(22),
      },
      {
        title: 'Halogen',
        state: 'spotify',
        library: null,
        spotify: spotifyId(33),
      },
      {
        title: 'Lantern Code',
        state: 'none',
        library: null,
        spotify: null,
      },
    ])
    expect(result.items[1]?.artists).toEqual(['Halcyon Grid', 'Vela Rooms'])
    expect((await getTidalTrackMatch('track-library')).match).toMatchObject({
      tidalTrackId: result.items[0]?.tidalId,
      source: 'tidal-similar',
    })
    expect(result.items[0]?.libraryMatch).toEqual({
      basis: 'isrc',
      value: isrc(1),
    })
    expect(result.items[1]?.libraryMatch).toEqual({
      basis: 'isrc',
      value: isrc(2),
    })
    expect(result.items[2]?.durationSec).toBe(348)
    const [release] = await databaseClient
      .select({
        title: schema.mediaItem.title,
        inLibrary: schema.mediaItem.inLibrary,
        artworkUrl: schema.mediaItem.artworkUrl,
        spotifyUrl: schema.album.spotifyUrl,
      })
      .from(schema.libraryTrack)
      .innerJoin(
        schema.album,
        eq(schema.album.mediaItemId, schema.libraryTrack.albumMediaItemId),
      )
      .innerJoin(
        schema.mediaItem,
        eq(schema.mediaItem.id, schema.album.mediaItemId),
      )
      .where(eq(schema.libraryTrack.mediaItemId, shadowTrack))
    expect(release).toEqual({
      title: 'Release 33',
      inLibrary: false,
      artworkUrl: 'https://i.scdn.co/image/fixture33',
      spotifyUrl: `https://open.spotify.com/album/${spotifyId(133)}`,
    })
    const occurrences = await databaseClient
      .select({
        kind: schema.catalogObservation.targetKind,
        responseId: schema.catalogObservation.responseId,
      })
      .from(schema.catalogObservation)
      .where(eq(schema.catalogObservation.operation, 'spotify-code-search'))
    expect(occurrences).toEqual(
      expect.arrayContaining([
        { kind: 'album', responseId: expect.any(String) },
        { kind: 'track', responseId: expect.any(String) },
      ]),
    )
    expect(searches()).toEqual([
      `isrc:${isrc(2)}`,
      `isrc:${isrc(3)}`,
      `isrc:${isrc(4)}`,
    ])

    // A second read searches Spotify only for what it has not searched.
    request.mockClear()
    await refreshTidalSimilar({ kind: 'tracks', id: trackId }, userId)
    await runQueued()
    expect(searches()).toEqual([])
    const again = await getTidalSimilar({ kind: 'tracks', id: trackId })
    expect(again.items.map(({ state }) => state)).toEqual([
      'library',
      'library',
      'spotify',
      'none',
    ])
    expect(again.items[0]?.track?.browseMetadata).toBeUndefined()
    request.mockClear()
    const browse = await getTidalSimilar({
      kind: 'tracks',
      id: trackId,
      browse: true,
    })
    expect(browse.items.map(({ tidalId }) => tidalId)).toEqual(
      again.items.map(({ tidalId }) => tidalId),
    )
    expect(browse.items[0]?.track?.browseMetadata).toBe(true)
    expect(request).not.toHaveBeenCalled()
  }, 30000)

  it('leaves suggestions unsearched when Spotify cannot search', async () => {
    spotifyMarket = undefined
    await refreshTidalSimilar({ kind: 'albums', id: albumId }, userId)
    await runQueued()
    const result = await getTidalSimilar({ kind: 'albums', id: albumId })
    expect(result.lookupJob).toBeNull()
    expect(result.items.map(({ state }) => state)).toEqual([
      'library',
      'unsearched',
      'unsearched',
      'unsearched',
    ])
    if (!result.job) throw new Error('Missing job')
    const [log] = await databaseClient
      .select({ message: schema.scrapeJobLog.message })
      .from(schema.scrapeJobLog)
      .where(eq(schema.scrapeJobLog.jobId, result.job.jobId))
      .orderBy(schema.scrapeJobLog.createdAt)
      .then((rows) => rows.slice(-1))
    expect(log?.message).toMatch(/Not looked up on Spotify/)
    expect(searches()).toEqual([])
  }, 30000)

  it('matches an item not matched yet in the request', async () => {
    const track = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-unmatched' },
      userId,
    ).catch((error: unknown) => error)
    // The track has no ISRC, so it cannot be matched.
    expect(track).toMatchObject({
      response: { statusCode: 409 },
    })
    await expect(
      refreshTidalSimilar({ kind: 'albums', id: 'album-unmatched' }, userId),
    ).rejects.toMatchObject({ response: { statusCode: 409 } })

    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference('r5', 'album-unmatched', 'spotify', 'upc', '000000000066'),
      )
    const album = await refreshTidalSimilar(
      { kind: 'albums', id: 'album-unmatched' },
      userId,
    )
    expect(album).toMatchObject({
      matched: false,
      matchJob: {
        status: 'failed',
        errorMessage: expect.stringMatching(/no album with this UPC/),
      },
      job: null,
      items: [],
    })
    expect(
      await databaseClient
        .select({ status: schema.scrapeJob.status })
        .from(schema.scrapeJob)
        .where(eq(schema.scrapeJob.status, 'queued')),
    ).toEqual([])
    await expect(
      getTidalSimilar({ kind: 'albums', id: trackId }),
    ).rejects.toMatchObject({ response: { statusCode: 404 } })
  })
})

describe('the TIDAL ID of a similar-tracks read (SONO-27)', () => {
  it('reads with the TIDAL match and says so', async () => {
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: trackId },
      userId,
    )
    expect(result.source).toEqual({
      kind: 'tidal',
      tidalId: '800002',
      jobId: null,
    })
    expect(tidalPaths()).toEqual([
      '/v2/tracks/800002/relationships/similarTracks',
    ])
  })

  it('reads a track with a verified Sonovault TIDAL ID without matching it first', async () => {
    await databaseClient
      .insert(schema.providerReference)
      .values(sonovaultTidal('s1', 'track-sonovault', '800002', true))
    const before = await getTidalSimilar({
      kind: 'tracks',
      id: 'track-sonovault',
    })
    // The tab reads it as it does a matched track.
    expect(before).toMatchObject({ matched: true, job: null, source: null })
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(tidalPaths()).toEqual([
      '/v2/tracks/800002/relationships/similarTracks',
    ])
    expect(
      await similarJobs(TIDAL_TRACK_MATCH_TASK, 'trackId', 'track-sonovault'),
    ).toEqual([])
    expect(result).toMatchObject({
      matched: true,
      matchJob: null,
      job: { status: 'succeeded' },
      source: {
        kind: 'sonovault',
        tidalId: '800002',
        jobId: 'fixture-sonovault-job',
      },
    })
    expect(result.items).toHaveLength(4)
    if (!result.job) throw new Error('Missing job')
    const responses = await readProviderResponseAttempt({
      jobId: result.job.jobId,
      attempt: 1,
    })
    expect(responses.map(({ capture }) => capture.request.url)).toEqual([
      'https://openapi.tidal.com/v2/tracks/800002/relationships/similarTracks',
    ])
    const [log] = await databaseClient
      .select({ message: schema.scrapeJobLog.message })
      .from(schema.scrapeJobLog)
      .where(eq(schema.scrapeJobLog.jobId, result.job.jobId))
      .orderBy(schema.scrapeJobLog.createdAt)
      .then((rows) => rows.slice(-1))
    expect(log?.message).toMatch(/with the TIDAL ID from Sonovault/)
  })

  it('reuses a unique EAN owner for Similar Albums and leaves conflicting barcode owners unresolved', async () => {
    const owners = () =>
      libraryItemsByCode(databaseClient, 'album', ['123456789012'])
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference('saved-ean', albumId, 'spotify', 'ean', '0123456789012'),
      )
    expect((await owners()).items.get('123456789012')?.id).toBe(albumId)
    await databaseClient
      .insert(schema.providerReference)
      .values(
        reference(
          'another-upc',
          'album-library',
          'spotify',
          'upc',
          '123456789012',
        ),
      )
    const unresolved = await owners()
    expect(unresolved.items.has('123456789012')).toBe(false)
    expect(unresolved.ambiguous.has('123456789012')).toBe(true)
  })

  it('leaves competing verified TIDAL links unresolved and honors a native rejection', async () => {
    const target = {
      kind: 'tracks',
      id: 'track-sonovault',
    } satisfies Parameters<typeof getTidalSimilar>[0]
    await databaseClient
      .insert(schema.providerReference)
      .values([
        sonovaultTidal('s1', target.id, '800002', true),
        sonovaultTidal('s2', target.id, '899999', true),
      ])
    expect((await getTidalSimilar(target)).matched).toBe(false)
    await databaseClient
      .delete(schema.providerReference)
      .where(eq(schema.providerReference.id, 's2'))
    await databaseClient.insert(schema.providerReference).values(
      reference('rejected-tidal', target.id, 'tidal', 'track', '800002', {
        rejected: 'true',
      }),
    )
    expect((await getTidalSimilar(target)).matched).toBe(false)
    expect(tidalPaths()).toEqual([])
  })

  it('requires one native seed at the best priority before opening Similar', async () => {
    await databaseClient
      .insert(schema.providerReference)
      .values([
        reference('tidal-a', 'track-sonovault', 'tidal', 'track', '800002'),
        reference('tidal-b', 'track-sonovault', 'tidal', 'track', '899999'),
        sonovaultTidal('s1', 'track-sonovault', '899999', true),
      ])
    expect(
      (await getTidalSimilar({ kind: 'tracks', id: 'track-sonovault' }))
        .matched,
    ).toBe(false)
  })

  it('matches first when the Sonovault record is not verified', async () => {
    await databaseClient
      .insert(schema.providerReference)
      .values(sonovaultTidal('s1', 'track-sonovault', '800002', false))
    const before = await getTidalSimilar({
      kind: 'tracks',
      id: 'track-sonovault',
    })
    expect(before.matched).toBe(false)
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(tidalPaths()).toEqual([`/v2/tracks?isrc=${isrc(60)}`])
    expect(result).toMatchObject({
      matched: true,
      matchJob: { status: 'succeeded' },
      job: null,
    })
  })

  it("prefers the owner's TIDAL choice to Sonovault's", async () => {
    await databaseClient.insert(schema.providerReference).values([
      reference('r6', 'track-sonovault', 'tidal', 'track', '800002', {
        source: 'tidal-track-match',
        matchReason: 'manual',
        jobId: 'fixture-review-job',
        recordedAt: '2026-01-01T00:00:00.000Z',
      }),
      sonovaultTidal('s1', 'track-sonovault', '899999', true),
    ])
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(tidalPaths()).toEqual([
      '/v2/tracks/800002/relationships/similarTracks',
    ])
    expect(result.source).toEqual({
      kind: 'tidal',
      tidalId: '800002',
      jobId: 'fixture-review-job',
    })
  })

  it('matches and reads once when TIDAL does not know the Sonovault ID, and keeps off that ID until the record changes', async () => {
    await databaseClient
      .insert(schema.providerReference)
      .values(sonovaultTidal('s1', 'track-sonovault', '899999', true))
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(tidalPaths()).toEqual([
      '/v2/tracks/899999/relationships/similarTracks',
      `/v2/tracks?isrc=${isrc(60)}`,
      '/v2/tracks/800002/relationships/similarTracks',
    ])
    expect(result).toMatchObject({
      matched: true,
      matchJob: { status: 'succeeded' },
      job: { status: 'succeeded' },
      source: { kind: 'tidal', tidalId: '800002' },
    })
    expect(result.items).toHaveLength(4)
    const reads = await similarJobs(
      TIDAL_SIMILAR_TASK,
      'itemId',
      'track-sonovault',
    )
    expect(
      reads.map(({ status, options }) => [
        status,
        options.tidalId,
        options.tidalIdDead ?? null,
      ]),
    ).toEqual([
      ['succeeded', '899999', true],
      ['succeeded', '800002', null],
    ])
    // A missing ID is not a TIDAL failure.
    const [gate] = await databaseClient
      .select({ failureCount: schema.providerRequestState.failureCount })
      .from(schema.providerRequestState)
      .where(eq(schema.providerRequestState.provider, 'tidal'))
    expect(gate?.failureCount ?? 0).toBe(0)
  }, 30000)

  it('does not try a dead Sonovault ID again until its record is refreshed', async () => {
    await databaseClient
      .update(schema.libraryTrack)
      .set({ isrc: isrc(61) })
      .where(eq(schema.libraryTrack.mediaItemId, 'track-sonovault'))
    await databaseClient
      .insert(schema.providerReference)
      .values(sonovaultTidal('s1', 'track-sonovault', '899999', true))
    // TIDAL has no track for the ISRC either.
    const first = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(first.matched).toBe(false)
    expect(tidalPaths()).toEqual([
      '/v2/tracks/899999/relationships/similarTracks',
      `/v2/tracks?isrc=${isrc(61)}`,
    ])
    request.mockClear()
    await refreshTidalSimilar({ kind: 'tracks', id: 'track-sonovault' }, userId)
    expect(tidalPaths()).toEqual([`/v2/tracks?isrc=${isrc(61)}`])

    // A refreshed record is a new response: its ID is tried again.
    await databaseClient
      .update(schema.providerReference)
      .set({
        metadata: sonovaultTidal(
          's1',
          'track-sonovault',
          '899999',
          true,
          'fixture-sonovault-response-2',
        ).metadata,
      })
      .where(eq(schema.providerReference.id, 's1'))
    request.mockClear()
    await refreshTidalSimilar({ kind: 'tracks', id: 'track-sonovault' }, userId)
    expect(tidalPaths()[0]).toBe(
      '/v2/tracks/899999/relationships/similarTracks',
    )
  }, 30000)
})

describe('why a track is not matched on TIDAL', () => {
  it('counts the TIDAL tracks waiting for review until the owner chooses one', async () => {
    await databaseClient.insert(schema.mediaItem).values({
      id: 'track-review',
      slug: 'track-review',
      title: 'Twin Signal',
      mediaType: 'track',
    })
    await databaseClient
      .insert(schema.libraryTrack)
      .values({ mediaItemId: 'track-review', isrc: isrc(62) })
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-review' },
      userId,
    )
    expect(tidalPaths()).toEqual([`/v2/tracks?isrc=${isrc(62)}`])
    expect(result).toMatchObject({
      matched: false,
      matchJob: { status: 'succeeded' },
      unmatched: { reason: 'review', candidateCount: 2 },
      job: null,
    })
    const review = await getTidalTrackMatch('track-review')
    if (!review.job) throw new Error('Missing match job')
    await acceptTidalTrackMatch({
      trackId: 'track-review',
      jobId: review.job.jobId,
      tidalTrackId: '800004',
    })
    // Matched and not read yet: the tab reads it next.
    expect(
      await getTidalSimilar({ kind: 'tracks', id: 'track-review' }),
    ).toMatchObject({ matched: true, unmatched: null, job: null, readAt: null })
  })

  it('says when a track has no ISRC or TIDAL has no track with it', async () => {
    expect(
      await getTidalSimilar({ kind: 'tracks', id: 'track-unmatched' }),
    ).toMatchObject({
      matched: false,
      matchJob: null,
      unmatched: { reason: 'no-isrc' },
    })
    await databaseClient
      .update(schema.libraryTrack)
      .set({ isrc: isrc(61) })
      .where(eq(schema.libraryTrack.mediaItemId, 'track-sonovault'))
    expect(
      await getTidalSimilar({ kind: 'tracks', id: 'track-sonovault' }),
    ).toMatchObject({ matched: false, matchJob: null, unmatched: null })
    const result = await refreshTidalSimilar(
      { kind: 'tracks', id: 'track-sonovault' },
      userId,
    )
    expect(result).toMatchObject({
      matched: false,
      matchJob: { status: 'failed' },
      unmatched: { reason: 'not-found', isrc: isrc(61) },
    })
    expect(
      (await getTidalSimilar({ kind: 'albums', id: 'album-unmatched' }))
        .unmatched,
    ).toBeNull()
  })
})

/** Similar track `n` of a paged list, with its own ISRC. */
const pagedTrack = (n: number) =>
  tidalTrack(String(830000 + n), `Paged Track ${n}`, isrc(300 + n))
const numbered = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => from + index)

/**
 * Serves the seed's similar tracks as pages of `sizes` tracks, numbered on
 * across pages; page n + 1 is behind cursor `cursor-n`. `endless` offers a
 * next cursor on every page; `failing` answers one page with an error.
 */
function serveTrackPages(
  sizes: readonly number[],
  options: {
    endless?: boolean
    failing?: { page: number; status: number }
  } = {},
) {
  seedTrackPages = (cursor) => {
    const page = cursor === null ? 1 : Number(cursor.replace('cursor-', '')) + 1
    const { failing } = options
    if (failing?.page === page)
      return Response.json(
        { errors: [{ status: String(failing.status) }] },
        { status: failing.status },
      )
    const offset = sizes.slice(0, page - 1).reduce((sum, n) => sum + n, 0)
    const next =
      page < sizes.length || options.endless ? `cursor-${page}` : null
    return Response.json({
      ...similar(numbered(offset + 1, sizes[page - 1] ?? 0).map(pagedTrack)),
      links: next
        ? {
            self: '/similar',
            next: `/tracks/800002/relationships/similarTracks?page%5Bcursor%5D=${next}`,
            meta: { nextCursor: next },
          }
        : { self: '/similar' },
    })
  }
}

/** The `page[cursor]` of each similar-tracks request for the seed, in order. */
const seedPageCursors = () =>
  request.mock.calls.flatMap(([input]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return url.pathname === '/v2/tracks/800002/relationships/similarTracks'
      ? [url.searchParams.get('page[cursor]')]
      : []
  })

/** The seed's TIDAL read job, its stored TIDAL responses and its last log. */
async function pagedRead(jobId: string) {
  const [job] = await databaseClient
    .select({ options: schema.scrapeJob.options })
    .from(schema.scrapeJob)
    .where(eq(schema.scrapeJob.id, jobId))
  if (!job) throw new Error('Missing TIDAL similar job')
  const responses = await readProviderResponseAttempt({
    jobId,
    attempt: 1,
    provider: 'tidal',
  })
  const logs = await databaseClient
    .select({ message: schema.scrapeJobLog.message })
    .from(schema.scrapeJobLog)
    .where(eq(schema.scrapeJobLog.jobId, jobId))
    .orderBy(schema.scrapeJobLog.createdAt)
  return {
    options: job.options,
    responses: responses.map(({ capture }) => capture),
    message: logs.at(-1)?.message ?? '',
  }
}

/** The IDs a stored TIDAL similar response lists, in its order. */
function listedIds(body: ProviderResponseBody) {
  if (body.state !== 'captured') throw new Error('Expected a captured response')
  return TidalSimilarDocumentSchema.parse(JSON.parse(body.text)).data.map(
    ({ id }) => id,
  )
}

describe('similar tracks over several TIDAL pages', () => {
  const input = { kind: 'tracks', id: trackId } satisfies Parameters<
    typeof getTidalSimilar
  >[0]

  function hostedSave() {
    const messages: TidalSaveMessage[] = []
    const send: RuntimeQueue['send'] = async (message) => {
      if (message.type === 'tidal-similar-save') messages.push(message)
    }
    const deliver = (message: TidalSaveMessage, attempts = 1) =>
      withCloudQueue({ send }, () => executeTidalSimilarSave(message, attempts))
    function take() {
      const message = messages.shift()
      if (!message) throw new Error('Expected a TIDAL save message')
      return message
    }
    return {
      messages,
      take,
      deliver,
      start: () =>
        withCloudQueue({ send }, () => refreshTidalSimilar(input, userId)),
    }
  }

  it('checkpoints 20 tracks per delivery and publishes the ordered list only when complete', async () => {
    serveTrackPages([2])
    const prior = await refreshTidalSimilar(input, userId)
    serveTrackPages([20, 20, 20, 20, 20])
    const save = hostedSave()
    const result = await save.start()
    if (!result.job) throw new Error('Missing job')
    const jobId = result.job.jobId
    expect(result.job.status).toBe('running')
    expect(result.readAt).toBe(prior.readAt)
    const fetches = request.mock.calls.length
    for (const offset of [0, 20, 40, 60, 80]) {
      const part = save.take()
      expect(part).toEqual({ type: 'tidal-similar-save', jobId, offset })
      await save.deliver(part)
      // A lost acknowledgement after commit cannot advance or fail the next batch.
      await save.deliver(part, 2)
      const job = await getJob(jobId)
      expect(job).toMatchObject({
        status: 'running',
        options: {
          activity: { done: offset + 20, total: 100, unit: 'tracks' },
        },
      })
      const [saved] = await databaseClient
        .select()
        .from(schema.tidalSimilar)
        .where(eq(schema.tidalSimilar.mediaItemId, trackId))
      expect(saved?.scrapeJobId).toBe(prior.job?.jobId)
      expect(saved?.items).toHaveLength(2)
      const evidence = await databaseClient
        .select({ position: schema.catalogObservation.position })
        .from(schema.catalogObservation)
        .where(
          and(
            eq(schema.catalogObservation.jobId, jobId),
            eq(schema.catalogObservation.operation, 'similar'),
            eq(schema.catalogObservation.targetKind, 'track'),
          ),
        )
        .orderBy(schema.catalogObservation.position)
      expect(evidence.map((row) => row.position)).toEqual(
        numbered(1, offset + 20),
      )
      expect(save.messages).toHaveLength(1)
    }
    const final = save.take()
    await save.deliver(final)
    await save.deliver(final, 2)
    // Once a poll sees success it stops. A commit between the two SELECTs
    // must only be able to pair a running job with the newly published list.
    orderedRead = []
    const complete = await getTidalSimilar(input)
    const reads = orderedRead
    orderedRead = undefined
    expect(reads.slice(0, 2)).toEqual(['status', 'list'])
    expect(complete.job).toMatchObject({ jobId, status: 'succeeded' })
    expect(complete.items.map((row) => row.catalogPosition)).toEqual(
      numbered(1, 100),
    )
    expect((await getJob(jobId))?.options.tidalSave).toBeUndefined()
    expect(save.messages).toHaveLength(0)
    expect(request.mock.calls).toHaveLength(fetches)
  }, 60000)

  it('fails a redelivered interrupted save once and preserves the last list and all receipts', async () => {
    serveTrackPages([2])
    const prior = await refreshTidalSimilar(input, userId)
    serveTrackPages([20, 7])
    const save = hostedSave()
    await save.start()
    await save.deliver(save.take())
    const lost = save.take()
    const fetches = request.mock.calls.length
    await save.deliver(lost, 2)
    await save.deliver(lost, 3)
    const job = await getJob(lost.jobId)
    expect(job?.status).toBe('failed')
    expect(job?.finishedAt).toBeTruthy()
    expect(job?.logs.filter((log) => log.level === 'error')).toHaveLength(1)
    expect(job?.logs.at(-1)?.metadata).toMatchObject({
      reason: 'worker_interrupted',
      previousActivity: { done: 20, total: 27 },
    })
    const after = await getTidalSimilar(input)
    expect(after.readAt).toBe(prior.readAt)
    expect(after.items.map((i) => i.tidalId)).toEqual(
      prior.items.map((i) => i.tidalId),
    )
    expect((await pagedRead(lost.jobId)).responses).toHaveLength(2)
    expect(save.messages).toHaveLength(0)
    expect(request.mock.calls).toHaveLength(fetches)
  })

  it('finishes saved pages while a later 429 blocks TIDAL dispatch', async () => {
    serveTrackPages([20, 8, 20], { failing: { page: 3, status: 429 } })
    const save = hostedSave()
    const result = await save.start()
    expect(result.job?.status).toBe('running')
    const [gate] = await databaseClient
      .select({ cooldownUntil: schema.providerRequestState.cooldownUntil })
      .from(schema.providerRequestState)
      .where(eq(schema.providerRequestState.provider, 'tidal'))
    const cooldown = gate?.cooldownUntil?.getTime()
    expect(cooldown).toBeGreaterThan(Date.now())
    expect(await getCloudProviderDispatchPolicy('tidal')).toMatchObject({
      blocked: true,
      wakeAt: cooldown,
    })
    const calls = request.mock.calls.length
    for (const offset of [0, 20, 28]) {
      const part = save.take()
      expect(part.offset).toBe(offset)
      await save.deliver(part)
    }
    const saved = await getTidalSimilar(input)
    expect(saved.job?.status).toBe('succeeded')
    expect(saved.items.map((item) => item.catalogPosition)).toEqual(
      numbered(1, 28),
    )
    expect(request.mock.calls).toHaveLength(calls)
    expect(save.messages).toHaveLength(0)
  })

  it('does not publish or dispatch another batch after cancellation', async () => {
    serveTrackPages([20, 7])
    const save = hostedSave()
    await save.start()
    await save.deliver(save.take())
    const next = save.take()
    await bulkCancelJobs({ jobIds: [next.jobId], confirmRunning: true }, userId)
    await save.deliver(next)
    expect((await getJob(next.jobId))?.status).toBe('cancelled')
    expect((await getTidalSimilar(input)).items).toEqual([])
    expect(save.messages).toHaveLength(0)
  })

  it('fails the save if a retained page disappears, without another provider request', async () => {
    serveTrackPages([20, 7])
    const save = hostedSave()
    await save.start()
    await save.deliver(save.take())
    const next = save.take()
    const fetches = request.mock.calls.length
    await databaseClient
      .delete(schema.providerResponse)
      .where(
        and(
          eq(schema.providerResponse.jobId, next.jobId),
          eq(schema.providerResponse.ordinal, 2),
        ),
      )
    await save.deliver(next)
    const job = await getJob(next.jobId)
    expect(job?.status).toBe('failed')
    expect(job?.logs.at(-1)?.metadata).toMatchObject({ reason: 'save_failed' })
    expect(save.messages).toHaveLength(0)
    expect(request.mock.calls).toHaveLength(fetches)
  })

  it('follows next cursors to the last page, keeps TIDAL order and stores every page with the job', async () => {
    serveTrackPages([20, 20, 7])
    const result = await refreshTidalSimilar(input, userId)
    expect(seedPageCursors()).toEqual([null, 'cursor-1', 'cursor-2'])
    expect(result.job?.status).toBe('succeeded')
    expect(
      result.items.map(({ tidalId, catalogPosition }) => [
        tidalId,
        catalogPosition,
      ]),
    ).toEqual(numbered(1, 47).map((n) => [String(830000 + n), n]))
    if (!result.job) throw new Error('Missing job')
    const read = await pagedRead(result.job.jobId)
    expect(read.options).toMatchObject({ count: 47, pages: 3 })
    expect(read.options.laterPageError).toBeUndefined()
    expect(read.message).toMatch(
      /^Read 47 similar tracks from TIDAL over 3 pages\./,
    )
    // DETAIL-12: each page's response is stored with the job and reads back.
    expect(
      read.responses.map(({ request: sent, response }) => [
        sent.url,
        response.status,
        listedIds(response.body).length,
      ]),
    ).toEqual(
      [20, 20, 7].map((size) => [
        'https://openapi.tidal.com/v2/tracks/800002/relationships/similarTracks',
        200,
        size,
      ]),
    )
    expect(
      read.responses.flatMap(({ response }) => listedIds(response.body)),
    ).toEqual(result.items.map(({ tidalId }) => tidalId))
    // Each row's observation points at the response of the page it came from.
    const responseIds = await databaseClient
      .select({ id: schema.providerResponse.id })
      .from(schema.providerResponse)
      .where(
        and(
          eq(schema.providerResponse.jobId, result.job.jobId),
          eq(schema.providerResponse.provider, 'tidal'),
        ),
      )
      .orderBy(schema.providerResponse.ordinal)
    expect(responseIds).toHaveLength(3)
    const observations = await databaseClient
      .select({
        page: schema.catalogObservation.page,
        position: schema.catalogObservation.position,
        responseId: schema.catalogObservation.responseId,
      })
      .from(schema.catalogObservation)
      .where(
        and(
          eq(schema.catalogObservation.jobId, result.job.jobId),
          eq(schema.catalogObservation.operation, 'similar'),
          eq(schema.catalogObservation.targetKind, 'track'),
        ),
      )
      .orderBy(schema.catalogObservation.position)
    expect(observations).toEqual(
      numbered(1, 47).map((n) => {
        const page = Math.ceil(n / 20)
        return {
          page,
          position: n,
          responseId: responseIds[page - 1]?.id,
        }
      }),
    )

    // The read replays from its stored pages to the same list.
    const replay = await replayProviderTask(
      TIDAL_SIMILAR_TASK,
      'tidal',
      ProviderTaskReplayStepsSchema.parse(read.options.providerReplaySteps),
      read.responses,
    )
    expect(replay).toHaveLength(1)
    expect(
      TidalSuggestionSchema.array()
        .parse(replay[0])
        .map(({ tidalId, catalogPosition }) => [tidalId, catalogPosition]),
    ).toEqual(
      result.items.map(({ tidalId, catalogPosition }) => [
        tidalId,
        catalogPosition,
      ]),
    )
  }, 60000)

  it('stops after five pages and 100 tracks while TIDAL offers more', async () => {
    serveTrackPages(
      Array.from({ length: 8 }, () => 20),
      { endless: true },
    )
    const result = await refreshTidalSimilar(input, userId)
    expect(seedPageCursors()).toEqual([
      null,
      'cursor-1',
      'cursor-2',
      'cursor-3',
      'cursor-4',
    ])
    expect(result.items.map(({ catalogPosition }) => catalogPosition)).toEqual(
      numbered(1, 100),
    )
    if (!result.job) throw new Error('Missing job')
    const read = await pagedRead(result.job.jobId)
    expect(read.options).toMatchObject({ count: 100, pages: 5 })
    expect(read.responses).toHaveLength(5)
    const replay = await replayProviderTask(
      TIDAL_SIMILAR_TASK,
      'tidal',
      ProviderTaskReplayStepsSchema.parse(read.options.providerReplaySteps),
      read.responses,
    )
    expect(
      TidalSuggestionSchema.array()
        .parse(replay[0])
        .map(({ tidalId }) => tidalId),
    ).toEqual(result.items.map(({ tidalId }) => tidalId))
    expect(replay[0]).toHaveLength(100)
  }, 60000)

  it('keeps the first page when TIDAL rate-limits the second, and cools TIDAL down', async () => {
    serveTrackPages([20, 20, 20], { failing: { page: 2, status: 429 } })
    const result = await refreshTidalSimilar(input, userId)
    expect(seedPageCursors()).toEqual([null, 'cursor-1'])
    expect(result.job?.status).toBe('succeeded')
    expect(result.items.map(({ tidalId }) => tidalId)).toEqual(
      numbered(1, 20).map((n) => String(830000 + n)),
    )
    if (!result.job) throw new Error('Missing job')
    const read = await pagedRead(result.job.jobId)
    expect(read.options).toMatchObject({
      count: 20,
      pages: 1,
      laterPageError: expect.stringMatching(
        /^Page 2 failed \(.*429.*\); kept the first page\.$/,
      ),
    })
    expect(read.message).toMatch(
      /^Read 20 similar tracks from TIDAL over 1 page\. Page 2 failed \(.*429.*\); kept the first page\./,
    )
    const [gate] = await databaseClient
      .select({ cooldownUntil: schema.providerRequestState.cooldownUntil })
      .from(schema.providerRequestState)
      .where(eq(schema.providerRequestState.provider, 'tidal'))
    expect(gate?.cooldownUntil?.getTime()).toBeGreaterThan(Date.now())
    // The stored list is page 1 alone.
    const saved = await getTidalSimilar(input)
    expect(saved.items).toHaveLength(20)
  }, 60000)

  it("leaves out the seed's own recording listed on a later page under another TIDAL ID", async () => {
    await databaseClient
      .insert(schema.providerReference)
      .values(reference('seed-isrc', trackId, 'spotify', 'isrc', isrc(325)))
    serveTrackPages([20, 10])
    const result = await refreshTidalSimilar(input, userId)
    expect(seedPageCursors()).toEqual([null, 'cursor-1'])
    const kept = numbered(1, 30).filter((n) => n !== 25)
    expect(
      result.items.map(({ tidalId, catalogPosition }) => [
        tidalId,
        catalogPosition,
      ]),
    ).toEqual(kept.map((n) => [String(830000 + n), n]))
    expect(result.items.map(({ code }) => code)).not.toContain(isrc(325))
    const [stored] = await databaseClient
      .select({ items: schema.tidalSimilar.items })
      .from(schema.tidalSimilar)
      .where(eq(schema.tidalSimilar.mediaItemId, trackId))
    expect(JSON.stringify(stored?.items)).not.toContain('830025')
  }, 60000)

  it('keeps each row on its own page when the catalog backfill observes a paged list again', async () => {
    serveTrackPages([20, 20, 7])
    const result = await refreshTidalSimilar(input, userId)
    if (!result.job) throw new Error('Missing job')
    const jobId = result.job.jobId
    const observed = () =>
      databaseClient
        .select({
          page: schema.catalogObservation.page,
          position: schema.catalogObservation.position,
          responseId: schema.catalogObservation.responseId,
        })
        .from(schema.catalogObservation)
        .where(
          and(
            eq(schema.catalogObservation.jobId, jobId),
            eq(schema.catalogObservation.operation, 'similar'),
            eq(schema.catalogObservation.targetKind, 'track'),
          ),
        )
        .orderBy(
          schema.catalogObservation.position,
          schema.catalogObservation.page,
        )
    const before = await observed()
    expect(before).toHaveLength(47)
    expect(before.find((row) => row.position === 21)?.page).toBe(2)
    await backfillTidalSimilarDiscoveries({ limit: 10, apply: true })
    expect(await observed()).toEqual(before)
  }, 60000)
})
