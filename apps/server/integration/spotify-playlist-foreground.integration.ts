import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { LIBRARY_JOB_PROVIDER } from '@repo/schemas/job'
import { PendingAdditionResultSchema } from '@repo/schemas/playlist-sync'
import {
  SPOTIFY_PLAYLIST_IMPORT_TASK,
  SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
} from '@repo/schemas/tracks'
import { env } from '@/env'
import { albumNameKey } from '@/lib/album-import-candidates'
import { spotifyTokenFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'
import { createTaskJob, processQueuedJobById } from '@/services/jobs'
import {
  isLibraryWriteConflict,
  lockLibraryTrackWrites,
  withOptimisticLibraryWrites,
} from '@/services/library-write-coordination'
import type {
  NormalizedSpotifyPlaylistPage,
  PlaylistTarget,
} from '@/services/spotify-playlist-pages'
import { playlistGroupKey } from '@/services/spotify-playlist-state'
import { getSpotifyPlaylistImports } from '@/services/spotify-playlists'

const database = `playlist_foreground_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database, statement_timeout: 20_000 })
const fixture = drizzle(pool, { schema })
const ownerId = 'playlist-foreground-owner'
const listener = 'playlist-foreground-listener'
const artistName = 'Playlist Fixture Artist'
const spotifyId = (name: string) => name.padEnd(22, '0')
const detailGate = 810001
const planGate = 810002
const sourceGate = 810003
const catalogueLock = 614106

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
      async getSession() {
        return {
          user: { id: ownerId, email: 'owner@example.test', role: 'admin' },
          session: { userId: ownerId },
        }
      },
    },
  },
}))

vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: (provider: string) =>
    provider === 'lastfm'
      ? { apiKey: 'fixture-key', username: listener }
      : {
          clientId: 'fixture-client',
          clientSecret: 'fixture-client-secret',
          market: 'AU',
        },
}))

vi.mock('@/services/spotify-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/spotify-oauth')>()),
  getSpotifyAccountStatus: async () => ({
    configured: true,
    connected: true,
    playlists: true,
    playlistChanges: true,
  }),
  spotifyPlaylistChangeToken: async () => 'fixture-access-token',
  spotifyPlaylistToken: async () => 'fixture-access-token',
}))

const providerPaths: string[] = []
let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    providerPaths.push(url.pathname)
    if (url.hostname === 'accounts.spotify.com')
      return Response.json(spotifyTokenFixture)
    const id =
      /^\/v1\/albums\/((?:detail|contended|history|matching)release0*)$/.exec(
        url.pathname,
      )?.[1]
    if (url.hostname === 'api.spotify.com' && id)
      return Response.json({
        id,
        name: 'Foreground release',
        artists: [
          {
            id: spotifyId('foregroundartist'),
            name: 'Foreground release artist',
          },
        ],
        total_tracks: 0,
        tracks: { items: [], total: 0, offset: 0, next: null },
      })
    throw new Error('Unexpected provider request in playlist fixture')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture Owner',
    email: 'owner@example.test',
  })
  await fixture.execute(sql`
    create function pause_playlist_work() returns trigger language plpgsql as $$
    declare original_timeout text := current_setting('lock_timeout');
    begin
      perform set_config('lock_timeout', '0', true);
      perform pg_advisory_xact_lock(TG_ARGV[0]::bigint);
      perform set_config('lock_timeout', original_timeout, true);
      return new;
    end
    $$;
    create trigger pause_playlist_detail before insert on catalog_observation
      for each row when (new.operation = 'playlist-contents' and new.target_kind = 'track')
      execute function pause_playlist_work('810001');
    create trigger pause_listening_plan before insert on spotify_playlist_link_page
      for each row execute function pause_playlist_work('810002');
    create trigger pause_listening_match before insert on lastfm_track_source
      for each row when (new.username = 'playlist-foreground-listener')
      execute function pause_playlist_work('810003');
  `)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function runJob(jobId: string, provider: string) {
  await processQueuedJobById(jobId, provider, {
    canContinue: async () => true,
    recordOutcome: async () => {},
  })
  const job = await fixture.query.scrapeJob.findFirst({
    columns: { status: true, errorMessage: true },
    where: eq(schema.scrapeJob.id, jobId),
  })
  expect(
    job?.status,
    job?.errorMessage ?? 'Expected a queued job or result',
  ).not.toBe('failed')
}

async function seedCapture(name: string) {
  const jobId = `capture-${name}`
  const startedAt = new Date()
  const target: PlaylistTarget = {
    source: 'spotify',
    spotifyId: spotifyId(`${name}playlist`),
    name: `${name} playlist`,
    ownerName: null,
    description: null,
    artworkUrl: null,
    snapshotId: `${name}-snapshot`,
  }
  const spotifyTrackId = spotifyId(`${name}recording`)
  const title = `${name} playlist recording`
  const page: NormalizedSpotifyPlaylistPage = {
    page: 1,
    total: 1,
    invalid: 0,
    skipped: 0,
    entries: [
      {
        position: 1,
        track: {
          spotifyTrackId,
          title,
          artists: [artistName],
          artistCredits: [],
          durationSec: 180,
          albumName: null,
          spotifyAlbumId: null,
          artworkUrl: null,
          releaseDate: null,
          isrc: null,
          addedAt: '2025-01-01T00:00:00Z',
        },
      },
    ],
  }
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'spotify',
    status: 'queued',
    requestedByUserId: ownerId,
    scope: {},
    options: {
      ...target,
      task: SPOTIFY_PLAYLIST_IMPORT_TASK,
      userId: ownerId,
      groupKey: playlistGroupKey(target.spotifyId),
      savedPagesOnly: true,
    },
  })
  await fixture.insert(schema.spotifyPlaylistCapture).values({
    jobId,
    target,
    startedAt,
    nextOffset: 1,
    total: 1,
    pagesRead: 1,
    complete: true,
  })
  await fixture.insert(schema.spotifyPlaylistCapturePage).values({
    jobId,
    page: 1,
    data: page,
  })
  return {
    jobId,
    title,
    spotifyTrackId,
    target,
    run: () => runJob(jobId, 'spotify'),
    job: () =>
      fixture.query.scrapeJob.findFirst({
        where: eq(schema.scrapeJob.id, jobId),
      }),
    state: () =>
      fixture.query.spotifyPlaylistImportWrite.findFirst({
        where: eq(schema.spotifyPlaylistImportWrite.jobId, jobId),
      }),
  }
}

async function seedForeground(
  name: string,
  {
    listening,
    playlistRecording,
  }: {
    listening?: { artistKey: string; trackKey: string }
    playlistRecording?: string
  } = {},
) {
  const albumId = `${name}-open-album`
  const trackId = `${name}-open-track`
  const keep = `${name}-merge-keep`
  const version = `${name}-merge-version`
  const releaseId = spotifyId(`${name}release`)
  await fixture.insert(schema.mediaItem).values([
    {
      id: albumId,
      slug: albumId,
      title: 'Foreground release',
      mediaType: 'album',
      inLibrary: false,
    },
    {
      id: trackId,
      slug: trackId,
      title: 'Track with parent',
      mediaType: 'track',
    },
    ...[keep, version].map<typeof schema.mediaItem.$inferInsert>((id) => ({
      id,
      slug: id,
      title: 'Merge fixture recording',
      mediaType: 'track',
      sourceLabel: listening && id === version ? 'lastfm' : undefined,
    })),
  ])
  await fixture.insert(schema.album).values({
    mediaItemId: albumId,
    spotifyUrl: `https://open.spotify.com/album/${releaseId}`,
  })
  await fixture.insert(schema.libraryTrack).values([
    {
      mediaItemId: trackId,
      spotifyAlbumId: releaseId,
      albumName: 'Foreground release',
    },
    {
      mediaItemId: keep,
      spotifyTrackId: playlistRecording ?? spotifyId(`${name}mergekeep`),
    },
    {
      mediaItemId: version,
      spotifyTrackId: listening ? null : spotifyId(`${name}mergeversion`),
    },
  ])
  if (listening)
    await fixture.insert(schema.lastfmTrackSource).values({
      ...listening,
      username: listener,
      trackMediaItemId: version,
    })
  const playbackId = spotifyId(`${name}playback`)
  const { default: app } = await import('@/app')
  const [origin] = env.TRUSTED_ORIGINS
  if (!origin) throw new Error('Expected a trusted origin for the fixture')
  const send = (path: string, body: object) =>
    app.request(`/api/v1/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin },
      body: JSON.stringify(body),
    })
  const merge = () =>
    send('library-changes/track-merges?interactive=true', {
      targetId: keep,
      trackIds: [keep, version],
      reviewed: true,
    })
  const savePlayback = () =>
    send('playback/catalog', {
      operation: 'playback',
      items: [
        {
          kind: 'track',
          spotifyId: playbackId,
          title: 'Foreground playback recording',
          artists: [],
        },
      ],
    })
  const exercise = async (pendingMerge = merge()) => {
    const before = providerPaths.length
    const navigation = await send('catalog/spotify-album-reference', {
      trackId,
    })
    expect(navigation.status).toBe(200)
    expect(await navigation.json()).toMatchObject({
      data: { mediaItemId: albumId },
    })
    expect(providerPaths).toHaveLength(before)

    const [playback, album] = await Promise.all([
      savePlayback(),
      send('catalog/spotify-album-reference', { trackId, read: true }),
    ])
    expect({
      playback: playback.status,
      album: album.status,
    }).toEqual({ playback: 200, album: 200 })
    expect(await album.json()).toMatchObject({ data: { mediaItemId: albumId } })
    expect(providerPaths.slice(before)).toContain(`/v1/albums/${releaseId}`)
    const merged = await pendingMerge
    expect(merged.status).toBe(200)
    expect(await merged.json()).toMatchObject({
      data: { kind: 'track', action: 'merge' },
    })
    expect(
      await fixture.query.libraryTrack.findFirst({
        where: eq(schema.libraryTrack.spotifyTrackId, playbackId),
      }),
    ).toBeDefined()
    expect(
      await fixture.query.providerSnapshot.findFirst({
        where: and(
          eq(schema.providerSnapshot.mediaItemId, albumId),
          eq(schema.providerSnapshot.provider, 'spotify'),
          eq(schema.providerSnapshot.source, 'album-open'),
        ),
      }),
    ).toBeDefined()
    if (listening)
      expect(
        await fixture.query.lastfmTrackSource.findFirst({
          where: eq(schema.lastfmTrackSource.trackKey, listening.trackKey),
        }),
      ).toMatchObject({ trackMediaItemId: keep, manuallyMatched: true })
  }
  return { exercise, keep, merge, playbackId, savePlayback, send }
}

/** Hold the writer inside a real database statement while the HTTP requests run. */
async function duringImport(
  gate: number,
  start: () => Promise<void>,
  foreground: (importPid: number) => Promise<void>,
  { importerYields = false } = {},
) {
  const blocker = await pool.connect()
  await blocker.query('select pg_advisory_lock($1::bigint)', [gate])
  const importing = start()
  void importing.catch(() => {})
  const waiters = async () =>
    (
      await blocker.query<{ pid: number }>(
        `select pid from pg_locks
         where locktype = 'advisory' and classid = 0 and objid = $1
           and not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
        [gate],
      )
    ).rows
  try {
    await vi.waitFor(async () => expect(await waiters()).toHaveLength(1), {
      timeout: 3_000,
    })
    const [writer] = await waiters()
    if (!writer)
      throw new Error('Expected the import to be paused in PostgreSQL')
    await foreground(writer.pid)
    expect(await waiters()).toHaveLength(importerYields ? 0 : 1)
  } finally {
    await blocker.query('select pg_advisory_unlock($1::bigint)', [gate])
    blocker.release()
    await importing
  }
}

