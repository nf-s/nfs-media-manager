import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = `soundcharts_title_${randomUUID().replaceAll('-', '')}`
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
import {
  repairSoundchartsTitleMatches,
  undoSoundchartsTitleMatches,
  type SoundchartsTitleMatchUndo,
} from '@/services/soundcharts-title-match-repair'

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

let generation = +new Date('2026-05-02T09:00:00Z')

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

/** A library track credited to the given artists, in billing order. */
async function libraryTrack(
  title: string,
  artists: string[],
  {
    durationSec = null,
    isrc,
  }: { durationSec?: number | null; isrc?: string } = {},
) {
  const id = randomUUID()
  await fixture
    .insert(schema.mediaItem)
    .values({ id, slug: id, title, mediaType: 'track', inLibrary: true })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: id, durationSec })
  for (const [billingOrder, name] of artists.entries()) {
    await fixture
      .insert(schema.artist)
      .values({ id: randomUUID(), name })
      .onConflictDoNothing()
    const [artist] = await fixture
      .select({ id: schema.artist.id })
      .from(schema.artist)
      .where(eq(schema.artist.name, name))
    if (!artist) throw new Error('Missing artist fixture')
    await fixture.insert(schema.mediaCredit).values({
      mediaItemId: id,
      artistId: artist.id,
      role: 'artist',
      billingOrder,
    })
  }
  if (isrc)
    await fixture.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId: id,
      provider: 'spotify',
      referenceType: 'isrc',
      externalId: isrc,
    })
  return id
}

async function discovery() {
  const seed = await libraryTrack(`Seed ${randomUUID()}`, [])
  const raw = await evidence()
  await publishSoundchartsPlacements({
    ...raw,
    itemId: seed,
    recordingId: randomUUID(),
    lookupResponseId: raw.responseId,
    platform: 'spotify',
    offset: 0,
    total: 1,
    nextOffset: null,
    placements: [
      {
        providerPlaylistId: randomUUID(),
        platformPlaylistId: null,
        title: 'Synthetic chart',
        curator: null,
        artworkUrl: null,
        sourceUrl: null,
        territory: null,
        reportedPosition: 1,
        reportedTrackCount: 1,
      },
    ],
  })
  const { items } = await getSoundchartsPlacements(seed, 'spotify', 0)
  const playlistId = items[0]?.playlistId
  if (!playlistId) throw new Error('Missing playlist fixture')
  return playlistId
}

type Entry = {
  recordingId: string | null
  title: string
  artist: string
  durationSec?: number | null
  isrc?: string | null
  platformTrackId?: string | null
}

async function publish(playlistId: string, entries: Entry[]) {
  const raw = await evidence()
  await publishSoundchartsSnapshot({
    ...raw,
    playlistId,
    entries: entries.map((entry, index) => ({
      position: index + 1,
      artworkUrl: null,
      durationSec: null,
      ...entry,
    })),
  })
  const playlist = await getSoundchartsPlaylist(playlistId, undefined)
  return { entries: playlist?.snapshot?.entries ?? [], version: raw.jobId }
}

async function snapshot(playlistId: string, entries: Entry[]) {
  return (await publish(playlistId, entries)).entries
}

async function recordingReferences(recordingId: string) {
  return fixture
    .select({
      mediaItemId: schema.providerReference.mediaItemId,
      metadata: schema.providerReference.metadata,
    })
    .from(schema.providerReference)
    .where(
      and(
        eq(schema.providerReference.provider, 'soundcharts'),
        eq(schema.providerReference.referenceType, 'track'),
        eq(schema.providerReference.externalId, recordingId),
      ),
    )
}

async function trackRow(id: string) {
  const [row] = await fixture
    .select({
      inLibrary: schema.mediaItem.inLibrary,
      spotifyTrackId: schema.libraryTrack.spotifyTrackId,
    })
    .from(schema.mediaItem)
    .innerJoin(
      schema.libraryTrack,
      eq(schema.libraryTrack.mediaItemId, schema.mediaItem.id),
    )
    .where(eq(schema.mediaItem.id, id))
  return row
}

