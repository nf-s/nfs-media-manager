import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import { albumNameKey } from '@/lib/album-import-candidates'
import * as schema from '@/schemas/db'
import type { TaskJobContext } from '@/services/jobs'
import { advanceSpotifyPlaylistImportWrites } from '@/services/spotify-playlist-import-writes'
import {
  type NormalizedSpotifyPlaylistPage,
  type PlaylistTarget,
} from '@/services/spotify-playlist-pages'
import { spotifyTrackItemId } from '@/services/spotify-playlists'
import {
  writeScrobbleTrackLinks,
  writeTrackAlbumLinks,
} from '@/services/track-links'

const database = `playlist_writes_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
const databaseClient = drizzle(pool, { schema, logger: { logQuery } })
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))

let created = false
beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

const nativeId = (prefix: string, index: number) =>
  `${prefix}${String(index).padStart(21, '0')}`
const playlistId = 'checkpoint-playlist'
const captureJobId = 'fixture-capture'
const retryJobId = 'fixture-retry'
const oldTrack = 'previous-recording'
const sharedCandidate = 'contested-recording'
const startedAt = new Date('2026-01-02T00:00:00Z')
const target: PlaylistTarget = {
  source: 'spotify',
  spotifyId: nativeId('P', 0),
  name: 'Example set',
  ownerName: null,
  description: null,
  artworkUrl: null,
  snapshotId: 'replacement',
}

function taskContext(jobId: string, interrupt = false): TaskJobContext {
  return {
    jobId,
    requestedByUserId: null,
    assertActive: async () => {},
    isActive: async () => true,
    log: async () => {},
    progress: async () => {},
    activity: async () => {},
    checkpoint: (write) =>
      databaseClient.transaction(async (tx) => {
        const result = await write(tx)
        if (interrupt) throw new Error('Simulated interruption before commit')
        return result
      }),
  }
}

function occurrence(index: number, position: number, addedAt: string) {
  return {
    position,
    track: {
      spotifyTrackId: nativeId('T', index),
      title: `Recording ${index}`,
      artists: ['Fixture performer'],
      artistCredits: [],
      durationSec: 180,
      albumName: null,
      spotifyAlbumId: null,
      artworkUrl: null,
      releaseDate: null,
      isrc: null,
      addedAt,
    },
  }
}

it('publishes bounded write checkpoints, membership and capture evidence across an interrupted retry', async () => {
  await databaseClient.insert(schema.scrapeJob).values(
    [captureJobId, retryJobId].map((id) => ({
      id,
      provider: 'spotify',
      status: 'running',
      scope: {},
      options: {},
    })),
  )
  await databaseClient.insert(schema.spotifyPlaylistCapture).values({
    jobId: captureJobId,
    target,
    startedAt,
    nextOffset: 203,
    total: 203,
    pagesRead: 5,
    complete: true,
  })
  await databaseClient.insert(schema.playlist).values({
    id: playlistId,
    kind: 'playlist',
    source: 'spotify',
    spotifyId: target.spotifyId,
    name: target.name,
    snapshotId: 'original',
    importedAt: new Date('2026-01-01T00:00:00Z'),
  })
  await databaseClient.insert(schema.mediaItem).values(
    [oldTrack, sharedCandidate].map((id) => ({
      id,
      slug: id,
      mediaType: 'track',
      title: id,
      inLibrary: id === oldTrack,
    })),
  )
  await databaseClient
    .insert(schema.libraryTrack)
    .values([
      { mediaItemId: oldTrack, spotifyTrackId: nativeId('T', 999) },
      { mediaItemId: sharedCandidate },
    ])
  await databaseClient.insert(schema.providerReference).values(
    [0, 201].map((index) => ({
      id: `ref-${index}`,
      mediaItemId: sharedCandidate,
      provider: 'spotify',
      referenceType: 'track',
      externalId: nativeId('T', index),
    })),
  )
  await databaseClient.insert(schema.playlistItem).values({
    playlistId,
    mediaItemId: oldTrack,
    position: 1,
  })
  await databaseClient.insert(schema.catalogObservation).values({
    id: 'original-track-source',
    targetKind: 'track',
    targetId: oldTrack,
    mediaItemId: oldTrack,
    provider: 'spotify',
    operation: 'playlist-contents',
    subjectKind: 'playlist',
    subjectId: playlistId,
  })

  const recent = '2026-01-01T00:00:00Z'
  const earlier = '2025-01-01T00:00:00Z'
  const entries = [
    ...Array.from({ length: 202 }, (_, index) =>
      occurrence(index, index + 1, recent),
    ),
    occurrence(0, 203, earlier),
  ]
  const pages: NormalizedSpotifyPlaylistPage[] = Array.from(
    { length: 5 },
    (_, index) => ({
      page: index + 1,
      total: entries.length,
      entries: entries.slice(index * 50, (index + 1) * 50),
      invalid: 0,
      skipped: 0,
    }),
  )
  const readPage = vi.fn(async (page: number) => {
    const data = pages[page - 1]
    if (!data) throw new Error('Unexpected fixture page')
    return data
  })
  const capture = {
    captureJobId,
    target,
    startedAt,
    total: entries.length,
    pageCount: pages.length,
    readPage,
  }
  const state = () =>
    databaseClient.query.spotifyPlaylistImportWrite.findFirst({
      where: eq(schema.spotifyPlaylistImportWrite.jobId, captureJobId),
    })
  const currentPlaylist = () =>
    databaseClient.query.playlist.findFirst({
      where: eq(schema.playlist.id, playlistId),
    })
  const members = () =>
    databaseClient.query.playlistItem.findMany({
      where: eq(schema.playlistItem.playlistId, playlistId),
      orderBy: schema.playlistItem.position,
    })
  const observations = () =>
    databaseClient.query.catalogObservation.findMany({
      where: eq(schema.catalogObservation.jobId, captureJobId),
      orderBy: schema.catalogObservation.position,
    })
  const inLibrary = (id: string) =>
    databaseClient.query.mediaItem.findFirst({
      where: eq(schema.mediaItem.id, id),
      columns: { inLibrary: true },
    })

  for (
    let step = 0;
    step < 20 && (await state())?.phase !== 'publish';
    step += 1
  ) {
    const priorReads = readPage.mock.calls.length
    expect(
      await advanceSpotifyPlaylistImportWrites(
        taskContext(captureJobId),
        capture,
      ),
    ).toEqual({ kind: 'continue' })
    expect(readPage.mock.calls.length - priorReads).toBeLessThanOrEqual(3)
  }
  expect(await state()).toMatchObject({ phase: 'publish', trackCount: 202 })
  expect(await currentPlaylist()).toMatchObject({ snapshotId: 'original' })
  expect(await members()).toMatchObject([
    { mediaItemId: oldTrack, admitsToLibrary: true },
  ])
  expect(await inLibrary(oldTrack)).toEqual({ inLibrary: true })
  expect(await inLibrary(spotifyTrackItemId(nativeId('T', 0)))).toEqual({
    inLibrary: false,
  })
  expect(
    (await observations()).filter(
      ({ targetKind }) => targetKind === 'playlist',
    ),
  ).toHaveLength(0)
  const candidate = await databaseClient.query.libraryTrack.findFirst({
    where: eq(schema.libraryTrack.mediaItemId, sharedCandidate),
  })
  expect(candidate?.spotifyTrackId).toBeNull()
  await databaseClient.delete(schema.trackDuplicateDirty)

  await expect(
    advanceSpotifyPlaylistImportWrites(
      taskContext(captureJobId, true),
      capture,
    ),
  ).rejects.toThrow('Simulated interruption')
  expect(await state()).toMatchObject({ phase: 'publish' })
  expect(await currentPlaylist()).toMatchObject({ snapshotId: 'original' })
  expect(await members()).toMatchObject([
    { mediaItemId: oldTrack, admitsToLibrary: true },
  ])
  expect(
    (await observations()).filter(
      ({ targetKind }) => targetKind === 'playlist',
    ),
  ).toHaveLength(0)
  expect(
    await databaseClient.select().from(schema.trackDuplicateDirty),
  ).toHaveLength(0)

  const readback = {
    kind: 'published',
    playlistId,
    trackCount: 202,
    removed: 1,
    skipped: 0,
  }
  expect(
    await advanceSpotifyPlaylistImportWrites(taskContext(retryJobId), capture),
  ).toEqual(readback)
  readPage.mockRejectedValue(new Error('Staged pages are no longer needed'))
  expect(
    await advanceSpotifyPlaylistImportWrites(taskContext(retryJobId), capture),
  ).toEqual(readback)
  expect(
    await advanceSpotifyPlaylistImportWrites(
      taskContext(captureJobId),
      capture,
    ),
  ).toEqual(readback)
  expect(await currentPlaylist()).toMatchObject({ snapshotId: 'replacement' })
  const publishedMembers = await members()
  expect(publishedMembers).toHaveLength(202)
  expect(publishedMembers[0]).toMatchObject({
    mediaItemId: spotifyTrackItemId(nativeId('T', 0)),
    position: 1,
    addedAt: new Date(earlier),
    admitsToLibrary: true,
  })
  expect(publishedMembers.at(-1)).toMatchObject({
    mediaItemId: spotifyTrackItemId(nativeId('T', 201)),
    position: 202,
    admitsToLibrary: true,
  })
  expect(await inLibrary(oldTrack)).toEqual({ inLibrary: false })
  expect(
    await databaseClient.select().from(schema.trackDuplicateDirty),
  ).toHaveLength(1)
  expect(await inLibrary(spotifyTrackItemId(nativeId('T', 0)))).toEqual({
    inLibrary: true,
  })
  const evidence = await observations()
  expect(
    evidence.filter(({ targetKind }) => targetKind === 'playlist'),
  ).toHaveLength(1)
  expect(
    evidence
      .filter(
        ({ targetKind, mediaItemId }) =>
          targetKind === 'track' &&
          mediaItemId === spotifyTrackItemId(nativeId('T', 0)),
      )
      .map(({ position }) => position),
  ).toEqual([1, 203])
  expect((await state())?.priorTracks).toEqual(
    expect.arrayContaining([
      { id: oldTrack, title: oldTrack },
      { id: spotifyTrackItemId(nativeId('T', 0)), title: 'Recording 0' },
    ]),
  )
  const saved = await databaseClient.query.scrapeJobLog.findMany({
    where: eq(schema.scrapeJobLog.jobId, retryJobId),
  })
  expect(saved.map(({ message }) => message)).toEqual([
    'Playlist membership and source evidence saved.',
  ])
})

it('refuses an interrupted capture after a newer playlist has been published', async () => {
  const jobId = 'older-fixture-capture'
  const otherPlaylistId = 'newer-example-playlist'
  const otherTarget = {
    ...target,
    spotifyId: nativeId('P', 1),
    snapshotId: 'older-version',
  }
  await databaseClient.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'spotify',
    status: 'running',
    scope: {},
    options: {},
  })
  await databaseClient.insert(schema.spotifyPlaylistCapture).values({
    jobId,
    target: otherTarget,
    startedAt,
    total: 0,
    pagesRead: 1,
    complete: true,
  })
  const capture = {
    captureJobId: jobId,
    target: otherTarget,
    startedAt,
    total: 0,
    pageCount: 1,
    readPage: async () => ({
      page: 1,
      total: 0,
      entries: [],
      invalid: 0,
      skipped: 0,
    }),
  }
  expect(
    await advanceSpotifyPlaylistImportWrites(taskContext(jobId), capture),
  ).toEqual({ kind: 'continue' })
  await databaseClient.insert(schema.playlist).values({
    id: otherPlaylistId,
    kind: 'playlist',
    source: 'spotify',
    spotifyId: otherTarget.spotifyId,
    name: otherTarget.name,
    snapshotId: 'newer-version',
    importedAt: new Date('2026-01-03T00:00:00Z'),
  })
  expect(
    await advanceSpotifyPlaylistImportWrites(taskContext(jobId), capture),
  ).toEqual({ kind: 'superseded' })
  expect(
    await databaseClient.query.playlist.findFirst({
      where: eq(schema.playlist.id, otherPlaylistId),
    }),
  ).toMatchObject({ snapshotId: 'newer-version' })
  // A direct append invalidates the snapshot without claiming a full import.
  await databaseClient
    .update(schema.playlist)
    .set({
      snapshotId: null,
      importedAt: new Date(startedAt.getTime() - 1000),
      updatedAt: new Date(startedAt.getTime() + 1000),
    })
    .where(eq(schema.playlist.id, otherPlaylistId))
  expect(
    await advanceSpotifyPlaylistImportWrites(taskContext(jobId), capture),
  ).toEqual({ kind: 'superseded' })
  expect(
    await databaseClient.query.catalogObservation.findMany({
      where: eq(schema.catalogObservation.jobId, jobId),
    }),
  ).toHaveLength(0)
})

it('scopes album and listening relinks while preserving the general match rules', async () => {
  const artistId = 'scoped-rocks'
  const japaneseArtist = 'scoped-japanese-artist'
  const mixedArtist = 'scoped-mixed-artist'
  const unrelatedArtist = 'scoped-unrelated-artist'
  const releaseId = 'scoped-release'
  const versionId = 'scoped-version'
  const albumTrackId = 'scoped-album-track'
  const japaneseTitle = '遠い星'
  const japaneseTrack = 'scoped-japanese-recording'
  const mixedTrack = 'scoped-mixed-recording'
  const unrelated = 'unrelated-rec'
  await databaseClient.insert(schema.artist).values([
    { id: artistId, name: 'The Røcks & Company' },
    { id: japaneseArtist, name: '星の旅人' },
    { id: mixedArtist, name: '東京 & ÆŒØÞŁ' },
    { id: unrelatedArtist, name: '無関係な名前' },
  ])
  const recordings = [
    { id: versionId, title: 'Café Rock’n’Roll – Remastered 2026' },
    { id: albumTrackId, title: 'Evening Sky (Live)' },
    { id: japaneseTrack, title: japaneseTitle },
    { id: mixedTrack, title: 'Hidden Signal' },
    { id: unrelated, title: 'A quiet river' },
  ]
  await databaseClient.insert(schema.mediaItem).values({
    id: releaseId,
    slug: releaseId,
    mediaType: 'album',
    title: 'Café (Deluxe Edition)',
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: releaseId })
  await databaseClient.insert(schema.mediaItem).values(
    recordings.map((recording) => ({
      ...recording,
      mediaType: 'track',
      slug: recording.id,
      sourceLabel: 'spotify',
    })),
  )
  await databaseClient
    .insert(schema.libraryTrack)
    .values([
      { mediaItemId: versionId, albumName: 'Cafe' },
      { mediaItemId: albumTrackId, albumMediaItemId: releaseId },
      { mediaItemId: japaneseTrack },
      { mediaItemId: mixedTrack },
      { mediaItemId: unrelated, albumName: 'Cafe' },
    ])
  await databaseClient.insert(schema.mediaCredit).values([
    ...[releaseId, versionId, unrelated].map((mediaItemId) => ({
      mediaItemId,
      role: 'artist',
      artistId,
    })),
    { mediaItemId: japaneseTrack, role: 'artist', artistId: japaneseArtist },
    { mediaItemId: mixedTrack, role: 'artist', artistId: mixedArtist },
    { mediaItemId: unrelated, role: 'artist', artistId: unrelatedArtist },
  ])
  await databaseClient.insert(schema.catalogMediaAlias).values({
    aliasId: 'old-scoped-version-address',
    mediaItemId: versionId,
  })
  await databaseClient.transaction((tx) =>
    writeTrackAlbumLinks(tx, null, ['old-scoped-version-address']),
  )
  expect(
    await databaseClient.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, versionId),
    }),
  ).toMatchObject({
    albumMediaItemId: releaseId,
    albumLinkStrategy: 'album-title',
  })
  expect(
    await databaseClient.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, unrelated),
    }),
  ).toMatchObject({ albumMediaItemId: null })

  const account = 'Fixture listener'
  const played = [
    { artistName: 'Rocks with Company', trackName: 'Cafe RocknRoll' },
    {
      artistName: 'Other credit',
      trackName: 'Evening Sky',
      albumMediaItemId: releaseId,
    },
    { artistName: '星の旅人', trackName: japaneseTitle },
    { artistName: 'aeoeothl', trackName: 'Hidden Signal' },
    { artistName: 'Rocks with Company', trackName: 'A quiet river' },
  ]
  const scrobbles = played.map(
    ({ artistName, trackName, ...album }, index) => ({
      id: `scoped-listen-${index}`,
      username: account,
      listenedAt: startedAt,
      artistName,
      trackName,
      artistKey: albumNameKey(artistName),
      trackKey: albumNameKey(trackName),
      ...album,
    }),
  )
  await databaseClient.insert(schema.lastfmScrobble).values(scrobbles)
  const ligatures = scrobbles.find(
    ({ artistName }) => artistName === 'aeoeothl',
  )
  if (!ligatures) throw new Error('Missing mixed-script fixture')
  logQuery.mockClear()
  await databaseClient.transaction((tx) =>
    writeScrobbleTrackLinks(tx, account, {
      artistKey: ligatures.artistKey,
      trackKey: ligatures.trackKey,
    }),
  )
  const artistQuery = logQuery.mock.calls.find(([query]) =>
    query.includes('select a.id, a.name from artist a'),
  )
  if (!artistQuery) throw new Error('Missing the scoped artist candidate query')
  expect((await pool.query(...artistQuery)).rows).toEqual([
    { id: mixedArtist, name: '東京 & ÆŒØÞŁ' },
  ])
  const read = () =>
    databaseClient.query.lastfmTrackLink.findMany({
      where: eq(schema.lastfmTrackLink.username, account),
      orderBy: sql`${schema.lastfmTrackLink.trackKey} collate "C"`,
    })
  await databaseClient.transaction((tx) =>
    writeScrobbleTrackLinks(
      tx,
      account,
      scrobbles
        .slice(0, 4)
        .map(({ artistKey, trackKey }) => ({ artistKey, trackKey })),
    ),
  )
  const scoped = await read()
  expect(
    scoped.map(({ trackMediaItemId, strategy }) => [
      trackMediaItemId,
      strategy,
    ]),
  ).toEqual([
    [versionId, 'version'],
    [albumTrackId, 'album'],
    [mixedTrack, 'normalized'],
    [japaneseTrack, 'exact'],
  ])
  await databaseClient
    .delete(schema.lastfmTrackLink)
    .where(eq(schema.lastfmTrackLink.username, account))
  await databaseClient.transaction((tx) => writeScrobbleTrackLinks(tx, account))
  expect(
    (await read()).filter(
      ({ trackMediaItemId }) => trackMediaItemId !== unrelated,
    ),
  ).toEqual(scoped)
  expect(
    await databaseClient.query.lastfmTrackLink.findFirst({
      where: and(
        eq(schema.lastfmTrackLink.username, account),
        eq(schema.lastfmTrackLink.trackMediaItemId, unrelated),
      ),
    }),
  ).toMatchObject({ strategy: 'normalized' })
})

it('checks all release identities before merging a scoped recording', async () => {
  const release = 'multi-identity-fixture-album'
  const original = 'multi-identity-album-position'
  const candidate = 'multi-identity-first-candidate'
  const other = 'multi-identity-other-candidate'
  const artistId = 'multi-identity-fixture-performer'
  const firstRelease = nativeId('R', 493)
  const otherRelease = nativeId('R', 494)
  await databaseClient
    .insert(schema.artist)
    .values({ id: artistId, name: 'Example Ensemble' })
  await databaseClient.insert(schema.mediaItem).values({
    id: release,
    slug: release,
    mediaType: 'album',
    title: 'Mirage Album',
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: release })
  await databaseClient.insert(schema.providerReference).values(
    [firstRelease, otherRelease].map((id) => ({
      id,
      mediaItemId: release,
      provider: 'spotify',
      referenceType: 'album',
      externalId: id,
    })),
  )
  await databaseClient.insert(schema.mediaItem).values(
    [original, candidate, other].map((id) => ({
      id,
      slug: id,
      mediaType: 'track',
      title: 'Mirage',
      sourceLabel: id === original ? 'album' : 'spotify',
    })),
  )
  await databaseClient.insert(schema.libraryTrack).values([
    { mediaItemId: original },
    {
      mediaItemId: candidate,
      spotifyTrackId: nativeId('T', 493),
      spotifyAlbumId: firstRelease,
    },
    {
      mediaItemId: other,
      spotifyTrackId: nativeId('T', 494),
      spotifyAlbumId: otherRelease,
    },
  ])
  await databaseClient.insert(schema.mediaCredit).values(
    [original, candidate, other].map((mediaItemId) => ({
      mediaItemId,
      role: 'artist',
      artistId,
    })),
  )
  await databaseClient.insert(schema.track).values({
    id: original,
    albumMediaItemId: release,
    trackMediaItemId: original,
    title: 'Mirage',
    position: 1,
  })
  await databaseClient.transaction((tx) =>
    writeTrackAlbumLinks(tx, null, [candidate]),
  )
  expect(
    await databaseClient.query.track.findFirst({
      where: eq(schema.track.id, original),
    }),
  ).toMatchObject({ trackMediaItemId: original })
  expect(
    await databaseClient.query.catalogMediaAlias.findFirst({
      where: eq(schema.catalogMediaAlias.aliasId, original),
    }),
  ).toBeUndefined()
  expect(
    await databaseClient.query.libraryTrack.findFirst({
      where: eq(schema.libraryTrack.mediaItemId, candidate),
    }),
  ).toMatchObject({
    albumMediaItemId: release,
    albumLinkStrategy: 'spotify-album',
  })
})
