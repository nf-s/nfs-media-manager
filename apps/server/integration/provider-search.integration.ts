import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  ProviderSearchOpenResultSchema,
  ProviderSearchResponseSchema,
  type ProviderSearchOpenInput,
} from '@repo/schemas/provider-search'
import { env } from '@/env'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import {
  spotifyAlbumFixture,
  spotifyTokenFixture,
} from '@/plugins/builtin/__tests__/fixtures/spotify'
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
  get providerLookupDb() {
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
        const cookie = headers.get('cookie')
        if (!cookie) return null
        const userId =
          cookie === 'session=other' ? 'fixture-other' : 'fixture-owner'
        return {
          user: { id: userId, email: 'owner@example.test' },
          session: { userId },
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
const nestedAlbum = id('NestedAlbum')
const hiddenAlbum = id('HiddenAlbum')
const libraryTrack = id('LibraryTrack')
const newTrack = id('NewTrack')
const mergedArtist = id('MergedArtist')
const newArtist = id('NewArtist')
const hiddenAlbumArtist = id('HiddenAlbumArtist')
const libraryPlaylist = id('LibraryPlaylist')
const newPlaylist = id('NewPlaylist')
const performer = { id: id('Performer'), name: 'Fixture Performer' }
const nestedPerformer = { id: id('NestedPerformer'), name: 'Fixture Guest' }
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
  artists: [nestedPerformer, { name: 'Anonymous Credit' }, performer],
  album: albumEntry(nestedAlbum, 'Track Only Release'),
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
      albumEntry(hiddenAlbum, 'Hidden Release'),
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
      {
        id: hiddenAlbumArtist,
        name: 'Artist With Multiple Owners',
        images: [],
      },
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
      ('artist-merged', 'Night Signal Ensemble (Spotify)', 'spotify', '${mergedArtist}', 'artist-kept'),
      ('artist-outside', 'Fixture Performer', 'spotify', '${performer.id}', null);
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
    if (
      url.origin === 'https://api.spotify.com' &&
      url.pathname.startsWith('/v1/albums/')
    ) {
      const spotifyId = url.pathname.split('/').pop()
      if (spotifyId === outsideAlbum || spotifyId === newAlbum)
        return new Response(null, { status: 404 })
      if (spotifyId === nestedAlbum)
        return Response.json({
          ...spotifyAlbumFixture(),
          id: nestedAlbum,
          name: 'Track Only Release',
          artists: [performer],
        })
    }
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

const albumReads = () =>
  request.mock.calls
    .filter(([input]) =>
      new URL(String(input)).pathname.startsWith('/v1/albums/'),
    )
    .map(([input]) => new URL(String(input)).pathname)

async function open(
  input: ProviderSearchOpenInput,
  cookie = 'session=fixture',
) {
  const { default: app } = await import('@/app')
  return app.request('/api/v1/search/provider/open', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
}

async function opened(input: ProviderSearchOpenInput) {
  const response = await open(input)
  expect(response.status).toBe(200)
  const body: { data: unknown } = await response.json()
  return ProviderSearchOpenResultSchema.parse(body.data)
}

async function searchSnapshot(query: string) {
  const { snapshotId } = await search(query)
  if (!snapshotId) throw new Error('Expected saved search evidence')
  return snapshotId
}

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
    'artist: Artist With Multiple Owners',
    'album: Hidden Release',
  ])
  expect(first.results.find(({ id }) => id === newTrack)).toMatchObject({
    artistCredits: [
      nestedPerformer,
      { id: null, name: 'Anonymous Credit' },
      performer,
    ],
    albumId: nestedAlbum,
  })

  const { rows } = await pool.query<{
    id: string
    media_item_id: string | null
    payload: unknown
    normalized_data: Record<string, unknown>
  }>(
    `select id, media_item_id, payload, normalized_data from provider_snapshot where provider = 'spotify'`,
  )
  expect(rows).toHaveLength(1)
  const [saved] = rows
  expect(first.snapshotId).toBe(saved?.id)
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
    'artist: Artist With Multiple Owners',
    'album: Hidden Release',
  ])
  expect((await pool.query('select from catalog_observation')).rowCount).toBe(0)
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

