import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { z } from 'zod'
import {
  PlaylistBrowseQuerySchema,
  SPOTIFY_PLAYLIST_ITEM_LIMIT,
} from '@repo/schemas/tracks'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const fixture = vi.hoisted(() => ({
  ownerId: 'pending-owner',
  ownerEmail: 'owner@example.test',
  origin: 'https://media.example.test',
}))
const { ownerId, ownerEmail, origin } = fixture
const password = 'fixture-owner-password'

vi.mock('@/lib/load-workspace-env', () => ({
  loadWorkspaceEnv: () => {},
  findWorkspaceRootPath: () => null,
}))
vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...env,
      NODE_ENV: 'production',
      RUNTIME_KIND: 'node',
      APP_URL: fixture.origin,
      AUTH_BASE_URL: fixture.origin,
      TRUSTED_ORIGINS: [fixture.origin],
      OWNER_USER_ID: fixture.ownerId,
      OWNER_EMAIL: fixture.ownerEmail,
    },
  }
})
vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))
const account = vi.hoisted(() => ({ playlistChanges: true }))
vi.mock('@/services/spotify-oauth', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/services/spotify-oauth')>()
  return {
    ...original,
    getSpotifyAccountStatus: async () => ({
      configured: true,
      connected: true,
      playlists: true,
      playlistChanges: account.playlistChanges,
    }),
  }
})

import { ServerError } from '@/lib/error'
import { listPlaylistBrowsePage } from '@/services/playlist-directory'
import { storedSpotifyPlaylistEntries } from '@/services/playlist-members'
import {
  addPendingAdditions,
  cancelPendingAddition,
  checkPendingAddition,
  getPlaylistDuplicatePolicy,
  listPendingAdditions,
  setPlaylistDuplicatePolicy,
  undoPendingAddition,
} from '@/services/spotify-playlist-pending-additions'

const database = `pending_additions_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: 'postgres' })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()
let created = false
let cookie = ''
let sequence = 0

const next = (prefix: string) => `${prefix}-${(sequence += 1)}`
const spotifyId = (prefix: string) =>
  `${prefix}${(sequence += 1).toString(36).padStart(8, '0')}`.padEnd(22, '0')

async function seedPlaylist(
  options: {
    source?: string | null
    editable?: boolean
    policy?: string
    snapshotId?: string
    imported?: boolean
  } = {},
) {
  const id = next('playlist')
  const source = options.source === undefined ? 'spotify' : options.source
  await databaseClient.insert(schema.playlist).values({
    id,
    name: id,
    kind: 'playlist',
    source,
    spotifyId: source === 'spotify' ? spotifyId('pl') : null,
    snapshotId: options.snapshotId ?? 'snapshot-1',
    spotifyEditable: options.editable ?? true,
    duplicatePolicy: options.policy ?? 'skip',
  })
  return id
}

async function seedTrack(title: string, spotify: string | null = null) {
  const id = next('track')
  await databaseClient
    .insert(schema.mediaItem)
    .values({ id, slug: id, title, mediaType: 'track' })
  await databaseClient.insert(schema.libraryTrack).values({
    mediaItemId: id,
    spotifyTrackId: spotify ?? spotifyId('tr'),
  })
  return id
}

async function seedAlbum(
  title: string,
  tracks: Array<{ title: string; spotify: string | null }> | null,
) {
  const id = next('album')
  await databaseClient
    .insert(schema.mediaItem)
    .values({ id, slug: id, title, mediaType: 'album' })
  await databaseClient.insert(schema.album).values({
    mediaItemId: id,
    spotifyUrl: `https://open.spotify.com/album/${spotifyId('al')}`,
  })
  const recordings: string[] = []
  for (const [index, item] of (tracks ?? []).entries()) {
    const trackId = next('album-track')
    await databaseClient.insert(schema.mediaItem).values({
      id: trackId,
      slug: trackId,
      title: item.title,
      mediaType: 'track',
    })
    await databaseClient
      .insert(schema.libraryTrack)
      .values({ mediaItemId: trackId, spotifyTrackId: item.spotify })
    await databaseClient.insert(schema.track).values({
      id: next('track-row'),
      albumMediaItemId: id,
      trackMediaItemId: trackId,
      externalId: item.spotify,
      title: item.title,
      position: index + 1,
    })
    recordings.push(trackId)
  }
  return { id, recordings }
}