async function runUntil(
  advance: () => Promise<void>,
  done: () => Promise<boolean>,
) {
  for (let step = 0; step < 20 && !(await done()); step++) await advance()
  expect(await done()).toBe(true)
}

function playlistEvidenceCount(jobId: string) {
  return fixture.$count(
    schema.catalogObservation,
    and(
      eq(schema.catalogObservation.jobId, jobId),
      eq(schema.catalogObservation.operation, 'playlist-contents'),
      eq(schema.catalogObservation.targetKind, 'track'),
    ),
  )
}

it('keeps a track local until sync and sends it while playback saves and track merges stay available', async () => {
  const playlistId = 'foreground-append-playlist'
  const spotifyPlaylistId = spotifyId('foregroundappend')
  const playlistPath = `/v1/playlists/${spotifyPlaylistId}`
  const existing = 'foreground-append-existing'
  const added = 'foreground-append-added'
  const existingSpotifyId = spotifyId('appendexisting')
  const addedSpotifyId = spotifyId('appendnew')
  await fixture.insert(schema.playlist).values({
    id: playlistId,
    name: 'Foreground append playlist',
    kind: 'playlist',
    source: 'spotify',
    spotifyId: spotifyPlaylistId,
    snapshotId: 'stored-snapshot',
    spotifyEditable: true,
    importedAt: new Date('2025-01-01T00:00:00Z'),
  })
  await fixture.insert(schema.mediaItem).values([
    { id: existing, slug: existing, mediaType: 'track', title: 'First track' },
    { id: added, slug: added, mediaType: 'track', title: 'New track' },
  ])
  await fixture.insert(schema.libraryTrack).values([
    { mediaItemId: existing, spotifyTrackId: existingSpotifyId },
    { mediaItemId: added, spotifyTrackId: addedSpotifyId },
  ])
  await fixture
    .insert(schema.playlistItem)
    .values({ playlistId, mediaItemId: existing, position: 1 })

  const foreground = await seedForeground('append')
  const posting = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const requests: Array<{
    method: string
    path: string
    body: RequestInit['body']
  }> = []
  const fetchFixture = fetch
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (
        url.hostname !== 'api.spotify.com' ||
        !url.pathname.startsWith(playlistPath)
      )
        return fetchFixture(input, init)
      const method = init?.method ?? 'GET'
      requests.push({ method, path: url.pathname, body: init?.body })
      if (method === 'POST' && url.pathname === `${playlistPath}/items`) {
        posting.resolve()
        await resume.promise
        return Response.json({ snapshot_id: 'appended-snapshot' })
      }
      if (method === 'GET' && url.pathname === playlistPath)
        return Response.json({
          id: spotifyPlaylistId,
          name: 'Foreground append playlist',
          snapshot_id:
            requests.length > 1 ? 'appended-snapshot' : 'stored-snapshot',
          items: { total: requests.length > 1 ? 2 : 1 },
        })
      if (method === 'GET' && url.pathname === `${playlistPath}/items`)
        return Response.json({
          items: [{ item: { id: existingSpotifyId, name: 'First track' } }],
          total: 1,
          offset: 0,
          next: null,
        })
      throw new Error('Unexpected provider request in playlist append fixture')
    })

  let adding: Promise<void> | undefined
  try {
    const queued = await foreground.send(`tracks/${added}/playlist-additions`, {
      playlistId,
    })
    expect(queued.status).toBe(200)
    expect(
      PendingAdditionResultSchema.parse((await queued.json()).data),
    ).toMatchObject({ outcome: 'added', added: 1 })
    expect(requests).toEqual([])
    const job = await createTaskJob(SPOTIFY_PLAYLIST_IMPORT_TASK, ownerId, {
      taskOptions: {
        source: 'spotify',
        spotifyId: spotifyPlaylistId,
        name: 'Foreground append playlist',
        snapshotId: null,
        ownerName: null,
        description: null,
        artworkUrl: null,
      },
    })
    adding = runJob(job.id, 'spotify')
    await Promise.race([
      posting.promise,
      adding.then(() => {
        throw new Error('The addition finished before the Spotify POST')
      }),
    ])
    const { rows } = await fixture.execute(sql`
      select pg_try_advisory_xact_lock(${catalogueLock}::bigint) as available
    `)
    expect(rows).toEqual([{ available: true }])
    const playback = await foreground.savePlayback()
    expect(playback.status).toBe(200)
    expect(
      await fixture.query.libraryTrack.findFirst({
        where: eq(schema.libraryTrack.spotifyTrackId, foreground.playbackId),
      }),
    ).toBeDefined()
    const merged = await foreground.merge()
    expect(merged.status).toBe(200)
    expect(await merged.json()).toMatchObject({
      data: { kind: 'track', action: 'merge' },
    })

    resume.resolve()
    await adding
    expect(requests).toEqual([
      { method: 'GET', path: playlistPath, body: undefined },
      {
        method: 'POST',
        path: `${playlistPath}/items`,
        body: JSON.stringify({ uris: [`spotify:track:${addedSpotifyId}`] }),
      },
      { method: 'GET', path: playlistPath, body: undefined },
    ])
    expect(
      await fixture.query.playlistPendingAddition.findFirst({
        where: eq(schema.playlistPendingAddition.sentJobId, job.id),
      }),
    ).toMatchObject({ state: 'sent' })
    expect(
      await fixture.query.playlistItem.findMany({
        where: eq(schema.playlistItem.playlistId, playlistId),
        orderBy: [schema.playlistItem.position],
      }),
    ).toMatchObject([
      { mediaItemId: existing, position: 1 },
      { mediaItemId: added, position: 2 },
    ])
  } finally {
    resume.resolve()
    try {
      await adding
    } finally {
      request.mockRestore()
    }
  }
})