it('opens kept, outside-library, standalone and credited artists from retained evidence only', async () => {
  const snapshotId = await searchSnapshot('artist links')
  const artistInput = (spotifyId: string) =>
    ({
      snapshotId,
      spotifyId,
      kind: 'artist',
    }) satisfies ProviderSearchOpenInput
  request.mockClear()

  expect(await opened(artistInput(mergedArtist))).toEqual({
    kind: 'artist',
    id: 'artist-kept',
  })
  expect(await opened(artistInput(performer.id))).toEqual({
    kind: 'artist',
    id: 'artist-outside',
  })
  const standalone = await opened(artistInput(newArtist))
  const credited = await opened(artistInput(nestedPerformer.id))
  expect(credited.id).not.toBe(standalone.id)
  expect(await opened(artistInput(nestedPerformer.id))).toEqual(credited)
  expect(request).not.toHaveBeenCalled()

  const { rows } = await pool.query(
    `select o.target_id, o.details->>'sourceKind' as source_kind,
        o.details->>'sourceId' as source_id, a.added_to_library, a.name
      from catalog_observation o join artist a on a.id = o.target_id
      where o.snapshot_id = $1 and o.operation = 'spotify-catalog-search'
      order by o.details->>'sourceKind', a.name`,
    [snapshotId],
  )
  const via = (
    target_id: string,
    source_kind: string,
    source_id: string,
    name: string,
  ) => ({ target_id, source_kind, source_id, name, added_to_library: false })
  expect(rows).toEqual([
    via('artist-outside', 'album', libraryAlbum, performer.name),
    via('artist-kept', 'artist', mergedArtist, 'Night Signal Ensemble'),
    via(standalone.id, 'artist', newArtist, 'Night Signallers'),
    via(credited.id, 'track', libraryTrack, nestedPerformer.name),
  ])
  expect((await pool.query('select from catalog_addition')).rowCount).toBe(0)
})

it('opens stored albums, and hydrates an unseen track parent through the player read', async () => {
  const snapshotId = await searchSnapshot('album links')
  const albumInput = (spotifyId: string) =>
    ({ snapshotId, spotifyId, kind: 'album' }) satisfies ProviderSearchOpenInput
  request.mockClear()

  expect(await opened(albumInput(libraryAlbum))).toEqual({
    kind: 'album',
    id: 'album-library',
  })
  expect(request).not.toHaveBeenCalled()

  // This release is still available in the app when the provider refuses the read.
  expect(await opened(albumInput(outsideAlbum))).toEqual({
    kind: 'album',
    id: 'album-outside',
  })
  expect(albumReads()).toEqual([`/v1/albums/${outsideAlbum}`])
  request.mockClear()

  const [first, repeat] = await Promise.all([
    opened(albumInput(nestedAlbum)),
    opened(albumInput(nestedAlbum)),
  ])
  expect(repeat).toEqual(first)
  expect(albumReads()).toEqual([`/v1/albums/${nestedAlbum}`])

  const { rows } = await pool.query(
    `select m.in_library, m.title, a.spotify_url,
            (select count(*)::int from track where album_media_item_id = m.id) as tracks,
            (select count(*)::int from catalog_observation
             where snapshot_id = $2 and target_id = m.id and operation = 'spotify-catalog-search') as search_observations,
            (select count(*)::int from library_track join media_item t on t.id = library_track.media_item_id
             where album_media_item_id = m.id and t.in_library) as library_tracks
     from media_item m join album a on a.media_item_id = m.id where m.id = $1`,
    [first.id, snapshotId],
  )
  expect(rows).toEqual([
    {
      in_library: false,
      title: 'Track Only Release',
      spotify_url: `https://open.spotify.com/album/${nestedAlbum}`,
      tracks: 1,
      search_observations: 1,
      library_tracks: 0,
    },
  ])
  expect((await pool.query('select from catalog_addition')).rowCount).toBe(0)
  expect(
    (
      await pool.query(
        `select id from media_item where title in ('Night Signal', 'Night Signal Outro')`,
      )
    ).rowCount,
  ).toBe(0)

  const standalone = await opened(albumInput(newAlbum))
  expect(albumReads().at(-1)).toBe(`/v1/albums/${newAlbum}`)
  expect(
    (
      await pool.query(
        `select title, in_library from media_item where id = $1`,
        [standalone.id],
      )
    ).rows,
  ).toEqual([{ title: 'Night Signal', in_library: false }])
})