it('links an entry to the one library track with its exact title and artist, marked and idempotent', async () => {
  const playlistId = await discovery()
  const title = `Night Drive ${randomUUID()}`
  const target = await libraryTrack(title, ['Synthetic Artist', 'Guest'])
  const recordingId = randomUUID()
  const entry = { recordingId, title, artist: 'Synthetic Artist, Guest' }

  const [first] = await snapshot(playlistId, [entry])
  expect(first?.track).toMatchObject({ id: target, inLibrary: true })
  expect(first?.libraryMatch).toEqual({
    basis: 'track-name',
    value: `Synthetic Artist, Guest – ${title}`,
  })
  expect(await recordingReferences(recordingId)).toEqual([
    {
      mediaItemId: target,
      metadata: expect.objectContaining({ matchedBy: 'title-artist' }),
    },
  ])
  // No playback ID, membership change or outside copy.
  expect(await trackRow(target)).toEqual({
    inLibrary: true,
    spotifyTrackId: null,
  })
  const outside = await fixture
    .select({ id: schema.mediaItem.id })
    .from(schema.mediaItem)
    .where(eq(schema.mediaItem.title, title))
  expect(outside).toEqual([{ id: target }])

  const [later, repeat] = await snapshot(playlistId, [entry, entry])
  expect([later?.track?.id, repeat?.track?.id]).toEqual([target, target])
  expect(later?.libraryMatch?.basis).toBe('track-name')
  expect(await recordingReferences(recordingId)).toHaveLength(1)
  expect((await getSoundchartsSeed(target)).recordingId).toBe(recordingId)
})

it('keeps the case-differing, ambiguous and disagreeing entries outside the library', async () => {
  const playlistId = await discovery()
  const twin = `Twin ${randomUUID()}`
  await libraryTrack(twin, ['Synthetic Artist'])
  await libraryTrack(twin, ['Synthetic Artist'])
  const cased = `Cased ${randomUUID()}`
  await libraryTrack(cased, ['Synthetic Artist'])
  const long = `Long ${randomUUID()}`
  await libraryTrack(long, ['Synthetic Artist'], { durationSec: 250 })
  const coded = `Coded ${randomUUID()}`
  await libraryTrack(coded, ['Synthetic Artist'], { isrc: 'QZAAA2600001' })
  const otherCode = `Other code ${randomUUID()}`
  const codeOwner = await libraryTrack(`Owner ${randomUUID()}`, ['Else'], {
    isrc: 'QZAAA2600002',
  })
  await libraryTrack(otherCode, ['Synthetic Artist'])

  const entries = await snapshot(playlistId, [
    { recordingId: randomUUID(), title: twin, artist: 'Synthetic Artist' },
    {
      recordingId: randomUUID(),
      title: cased.toUpperCase(),
      artist: 'Synthetic Artist',
    },
    {
      recordingId: randomUUID(),
      title: long,
      artist: 'Synthetic Artist',
      durationSec: 190,
    },
    {
      recordingId: randomUUID(),
      title: coded,
      artist: 'Synthetic Artist',
      isrc: 'QZAAA2600003',
    },
    {
      recordingId: randomUUID(),
      title: otherCode,
      artist: 'Synthetic Artist',
      isrc: 'QZAAA2600002',
    },
    { recordingId: null, title: cased, artist: 'Synthetic Artist' },
  ])
  expect(entries.map(({ track }) => track?.inLibrary ?? null)).toEqual([
    false,
    false,
    false,
    false,
    false,
    null,
  ])
  expect(entries.some(({ libraryMatch }) => libraryMatch)).toBe(false)
  expect(entries.some(({ track }) => track?.id === codeOwner)).toBe(false)
})

it('does not link a candidate whose reference for the recording was rejected or that holds another recording', async () => {
  const playlistId = await discovery()
  const rejectedTitle = `Rejected ${randomUUID()}`
  const rejected = await libraryTrack(rejectedTitle, ['Synthetic Artist'])
  const rejectedRecording = randomUUID()
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: rejected,
    provider: 'soundcharts',
    referenceType: 'track',
    externalId: rejectedRecording,
    metadata: { matchedBy: 'title-artist', rejected: true },
  })
  const heldTitle = `Held ${randomUUID()}`
  const held = await libraryTrack(heldTitle, ['Synthetic Artist'])
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: held,
    recordingId: randomUUID(),
  })

  const [first, second] = await snapshot(playlistId, [
    {
      recordingId: rejectedRecording,
      title: rejectedTitle,
      artist: 'Synthetic Artist',
    },
    { recordingId: randomUUID(), title: heldTitle, artist: 'Synthetic Artist' },
  ])
  expect(first?.track?.id).not.toBe(rejected)
  expect(second?.track?.id).not.toBe(held)
  expect(second?.track?.inLibrary).toBe(false)
})

/** A well-formed synthetic Spotify track ID. */
const spotifyTrack = (n: number) => `${n}`.padStart(22, 'a')