/** A complete import: the entries the stored copy reads, at positions 1..n. */
async function seedImport(playlistId: string, mediaItemIds: string[]) {
  await databaseClient.insert(schema.catalogObservation).values({
    id: next('import'),
    targetKind: 'playlist',
    targetId: playlistId,
    provider: 'spotify',
    operation: 'playlist-contents',
    details: { complete: true, version: 'v1' },
  })
  for (const [index, mediaItemId] of mediaItemIds.entries())
    await databaseClient.insert(schema.catalogObservation).values({
      id: next('entry'),
      subjectKind: 'playlist',
      subjectId: playlistId,
      targetKind: 'track',
      targetId: mediaItemId,
      mediaItemId,
      provider: 'spotify',
      operation: 'playlist-contents',
      relationshipRole: 'playlist_entry',
      position: index + 1,
      details: { version: 'v1', addedAt: '2024-03-01T10:00:00Z' },
    })
}

async function seedHeld(playlistId: string, mediaItemId: string, position = 1) {
  await databaseClient.insert(schema.playlistItem).values({
    playlistId,
    mediaItemId,
    position,
    addedAt: new Date('2024-03-01T10:00:00Z'),
  })
}

const pendingRows = (playlistId: string) =>
  databaseClient
    .select()
    .from(schema.playlistPendingAddition)
    .where(eq(schema.playlistPendingAddition.playlistId, playlistId))
    .orderBy(schema.playlistPendingAddition.sequence)

const members = (playlistId: string) =>
  databaseClient
    .select()
    .from(schema.playlistItem)
    .where(eq(schema.playlistItem.playlistId, playlistId))

const EntryRowsSchema = z.array(
  z.object({
    media_item_id: z.string(),
    position: z.number(),
    pending_state: z.string().nullable(),
  }),
)

async function storedEntries(playlistId: string) {
  return EntryRowsSchema.parse(
    (
      await databaseClient.execute(sql`
        select media_item_id, position, pending_state
        from (${storedSpotifyPlaylistEntries(playlistId)}) entry
        order by position, media_item_id`)
    ).rows,
  )
}

const addTracks = (
  playlistId: string,
  trackIds: string[],
  duplicates?: 'skip' | 'again',
) =>
  addPendingAdditions(ownerId, playlistId, {
    tracks: trackIds.map((trackId) => ({ trackId })),
    ...(duplicates ? { duplicates } : {}),
  })

async function api(path: string, init?: RequestInit) {
  const { default: app } = await import('@/app')
  return app.request(new URL(path, origin), init)
}

beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  await databaseClient.insert(schema.user).values({
    id: ownerId,
    name: 'Owner',
    email: ownerEmail,
    role: 'admin',
  })
  await databaseClient.insert(schema.account).values({
    id: 'pending-owner-account',
    userId: ownerId,
    providerId: 'credential',
    accountId: ownerId,
    password: await hashPassword(password),
    updatedAt: new Date(),
  })
  const login = await api('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: ownerEmail, password }),
  })
  expect(login.status).toBe(200)
  cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
})

