import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ProviderSearchResponseSchema } from '@repo/schemas/provider-search'
import { env } from '@/env'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'

// SEARCH-26 against a disposable database with Spotify stubbed. Every name
// and identifier is invented.
const database = `provider_search_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
const origin = 'https://web.example.test'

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
  getScrapePlugin: async (id: string) =>
    id === 'spotify' ? spotifyPlugin : null,
  listLoadedScrapePlugins: async () => [spotifyPlugin],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({
    clientId: 'fixture-client',
    clientSecret: 'fixture-secret',
    market: 'AU',
  }),
}))

const id = (prefix: string) => prefix.padEnd(22, '0')
const libraryAlbum = id('LibraryAlbum')
const outsideAlbum = id('OutsideAlbum')
const newAlbum = id('NewAlbum')
const libraryTrack = id('LibraryTrack')
const newTrack = id('NewTrack')
const mergedArtist = id('MergedArtist')
const newArtist = id('NewArtist')
const libraryPlaylist = id('LibraryPlaylist')
const newPlaylist = id('NewPlaylist')
const performer = { id: id('Performer'), name: 'Fixture Performer' }
const albumEntry = (spotifyId: string, name: string) => ({
  id: spotifyId,
  name,
  artists: [performer],
  images: [{ url: `https://i.scdn.co/image/${spotifyId}` }],
  release_date: '2022',
  total_tracks: 8,
})
const trackEntry = (spotifyId: string, name: string) => ({
  type: 'track',
  id: spotifyId,
  name,
  duration_ms: 200000,
  artists: [performer],
  album: { id: newAlbum, name: 'Night Signal', images: [] },
})
const playlistEntry = (spotifyId: string, name: string) => ({
  id: spotifyId,
  name,
  images: [],
  owner: { id: 'fixture-listener-account', display_name: 'Fixture Listener' },
  items: { total: 4 },
})
const searchBody = {
  albums: {
    items: [
      albumEntry(libraryAlbum, 'Night Signal Deluxe'),
      albumEntry(outsideAlbum, 'Night Signal Sessions'),
      albumEntry(newAlbum, 'Night Signal'),
    ],
  },
  tracks: {
    items: [
      trackEntry(libraryTrack, 'Night Signal Intro'),
      trackEntry(newTrack, 'Night Signal Outro'),
    ],
  },
  artists: {
    items: [
      { id: mergedArtist, name: 'Night Signal Ensemble', images: [] },
      { id: newArtist, name: 'Night Signallers', images: [] },
    ],
  },
  playlists: {
    items: [
      null,
      playlistEntry(libraryPlaylist, 'Night Signal Favourites'),
      playlistEntry(newPlaylist, 'Night Signal Radio'),
    ],
  },
}

let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await pool.query(`
    insert into "user" (id, name, email) values
      ('fixture-owner', 'Fixture Owner', 'owner@example.test');
    insert into media_item (id, slug, media_type, title, in_library) values
      ('album-library', 'album-library', 'album', 'Night Signal Deluxe', true),
      ('album-outside', 'album-outside', 'album', 'Night Signal Sessions', false),
      ('track-library', 'track-library', 'track', 'Night Signal Intro', true);
    insert into album (media_item_id, spotify_url) values
      ('album-library', 'https://open.spotify.com/album/${libraryAlbum}'),
      ('album-outside', 'https://open.spotify.com/album/${outsideAlbum}');
    insert into library_track (media_item_id, spotify_track_id) values
      ('track-library', '${libraryTrack}');
    insert into artist (id, name) values ('artist-kept', 'Night Signal Ensemble');
    insert into artist (id, name, catalog_provider, catalog_external_id, merged_into_id) values
      ('artist-merged', 'Night Signal Ensemble (Spotify)', 'spotify', '${mergedArtist}', 'artist-kept');
    insert into media_credit (media_item_id, artist_id, role) values
      ('track-library', 'artist-kept', 'artist');
    insert into playlist (id, name, kind, source, spotify_id, catalog_provider, catalog_external_id, added_to_library) values
      ('playlist-library', 'Night Signal Favourites', 'playlist', 'spotify', '${libraryPlaylist}', 'spotify', '${libraryPlaylist}', true);
  `)
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  request.mockReset()
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (
      url.origin === 'https://api.spotify.com' &&
      url.pathname === '/v1/search'
    )
      return Response.json(searchBody)
    throw new Error('Unexpected offline provider request')
  })
})

async function search(q: string, libraryScope?: 'library' | 'all') {
  const { default: app } = await import('@/app')
  const response = await app.request('/api/v1/search/provider', {
    method: 'POST',
    headers: {
      cookie: 'session=fixture',
      origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ provider: 'spotify', q, libraryScope }),
  })
  expect(response.status).toBe(200)
  const body: { data: unknown } = await response.json()
  return ProviderSearchResponseSchema.parse(body.data)
}
const searches = () =>
  request.mock.calls.filter(
    ([input]) => new URL(String(input)).pathname === '/v1/search',
  )
const titles = (answer: Awaited<ReturnType<typeof search>>) =>
  answer.results.map(({ kind, title }) => `${kind}: ${title}`)

it('saves the first search with no item, answers a repeat from it and leaves out library items', async () => {
  const first = await search('night signal')
  expect(first).toMatchObject({ status: 'ok', cached: false })
  expect(searches()).toHaveLength(1)
  expect(titles(first)).toEqual([
    'album: Night Signal',
    'album: Night Signal Sessions',
    'track: Night Signal Outro',
    'artist: Night Signallers',
    'playlist: Night Signal Radio',
  ])

  const { rows } = await pool.query<{
    media_item_id: string | null
    payload: unknown
    normalized_data: Record<string, unknown>
  }>(
    `select media_item_id, payload, normalized_data from provider_snapshot where provider = 'spotify'`,
  )
  expect(rows).toHaveLength(1)
  const [saved] = rows
  expect(saved?.media_item_id).toBeNull()
  expect(saved?.normalized_data).toMatchObject({
    kind: 'spotify-catalog-search',
  })
  const stored = JSON.stringify(saved?.payload)
  expect(stored).toContain('Night Signal Radio')
  for (const secret of [
    'fixture-secret',
    'fixture-client',
    spotifyTokenFixture.access_token,
    'fixture-listener-account',
    'Fixture Listener',
    '"owner"',
  ])
    expect(stored).not.toContain(secret)

  request.mockClear()
  const repeat = await search('  NIGHT   signal ')
  expect(request).not.toHaveBeenCalled()
  expect(repeat).toEqual({ ...first, query: 'NIGHT   signal', cached: true })

  const all = await search('night signal', 'all')
  expect(request).not.toHaveBeenCalled()
  expect(all.cached).toBe(true)
  expect(titles(all)).toEqual([
    'album: Night Signal',
    'track: Night Signal Outro',
    'artist: Night Signallers',
    'playlist: Night Signal Radio',
  ])
})

it('asks Spotify again once the saved answer is older than four hours', async () => {
  await pool.query(
    `update provider_snapshot set created_at = created_at - interval '4 hours 1 minute'`,
  )
  const answer = await search('night signal')
  expect(answer.cached).toBe(false)
  expect(searches()).toHaveLength(1)
  const { rows } = await pool.query<{ count: string }>(
    `select count(*) from provider_snapshot where media_item_id is null`,
  )
  expect(rows[0]?.count).toBe('2')
})