it('does not link by name beside another recording of the track, or against its Spotify IDs', async () => {
  const playlistId = await discovery()
  // Another entry of the snapshot reaches the track by its Spotify ID.
  const pairedTitle = `Paired ${randomUUID()}`
  const paired = await libraryTrack(pairedTitle, ['Synthetic Artist'])
  await fixture
    .update(schema.libraryTrack)
    .set({ spotifyTrackId: spotifyTrack(1) })
    .where(eq(schema.libraryTrack.mediaItemId, paired))
  const namedRecording = randomUUID()
  const textRecording = randomUUID()
  // The track's Spotify reference was rejected for the entry's ID.
  const rejectedTitle = `Rejected Spotify ${randomUUID()}`
  const rejected = await libraryTrack(rejectedTitle, ['Synthetic Artist'])
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: rejected,
    provider: 'spotify',
    referenceType: 'track',
    externalId: spotifyTrack(2),
    metadata: { rejected: true },
  })
  // The track holds a Spotify reference other than the entry's.
  const otherTitle = `Other Spotify ${randomUUID()}`
  const other = await libraryTrack(otherTitle, ['Synthetic Artist'])
  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: other,
    provider: 'spotify',
    referenceType: 'track',
    externalId: spotifyTrack(3),
  })

  const entries = await snapshot(playlistId, [
    {
      recordingId: namedRecording,
      title: pairedTitle,
      artist: 'Synthetic Artist',
      platformTrackId: spotifyTrack(1),
    },
    {
      recordingId: textRecording,
      title: pairedTitle,
      artist: 'Synthetic Artist',
    },
    {
      recordingId: randomUUID(),
      title: rejectedTitle,
      artist: 'Synthetic Artist',
      platformTrackId: spotifyTrack(2),
    },
    {
      recordingId: randomUUID(),
      title: otherTitle,
      artist: 'Synthetic Artist',
      platformTrackId: spotifyTrack(4),
    },
  ])
  expect(entries.map((entry) => entry.track?.id)).toEqual([
    paired,
    expect.not.stringMatching(paired),
    expect.not.stringMatching(rejected),
    expect.not.stringMatching(other),
  ])
  expect(entries.map((entry) => entry.libraryMatch)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  expect(await recordingReferences(textRecording)).not.toContainEqual(
    expect.objectContaining({ mediaItemId: paired }),
  )

  // The repair leaves the outside copy of the rejected entry alone.
  const repair = await repairSoundchartsTitleMatches(fixture, {
    apply: false,
    limit: 10_000,
  })
  expect(repair.repaired).toBe(0)
})

it('keeps an identifier match ahead of the title and artist and prefers it as the track recording', async () => {
  const playlistId = await discovery()
  const title = `Known ${randomUUID()}`
  const known = await libraryTrack(title, ['Other Credit'])
  await libraryTrack(title, ['Synthetic Artist'])
  const recordingId = randomUUID()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: known,
    recordingId,
  })
  const [entry] = await snapshot(playlistId, [
    { recordingId, title, artist: 'Synthetic Artist' },
  ])
  expect(entry?.track?.id).toBe(known)
  expect(entry?.libraryMatch).toBeUndefined()

  // A title link does not make the track's identified recording ambiguous.
  const byTitle = `Second ${randomUUID()}`
  const both = await libraryTrack(byTitle, ['Synthetic Artist'])
  const titleRecording = randomUUID()
  await snapshot(playlistId, [
    { recordingId: titleRecording, title: byTitle, artist: 'Synthetic Artist' },
  ])
  const identified = randomUUID()
  await persistSoundchartsSeed({
    ...(await evidence()),
    itemId: both,
    recordingId: identified,
  })
  expect((await getSoundchartsSeed(both)).recordingId).toBe(identified)
})

async function stateOf(ids: string[], laterJob: string | null = null) {
  const given = sql.param(ids)
  const { rows } = await fixture.execute(sql`
    select
      (select jsonb_agg(to_jsonb(m) order by m.id) from media_item m where m.id = any(${given}::text[])) as items,
      (select jsonb_agg(to_jsonb(lt) order by lt.media_item_id) from library_track lt
        where lt.media_item_id = any(${given}::text[])) as tracks,
      (select jsonb_agg(to_jsonb(c) order by c.media_item_id, c.artist_id) from media_credit c
        where c.media_item_id = any(${given}::text[])) as credits,
      (select jsonb_agg(to_jsonb(r) order by r.id) from provider_reference r
        where r.media_item_id = any(${given}::text[])) as refs,
      (select jsonb_agg(jsonb_build_array(o.id, o.media_item_id) order by o.id) from catalog_observation o
        where (o.media_item_id = any(${given}::text[]) or o.target_id = any(${given}::text[]))
          and o.job_id is distinct from ${laterJob}) as observations,
      (select jsonb_agg(to_jsonb(a) order by a.alias_id) from catalog_media_alias a
        where a.alias_id = any(${given}::text[]) or a.media_item_id = any(${given}::text[])) as aliases`)
  return rows[0]
}