afterEach(() => {
  account.playlistChanges = true
  expect(request).not.toHaveBeenCalled()
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('pending additions to a Spotify playlist', () => {
  it('adds one track as a pending row and a stored membership without sending or queuing anything', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Opening')
    const jobsBefore = await databaseClient.select().from(schema.scrapeJob)

    const result = await addTracks(playlistId, [trackId])

    expect(result).toEqual({
      outcome: 'added',
      added: 1,
      skipped: 0,
      repeated: 0,
      batchId: expect.any(String),
    })
    const rows = await pendingRows(playlistId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      state: 'pending',
      mediaItemId: trackId,
      duplicates: 'skip',
      membershipCreated: true,
      batchId: result.outcome === 'added' ? result.batchId : null,
      addedByUserId: ownerId,
    })
    expect(await members(playlistId)).toMatchObject([
      { mediaItemId: trackId, admitsToLibrary: false },
    ])
    const [row] = await databaseClient
      .select({ snapshotId: schema.playlist.snapshotId })
      .from(schema.playlist)
      .where(eq(schema.playlist.id, playlistId))
    expect(row?.snapshotId).toBe('snapshot-1')
    expect(await databaseClient.select().from(schema.scrapeJob)).toHaveLength(
      jobsBefore.length,
    )
  })

  it('writes one row per track of an album whose stored track list has Spotify IDs, in album order', async () => {
    const playlistId = await seedPlaylist()
    const album = await seedAlbum('Listed Album', [
      { title: 'First', spotify: spotifyId('a1') },
      { title: 'Second', spotify: spotifyId('a2') },
      { title: 'Third', spotify: spotifyId('a3') },
    ])

    const result = await addPendingAdditions(ownerId, playlistId, {
      albumId: album.id,
    })

    expect(result).toMatchObject({ outcome: 'added', added: 3 })
    const rows = await pendingRows(playlistId)
    expect(rows.map((row) => row.mediaItemId)).toEqual(album.recordings)
    expect(rows.every((row) => row.albumMediaItemId === album.id)).toBe(true)
    expect(rows.every((row) => row.spotifyTrackId !== null)).toBe(true)
    expect(await members(playlistId)).toHaveLength(3)
  })

  it('writes one album row, and no membership, for an album without a stored track list or with a track lacking a Spotify ID', async () => {
    const unlisted = await seedAlbum('Unlisted Album', null)
    const incomplete = await seedAlbum('Incomplete Album', [
      { title: 'Known', spotify: spotifyId('k1') },
      { title: 'Unknown', spotify: null },
    ])
    for (const album of [unlisted, incomplete]) {
      const playlistId = await seedPlaylist()
      const result = await addPendingAdditions(ownerId, playlistId, {
        albumId: album.id,
      })
      expect(result).toMatchObject({ outcome: 'added', added: 1 })
      const rows = await pendingRows(playlistId)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        spotifyTrackId: null,
        mediaItemId: null,
        albumMediaItemId: album.id,
      })
      expect(rows[0]?.spotifyAlbumId).toEqual(expect.any(String))
      expect(await members(playlistId)).toHaveLength(0)
    }
  })

  it('marks the device playlist when a repeat changes the next sync without a membership edit', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Repeat')
    await seedHeld(playlistId, trackId)
    const marks = () =>
      databaseClient
        .delete(schema.deviceDirty)
        .where(eq(schema.deviceDirty.id, playlistId))
        .returning({ entity: schema.deviceDirty.entity })
    const nextSync = async () =>
      (
        await listPlaylistBrowsePage(
          PlaylistBrowseQuerySchema.parse({ ids: [playlistId] }),
        )
      ).items[0]?.sync.nextScheduledAt
    await marks()
    expect(await nextSync()).toBeNull()
    const addition = await addTracks(playlistId, [trackId], 'again')
    if (addition.outcome !== 'added') throw new Error('Expected an addition')
    expect(await nextSync()).toBeTruthy()
    expect(await marks()).toContainEqual({ entity: 'playlist' })
    await undoPendingAddition(playlistId, addition.batchId)
    expect(await nextSync()).toBeNull()
    expect(await marks()).toContainEqual({ entity: 'playlist' })
    expect(await members(playlistId)).toHaveLength(1)

    await addTracks(playlistId, [trackId, trackId], 'again')
    await marks()
    await databaseClient
      .update(schema.playlistPendingAddition)
      .set({ attemptedAt: new Date() })
      .where(eq(schema.playlistPendingAddition.playlistId, playlistId))
    expect(await marks()).toEqual([])
    await databaseClient
      .update(schema.playlistPendingAddition)
      .set({ state: 'sent' })
      .where(eq(schema.playlistPendingAddition.playlistId, playlistId))
    expect(await nextSync()).toBeNull()
    expect(await marks()).toEqual([{ entity: 'playlist' }])
  })

  it('skips a track the stored copy holds, or adds it again, by choice', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Held')
    await seedHeld(playlistId, trackId)

    expect(await addTracks(playlistId, [trackId], 'skip')).toMatchObject({
      outcome: 'added',
      added: 0,
      skipped: 1,
      repeated: 0,
    })
    expect(await pendingRows(playlistId)).toHaveLength(0)

    expect(await addTracks(playlistId, [trackId], 'again')).toMatchObject({
      outcome: 'added',
      added: 1,
      skipped: 0,
      repeated: 1,
    })
    const entries = await storedEntries(playlistId)
    expect(entries.map((entry) => entry.media_item_id)).toEqual([
      trackId,
      trackId,
    ])
    expect(entries.map((entry) => entry.pending_state)).toEqual([
      null,
      'pending',
    ])
  })

  it('applies the playlist setting when no choice is passed, asking only when the copy holds part of the addition', async () => {
    const asking = await seedPlaylist({ policy: 'ask' })
    const held = await seedTrack('Held')
    const fresh = await seedTrack('Fresh')
    await seedHeld(asking, held)

    const asked = await addTracks(asking, [held, fresh])
    expect(asked).toMatchObject({
      outcome: 'ask',
      check: { total: 2, present: 1 },
    })
    expect(await pendingRows(asking)).toHaveLength(0)
    expect(await members(asking)).toHaveLength(1)

    expect(await addTracks(asking, [fresh])).toMatchObject({
      outcome: 'added',
      added: 1,
    })

    const repeating = await seedPlaylist({ policy: 'again' })
    await seedHeld(repeating, held)
    expect(await addTracks(repeating, [held])).toMatchObject({
      outcome: 'added',
      added: 1,
      repeated: 1,
    })
  })

  it('counts a track that is only pending as held', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Pending')
    await addTracks(playlistId, [trackId], 'skip')

    expect(await addTracks(playlistId, [trackId], 'skip')).toMatchObject({
      outcome: 'added',
      added: 0,
      skipped: 1,
    })
    expect(await pendingRows(playlistId)).toHaveLength(1)
  })

  it('checks an addition against the stored copy without writing rows', async () => {
    const playlistId = await seedPlaylist()
    const held = await Promise.all(
      Array.from({ length: 7 }, (_, index) => seedTrack(`Held ${index}`)),
    )
    const fresh = await seedTrack('Fresh')
    for (const [index, id] of held.entries())
      await seedHeld(playlistId, id, index + 1)

    const check = await checkPendingAddition(playlistId, {
      tracks: [...held, fresh].map((trackId) => ({ trackId })),
    })

    expect(check.total).toBe(8)
    expect(check.present).toBe(7)
    expect(check.sample).toHaveLength(5)
    expect(check.sample.map((item) => item.id)).toEqual(held.slice(0, 5))
    expect(await pendingRows(playlistId)).toHaveLength(0)
    expect(await members(playlistId)).toHaveLength(7)
  })

  it('undoes an addition by batch, keeping memberships another batch holds and rows already sent or attempted', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Undo')
    const first = await addTracks(playlistId, [trackId], 'skip')
    if (first.outcome !== 'added') throw new Error('Expected an addition')
    expect(await undoPendingAddition(playlistId, first.batchId)).toEqual({
      removed: 1,
      kept: 0,
    })
    expect(await pendingRows(playlistId)).toHaveLength(0)
    expect(await members(playlistId)).toHaveLength(0)

    const again = await addTracks(playlistId, [trackId], 'skip')
    const repeat = await addTracks(playlistId, [trackId], 'again')
    if (again.outcome !== 'added' || repeat.outcome !== 'added')
      throw new Error('Expected additions')
    expect(await undoPendingAddition(playlistId, again.batchId)).toEqual({
      removed: 1,
      kept: 0,
    })
    expect(await pendingRows(playlistId)).toHaveLength(1)
    expect(await members(playlistId)).toHaveLength(1)

    const sentTrack = await seedTrack('Sent')
    const attemptedTrack = await seedTrack('Attempted')
    const batch = await addTracks(
      playlistId,
      [sentTrack, attemptedTrack],
      'skip',
    )
    if (batch.outcome !== 'added') throw new Error('Expected an addition')
    const jobId = next('job')
    await databaseClient.insert(schema.scrapeJob).values({
      id: jobId,
      provider: 'spotify',
      status: 'running',
      scope: { mediaItemIds: [], mediaType: 'track', limit: 1 },
      options: {},
    })
    const [sentRow, attemptedRow] = (await pendingRows(playlistId)).filter(
      (row) => row.batchId === batch.batchId,
    )
    if (!sentRow || !attemptedRow) throw new Error('Expected two rows')
    await databaseClient
      .update(schema.playlistPendingAddition)
      .set({ state: 'sent' })
      .where(eq(schema.playlistPendingAddition.id, sentRow.id))
    await databaseClient
      .update(schema.playlistPendingAddition)
      .set({ attemptJobId: jobId })
      .where(eq(schema.playlistPendingAddition.id, attemptedRow.id))
    expect(await undoPendingAddition(playlistId, batch.batchId)).toEqual({
      removed: 0,
      kept: 2,
    })
    expect(await pendingRows(playlistId)).toHaveLength(3)
  })

  it('hands the membership to the next addition of the track when the one that created it is undone', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Handed over')
    const first = await addTracks(playlistId, [trackId], 'skip')
    const second = await addTracks(playlistId, [trackId], 'again')
    if (first.outcome !== 'added' || second.outcome !== 'added')
      throw new Error('Expected additions')
    expect(
      (await pendingRows(playlistId)).map((row) => row.membershipCreated),
    ).toEqual([true, false])

    await undoPendingAddition(playlistId, first.batchId)
    const rest = await pendingRows(playlistId)
    expect(rest).toMatchObject([
      { batchId: second.batchId, membershipCreated: true },
    ])
    expect(await members(playlistId)).toHaveLength(1)

    await undoPendingAddition(playlistId, second.batchId)
    expect(await pendingRows(playlistId)).toHaveLength(0)
    expect(await members(playlistId)).toHaveLength(0)
  })

  it('cancels one waiting addition', async () => {
    const playlistId = await seedPlaylist()
    const first = await seedTrack('One')
    const second = await seedTrack('Two')
    await addTracks(playlistId, [first, second])
    const [row] = await pendingRows(playlistId)
    if (!row) throw new Error('Expected a row')

    expect(await cancelPendingAddition(playlistId, row.id)).toEqual({
      removed: 1,
      kept: 0,
    })
    const rest = await pendingRows(playlistId)
    expect(rest.map((item) => item.mediaItemId)).toEqual([second])
    expect((await members(playlistId)).map((item) => item.mediaItemId)).toEqual(
      [second],
    )
  })

  it('refuses an addition that would take the playlist past the Spotify limit', async () => {
    const playlistId = await seedPlaylist()
    await databaseClient.insert(schema.catalogObservation).values({
      id: next('import'),
      targetKind: 'playlist',
      targetId: playlistId,
      provider: 'spotify',
      operation: 'playlist-contents',
      details: { complete: true, version: 'v1' },
    })
    await databaseClient.execute(sql`
      insert into catalog_observation (id, subject_kind, subject_id, target_kind,
        target_id, provider, operation, relationship_role, position, details)
      select ${`bulk-${playlistId}-`} || n, 'playlist', ${playlistId}, 'track',
        ${`bulk-${playlistId}-`} || n, 'spotify', 'playlist-contents',
        'playlist_entry', n, '{"version":"v1"}'::jsonb
      from generate_series(1, ${SPOTIFY_PLAYLIST_ITEM_LIMIT - 1}) as n`)
    const first = await seedTrack('Limit one')
    const second = await seedTrack('Limit two')

    await expect(addTracks(playlistId, [first, second])).rejects.toMatchObject({
      statusCode: 422,
    })
    await expect(addTracks(playlistId, [first, second])).rejects.toBeInstanceOf(
      ServerError,
    )
    expect(await pendingRows(playlistId)).toHaveLength(0)

    expect(await addTracks(playlistId, [first])).toMatchObject({
      outcome: 'added',
      added: 1,
    })
  })

  it('refuses playlists that do not accept additions', async () => {
    const trackId = await seedTrack('Refused')
    const readOnly = await seedPlaylist({ editable: false })
    const liked = await seedPlaylist({ source: 'spotify-liked' })
    const publicImport = await seedPlaylist({
      source: null,
      snapshotId: 'public:abc',
      editable: false,
    })
    for (const id of [readOnly, liked, publicImport])
      await expect(addTracks(id, [trackId])).rejects.toMatchObject({
        statusCode: 422,
      })

    const writable = await seedPlaylist()
    account.playlistChanges = false
    await expect(addTracks(writable, [trackId])).rejects.toMatchObject({
      statusCode: 422,
    })
    account.playlistChanges = true
    for (const id of [readOnly, liked, publicImport, writable])
      expect(await pendingRows(id)).toHaveLength(0)
  })

  it('reads a playlist with no pending rows and no import as its stored memberships', async () => {
    const playlistId = await seedPlaylist()
    const first = await seedTrack('Stored first')
    const second = await seedTrack('Stored second')
    await seedHeld(playlistId, first, 1)
    await seedHeld(playlistId, second, 2)

    expect(await storedEntries(playlistId)).toEqual([
      { media_item_id: first, position: 1, pending_state: null },
      { media_item_id: second, position: 2, pending_state: null },
    ])
  })

  it('reads pending entries after the stored entries in the order added', async () => {
    const playlistId = await seedPlaylist()
    const stored = await Promise.all(
      ['Stored one', 'Stored two', 'Stored three'].map((title) =>
        seedTrack(title),
      ),
    )
    await seedImport(playlistId, stored)
    expect(await storedEntries(playlistId)).toEqual(
      stored.map((id, index) => ({
        media_item_id: id,
        position: index + 1,
        pending_state: null,
      })),
    )

    const first = await seedTrack('Added first')
    const second = await seedTrack('Added second')
    await addTracks(playlistId, [first])
    await addTracks(playlistId, [second])

    expect(await storedEntries(playlistId)).toEqual([
      ...stored.map((id, index) => ({
        media_item_id: id,
        position: index + 1,
        pending_state: null,
      })),
      { media_item_id: first, position: 4, pending_state: 'pending' },
      { media_item_id: second, position: 5, pending_state: 'pending' },
    ])
  })

  it('lists additions in the order added and reads and sets the Duplicates setting', async () => {
    const playlistId = await seedPlaylist()
    const first = await seedTrack('Listed first')
    const second = await seedTrack('Listed second')
    await addTracks(playlistId, [first])
    await addTracks(playlistId, [second])
    const [row] = await pendingRows(playlistId)
    if (!row) throw new Error('Expected a row')
    await databaseClient
      .update(schema.playlistPendingAddition)
      .set({ state: 'sent', sentAt: new Date('2025-01-01T00:00:00Z') })
      .where(eq(schema.playlistPendingAddition.id, row.id))

    const waiting = await listPendingAdditions(playlistId)
    expect(waiting.additions.map((item) => item.trackId)).toEqual([second])
    expect(waiting.additions[0]).toMatchObject({
      state: 'pending',
      title: 'Listed second',
      duplicates: 'skip',
    })
    const sent = await listPendingAdditions(playlistId, ['sent'])
    expect(sent.additions).toMatchObject([
      { trackId: first, sentAt: '2025-01-01T00:00:00.000Z' },
    ])

    expect(await getPlaylistDuplicatePolicy(playlistId)).toBe('skip')
    await setPlaylistDuplicatePolicy(playlistId, 'ask')
    expect(await getPlaylistDuplicatePolicy(playlistId)).toBe('ask')

    const legacy = await seedPlaylist({ source: null })
    await expect(
      setPlaylistDuplicatePolicy(legacy, 'again'),
    ).rejects.toMatchObject({ statusCode: 422 })
  })
})

