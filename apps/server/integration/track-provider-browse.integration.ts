import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BrowseFacetQuerySchema } from '@repo/schemas/browse'
import { TrackMatchDiagnosticsQuerySchema } from '@repo/schemas/match-diagnostics'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import * as schema from '@/schemas/db'

const database = `track_provider_browse_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      APP_URL: 'https://web.example.test',
      AUTH_BASE_URL: 'https://api.example.test',
      TRUSTED_ORIGINS: ['https://web.example.test', 'https://api.example.test'],
    },
  }
})
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

// track-1: a TIDAL track ID. track-2: a Sonovault match, verified or not.
// track-3: a Spotify track ID, also stored as a reference. track-4: only an
// ISRC that TIDAL reported. track-5: nothing. The album's TIDAL ID is not a
// track's.
const tracks = [
  ['track-1', 'Alpha fixture'],
  ['track-2', 'Bravo fixture'],
  ['track-3', 'Charlie fixture'],
  ['track-4', 'Delta fixture'],
  ['track-5', 'Echo fixture'],
] as const

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network forbidden')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.mediaItem).values({
    id: 'album-1',
    slug: 'album-1',
    title: 'Fixture album',
    mediaType: 'album',
  })
  await fixture.insert(schema.album).values({ mediaItemId: 'album-1' })
  for (const [index, [id, title]] of tracks.entries()) {
    await fixture.insert(schema.mediaItem).values({
      id,
      slug: slugifyParts(id),
      title,
      mediaType: 'track',
      sourceLabel: 'spotify',
    })
    await fixture.insert(schema.libraryTrack).values({
      mediaItemId: id,
      durationSec: 200,
      spotifyTrackId: id === 'track-3' ? 'fixture0spotify0track0' : null,
      dateAdded: new Date(Date.UTC(2026, 0, index + 1)),
    })
  }
  await fixture.insert(schema.providerReference).values([
    {
      id: 'reference-1',
      mediaItemId: 'track-1',
      provider: 'tidal',
      referenceType: 'track',
      externalId: '1000001',
    },
    {
      id: 'reference-2',
      mediaItemId: 'track-2',
      provider: 'sonovault',
      referenceType: 'sonovault-track',
      externalId: 'sv-fixture-2',
    },
    {
      id: 'reference-3',
      mediaItemId: 'track-3',
      provider: 'spotify',
      referenceType: 'track',
      externalId: 'fixture0spotify0track0',
    },
    {
      id: 'reference-4',
      mediaItemId: 'track-4',
      provider: 'tidal',
      referenceType: 'isrc',
      externalId: 'XX0000000004',
    },
    {
      id: 'reference-album',
      mediaItemId: 'album-1',
      provider: 'tidal',
      referenceType: 'album',
      externalId: '2000001',
    },
  ])
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

async function page(input: Record<string, unknown>) {
  const { listTrackBrowsePage } = await import('@/services/tracks')
  return listTrackBrowsePage(
    TrackQuerySchema.parse({
      size: 50,
      sortBy: 'title',
      direction: 'asc',
      ...input,
    }),
  )
}
const ids = (result: { items: { id: string }[] }) =>
  result.items.map((item) => item.id)
const providerFilter = (value: string, mode?: string) =>
  JSON.stringify([{ field: 'provider', value, ...(mode ? { mode } : {}) }])

async function suggestions(q: string, freshness?: 'current') {
  const { default: app } = await import('@/app')
  const query = new URLSearchParams({ q })
  if (freshness === 'current') query.set('fresh', 'true')
  const response = await app.request(`/api/v1/tracks/facets?${query}`, {
    headers: {
      cookie: 'session=fixture',
      origin: 'https://web.example.test',
    },
  })
  expect(response.status).toBe(200)
  const body: {
    data: { field: string; value: string; count: number; label: string }[]
  } = await response.json()
  return body.data
    .filter((row) => row.field === 'provider')
    .map(({ value, count, label }) => ({ value, count, label }))
}

describe('the Provider field on Tracks', () => {
  it('filters on the providers with an ID for each track', async () => {
    for (const sortBy of ['title', 'dateAdded']) {
      const filtered = async (value: string, mode?: string) =>
        ids(await page({ sortBy, filters: providerFilter(value, mode) })).sort()
      expect(await filtered('tidal')).toEqual(['track-1'])
      expect(await filtered('TIDAL', 'required')).toEqual(['track-1'])
      // An unverified match is still an ID Sonovault gave the track.
      expect(await filtered('sonovault')).toEqual(['track-2'])
      expect(await filtered('spotify')).toEqual(['track-3'])
      expect(await filtered('tidal', 'exclude')).toEqual([
        'track-2',
        'track-3',
        'track-4',
        'track-5',
      ])
      expect(await filtered('spotify', 'exclude')).toEqual([
        'track-1',
        'track-2',
        'track-4',
        'track-5',
      ])
      expect(await filtered('discogs')).toEqual([])
    }
    const { queryBrowseCount } = await import('@/services/browse')
    expect(
      await queryBrowseCount(
        'track',
        TrackQuerySchema.parse({ filters: providerFilter('tidal', 'exclude') }),
      ),
    ).toEqual({ totalCount: 4 })
  })

  it('reads Spotify from the track’s own Spotify ID', async () => {
    await pool.query(
      "update library_track set spotify_track_id = 'fixture0spotify0track5' where media_item_id = 'track-5'",
    )
    try {
      expect(
        ids(await page({ filters: providerFilter('spotify') })).sort(),
      ).toEqual(['track-3', 'track-5'])
    } finally {
      await pool.query(
        "update library_track set spotify_track_id = null where media_item_id = 'track-5'",
      )
    }
  })

  it('sorts by provider with tracks without one last', async () => {
    const sorted = async (direction: string) =>
      ids(await page({ sortBy: 'provider', direction }))
    const ascending = await sorted('asc')
    expect(ascending.slice(0, 3)).toEqual(['track-2', 'track-3', 'track-1'])
    expect(ascending.slice(3).sort()).toEqual(['track-4', 'track-5'])
    const descending = await sorted('desc')
    expect(descending.slice(0, 3)).toEqual(['track-1', 'track-3', 'track-2'])
    expect(descending.slice(3).sort()).toEqual(['track-4', 'track-5'])
  })

  it('lists each row’s providers once', async () => {
    const rows = await page({})
    expect(
      Object.fromEntries(rows.items.map((item) => [item.id, item.providers])),
    ).toEqual({
      'track-1': ['tidal'],
      'track-2': ['sonovault'],
      'track-3': ['spotify'],
      'track-4': [],
      'track-5': [],
    })
  })

  it('hydrates item links only for positively selected providers with public track destinations', async () => {
    await fixture.insert(schema.providerReference).values([
      {
        id: 'link-only-wrong-tidal',
        mediaItemId: 'track-1',
        provider: 'tidal',
        referenceType: 'track',
        externalId: '1000002',
        isPrimary: true,
        metadata: { rejected: true },
      },
      {
        id: 'link-only-unsafe-tidal',
        mediaItemId: 'track-1',
        provider: 'tidal',
        referenceType: 'track',
        externalId: 'unsafe/non-id',
        isPrimary: true,
        metadata: { url: 'https://example.test/track/placeholder' },
      },
      {
        id: 'link-only-lastfm',
        mediaItemId: 'track-1',
        provider: 'lastfm',
        referenceType: 'track-url',
        externalId:
          'https://www.last.fm/music/Fixture+Artist/_/Alpha+fixture?tracking=example',
      },
      {
        id: 'link-only-musicbrainz',
        mediaItemId: 'track-1',
        provider: 'musicbrainz',
        referenceType: 'recording',
        externalId: '10000000-0000-0000-0000-000000000001',
      },
    ])
    try {
      const filters = JSON.stringify([
        { field: 'provider', value: 'tidal' },
        { field: 'provider', value: 'spotify' },
        { field: 'provider', value: 'sonovault' },
        { field: 'provider', value: 'lastfm' },
        { field: 'provider', value: 'musicbrainz' },
      ])
      const items = (await page({ filters })).items
      expect(items.map(({ id, links }) => [id, links])).toEqual([
        [
          'track-1',
          [
            {
              provider: 'lastfm',
              label: 'Last.fm',
              url: 'https://www.last.fm/music/Fixture+Artist/_/Alpha+fixture',
            },
            {
              provider: 'musicbrainz',
              label: 'MusicBrainz',
              url: 'https://musicbrainz.org/recording/10000000-0000-0000-0000-000000000001',
            },
            {
              provider: 'tidal',
              label: 'TIDAL',
              url: 'https://tidal.com/browse/track/1000001',
            },
          ],
        ],
        ['track-2', undefined],
        [
          'track-3',
          [
            {
              provider: 'spotify',
              label: 'Spotify',
              url: 'https://open.spotify.com/track/fixture0spotify0track0',
            },
          ],
        ],
      ])
      expect(
        (
          await page({ filters: providerFilter('tidal', 'exclude') })
        ).items.every(({ links }) => links === undefined),
      ).toBe(true)
      expect(
        (await page({})).items.every(({ links }) => links === undefined),
      ).toBe(true)
    } finally {
      await pool.query(
        "delete from provider_reference where id like 'link-only-%'",
      )
    }
  })

  it('does not match a provider’s name as search text', async () => {
    expect(ids(await page({ q: 'tidal' }))).toEqual([])
    expect(ids(await page({ q: 'sonovault' }))).toEqual([])
  })

  it('suggests providers with whole-library counts, live and stored', async () => {
    // The value is the ID; the label names the provider as the catalog does,
    // and typing the display name finds it.
    const expected = {
      tidal: [{ value: 'tidal', count: 1, label: 'Provider: TIDAL' }],
      Sonovault: [
        { value: 'sonovault', count: 1, label: 'Provider: Sonovault' },
      ],
      spotify: [{ value: 'spotify', count: 1, label: 'Provider: Spotify' }],
    }
    // The stored vocabulary is not built yet, so these are read live.
    for (const [q, rows] of Object.entries(expected))
      expect(await suggestions(q)).toEqual(rows)
    const { refreshTrackFacetVocabularyForMaintenance } =
      await import('@/services/browse')
    await pool.query(`insert into track_facet_state (singleton, builder, retry_after)
      values (true, 'fixture', '-infinity')`)
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
    expect(
      (
        await pool.query(
          "select value, count from track_facet_value where field = 'provider' order by value",
        )
      ).rows,
    ).toEqual([
      { value: 'sonovault', count: 1 },
      { value: 'spotify', count: 1 },
      { value: 'tidal', count: 1 },
    ])
    for (const [q, rows] of Object.entries(expected))
      expect(await suggestions(q)).toEqual(rows)
    expect(
      (await pool.query('select ready from track_facet_state')).rows,
    ).toEqual([{ ready: true }])
  })

  it('filters the Matches worklist and suggests providers there', async () => {
    const { listTrackMatchDiagnosticIds, listTrackMatchDiagnosticsFacets } =
      await import('@/services/track-match-diagnostics')
    const matched = await listTrackMatchDiagnosticIds(
      TrackMatchDiagnosticsQuerySchema.parse({
        view: 'providers',
        filters: providerFilter('tidal', 'exclude'),
      }),
    )
    expect(matched.ids.sort()).toEqual([
      'track-2',
      'track-3',
      'track-4',
      'track-5',
    ])
    const facets = await listTrackMatchDiagnosticsFacets(
      BrowseFacetQuerySchema.parse({ q: 'sonovault' }),
    )
    expect(
      facets
        .filter((row) => row.field === 'provider')
        .map(({ value, count, label }) => ({ value, count, label })),
    ).toEqual([
      { value: 'sonovault', count: 1, label: 'Provider ID: Sonovault' },
    ])
  })

  it('filters and links tracks by effective MusicBrainz recording identities', async () => {
    const recordingId = '10000000-0000-0000-0000-000000000001'
    await fixture.insert(schema.providerReference).values([
      {
        id: 'cross-provider-recording-1',
        mediaItemId: 'track-1',
        provider: 'sonovault',
        referenceType: 'musicbrainz-recording',
        externalId: recordingId,
        metadata: { verified: true },
      },
      {
        id: 'cross-provider-recording-2',
        mediaItemId: 'track-2',
        provider: 'lastfm',
        referenceType: 'recording-mbid',
        externalId: recordingId,
        metadata: { rejected: true },
      },
      {
        id: 'cross-provider-recording-3',
        mediaItemId: 'track-3',
        provider: 'musicbrainz',
        referenceType: 'release-track',
        externalId: recordingId,
      },
    ])
    const filtered = await page({
      filters: providerFilter('musicbrainz', 'required'),
    })
    expect(
      filtered.items.map(({ id, providers, links }) => ({
        id,
        providers,
        links,
      })),
    ).toEqual([
      {
        id: 'track-1',
        providers: ['musicbrainz', 'sonovault', 'tidal'],
        links: [
          {
            provider: 'musicbrainz',
            label: 'MusicBrainz',
            url: `https://musicbrainz.org/recording/${recordingId}`,
          },
        ],
      },
    ])
    const { listTrackMatchDiagnosticIds } =
      await import('@/services/track-match-diagnostics')
    expect(
      (
        await listTrackMatchDiagnosticIds(
          TrackMatchDiagnosticsQuerySchema.parse({
            view: 'providers',
            filters: providerFilter('musicbrainz', 'required'),
          }),
        )
      ).ids,
    ).toEqual(['track-1'])
    expect(await suggestions('musicbrainz', 'current')).toEqual([
      { value: 'musicbrainz', count: 1, label: 'Provider: MusicBrainz API' },
    ])
    const { renderMedia } = await import('@/services/device-rows/media')
    const rows = await renderMedia('track', ['track-1', 'track-2', 'track-3'])
    expect(rows.get('track-1')).toMatchObject({
      text: { provider: ['musicbrainz', 'sonovault', 'tidal'] },
    })
    expect(rows.get('track-3')).toMatchObject({
      text: { provider: ['spotify'] },
    })

    const { refreshTrackFacetVocabularyForMaintenance } =
      await import('@/services/browse')
    await pool.query(`update track_facet_state set retry_after = '-infinity'`)
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
    await pool.query(`update provider_reference set metadata = '{"rejected":true}'
      where id = 'cross-provider-recording-1'`)
    expect(await suggestions('musicbrainz')).toEqual([
      { value: 'musicbrainz', count: 1, label: 'Provider: MusicBrainz API' },
    ])
    expect(await suggestions('musicbrainz', 'current')).toEqual([])

    await fixture.insert(schema.lastfmTrackSource).values({
      username: 'fixture',
      artistKey: 'fixture artist',
      trackKey: 'delta fixture',
      trackMediaItemId: 'track-4',
    })
    await fixture.insert(schema.lastfmScrobble).values({
      id: 'historical-recording',
      username: 'fixture',
      artistName: 'Fixture Artist',
      artistKey: 'fixture artist',
      trackName: 'Delta fixture',
      trackKey: 'delta fixture',
      trackMbid: recordingId,
      listenedAt: new Date('2026-01-01T00:00:00Z'),
    })
    expect(await suggestions('musicbrainz', 'current')).toEqual([
      { value: 'musicbrainz', count: 1, label: 'Provider: MusicBrainz API' },
    ])
    await pool.query(`update track_facet_state set retry_after = '-infinity'`)
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
    await pool.query(
      `delete from device_dirty where entity = 'track' and id = 'track-4'`,
    )
    await pool.query(
      `update lastfm_scrobble set track_mbid = null where id = 'historical-recording'`,
    )
    expect(await suggestions('musicbrainz', 'current')).toEqual([])
    expect(
      (
        await pool.query(
          `select id from device_dirty where entity = 'track' and id = 'track-4'`,
        )
      ).rows,
    ).toEqual([{ id: 'track-4' }])

    await pool.query(`update track_facet_state set retry_after = '-infinity'`)
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
    await fixture.insert(schema.providerReferenceOverride).values({
      id: 'manual-recording',
      mediaItemId: 'track-5',
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: recordingId,
    })
    expect(await suggestions('musicbrainz', 'current')).toEqual([
      { value: 'musicbrainz', count: 1, label: 'Provider: MusicBrainz API' },
    ])
    expect(
      ids(await page({ filters: providerFilter('musicbrainz', 'required') })),
    ).toEqual(['track-5'])

    const oldId = '20000000-0000-0000-0000-000000000002'
    await fixture.insert(schema.providerReference).values([
      ...['track-1', 'track-2', 'track-5'].map((mediaItemId) => ({
        id: `old-recording-${mediaItemId}`,
        mediaItemId,
        provider: 'fixture-catalog',
        referenceType: 'musicbrainz-recording',
        externalId: oldId,
      })),
      {
        id: 'current-recording-track-2',
        mediaItemId: 'track-2',
        provider: 'musicbrainz',
        referenceType: 'recording',
        externalId: recordingId,
      },
    ])
    await fixture.insert(schema.musicBrainzCoreMatch).values({
      id: 'core-recording-track-1',
      mediaItemId: 'track-1',
      status: 'automatic',
      evidence: {
        identities: [
          {
            provider: 'musicbrainz',
            referenceType: 'recording',
            externalId: recordingId,
          },
        ],
        redirects: [
          {
            referenceType: 'recording',
            externalId: oldId,
            canonicalId: recordingId,
          },
        ],
      },
    })
    const withCore = await page({
      filters: providerFilter('musicbrainz', 'required'),
    })
    // The redirect is evidence on track 1. Track 2 remains in conflict,
    // while the override on track 5 still takes precedence.
    expect(ids(withCore)).toEqual(['track-1', 'track-5'])
    for (const { links } of withCore.items)
      expect(links).toEqual([
        {
          provider: 'musicbrainz',
          label: 'MusicBrainz',
          url: `https://musicbrainz.org/recording/${recordingId}`,
        },
      ])
    expect(await suggestions('musicbrainz', 'current')).toEqual([
      { value: 'musicbrainz', count: 2, label: 'Provider: MusicBrainz API' },
    ])
  })
})