it('repairs stored outside copies in pages, changes nothing in a dry run and undoes every row', async () => {
  const playlistId = await discovery()
  const titles = [0, 1, 2].map((index) => `Stored ${index} ${randomUUID()}`)
  const shared = `Shared ${randomUUID()}`
  const entries = [
    ...titles.map((title) => ({
      recordingId: randomUUID(),
      title,
      artist: 'Synthetic Artist',
    })),
    // Two outside copies with the same text stay apart from their one match.
    { recordingId: randomUUID(), title: shared, artist: 'Synthetic Artist' },
    { recordingId: randomUUID(), title: shared, artist: 'Synthetic Artist' },
  ]
  const { entries: before, version } = await publish(playlistId, entries)
  const shadows = before.map(({ track }) => track?.id ?? '')
  expect(before.every(({ track }) => track?.inLibrary === false)).toBe(true)
  const targets = [
    ...(await Promise.all(
      titles.map((title) => libraryTrack(title, ['Synthetic Artist'])),
    )),
    await libraryTrack(shared, ['Synthetic Artist']),
  ]
  const ids = [...shadows, ...targets]
  const untouched = await stateOf(ids)

  // Earlier tests left outside copies that a duration, an ISRC, a held
  // recording or several matches keep apart.
  const dry = await repairSoundchartsTitleMatches(fixture, { limit: 10_000 })
  expect(dry).toMatchObject({ apply: false, repaired: 3 })
  expect(await stateOf(ids)).toEqual(untouched)

  const paged = await repairSoundchartsTitleMatches(fixture, {
    limit: 10_000,
    pageSize: 1,
  })
  expect(paged).toEqual(dry)

  const record: SoundchartsTitleMatchUndo[] = []
  const applied = await repairSoundchartsTitleMatches(fixture, {
    apply: true,
    limit: 10_000,
    pageSize: 2,
    onApplied: async (page) => {
      record.push(...page)
    },
  })
  expect(applied).toEqual({ ...dry, apply: true })
  expect(record.map(({ shadowId }) => shadowId).sort()).toEqual(
    shadows.slice(0, 3).sort(),
  )
  const after = await getSoundchartsPlaylist(playlistId, undefined)
  expect(after?.snapshot?.entries.map(({ track }) => track?.id)).toEqual([
    ...targets.slice(0, 3),
    shadows[3],
    shadows[4],
  ])
  expect(
    after?.snapshot?.entries.map(({ libraryMatch }) => libraryMatch?.basis),
  ).toEqual(['track-name', 'track-name', 'track-name', undefined, undefined])
  for (const target of targets.slice(0, 3))
    expect(await trackRow(target)).toEqual({
      inLibrary: true,
      spotifyTrackId: null,
    })
  const again = await repairSoundchartsTitleMatches(fixture, {
    apply: true,
    limit: 10_000,
  })
  expect(again.repaired).toBe(0)

  // A later snapshot keeps the repaired links.
  const refreshed = await publish(playlistId, entries)
  expect(refreshed.entries.map(({ track }) => track?.id)).toEqual(
    after?.snapshot?.entries.map(({ track }) => track?.id),
  )

  expect(await undoSoundchartsTitleMatches(fixture, record)).toEqual({
    apply: false,
    entries: 3,
    restored: 3,
    alreadyUndone: 0,
    changed: 0,
  })
  expect(
    await undoSoundchartsTitleMatches(fixture, record, {
      apply: true,
      pageSize: 2,
    }),
  ).toMatchObject({ restored: 3, changed: 0 })
  const restored = await getSoundchartsPlaylist(
    playlistId,
    undefined,
    0,
    version,
  )
  expect(restored?.snapshot?.entries.map(({ track }) => track?.id)).toEqual(
    shadows,
  )
  // The refreshed snapshot's own observations are left out.
  expect(await stateOf(ids, refreshed.version)).toEqual(untouched)
  // The next snapshot finds the outside copies by their recordings again.
  const next = await snapshot(playlistId, entries)
  expect(next.map(({ track }) => track?.id)).toEqual(shadows)
  expect(
    await undoSoundchartsTitleMatches(fixture, record, { apply: true }),
  ).toMatchObject({ restored: 0, alreadyUndone: 3 })
})