it('rejects absent, foreign, unsuccessful and deleted evidence and never opens an unrelated ID', async () => {
  const snapshotId = await searchSnapshot('private evidence')
  const input = {
    snapshotId,
    spotifyId: newArtist,
    kind: 'artist',
  } satisfies ProviderSearchOpenInput
  request.mockClear()
  expect((await open(input, 'session=other')).status).toBe(404)
  expect((await open({ ...input, spotifyId: newPlaylist })).status).toBe(404)
  expect((await open({ ...input, snapshotId: 'missing' })).status).toBe(404)

  await pool.query(
    `update provider_snapshot set created_at = created_at - interval '5 hours' where id = $1`,
    [snapshotId],
  )
  expect((await open(input)).status).toBe(200)
  await pool.query(
    `update provider_snapshot set payload = jsonb_set(payload, '{response,status}', '503') where id = $1`,
    [snapshotId],
  )
  expect((await open(input)).status).toBe(404)
  await pool.query(`delete from provider_snapshot where id = $1`, [snapshotId])
  expect((await open(input)).status).toBe(404)
  expect(request).not.toHaveBeenCalled()
})

it('does not choose between multiple owners or reopen a hidden album', async () => {
  const snapshotId = await searchSnapshot('conflicting matches')
  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library, metadata) values
      ('album-conflict', 'album-conflict', 'album', 'Different Release', false, '{}'),
      ('album-hidden', 'album-hidden', 'album', 'Hidden Release', false, '{"legacyHidden":true}');
    insert into album (media_item_id, spotify_url) values
      ('album-conflict', 'https://open.spotify.com/album/${libraryAlbum}'),
      ('album-hidden', 'https://open.spotify.com/album/${hiddenAlbum}');
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('confirmed-release', 'album-library', 'spotify', 'album', '${libraryAlbum}');
    insert into artist (id, name, catalog_provider, catalog_external_id) values
      ('artist-native', 'Artist With Multiple Owners', 'spotify', '${hiddenAlbumArtist}'),
      ('artist-profiled', 'An Artist Profile', null, null);
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data) values
      ('claimed-artist', 'artist-profiled', 'spotify', '{}', '{"externalId":"${hiddenAlbumArtist}"}');
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id) values
      ('artist-profiled', 'spotify', 'claimed-artist');
  `)
  request.mockClear()
  expect(
    (await open({ snapshotId, kind: 'album', spotifyId: libraryAlbum })).status,
  ).toBe(409)
  expect(
    (await open({ snapshotId, kind: 'album', spotifyId: hiddenAlbum })).status,
  ).toBe(409)
  expect(
    (await open({ snapshotId, kind: 'artist', spotifyId: hiddenAlbumArtist }))
      .status,
  ).toBe(409)
  expect(request).not.toHaveBeenCalled()
  expect(
    (
      await pool.query(
        'select from catalog_observation where snapshot_id = $1',
        [snapshotId],
      )
    ).rowCount,
  ).toBe(0)
})

it('opens a saved album named in a track result by its legacy Spotify reference', async () => {
  const spotifyId = id('LegacyAlbum')
  await pool.query(`
    insert into media_item (id, slug, media_type, title, in_library) values
      ('album-legacy', 'album-legacy', 'album', 'Legacy Release', true);
    insert into album (media_item_id) values ('album-legacy');
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('legacy-spotify', 'album-legacy', 'lastfm', 'spotify', '${spotifyId}');
  `)
  request.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    if (
      url.origin === 'https://api.spotify.com' &&
      url.pathname === '/v1/search'
    )
      return Response.json({
        tracks: {
          items: [
            {
              ...trackEntry(id('LegacyTrack'), 'Legacy Song'),
              album: albumEntry(spotifyId, 'Legacy Release'),
            },
          ],
        },
      })
    throw new Error('Unexpected offline provider request')
  })
  const snapshotId = await searchSnapshot('legacy Spotify reference')
  const input: ProviderSearchOpenInput = {
    snapshotId,
    kind: 'album',
    spotifyId,
  }
  request.mockClear()
  expect(await opened(input)).toEqual({
    kind: 'album',
    id: 'album-legacy',
  })

  await pool.query(`
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('new-spotify-address', 'album-legacy', 'spotify', 'album', '${id('DifferentAlbum')}');
  `)
  expect((await open(input)).status).toBe(409)

  await pool.query(`
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
      ('primary-spotify-address', 'album-legacy', 'spotify', 'album', '${spotifyId}');
  `)
  expect(await opened(input)).toEqual({ kind: 'album', id: 'album-legacy' })

  await pool.query(`
    delete from provider_reference where id in ('new-spotify-address', 'primary-spotify-address');
    update provider_reference set metadata = '{"rejected":true}' where id = 'legacy-spotify';
    update album set spotify_url = 'https://open.spotify.com/album/${spotifyId}' where media_item_id = 'album-legacy';
  `)
  expect((await open(input)).status).toBe(409)
  expect(request).not.toHaveBeenCalled()
})
