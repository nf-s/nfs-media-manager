import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  PublicSpotifyPlaylistAddressSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import { SoundchartsPlaylistSchema } from '@repo/schemas/soundcharts'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = 'public_spotify_search_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const owner = 'fixture-owner'
const other = 'fixture-other'
let created = false

vi.mock('@/env', async (original) => {
  const actual = await original<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      SCRAPING_ENABLED: true,
      MEDIA_PLUGIN_PATHS: [],
      OWNER_EMAIL: undefined,
      OWNER_USER_ID: undefined,
    },
  }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
  get providerLookupDb() {
    return fixture
  },
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        const account = headers.get('cookie')
        if (account !== owner && account !== other) return null
        return {
          user: { id: account, email: account + '@example.test' },
          session: { userId: account },
        }
      },
    },
  },
}))

beforeAll(async () => {
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values([
    { id: owner, name: owner, email: owner + '@example.test' },
    { id: other, name: other, email: other + '@example.test' },
  ])
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
})

function request(
  path: string,
  input?: unknown,
  account = owner,
  method = input ? 'POST' : 'GET',
) {
  return app.request('/api/v1' + path, {
    method,
    headers: {
      cookie: account,
      origin: env.TRUSTED_ORIGINS[0] ?? env.APP_URL,
      'content-type': 'application/json',
    },
    body: input ? JSON.stringify(input) : undefined,
  })
}

async function ok<Shape extends z.ZodType>(
  response: Promise<Response>,
  shape: Shape,
) {
  const result = await response
  expect(
    result.status,
    result.ok ? undefined : await result.clone().text(),
  ).toBe(200)
  return z.object({ data: shape }).parse(await result.json()).data
}

it('searches only the selected provider and registers only an explicitly opened verified result', async () => {
  const spotifyPlaylistId = 'a'.repeat(22)
  const url = 'https://open.spotify.com/playlist/' + spotifyPlaylistId
  const name = 'Fixture playlist'
  const apiKey = 'fixture-secret-only'
  const query = 'Fixture query'
  const searchPath = '/spotify/public-playlists/search'
  const openPath = '/spotify/public-playlists/open'
  for (const provider of ['groundsocial', 'social-fetch']) {
    expect(
      (
        await request(
          '/providers/' + provider + '/secrets',
          { values: { apiKey } },
          owner,
          'PATCH',
        )
      ).status,
    ).toBe(200)
  }

  const searched: string[] = []
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const endpoint = new URL(input instanceof Request ? input.url : input)
      searched.push(endpoint.origin)
      expect(endpoint.pathname).toBe('/v1/spotify/search')
      const headers = new Headers(init?.headers)
      if (endpoint.origin === 'https://api.groundsocial.dev') {
        expect(endpoint.searchParams.get('q')).toBe(query)
        expect(endpoint.searchParams.get('type')).toBe('playlist')
        expect(headers.get('authorization')).toBe('Bearer ' + apiKey)
        return Response.json({
          playlists: {
            items: [
              {
                type: 'playlist',
                id: spotifyPlaylistId,
                name,
                uri: 'spotify:playlist:' + spotifyPlaylistId,
                external_urls: { spotify: url },
                images: [],
                owner: { id: 'owner-hidden' },
              },
            ],
          },
          next_cursor: 'ignored',
        })
      }
      expect(endpoint.origin).toBe('https://api.socialfetch.dev')
      expect(endpoint.searchParams.get('query')).toBe(query)
      expect(headers.get('x-api-key')).toBe(apiKey)
      return Response.json({
        data: {
          query,
          tracks: [],
          playlists: [
            {
              playlistId: spotifyPlaylistId,
              title: name,
              playlistUrl: url,
              coverArtUrl: null,
              owner: { userId: 'owner-hidden' },
            },
          ],
        },
        meta: { creditsCharged: 1 },
      })
    },
  )
  const ground = await ok(
    request(searchPath, { provider: 'groundsocial', query }),
    PublicSpotifyPlaylistSearchSchema,
  )
  expect(ground.playlists).toEqual([
    { spotifyPlaylistId, name, url, artworkUrl: null },
  ])
  expect(searched).toEqual(['https://api.groundsocial.dev'])
  expect(await fixture.select().from(schema.playlist)).toHaveLength(0)
  const receipts = await fixture.select().from(schema.providerResponse)
  expect(receipts).toHaveLength(1)
  expect(receipts[0]?.jobId).toBe(ground.jobId)
  const evidence = JSON.stringify(receipts)
  for (const privateValue of [apiKey, query, 'owner-hidden'])
    expect(evidence).not.toContain(privateValue)

  const input = { jobId: ground.jobId, spotifyPlaylistId }
  expect((await request(openPath, input, other)).status).toBe(404)
  expect(
    (await request(openPath, { ...input, spotifyPlaylistId: 'b'.repeat(22) }))
      .status,
  ).toBe(404)
  const opened = await ok(
    request(openPath, input),
    PublicSpotifyPlaylistAddressSchema,
  )
  const snapshot = await ok(
    request('/soundcharts/playlists/' + opened.playlistId + '/snapshot'),
    SoundchartsPlaylistSchema,
  )
  expect(snapshot).toMatchObject({
    selectedProvider: 'groundsocial',
    source: { name, sourceUrl: url },
    snapshot: null,
  })
  expect(searched).toEqual(['https://api.groundsocial.dev'])

  const social = await ok(
    request(searchPath, { provider: 'social-fetch', query }),
    PublicSpotifyPlaylistSearchSchema,
  )
  expect(
    await ok(
      request(openPath, { jobId: social.jobId, spotifyPlaylistId }),
      PublicSpotifyPlaylistAddressSchema,
    ),
  ).toEqual(opened)
  expect(await fixture.select().from(schema.playlist)).toHaveLength(1)
  expect(
    (
      await ok(
        request('/soundcharts/playlists/' + opened.playlistId + '/snapshot'),
        SoundchartsPlaylistSchema,
      )
    ).selectedProvider,
  ).toBe('groundsocial')
  expect(searched).toEqual([
    'https://api.groundsocial.dev',
    'https://api.socialfetch.dev',
  ])
  await fixture.insert(schema.catalogObservation).values({
    id: 'fixture-known-private',
    targetKind: 'playlist',
    targetId: opened.playlistId,
    provider: 'spotify',
    operation: 'playlist-listing',
    details: { public: false },
  })
  const blocked = await request(
    '/soundcharts/playlists/' + opened.playlistId + '/snapshot',
    {},
  )
  expect(blocked.status).toBe(422)
  const importPath = '/spotify/public-playlists/import'
  expect(
    (
      await request(importPath, {
        playlistId: opened.playlistId,
        refresh: 'yes',
      })
    ).status,
  ).toBe(422)
  // Sync now's fresh read stops at the same visibility check as any read.
  const refreshed = await request(importPath, {
    playlistId: opened.playlistId,
    refresh: true,
  })
  expect(refreshed.status).toBe(422)
  expect(await refreshed.text()).toContain('private')
  expect(searched).toHaveLength(2)
})
