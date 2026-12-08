import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { env } from '@/env'
import { createStableId } from '@/lib/media-utils'
import type { SpotifyRequest } from '@/lib/spotify-api'
import { fetchSpotifyListingPage } from '@/plugins/builtin/public-spotify'
import * as schema from '@/schemas/db'
import { promoteCatalogMedia } from '@/services/catalog-discoveries'
import type { TaskJobContext } from '@/services/jobs'
import {
  latestPublicPlaylistSnapshot,
  publicPlaylistEntries,
} from '@/services/playlist-members'
import {
  choosePlaylistProvider,
  publicPlaylistSource,
} from '@/services/public-playlist-source'
import {
  stageSpotifyListingPage,
  validateListingProgress,
} from '@/services/public-spotify-worker'
import { observeSoundchartsPlaylists } from '@/services/soundcharts-playlists'
import {
  prepareSpotifyTrackPlaylistAddition,
  runSpotifyTrackPlaylistAddition,
} from '@/services/spotify-track-playlist-additions'

const database = `playlist_load_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database, statement_timeout: 5_000 })
const fixture = drizzle(pool, { schema })
const ownerId = 'fixture-playlist-listener'
const total = 10_000
const pageSize = 100
const sourceSpotifyId = 'fixturepublicplaylist0'
const destinationSpotifyId = 'fixtureappendplaylist0'
const provider = 'groundsocial'
const repeatedSpotifyId = 'fixturerepeatedtrack00'

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
  get providerLookupDb() {
    return fixture
  },
}))

vi.mock('@/services/spotify-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/spotify-oauth')>()),
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    playlistChanges: true,
  }),
  spotifyPlaylistChangeToken: async () => 'fixture-token',
  spotifyOperation: (work: (request: SpotifyRequest) => Promise<unknown>) =>
    work((url, init) => fetch(url, init)),
}))

let created = false
beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture listener',
    email: 'listener@example.test',
  })
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

type State = Parameters<typeof stageSpotifyListingPage>[4]

function trackSpotifyId(position: number) {
  return position % 100 === 1
    ? repeatedSpotifyId
    : `fixture${String(position).padStart(15, '0')}`
}

function pageBody(offset: number) {
  const next = offset + pageSize
  return {
    playlist: { id: sourceSpotifyId, snapshot_id: 'fixture-revision' },
    tracks: {
      offset,
      total,
      items: Array.from({ length: pageSize }, (_, index) => {
        const position = offset + index + 1
        const id = trackSpotifyId(position)
        return {
          track: {
            type: 'track',
            id,
            uri: `spotify:track:${id}`,
            name: `Synthetic recording ${position}`,
            artists: [{ name: 'Synthetic artist' }],
            duration_ms: 180_000,
          },
        }
      }),
    },
    next_cursor: next === total ? null : String(next),
  }
}

async function responseReceipt(jobId: string, offset: number) {
  const id = randomUUID()
  const text = JSON.stringify(pageBody(offset))
  await fixture.insert(schema.providerResponse).values({
    id,
    jobId,
    provider,
    attempt: 1,
    ordinal: offset / pageSize + 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: Buffer.byteLength(text),
    body: { state: 'captured', text },
  })
  return id
}

async function seedPlaylists() {
  const destinationId = randomUUID()
  await fixture.insert(schema.playlist).values({
    id: destinationId,
    kind: 'playlist',
    name: 'Synthetic destination playlist',
    source: 'spotify',
    spotifyId: destinationSpotifyId,
    spotifyEditable: true,
    snapshotId: 'old-local-snapshot',
  })
  const [observed] = await fixture.transaction((tx) =>
    observeSoundchartsPlaylists(
      tx,
      [
        {
          providerPlaylistId: randomUUID(),
          platform: 'spotify',
          platformPlaylistId: sourceSpotifyId,
          storefront: null,
          name: 'Synthetic public playlist',
          curator: null,
          artworkUrl: null,
          sourceUrl: null,
        },
      ],
      {
        provider: 'soundcharts',
        occurrenceKey: 'synthetic-playlist',
        operation: 'discover',
      },
    ),
  )
  if (!observed) throw new Error('Missing public source fixture')
  const source = await publicPlaylistSource(
    fixture,
    observed.playlistId,
    ownerId,
  )
  await choosePlaylistProvider(source, provider, true)
  return { playlistId: observed.playlistId, destinationId }
}

async function seedAddition() {
  const id = randomUUID()
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    mediaType: 'track',
    title: 'Unrelated recording',
    inLibrary: false,
  })
  await fixture.insert(schema.libraryTrack).values({ mediaItemId: id })
  return id
}

function taskContext(jobId: string): TaskJobContext {
  return {
    jobId,
    requestedByUserId: ownerId,
    isActive: async () => true,
    assertActive: async () => {},
    log: async () => {},
    progress: async () => {},
    activity: async () => {},
    checkpoint: (write) => fixture.transaction(write),
  }
}

it('keeps library admission and direct Spotify append available during a 10,000-entry read', async () => {
  const secondRequestStarted = Promise.withResolvers<void>()
  const allowSecondResponse = Promise.withResolvers<void>()
  const requests: {
    method: string
    path: string
    body: RequestInit['body']
  }[] = []
  const requestedOffsets: number[] = []
  vi.stubGlobal('fetch', async (request: string | URL, init?: RequestInit) => {
    const url = new URL(request)
    if (
      url.origin === 'https://api.groundsocial.dev' &&
      url.pathname === `/v1/spotify/playlists/${sourceSpotifyId}`
    ) {
      const offset = Number(url.searchParams.get('after') ?? 0)
      requestedOffsets.push(offset)
      if (offset === pageSize) {
        secondRequestStarted.resolve()
        await allowSecondResponse.promise
      }
      return Response.json(pageBody(offset), {
        headers: { 'x-credits-charged': '1' },
      })
    }
    if (url.origin === 'https://api.spotify.com') {
      requests.push({
        method: init?.method ?? 'GET',
        path: url.pathname,
        body: init?.body,
      })
      if (
        init?.method === 'POST' &&
        url.pathname === `/v1/playlists/${destinationSpotifyId}/items`
      )
        return Response.json({ snapshot_id: 'fixture-append-snapshot' })
    }
    throw new Error('Unexpected provider request in public playlist fixture')
  })

  const { playlistId, destinationId } = await seedPlaylists()
  const firstUnrelated = await seedAddition()
  const lastUnrelated = await seedAddition()
  const jobId = randomUUID()
  const appendId = randomUUID()
  await fixture.insert(schema.scrapeJob).values([
    {
      id: jobId,
      status: 'running',
      provider,
      requestedByUserId: ownerId,
      scope: {},
      options: {},
    },
    {
      id: appendId,
      status: 'running',
      provider: 'spotify',
      requestedByUserId: ownerId,
      scope: {},
      options: {},
    },
  ])

  const listing = (async () => {
    let state: State | undefined
    for (let offset = 0; offset < total; offset += pageSize) {
      const page = await fetchSpotifyListingPage(
        provider,
        fetch,
        { apiKey: 'fixture-key' },
        sourceSpotifyId,
        state?.nextCursor ?? null,
        offset,
      )
      const loaded = validateListingProgress(page, state)
      const receipt = await responseReceipt(jobId, offset)
      const next: State = {
        loaded,
        total,
        nextCursor: page.nextCursor,
        revision: page.revision,
        seen: [
          ...(state?.seen ?? []),
          ...(page.nextCursor ? [page.nextCursor] : []),
        ],
        pages: offset / pageSize + 1,
        credits: offset / pageSize + 1,
        estimated: false,
        responseId: state?.responseId ?? receipt,
        spotifyId: sourceSpotifyId,
      }
      const save = fixture.transaction((tx) =>
        stageSpotifyListingPage(
          tx,
          jobId,
          { playlistId, provider },
          page,
          next,
          receipt,
        ),
      )
      if (page.nextCursor === null) {
        const [, addition] = await Promise.all([
          save,
          promoteCatalogMedia(lastUnrelated, ownerId),
        ])
        expect(addition).toEqual({ mediaItemId: lastUnrelated, created: true })
      } else await save
      state = next
    }
  })()

  try {
    await Promise.race([
      secondRequestStarted.promise,
      listing.then(() => {
        throw new Error(
          'The full listing finished before the second response was released',
        )
      }),
    ])
    const [progress] = await fixture
      .select({ details: schema.catalogObservation.details })
      .from(schema.catalogObservation)
      .where(
        eq(
          schema.catalogObservation.id,
          createStableId('playlist-progress', jobId),
        ),
      )
    expect(progress?.details).toMatchObject({
      loaded: pageSize,
      complete: false,
    })
    expect(
      (await fixture.execute(latestPublicPlaylistSnapshot(playlistId))).rows,
    ).toEqual([])
    const [entry] = await fixture
      .select({
        key: schema.catalogObservation.targetId,
        details: schema.catalogObservation.details,
      })
      .from(schema.catalogObservation)
      .where(
        and(
          eq(schema.catalogObservation.jobId, jobId),
          eq(schema.catalogObservation.targetKind, 'playlist-entry'),
          eq(schema.catalogObservation.position, 1),
        ),
      )
    if (!entry) throw new Error('The first page is unavailable during loading')
    const { trackId } = z.object({ trackId: z.string() }).parse(entry.details)
    const append = async () => {
      const options = await prepareSpotifyTrackPlaylistAddition(ownerId, {
        playlistId: destinationId,
        playlistEntryKey: entry.key,
        trackId,
      })
      const result = await runSpotifyTrackPlaylistAddition(
        taskContext(appendId),
        options,
      )
      if (result.outcome === 'failed') throw result.error
      expect(result).toMatchObject({
        outcome: 'complete',
        options: { added: 1, importJobId: null },
      })
      if (!result.persist) throw new Error('Missing Spotify append publication')
      await fixture.transaction(result.persist)
    }
    const [addition] = await Promise.all([
      promoteCatalogMedia(firstUnrelated, ownerId),
      append(),
    ])
    expect(addition).toEqual({ mediaItemId: firstUnrelated, created: true })
    expect(requests).toEqual([
      {
        method: 'POST',
        path: `/v1/playlists/${destinationSpotifyId}/items`,
        body: JSON.stringify({ uris: [`spotify:track:${repeatedSpotifyId}`] }),
      },
    ])
    expect(
      await fixture.query.playlistItem.findFirst({
        where: eq(schema.playlistItem.playlistId, destinationId),
      }),
    ).toMatchObject({
      mediaItemId: trackId,
      admitsToLibrary: false,
      position: 1,
    })
  } finally {
    allowSecondResponse.resolve()
    await listing
  }

  expect(requestedOffsets).toEqual(
    Array.from({ length: total / pageSize }, (_, index) => index * pageSize),
  )
  const snapshot = await fixture.execute(
    latestPublicPlaylistSnapshot(playlistId),
  )
  expect(snapshot.rows).toEqual([{ version: jobId, total }])
  // The pool's five-second limit is for the foreground writes above. This
  // check joins all 10,000 entries to their responses and gets its own limit.
  const published = await fixture.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '60s'`)
    return tx.execute(sql`
      select entries.position, track.spotify_track_id, response.ordinal
      from (${publicPlaylistEntries(playlistId, sql`${jobId}`)}) entries
      left join library_track track on track.media_item_id = entries.media_item_id
      join catalog_observation observation on observation.job_id = ${jobId}
        and observation.target_kind = 'playlist-entry' and observation.position = entries.position
      join provider_response response on response.id = observation.response_id
        and response.job_id = ${jobId} and response.provider = ${provider} and response.body_state = 'captured'
      order by entries.position
    `)
  })
  expect(published.rows).toEqual(
    Array.from({ length: total }, (_, index) => ({
      position: index + 1,
      spotify_track_id: trackSpotifyId(index + 1),
      ordinal: Math.floor(index / pageSize) + 1,
    })),
  )
  expect(
    await fixture.$count(
      schema.providerResponse,
      eq(schema.providerResponse.jobId, jobId),
    ),
  ).toBe(total / pageSize)
  const playlistAdmissions = await fixture.$count(
    schema.catalogAddition,
    sql`
    exists(select from catalog_observation observation where observation.job_id = ${jobId}
      and observation.media_item_id = ${schema.catalogAddition.mediaItemId})
  `,
  )
  expect(playlistAdmissions).toBe(0)
})
