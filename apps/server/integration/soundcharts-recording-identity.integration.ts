import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = `soundcharts_identity_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import {
  getSoundchartsPlacements,
  getSoundchartsPlaylist,
  getSoundchartsSeed,
  persistSoundchartsSeed,
  publishSoundchartsPlacements,
  publishSoundchartsSnapshot,
} from '@/services/soundcharts-catalogue'
import { setCatalogMediaAlias } from '@/services/catalog-discoveries'

beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network forbidden')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

let generation = +new Date('2026-04-19T12:30:00Z')

async function evidence() {
  const jobId = randomUUID()
  const responseId = randomUUID()
  const observedAt = new Date(generation++)
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'soundcharts',
    status: 'succeeded',
    scope: {},
    options: {},
  })
  await fixture.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider: 'soundcharts',
    attempt: 1,
    ordinal: 1,
    phase: 'task',
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: 2,
    body: { state: 'captured', text: '{}' },
  })
  return { jobId, responseId, observedAt }
}

async function ownedTrack() {
  const id = randomUUID()
  const spotifyTrackId = id.replaceAll('-', '').slice(0, 22)
  await fixture.insert(schema.mediaItem).values({
    id,
    slug: id,
    title: 'Synthetic studio recording',
    mediaType: 'track',
    inLibrary: true,
  })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, spotifyTrackId, durationSec: 190 })
  return { id, spotifyTrackId }
}

async function discovery() {
  const seed = await ownedTrack()
  const seedRecording = randomUUID()
  const raw = await evidence()
  await publishSoundchartsPlacements({
    ...raw,
    itemId: seed.id,
    recordingId: seedRecording,
    lookupResponseId: raw.responseId,
    platform: 'spotify',
    offset: 0,
    total: 1,
    nextOffset: null,
    placements: [
      {
        providerPlaylistId: randomUUID(),
        platformPlaylistId: null,
        title: 'Synthetic discovery',
        curator: null,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 1,
        reportedTrackCount: 2,
      },
    ],
  })
  const { items } = await getSoundchartsPlacements(seed.id, 'spotify', 0)
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('Missing playlist fixture')
  return playlistId
}

async function snapshot(
  playlistId: string,
  recordingId: string,
  platformTrackIds: string[] = [],
) {
  const raw = await evidence()
  const entries = (
    platformTrackIds.length ? platformTrackIds : [null, null]
  ).map((platformTrackId, index) => ({
    position: index + 1,
    recordingId,
    platformTrackId,
    title: 'Synthetic studio recording',
    artist: 'Synthetic artist',
    artworkUrl: null,
    durationSec: 190,
  }))
  await publishSoundchartsSnapshot({ ...raw, playlistId, entries })
  return raw.jobId
}

it('retains existing and refreshed playlist links when an owned track verifies a projected recording', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const firstVersion = await snapshot(playlistId, recordingId)
  const first = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = first?.snapshot?.entries[0]?.track
  expect(shadow?.inLibrary).toBe(false)
  if (!shadow) throw new Error('Missing shadow fixture')

  const owned = await ownedTrack()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)

  const latest = await getSoundchartsPlaylist(playlistId, owned.id)
  expect(latest?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    owned.id,
    owned.id,
  ])
  const earlier = await getSoundchartsPlaylist(
    playlistId,
    owned.id,
    0,
    firstVersion,
  )
  expect(earlier?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    owned.id,
    owned.id,
  ])
  expect(earlier?.snapshot?.seedPositions).toEqual([1, 2])
  expect(await getSoundchartsSeed(shadow.id)).toMatchObject({
    itemId: owned.id,
    recordingId,
  })
})

it('keeps verified native editions separate when the provider gives them the same recording ID', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const left = await ownedTrack()
  const right = await ownedTrack()
  for (const track of [left, right])
    await persistSoundchartsSeed({
      ...(await evidence()),
      itemId: track.id,
      recordingId,
    })
  await snapshot(playlistId, recordingId, [
    left.spotifyTrackId,
    right.spotifyTrackId,
  ])
  const detail = await getSoundchartsPlaylist(playlistId, undefined)
  expect(detail?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    left.id,
    right.id,
  ])
  expect(
    await fixture.$count(
      schema.catalogMediaAlias,
      eq(schema.catalogMediaAlias.mediaItemId, left.id),
    ),
  ).toBe(0)
  expect(
    await fixture.$count(
      schema.catalogMediaAlias,
      eq(schema.catalogMediaAlias.mediaItemId, right.id),
    ),
  ).toBe(0)
})

it('resolves retained provider references at an existing alias to one track', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const earlier = await ownedTrack()
  const canonical = await ownedTrack()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: earlier.id,
    recordingId,
  })
  await fixture.transaction((tx) =>
    setCatalogMediaAlias(tx, earlier.id, canonical.id),
  )
  expect(await getSoundchartsSeed(canonical.id)).toMatchObject({
    itemId: canonical.id,
    recordingId,
  })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: canonical.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)
  const current = await getSoundchartsPlaylist(playlistId, canonical.id)
  expect(current?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    canonical.id,
    canonical.id,
  ])
})

it('respects a decision to keep a projected recording and an owned track separate', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  const version = await snapshot(playlistId, recordingId)
  const before = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = before?.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing shadow fixture')
  const owned = await ownedTrack()
  const [lowId, highId] = [shadow.id, owned.id].sort()
  if (!lowId || !highId) throw new Error('Missing pair fixture')
  await fixture
    .insert(schema.libraryKeepSeparate)
    .values({ kind: 'track', lowId, highId })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  const earlier = await getSoundchartsPlaylist(
    playlistId,
    undefined,
    0,
    version,
  )
  expect(earlier?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    shadow.id,
    shadow.id,
  ])
  expect(await getSoundchartsSeed(shadow.id)).toMatchObject({
    itemId: shadow.id,
  })
})

it('does not replace a rejected recording identity or reassign its existing links', async () => {
  const playlistId = await discovery()
  const recordingId = randomUUID()
  await snapshot(playlistId, recordingId)
  const before = await getSoundchartsPlaylist(playlistId, undefined)
  const shadow = before?.snapshot?.entries[0]?.track
  if (!shadow) throw new Error('Missing shadow fixture')
  const owned = await ownedTrack()
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: owned.id,
    externalId: recordingId,
    provider: 'soundcharts',
    referenceType: 'track',
    metadata: { rejected: true },
  })
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: owned.id,
    recordingId,
  })
  await snapshot(playlistId, recordingId)
  const latest = await getSoundchartsPlaylist(playlistId, undefined)
  expect(latest?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    shadow.id,
    shadow.id,
  ])
  expect(await getSoundchartsSeed(owned.id)).toMatchObject({
    itemId: owned.id,
    recordingId: null,
  })
})
