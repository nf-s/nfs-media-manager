import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { LASTFM_TRACK_STATS_TASK } from '@repo/schemas/lastfm'
import { SONOVAULT_TRACK_LOOKUP_TASK } from '@repo/schemas/sonovault'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { TIDAL_TRACK_MATCH_TASK } from '@repo/schemas/tidal'
import { env } from '@/env'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'

const name = `track_source_filter_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
const database = drizzle(pool, { schema })
const plugins = [lastfmPlugin, sonovaultPlugin, spotifyPlugin, tidalPlugin]
let enabled = new Set<string>()
let created = false
const request = vi.fn(() => {
  throw new Error('Unexpected provider request')
})
const ISRC = 'USFIX2600001'
const OLD_ISRC = 'USFIX2600002'
const spotifyId = 'A'.repeat(22)

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    enabled.has(id)
      ? (plugins.find((plugin) => plugin.manifest.id === id) ?? null)
      : null,
  listLoadedScrapePlugins: async () => [],
}))

const rows = [
  'lastfm-credited',
  'lastfm-scrobbled',
  'lastfm-active',
  'lastfm-blank',
  'tidal-ordinary',
  'tidal-known',
  'tidal-alternate',
  'tidal-active',
  'tidal-reference',
  'tidal-ambiguous',
  'tidal-invalid-primary',
  'spotify-needed',
  'spotify-direct',
  'spotify-covered',
  'spotify-active',
  'spotify-punctuation',
  'sonovault-new',
  'sonovault-fresh-miss',
  'sonovault-old-miss',
  'sonovault-input-changed',
  'sonovault-old-match',
  'sonovault-fresh-match',
  'sonovault-active',
  'sonovault-mbid',
  'sonovault-preferred-native',
  'sonovault-rejected-alias',
]

beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${name}`)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await database.insert(schema.mediaItem).values(
    rows.map((id) => ({
      id,
      slug: id,
      mediaType: 'track',
      title:
        id === 'spotify-punctuation' ? '7 – "\\:\u00a0' : `Synthetic ${id}`,
      sourceLabel: id === 'spotify-punctuation' ? 'lastfm' : null,
    })),
  )
  await database.insert(schema.libraryTrack).values(
    rows.map((id) => ({
      mediaItemId: id,
      spotifyTrackId: id === 'spotify-direct' ? spotifyId : null,
      versionGroupId:
        id === 'spotify-direct' || id === 'spotify-covered'
          ? 'fixture-recording'
          : null,
      isrc:
        id === 'tidal-invalid-primary'
          ? 'invalid'
          : id.startsWith('sonovault-') ||
              [
                'tidal-ordinary',
                'tidal-known',
                'tidal-alternate',
                'tidal-active',
              ].includes(id)
            ? ISRC
            : null,
    })),
  )
  await database.insert(schema.artist).values([
    { id: 'credited', name: 'Synthetic Artist' },
    { id: 'blank', name: '\u00a0' },
  ])
  await database.insert(schema.mediaCredit).values([
    { mediaItemId: 'lastfm-credited', artistId: 'credited', role: 'artist' },
    { mediaItemId: 'lastfm-active', artistId: 'credited', role: 'artist' },
    { mediaItemId: 'lastfm-blank', artistId: 'blank', role: 'artist' },
    {
      mediaItemId: 'lastfm-blank',
      artistId: 'credited',
      role: 'artist',
      billingOrder: 1,
    },
  ])
  await database.insert(schema.lastfmTrackSource).values({
    trackMediaItemId: 'lastfm-scrobbled',
    username: 'fixture',
    artistKey: 'fixture',
    trackKey: 'fixture',
  })
  await database.insert(schema.lastfmScrobble).values({
    id: 'fixture',
    username: 'fixture',
    artistKey: 'fixture',
    trackKey: 'fixture',
    artistName: 'Synthetic artist',
    trackName: 'Synthetic scrobbled recording',
    listenedAt: new Date('2026-01-01'),
  })
  await database.insert(schema.providerReference).values([
    {
      id: 'known',
      mediaItemId: 'tidal-known',
      provider: 'tidal',
      referenceType: 'track',
      externalId: '5001',
    },
    {
      id: 'alternate',
      mediaItemId: 'tidal-alternate',
      provider: 'tidal',
      referenceType: 'track',
      externalId: '5002',
      metadata: { selection: 'alternate' },
    },
    {
      id: 'ref',
      mediaItemId: 'tidal-reference',
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: 'US-FIX-26-00001',
    },
    {
      id: 'ambiguous-1',
      mediaItemId: 'tidal-ambiguous',
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: ISRC,
    },
    {
      id: 'ambiguous-2',
      mediaItemId: 'tidal-ambiguous',
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: OLD_ISRC,
    },
    {
      id: 'invalid',
      mediaItemId: 'tidal-invalid-primary',
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: ISRC,
    },
    {
      id: 'mbid',
      mediaItemId: 'sonovault-mbid',
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: 'bd29b265-1618-4d38-b09e-b2935e0abcc1',
    },
    {
      id: 'preferred',
      mediaItemId: 'sonovault-preferred-native',
      provider: 'sonovault',
      referenceType: 'sonovault-track',
      externalId: '6001',
      metadata: { verified: true },
    },
    {
      id: 'rejected',
      mediaItemId: 'sonovault-rejected-alias',
      provider: 'sonovault',
      referenceType: 'sonovault-track',
      externalId: '6002',
      metadata: { verified: false },
    },
  ])
  await database.insert(schema.scrapeJob).values([
    {
      id: 'lastfm',
      provider: 'lastfm',
      scope: {},
      options: { task: LASTFM_TRACK_STATS_TASK, trackIds: ['lastfm-active'] },
    },
    {
      id: 'tidal',
      provider: 'tidal',
      scope: {},
      status: 'running',
      options: { task: TIDAL_TRACK_MATCH_TASK, trackId: 'tidal-active' },
    },
    {
      id: 'spotify',
      provider: 'spotify',
      scope: {},
      options: { task: SPOTIFY_TRACK_SEARCH_TASK, trackId: 'spotify-active' },
    },
    {
      id: 'sonovault',
      provider: 'sonovault',
      scope: {},
      options: {
        task: SONOVAULT_TRACK_LOOKUP_TASK,
        trackIds: ['sonovault-active'],
      },
    },
  ])
  const ago = (days: number) => new Date(Date.now() - days * 86400_000)
  await database.insert(schema.sonovaultTrackLookup).values([
    {
      mediaItemId: 'sonovault-fresh-miss',
      inputType: 'isrc',
      input: ISRC,
      status: 'not_found',
      lookedUpAt: ago(1),
    },
    {
      mediaItemId: 'sonovault-old-miss',
      inputType: 'isrc',
      input: ISRC,
      status: 'not_found',
      lookedUpAt: ago(35),
    },
    {
      mediaItemId: 'sonovault-input-changed',
      inputType: 'isrc',
      input: OLD_ISRC,
      status: 'not_found',
      lookedUpAt: ago(1),
    },
    {
      mediaItemId: 'sonovault-old-match',
      inputType: 'isrc',
      input: ISRC,
      status: 'matched',
      lookedUpAt: ago(365),
    },
    {
      mediaItemId: 'sonovault-fresh-match',
      inputType: 'isrc',
      input: ISRC,
      status: 'matched',
      lookedUpAt: ago(7),
    },
  ])
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${name}`)
  await admin.end()
  vi.unstubAllGlobals()
})

async function eligibleIds(ids: string[]) {
  const { eligibleTrackBrowseSourceCondition } =
    await import('@/services/browse-track-source-filter')
  const condition = await eligibleTrackBrowseSourceCondition(sql`target.id`)
  const result =
    await database.execute(sql`select target.id from media_item target
    where target.id = any(${sql.param(ids)}::text[]) and ${condition} order by target.id`)
  return z
    .array(z.object({ id: z.string() }))
    .parse(result.rows)
    .map(({ id }) => id)
}

it.each([
  { source: 'lastfm', expected: ['lastfm-credited', 'lastfm-scrobbled'] },
  {
    source: 'tidal',
    expected: ['tidal-alternate', 'tidal-ordinary', 'tidal-reference'],
  },
  { source: 'spotify', expected: ['spotify-needed'] },
  {
    source: 'sonovault',
    expected: [
      'sonovault-input-changed',
      'sonovault-new',
      'sonovault-old-match',
      'sonovault-old-miss',
      'sonovault-rejected-alias',
    ],
  },
])(
  'agrees with the picker when only $source is loaded',
  async ({ source, expected }) => {
    const { eligibleBrowseSourceIds } =
      await import('@/services/browse-sources')
    const ids = rows.filter((id) => id.startsWith(`${source}-`))
    enabled = new Set([source])
    expect(
      [...(await eligibleBrowseSourceIds('tracks', ids, null))].sort(),
    ).toEqual(expected)
    expect(await eligibleIds(ids)).toEqual(expected)
    expect(request).not.toHaveBeenCalled()
  },
)

it('unions loaded sources and excludes tracks when the providers are disabled', async () => {
  const { eligibleBrowseSourceIds } = await import('@/services/browse-sources')
  enabled = new Set(plugins.map((plugin) => plugin.manifest.id))
  expect(await eligibleIds(rows)).toEqual(
    [...(await eligibleBrowseSourceIds('tracks', rows, null))].sort(),
  )
  enabled.clear()
  expect(await eligibleIds(rows)).toEqual([])
  expect(request).not.toHaveBeenCalled()
})