it('saves playback, opens a Spotify album and merges tracks while playlist details are saving', async () => {
  const { jobId, job, run, state, spotifyTrackId } = await seedCapture('detail')
  const { exercise: foreground } = await seedForeground('detail')
  await runUntil(run, async () => (await state())?.phase === 'details')

  await duringImport(detailGate, run, async () => {
    expect(await job()).toMatchObject({ status: 'running' })
    await foreground()
  })

  expect(await job()).toMatchObject({ status: 'queued' })
  expect(await state()).toMatchObject({ phase: 'details' })
  expect(await playlistEvidenceCount(jobId)).toBe(0)

  await runUntil(run, async () => (await job())?.status === 'succeeded')
  const published = await state()
  expect(published).toMatchObject({ phase: 'published', trackCount: 1 })
  if (!published) throw new Error('Expected publication')
  const recording = await fixture.query.libraryTrack.findFirst({
    where: eq(schema.libraryTrack.spotifyTrackId, spotifyTrackId),
  })
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, published.playlistId),
    }),
  ).toMatchObject([{ mediaItemId: recording?.mediaItemId, position: 1 }])
  expect(await playlistEvidenceCount(jobId)).toBe(1)
})

it('yields to a merge of the recording being saved and leaves the catalogue available', async () => {
  const { jobId, job, run, state, title, spotifyTrackId } =
    await seedCapture('contended')
  const listening = {
    artistKey: albumNameKey(artistName),
    trackKey: albumNameKey(title),
  }
  await fixture.insert(schema.lastfmScrobble).values({
    ...listening,
    id: 'contended-play',
    username: listener,
    artistName,
    trackName: title,
    listenedAt: new Date('2025-01-02T00:00:00Z'),
  })
  const foreground = await seedForeground('contended', {
    listening,
    playlistRecording: spotifyTrackId,
  })
  await runUntil(run, async () => (await state())?.phase === 'details')

  let pendingMerge: ReturnType<typeof foreground.merge> | undefined
  try {
    await duringImport(
      detailGate,
      run,
      async (importPid) => {
        pendingMerge = foreground.merge()
        await vi.waitFor(
          async () => {
            const { rows } = await fixture.execute(sql`
            select catalogue.pid from pg_locks catalogue
            join pg_locks waiting on waiting.pid = catalogue.pid
            where catalogue.locktype = 'advisory' and catalogue.classid = 0
              and catalogue.objid = ${catalogueLock} and catalogue.granted
              and waiting.locktype = 'transactionid' and not waiting.granted
              and ${importPid} = any(pg_blocking_pids(waiting.pid))
          `)
            expect(rows).toHaveLength(1)
          },
          { interval: 10, timeout: 2_000 },
        )
        await foreground.exercise(pendingMerge)
      },
      { importerYields: true },
    )
  } finally {
    await pendingMerge
  }

  expect(await job()).toMatchObject({ status: 'queued' })
  expect(await state()).toMatchObject({
    phase: 'details',
    cursor: 0,
    detailOffset: 0,
  })
  expect(await playlistEvidenceCount(jobId)).toBe(0)
  const reading = () =>
    fixture.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, foreground.keep),
    })
  expect(await reading()).toMatchObject({ title: 'Merge fixture recording' })

  await runUntil(run, async () => (await job())?.status === 'succeeded')
  const published = await state()
  if (!published) throw new Error('Expected publication after retry')
  expect(await playlistEvidenceCount(jobId)).toBe(1)
  expect(await reading()).toMatchObject({ title })
  expect(
    await fixture.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, published.playlistId),
    }),
  ).toMatchObject([{ mediaItemId: foreground.keep, position: 1 }])
  expect(
    await fixture.query.lastfmTrackSource.findFirst({
      where: eq(schema.lastfmTrackSource.trackKey, listening.trackKey),
    }),
  ).toMatchObject({ trackMediaItemId: foreground.keep, manuallyMatched: true })
})

