import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  PublicSpotifyPlaylistAddressSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { SoundchartsPlaylistSchema } from '@repo/schemas/soundcharts'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import { processQueuedJobs } from '@/services/jobs'
import { latestPublicPlaylistSnapshot } from '@/services/playlist-members'
import {
  choosePlaylistProvider,
  playlistChoiceId,
  publicPlaylistSource,
} from '@/services/public-playlist-source'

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
        expect(endpoint.searchParams.get('limit')).toBe('50')
        expect(headers.get('authorization')).toBe('Bearer ' + apiKey)
        return Response.json({
          playlists: {
            items: [
              ...Array.from({ length: 49 }, (_, index) => {
                const id = String(index).padStart(22, '0')
                return {
                  type: 'playlist',
                  id,
                  name: 'Playlist ' + index,
                  uri: 'spotify:playlist:' + id,
                  external_urls: {
                    spotify: 'https://open.spotify.com/playlist/' + id,
                  },
                  images: [],
                }
              }),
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
  expect(ground.playlists).toHaveLength(50)
  expect(ground.playlists.at(-1)).toEqual({
    spotifyPlaylistId,
    name,
    url,
    artworkUrl: null,
  })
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
  const choiceId = playlistChoiceId(owner, opened.playlistId)
  expect(
    await fixture
      .select()
      .from(schema.catalogObservation)
      .where(eq(schema.catalogObservation.id, choiceId)),
  ).toHaveLength(0)
  // Before the new default, an explicit choice and a default read stored the same row.
  await fixture.insert(schema.catalogObservation).values({
    id: choiceId,
    targetKind: 'playlist-reader',
    targetId: opened.playlistId,
    operation: 'playlist-listing-choice',
    provider: 'social-fetch',
  })
  expect(
    await ok(
      request('/soundcharts/playlists/' + opened.playlistId + '/snapshot'),
      SoundchartsPlaylistSchema,
    ),
  ).toMatchObject({ selectedProvider: 'social-fetch' })
  await choosePlaylistProvider(
    await publicPlaylistSource(fixture, opened.playlistId, owner),
    'groundsocial',
    true,
  )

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

it('opens Spotify results across Soundcharts pages and resolves pasted links without a name or contents request', async () => {
  const provider = 'soundcharts'
  const spotifyPlaylistId = 'c'.repeat(22)
  const linkPlaylistId = 'd'.repeat(22)
  const privateId = 'e'.repeat(22)
  const nativeLinkId = 'f'.repeat(22)
  const query = 'Fixture Query / no path in archive'
  const spotifyUrl = (id: string) => `https://open.spotify.com/playlist/${id}`
  const searchPath = '/spotify/public-playlists/search'
  const openPath = '/spotify/public-playlists/open'
  const openUrlPath = '/spotify/public-playlists/open-url'
  const catalogue = 'https://customer.api.soundcharts.com'
  const token = 'fixture-bearer-value'
  const hit = {
    uuid: '7e7b2097-967e-f975-e629-e9d45bf1c671',
    platform: 'spotify',
    identifier: spotifyPlaylistId,
    url: spotifyUrl(spotifyPlaylistId),
    name: 'Fixture result',
    latestSubscriberCount: 750,
  }
  for (const [name, values] of [
    [
      provider,
      { clientId: 'fixture-chart-id', clientSecret: 'fixture-chart-secret' },
    ],
    ['groundsocial', { apiKey: 'fixture-ground-key' }],
  ]) {
    expect(
      (await request(`/providers/${name}/secrets`, { values }, owner, 'PATCH'))
        .status,
    ).toBe(200)
  }

  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === 'https://account.soundcharts.com') {
        expect(url.pathname).toBe('/oauth/token')
        return Response.json({
          access_token: token,
          token_type: 'bearer',
          expires_in: 600,
        })
      }
      if (url.origin === 'https://api.groundsocial.dev') {
        expect(url.pathname).toBe(`/v1/spotify/playlists/${nativeLinkId}`)
        calls.push('groundsocial native playlist')
        return Response.json({
          playlist: {
            id: nativeLinkId,
            name: 'Fixture verified playlist title',
          },
          tracks: { total: 0, offset: 0, items: [] },
          next_cursor: null,
        })
      }
      expect(url.origin).toBe(catalogue)
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Bearer ${token}`,
      )
      if (url.pathname.endsWith('/Denied')) {
        calls.push('denied')
        return Response.json(
          { message: 'Fixture entitlement denied' },
          { status: 403 },
        )
      }
      if (
        url.pathname ===
        `/api/v2.8/playlist/by-platform/spotify/${linkPlaylistId}`
      ) {
        calls.push('lookup')
        return Response.json({
          object: {
            ...hit,
            uuid: '8ed42523-fc11-4daa-8dd3-90ec59d4ffa2',
            identifier: linkPlaylistId,
            url: spotifyUrl(linkPlaylistId),
            name: 'Fixture pasted playlist',
          },
        })
      }
      expect(decodeURIComponent(url.pathname)).toBe(
        '/api/v2/playlist/search/' + query,
      )
      const offset = Number(url.searchParams.get('offset'))
      calls.push(`search ${offset}`)
      expect([...url.searchParams.keys()]).toEqual(['offset', 'limit'])
      expect(url.searchParams.get('limit')).toBe('20')
      return Response.json({
        items:
          offset === 0
            ? Array.from({ length: 20 }, () => ({ ...hit, platform: 'deezer' }))
            : [hit],
        page: { offset, limit: 20, total: 21 },
      })
    },
  )

  const denied = await request(searchPath, { provider, query: 'Denied' })
  expect(denied.status).toBe(502)
  expect(await denied.text()).toContain('denied access')
  const [state] = await fixture
    .select({ halted: schema.providerRequestState.halted })
    .from(schema.providerRequestState)
    .where(eq(schema.providerRequestState.provider, provider))
  expect(state?.halted).toBe(false)
  const before = await fixture
    .select({ id: schema.playlist.id })
    .from(schema.playlist)
  const first = await ok(
    request(searchPath, { provider, query }),
    PublicSpotifyPlaylistSearchSchema,
  )
  expect(first).toMatchObject({ provider, playlists: [], nextOffset: 20 })
  expect(calls).toEqual(['denied', 'search 0'])
  const more = await ok(
    request(searchPath, { provider, query, offset: first.nextOffset }),
    PublicSpotifyPlaylistSearchSchema,
  )
  expect(more).toMatchObject({
    provider,
    playlists: [
      {
        spotifyPlaylistId,
        subscriberCount: 750,
        soundchartsPlaylistId: hit.uuid,
      },
    ],
    nextOffset: null,
  })
  expect(
    await fixture.select({ id: schema.playlist.id }).from(schema.playlist),
  ).toEqual(before)
  const [receipt] = await fixture
    .select()
    .from(schema.providerResponse)
    .where(eq(schema.providerResponse.jobId, more.jobId))
  expect(receipt?.requestUrl).toBe(catalogue)
  expect(receipt?.requestKey).toBeNull()
  expect(JSON.stringify(receipt)).not.toContain(query)
  expect(JSON.stringify(receipt)).not.toContain(token)
  expect(JSON.stringify(receipt?.body)).toContain(hit.uuid)
  expect(
    (await request(openPath, { jobId: first.jobId, spotifyPlaylistId })).status,
  ).toBe(404)
  const opened = await ok(
    request(openPath, { jobId: more.jobId, spotifyPlaylistId }),
    PublicSpotifyPlaylistAddressSchema,
  )
  expect(
    await ok(
      request(openPath, { jobId: more.jobId, spotifyPlaylistId }),
      PublicSpotifyPlaylistAddressSchema,
    ),
  ).toEqual(opened)
  const discovered = await ok(
    request(`/soundcharts/playlists/${opened.playlistId}/snapshot`),
    SoundchartsPlaylistSchema,
  )
  expect(discovered).toMatchObject({
    selectedProvider: 'groundsocial',
    source: {
      name: hit.name,
      sourceUrl: spotifyUrl(spotifyPlaylistId),
      subscriberCount: 750,
      metadataReceipt: { jobId: more.jobId },
    },
    snapshot: null,
  })
  expect(
    await ok(
      request(openUrlPath, {
        provider,
        url: `${spotifyUrl(spotifyPlaylistId)}?si=fixture`,
      }),
      PublicSpotifyPlaylistAddressSchema,
    ),
  ).toEqual(opened)
  const link = `https://open.spotify.com/intl-en/playlist/${linkPlaylistId}?si=keep-private#copied`
  const linked = await ok(
    request(openUrlPath, { provider, url: link }),
    PublicSpotifyPlaylistAddressSchema,
  )
  expect(
    await ok(
      request(openUrlPath, { provider, url: spotifyUrl(linkPlaylistId) }),
      PublicSpotifyPlaylistAddressSchema,
    ),
  ).toEqual(linked)
  expect(
    await ok(
      request(`/soundcharts/playlists/${linked.playlistId}/snapshot`),
      SoundchartsPlaylistSchema,
    ),
  ).toMatchObject({
    selectedProvider: provider,
    source: {
      name: 'Fixture pasted playlist',
      sourceUrl: spotifyUrl(linkPlaylistId),
    },
    snapshot: null,
  })

  await fixture.insert(schema.spotifyPlaylistListing).values({
    userId: owner,
    playlists: [{ spotifyId: privateId, public: false }],
    listedAt: new Date(),
  })
  expect(
    (await request(openUrlPath, { provider, url: spotifyUrl(privateId) }))
      .status,
  ).toBe(422)
  for (const url of [
    spotifyUrl('short'),
    `https://open.spotify.com/track/${privateId}`,
    `https://open.spotify.com.example.test/playlist/${privateId}`,
    `https://open.spotify.com@another.test/playlist/${privateId}`,
  ]) {
    expect((await request(openUrlPath, { provider, url })).status).toBe(422)
    expect((await request(searchPath, { provider, query: url })).status).toBe(
      422,
    )
  }
  expect((await request(searchPath, { provider, query: link })).status).toBe(
    422,
  )
  const nativeLink = { provider: 'groundsocial', url: spotifyUrl(nativeLinkId) }
  const native = await ok(
    request(openUrlPath, nativeLink),
    PublicSpotifyPlaylistAddressSchema,
  )
  expect(
    await ok(
      request(openUrlPath, nativeLink),
      PublicSpotifyPlaylistAddressSchema,
    ),
  ).toEqual(native)
  expect(calls).toEqual(['denied', 'search 0', 'search 20', 'lookup'])
  const importPath = '/spotify/public-playlists/import'
  expect(
    await ok(request(importPath, native), EnrichmentResultSchema),
  ).toMatchObject({ queued: 1, skipped: 0 })
  expect(
    await ok(request(importPath, native), EnrichmentResultSchema),
  ).toMatchObject({ queued: 0, skipped: 1 })
  const reading = await ok(
    request(`/soundcharts/playlists/${native.playlistId}/snapshot`),
    SoundchartsPlaylistSchema,
  )
  if (!reading.job) throw new Error('Expected a pending playlist read.')
  const [choice] = await fixture
    .select({
      provider: schema.catalogObservation.provider,
      details: schema.catalogObservation.details,
    })
    .from(schema.catalogObservation)
    .where(
      eq(
        schema.catalogObservation.id,
        playlistChoiceId(owner, native.playlistId),
      ),
    )
  expect(choice).toEqual({
    provider: 'groundsocial',
    details: { explicit: false },
  })
  await processQueuedJobs()
  await processQueuedJobs()
  expect(
    await ok(
      request(`/soundcharts/playlists/${native.playlistId}/snapshot`),
      SoundchartsPlaylistSchema,
    ),
  ).toMatchObject({
    source: {
      name: 'Fixture verified playlist title',
      metadataReceipt: { jobId: reading.job.jobId },
    },
    snapshot: { complete: true, total: 0 },
  })
  const rows = await fixture
    .select()
    .from(schema.playlist)
    .where(eq(schema.playlist.spotifyId, nativeLinkId))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    id: native.playlistId,
    name: 'Fixture verified playlist title',
    source: 'spotify',
  })
  expect(calls).toEqual([
    'denied',
    'search 0',
    'search 20',
    'lookup',
    'groundsocial native playlist',
  ])
})

it('prefers the default cached snapshot for an unchosen reader and preserves legacy and explicit choices', async () => {
  const playlistId = 'fixture-cached-playlist'
  const choiceId = playlistChoiceId(owner, playlistId)
  const candidates = [
    {
      provider: 'groundsocial',
      version: 'ground-cache',
      total: 11,
      observedAt: new Date('2026-01-01T12:00:00Z'),
    },
    {
      provider: 'social-fetch',
      version: 'social-cache',
      total: 22,
      observedAt: new Date('2026-01-02T12:00:00Z'),
    },
  ]
  await fixture.insert(schema.catalogObservation).values(
    candidates.map(({ provider, version, total, observedAt }) => ({
      id: version,
      targetKind: 'playlist',
      targetId: playlistId,
      provider,
      operation: 'playlist-contents',
      relationshipRole: 'playlist_snapshot',
      observedAt,
      details: { version, total, complete: true },
    })),
  )
  const read = () =>
    fixture.execute(
      latestPublicPlaylistSnapshot(playlistId, undefined, choiceId),
    )
  expect((await read()).rows).toEqual([{ version: 'ground-cache', total: 11 }])
  await fixture.insert(schema.catalogObservation).values({
    id: choiceId,
    targetKind: 'playlist-reader',
    targetId: playlistId,
    provider: 'social-fetch',
    operation: 'playlist-listing-choice',
  })
  expect((await read()).rows).toEqual([{ version: 'social-cache', total: 22 }])
  for (const explicit of [false, true]) {
    await fixture
      .update(schema.catalogObservation)
      .set({ details: { explicit } })
      .where(eq(schema.catalogObservation.id, choiceId))
    expect((await read()).rows).toEqual([
      explicit
        ? { version: 'social-cache', total: 22 }
        : { version: 'ground-cache', total: 11 },
    ])
  }
})
