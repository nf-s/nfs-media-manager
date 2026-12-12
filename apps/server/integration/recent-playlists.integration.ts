import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { RecentPlaylistsSchema } from '@repo/schemas/library-playlists'
import { SPOTIFY_PLAYLIST_ADD_TRACK_TASK } from '@repo/schemas/track-playlist-additions'
import { SPOTIFY_PLAYLIST_ADD_ALBUM_TASK } from '@repo/schemas/tracks'
import { env } from '@/env'
import { ServerError } from '@/lib/error'
import { createOpenAPIApp, createResponseSchema } from '@/lib/openapi'
import routes from '@/routes/library-playlists'
import * as schema from '@/schemas/db'

const name = `recent_playlists_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
  connectionTimeoutMillis: 5000,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
const database = drizzle(pool, { schema })
vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return { env: { ...env, OWNER_EMAIL: undefined, OWNER_USER_ID: undefined } }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get('x-test-owner')
        return id
          ? {
              user: { id, email: `${id}@example.test` },
              session: { userId: id },
            }
          : null
      },
    },
  },
}))

const route = '/api/v1/library-playlists'
const app = createOpenAPIApp().route(route, routes)
app.onError((error, c) => {
  if (error instanceof ServerError)
    return c.json(error.response, error.response.statusCode)
  throw error
})

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Live requests forbidden')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${name}`)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await pool.query(`
    insert into "user" (id, name, email) values
      ('primary', 'Primary fixture user', 'primary@example.test'),
      ('secondary', 'Secondary fixture user', 'secondary@example.test');
    insert into media_item (id, slug, media_type, title) values
      ('track-1', 'track-1', 'track', 'Fixture recording 1'),
      ('track-2', 'track-2', 'track', 'Fixture recording 2'),
      ('album-1', 'album-1', 'album', 'Fixture album');
    insert into library_playlist (id, library, type, name, view, deleted_at, updated_at) values
      ('latest', 'tracks', 'playlist', 'Latest', null, null, '2026-01-15'),
      ('previous', 'tracks', 'playlist', 'Previous', null, null, '2026-01-08'),
      ('stale', 'tracks', 'playlist', 'Stale', null, null, '2026-01-30'),
      ('earlier', 'tracks', 'playlist', 'Earlier', null, null, '2026-01-02'),
      ('empty', 'tracks', 'playlist', 'Empty', null, null, '2026-01-31'),
      ('removed', 'tracks', 'playlist', 'Removed', null, null, '2026-01-28'),
      ('deleted', 'tracks', 'playlist', 'Deleted', null, '2026-01-29', '2026-01-29'),
      ('smart', 'tracks', 'smart', 'Smart', '{}', null, '2026-01-28'),
      ('album', 'albums', 'playlist', 'Album', null, null, '2026-01-24');
    insert into library_playlist_entry
      (id, playlist_id, position, media_item_id, batch_id, added_at, removed_batch_id, removed_at)
    select v.id, v.playlist_id, v.position, v.item, 'added', v.added_at::timestamp,
      v.removal_id, case when v.removal_id is not null then timestamp '2026-01-31' end
    from (values
      ('latest-1', 'latest', 1, 'track-1', '2026-01-11', null),
      ('latest-2', 'latest', 2, 'track-2', '2026-01-15', null),
      ('previous-1', 'previous', 1, 'track-2', '2026-01-08', null),
      ('stale-1', 'stale', 1, 'track-2', '2026-01-04', null),
      ('stale-2', 'stale', 2, 'track-1', '2026-01-30', 'removal'),
      ('earlier-1', 'earlier', 1, 'track-1', '2026-01-02', null),
      ('removed-1', 'removed', 1, 'track-1', '2026-01-28', 'removal'),
      ('deleted-1', 'deleted', 1, 'track-1', '2026-01-29', null),
      ('album-1', 'album', 1, 'album-1', '2026-01-24', null)
    ) v(id, playlist_id, position, item, added_at, removal_id);
    insert into playlist (id, name, kind, source, spotify_id, spotify_editable) values
      ('spotify-running', 'Running', 'playlist', 'spotify', 'running', true),
      ('spotify-repeat', 'Current name', 'playlist', 'spotify', 'repeat', true),
      ('spotify-saved', 'Saved', 'playlist', 'spotify', 'saved', true),
      ('spotify-older', 'Older', 'playlist', 'spotify', 'older', true),
      ('spotify-readonly', 'Read-only', 'playlist', 'spotify', 'read-only', false),
      ('spotify-unimported', 'Unimported', 'playlist', null, 'unimported', true),
      ('spotify-collection', 'Collection', 'collection', 'spotify', 'collection', true),
      ('spotify-cancelled', 'Cancelled', 'playlist', 'spotify', 'cancelled', true),
      ('spotify-failed', 'Failed', 'playlist', 'spotify', 'failed', true),
      ('spotify-other-user', 'Other user', 'playlist', 'spotify', 'other-user', true);
    insert into playlist_pending_addition (id, playlist_id, spotify_track_id, batch_id, duplicates, state, added_by_user_id, added_at)
    values ('waiting', 'spotify-running', 'track', 'one', 'skip', 'pending', 'primary', '2026-01-20'),
           ('sent', 'spotify-repeat', 'track', 'two', 'again', 'sent', 'primary', '2026-01-19'),
           ('skipped', 'spotify-older', 'track', 'three', 'skip', 'skipped', 'primary', '2026-01-28'),
           ('failed', 'spotify-older', 'track', 'four', 'skip', 'not-sent', 'primary', '2026-01-29');
  `)
  await pool.query(
    `
    insert into scrape_job (id, provider, scope, options, requested_by_user_id, status, created_at)
    select v.id, 'spotify', '{}', jsonb_build_object('task', v.task, 'playlistId',
      v.playlist_id, 'spotifyPlaylistId', v.spotify_id, 'playlistName', 'Old name'), v.owner,
      v.status::job_status, v.created_at::timestamp
    from (values
      ('repeat-track', $1, 'spotify-repeat', 'repeat', 'primary', 'succeeded', '2026-01-11'),
      ('repeat-failed', $1, 'spotify-repeat', 'repeat', 'primary', 'failed', '2026-01-28'),
      ('saved', $1, 'spotify-saved', 'saved', 'primary', 'succeeded', '2026-01-10'),
      ('older', $1, 'spotify-older', 'older', 'primary', 'succeeded', '2026-01-07'),
      ('read-only', $2, 'spotify-readonly', 'read-only', 'primary', 'succeeded', '2026-01-30'),
      ('unimported', $1, 'spotify-unimported', 'unimported', 'primary', 'succeeded', '2026-01-30'),
      ('collection', $1, 'spotify-collection', 'collection', 'primary', 'succeeded', '2026-01-30'),
      ('cancelled', $2, 'spotify-cancelled', 'cancelled', 'primary', 'cancelled', '2026-01-30'),
      ('failed', $2, 'spotify-failed', 'failed', 'primary', 'failed', '2026-01-30'),
      ('stale', $1, 'spotify-older', 'previous-identity', 'primary', 'succeeded', '2026-01-30'),
      ('deleted', $2, 'spotify-deleted', 'deleted', 'primary', 'succeeded', '2026-01-30'),
      ('other-task', 'spotify-playlist-import', 'spotify-older', 'older', 'primary', 'succeeded', '2026-01-30'),
      ('other-user', $1, 'spotify-other-user', 'other-user', 'secondary', 'succeeded', '2026-01-30')
    ) v(id, task, playlist_id, spotify_id, owner, status, created_at);`,
    [SPOTIFY_PLAYLIST_ADD_TRACK_TASK, SPOTIFY_PLAYLIST_ADD_ALBUM_TASK],
  )
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${name}`)
  await admin.end()
})

const request = (query: string, owner = 'primary') =>
  app.request(`${route}/recent?${query}`, {
    headers: { 'x-test-owner': owner },
  })

async function recent(query: string, owner?: string) {
  const response = await request(query, owner)
  expect(response.status).toBe(200)
  const body = createResponseSchema(RecentPlaylistsSchema).parse(
    await response.json(),
  )
  return body.data.items
}

it('requires authentication and validates the library and scope', async () => {
  expect((await app.request(`${route}/recent?library=tracks`)).status).toBe(401)
  expect((await request('library=artists')).status).toBe(422)
  expect((await request('library=tracks&scope=other')).status).toBe(422)
})

it('ranks one library by active additions and applies exclusion before the limit', async () => {
  const items = await recent('library=tracks&itemId=track-1')
  expect(items).toMatchObject([
    {
      source: 'library',
      playlist: { id: 'latest', entryCount: 2, containsItem: true },
    },
    {
      source: 'library',
      playlist: { id: 'previous', entryCount: 1, containsItem: false },
    },
    {
      source: 'library',
      playlist: { id: 'stale', entryCount: 1, containsItem: false },
    },
  ])
  const withoutLatest = await recent('library=tracks&excludePlaylistId=latest')
  expect(withoutLatest.map(({ playlist }) => playlist.id)).toEqual([
    'previous',
    'stale',
    'earlier',
  ])
  expect(withoutLatest[0]?.playlist).not.toHaveProperty('containsItem')
})

it('shares eligible Spotify destinations between Albums and Tracks and gives the combined scope one limit', async () => {
  const spotify = [
    { source: 'spotify', playlist: { id: 'spotify-running', name: 'Running' } },
    {
      source: 'spotify',
      playlist: { id: 'spotify-repeat', name: 'Current name' },
    },
    { source: 'spotify', playlist: { id: 'spotify-saved', name: 'Saved' } },
  ]
  expect(await recent('library=tracks&scope=spotify')).toEqual(spotify)
  expect(await recent('library=albums&scope=spotify')).toEqual(spotify)
  expect(await recent('library=films&scope=spotify')).toEqual([])
  expect(await recent('library=tracks&scope=spotify', 'secondary')).toEqual([
    {
      source: 'spotify',
      playlist: { id: 'spotify-other-user', name: 'Other user' },
    },
  ])
  const combined = await recent(
    'library=tracks&scope=both&excludePlaylistId=spotify-running',
  )
  expect(combined.map(({ playlist }) => playlist.id)).toEqual([
    'spotify-repeat',
    'latest',
    'spotify-saved',
  ])
  const albums = await recent(
    'library=albums&scope=both&excludePlaylistId=album',
  )
  expect(albums).toEqual(spotify)
})