it('yields to a catalogue edit while the import is between database statements', async () => {
  const id = 'idle-playlist-recording'
  const where = eq(schema.mediaItem.id, id)
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    title: 'Original recording',
    mediaType: 'track',
  })
  const idle = Promise.withResolvers<number>()
  const resume = Promise.withResolvers<void>()
  const importing = fixture
    .transaction((tx) =>
      withOptimisticLibraryWrites(tx, async () => {
        await tx
          .update(schema.mediaItem)
          .set({ title: 'Imported title' })
          .where(where)
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`,
        )
        const [worker] = rows
        if (!worker) throw new Error('Expected the import connection')
        idle.resolve(worker.pid)
        await resume.promise
      }),
    )
    .then(
      () => ({ committed: true, error: undefined }),
      (error: unknown) => ({ committed: false, error }),
    )

  try {
    const pid = await Promise.race([
      idle.promise,
      importing.then(({ error }) => {
        throw new Error('Import finished before the fixture could pause it', {
          cause: error,
        })
      }),
    ])
    const { rows } = await fixture.execute(sql`
      select state from pg_stat_activity where pid = ${pid}
    `)
    expect(rows).toEqual([{ state: 'idle in transaction' }])

    await fixture.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '5s'`)
      await lockLibraryTrackWrites(tx)
      await tx
        .update(schema.mediaItem)
        .set({ title: 'Owner edit' })
        .where(where)
    })
    expect(await fixture.query.mediaItem.findFirst({ where })).toMatchObject({
      title: 'Owner edit',
    })
  } finally {
    resume.resolve()
    await importing
  }

  const outcome = await importing
  expect(outcome.committed).toBe(false)
  expect(isLibraryWriteConflict(outcome.error)).toBe(true)
  expect(await fixture.query.mediaItem.findFirst({ where })).toMatchObject({
    title: 'Owner edit',
  })
})