describe('PUT /api/v1/playlists/:id/duplicate-policy', () => {
  const put = (playlistId: string, body: unknown, signedIn = true) =>
    api(`/api/v1/playlists/${playlistId}/duplicate-policy`, {
      method: 'PUT',
      headers: {
        origin,
        'content-type': 'application/json',
        ...(signedIn ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    })

  it('sets the policy for the signed-in owner and returns the playlist with its waiting additions', async () => {
    const playlistId = await seedPlaylist()
    const trackId = await seedTrack('Route')
    await addTracks(playlistId, [trackId])

    const response = await put(playlistId, { duplicatePolicy: 'again' })

    expect(response.status).toBe(200)
    const body = z
      .object({
        data: z.object({
          sync: z.object({
            duplicatePolicy: z.string(),
            pendingAdditions: z.number(),
          }),
        }),
      })
      .parse(await response.json())
    expect(body.data.sync).toMatchObject({
      duplicatePolicy: 'again',
      pendingAdditions: 1,
    })
    const page = await listPlaylistBrowsePage(
      PlaylistBrowseQuerySchema.parse({ q: playlistId }),
    )
    const item = page.items.find((row) => row.id === playlistId)
    expect(item).toBeDefined()
    expect(item?.sync).not.toHaveProperty('duplicatePolicy')
    expect(item?.sync).not.toHaveProperty('pendingAdditions')
    expect(item?.sync.nextScheduledAt).toBeTruthy()
    expect(await getPlaylistDuplicatePolicy(playlistId)).toBe('again')
  })

  it('refuses an invalid value and a request without a user', async () => {
    const playlistId = await seedPlaylist()

    expect((await put(playlistId, { duplicatePolicy: 'twice' })).status).toBe(
      422,
    )
    expect(
      (await put(playlistId, { duplicatePolicy: 'again' }, false)).status,
    ).toBe(401)
    expect(await getPlaylistDuplicatePolicy(playlistId)).toBe('skip')
  })
})