it('keeps the playlist ready and foreground actions available during background listening work', async () => {
  const { jobId, job, run, state, target, title } = await seedCapture('history')
  const { exercise: foregroundDuringPlan } = await seedForeground('history')
  const artistKey = albumNameKey(artistName)
  const trackKey = albumNameKey(title)
  await fixture.insert(schema.lastfmScrobble).values({
    id: 'history-play',
    username: listener,
    artistName,
    artistKey,
    trackName: title,
    trackKey,
    listenedAt: new Date('2025-01-02T00:00:00Z'),
  })
  const { exercise: foregroundDuringMatch, keep } = await seedForeground(
    'matching',
    { listening: { artistKey, trackKey } },
  )
  await runUntil(run, async () => (await job())?.status === 'succeeded')
  const finishedImport = await job()
  const childId = finishedImport?.options.reconciliationJobId
  const playlistId = finishedImport?.options.playlistId
  if (typeof childId !== 'string' || typeof playlistId !== 'string')
    throw new Error('Expected a saved playlist and its background job')
  const child = () =>
    fixture.query.scrapeJob.findFirst({
      where: eq(schema.scrapeJob.id, childId),
    })
  expect(await child()).toMatchObject({
    provider: LIBRARY_JOB_PROVIDER,
    status: 'queued',
    options: {
      task: SPOTIFY_PLAYLIST_RECONCILIATION_TASK,
      captureJobId: jobId,
    },
  })
  const reconcile = () => runJob(childId, LIBRARY_JOB_PROVIDER)
  // The first delivery links album tracks. The next delivery plans listening.
  await reconcile()

  await duringImport(planGate, reconcile, async () => {
    expect(await child()).toMatchObject({ status: 'running' })
    expect(
      (await getSpotifyPlaylistImports()).jobs[target.spotifyId],
    ).toMatchObject({ status: 'succeeded' })
    expect(
      await fixture.query.playlistItem.findMany({
        where: eq(schema.playlistItem.playlistId, playlistId),
      }),
    ).toMatchObject([{ position: 1 }])
    expect(
      await fixture.$count(
        schema.lastfmTrackLink,
        eq(schema.lastfmTrackLink.trackKey, trackKey),
      ),
    ).toBe(0)
    await foregroundDuringPlan()
  })

  await duringImport(sourceGate, reconcile, () => foregroundDuringMatch())

  expect(await child()).toMatchObject({ status: 'queued' })
  expect(await state()).toMatchObject({ links: { phase: 'sources' } })
  await runUntil(reconcile, async () => (await child())?.status === 'succeeded')
  const recording = await fixture.query.libraryTrack.findFirst({
    where: eq(schema.libraryTrack.mediaItemId, keep),
  })
  expect(recording).toMatchObject({ scrobbleCount: 1 })
  expect(
    await fixture.query.lastfmTrackLink.findMany({
      where: eq(schema.lastfmTrackLink.trackKey, trackKey),
    }),
  ).toMatchObject([{ trackMediaItemId: keep, strategy: 'manual' }])
  expect(
    await fixture.query.lastfmTrackSource.findFirst({
      where: eq(schema.lastfmTrackSource.trackKey, trackKey),
    }),
  ).toMatchObject({ trackMediaItemId: keep, manuallyMatched: true })
})
