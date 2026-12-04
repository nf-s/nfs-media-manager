import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  createMusicBrainzLocalFixture,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_series_relink_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const databaseClient = drizzle(pool, { schema })
const local = { url: '' }

vi.mock('@/lib/db', () => ({
  get db() {
    return databaseClient
  },
}))

import { seriesMembershipLinkTypes } from '@/services/musicbrainz-local/derived-tables'
import {
  clearMusicBrainzSeriesMemberLink,
  persistMusicBrainzSeriesPassPlan,
  revertMusicBrainzSeriesPassRun,
} from '@/services/musicbrainz-series-pass/persist'
import { planMusicBrainzSeriesPassWindow } from '@/services/musicbrainz-series-pass/plan'
import {
  applyMusicBrainzSeriesRelink,
  planMusicBrainzSeriesRelink,
  summarizeMusicBrainzSeriesRelink,
} from '@/services/musicbrainz-series-pass/relink'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import { verifyMusicBrainzSeriesPass } from '@/services/musicbrainz-series-pass/verify'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 300 and up). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`

const ids = {
  series: { recording: mb('5a', 1), artist: mb('5a', 2) },
  recording: {
    signal: mb('5c', 1),
    lantern: mb('5c', 2),
    tinRoof: mb('5c', 3),
    tinRoofTwin: mb('5c', 4),
    paperMoon: mb('5c', 5),
    wireBridge: mb('5c', 6),
    wireBridgeOther: mb('5c', 7),
    glassBell: mb('5c', 8),
  },
  artist: {
    coral: mb('5d', 1),
    coralNamesake: mb('5d', 2),
    pell: mb('5d', 3),
  },
}
const isrcs = {
  lantern: 'XXREL2600001',
  tinRoof: 'XXREL2600002',
  wireBridge: 'XXREL2600003',
}
const spotifyArtists = {
  coral: 'CoralVaneSpotify000001',
  pell: 'PellArborSpotify000001',
}

const extraSql = `
  insert into musicbrainz.series_type (id, name, entity_type, gid) values
    (300, 'Recording series', 'recording', '${mb('5b', 1)}'),
    (301, 'Artist series', 'artist', '${mb('5b', 2)}');
  insert into musicbrainz.series (id, gid, name, type, ordering_type) values
    (300, '${ids.series.recording}', 'Relink Takes', 300, 2),
    (301, '${ids.series.artist}', 'Relink Players', 301, 2);
  insert into musicbrainz.artist (id, gid, name, sort_name, type) values
    (300, '${ids.artist.coral}', 'Coral Vane', 'Vane, Coral', 2),
    (301, '${ids.artist.coralNamesake}', 'Coral Vane', 'Vane, Coral', 2),
    (302, '${ids.artist.pell}', 'Pell Arbor', 'Arbor, Pell', 2);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (300, 'Coral Vane', 1, '${mb('5e', 1)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values (300, 0, 300, 'Coral Vane', '');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    (300, '${ids.recording.signal}', 'Signal Fire', 300, 200000),
    (301, '${ids.recording.lantern}', 'Lantern Song', 300, 180000),
    (302, '${ids.recording.tinRoof}', 'Tin Roof', 300, 190000),
    (303, '${ids.recording.tinRoofTwin}', 'Tin Roof', 300, 190000),
    (304, '${ids.recording.paperMoon}', 'Paper Moon', 300, null),
    (305, '${ids.recording.wireBridge}', 'Wire Bridge', 300, null),
    (306, '${ids.recording.wireBridgeOther}', 'Wire Bridge', 300, null),
    (307, '${ids.recording.glassBell}', 'Glass Bell', 300, null);
  insert into musicbrainz.isrc (id, recording, isrc) values
    (300, 301, '${isrcs.lantern}'), (301, 302, '${isrcs.tinRoof}'),
    (302, 303, '${isrcs.tinRoof}'), (303, 306, '${isrcs.wireBridge}');
  insert into musicbrainz.url (id, gid, url) values
    (300, '${mb('5f', 1)}', 'https://open.spotify.com/artist/${spotifyArtists.coral}'),
    (301, '${mb('5f', 2)}', 'https://open.spotify.com/artist/${spotifyArtists.pell}');
  insert into musicbrainz.link_type (id, gid, entity_type0, entity_type1, name) values
    (300, '${seriesMembershipLinkTypes.recording}', 'recording', 'series', 'part of'),
    (301, '${seriesMembershipLinkTypes.artist}', 'artist', 'series', 'part of');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (300, 300, 0, false), (301, 300, 0, false), (302, 300, 0, false),
    (303, 300, 0, false), (304, 300, 0, false),
    (305, 301, 0, false), (306, 301, 0, false), (307, 4, 0, false);
  insert into musicbrainz.l_recording_series (id, link, entity0, entity1, link_order) values
    (300, 300, 300, 300, 1), (301, 301, 302, 300, 2), (302, 302, 304, 300, 3),
    (303, 303, 305, 300, 4), (304, 304, 307, 300, 5);
  insert into musicbrainz.l_artist_series (id, link, entity0, entity1, link_order) values
    (305, 305, 301, 301, 1), (306, 306, 302, 301, 2);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (300, 307, 300, 300), (301, 307, 302, 301);
`

/** Relationship IDs of the members. */
const relation = {
  signal: 300,
  tinRoof: 301,
  paperMoon: 302,
  wireBridge: 303,
  glassBell: 304,
  coral: 305,
  pell: 306,
}

const tracks = {
  contradicted: 'track-relink-contradicted',
  consistent: 'track-relink-consistent',
  noIds: 'track-relink-no-ids',
  moved: 'track-relink-moved',
  holder: 'track-relink-holder',
  conflicting: 'track-relink-conflicting',
}
const artists = {
  contradicted: 'artist-relink-contradicted',
  consistent: 'artist-relink-consistent',
}

let fixture: MusicBrainzLocalFixture | undefined
let created = false

async function addTrack(id: string, isrc: string | null = null) {
  await databaseClient.insert(schema.mediaItem).values({
    id,
    mediaType: 'track',
    slug: id,
    title: id,
  })
  await databaseClient.insert(schema.libraryTrack).values({
    mediaItemId: id,
    isrc,
  })
}

async function addIdentity(itemId: string, recording: string) {
  await databaseClient.insert(schema.musicBrainzLocalIdentity).values({
    id: `identity-${itemId}`,
    runId: 'id-pass-run',
    itemKind: 'track',
    mediaItemId: itemId,
    exportName: 'id-pass-export',
    basis: 'id',
    matchMethod: 'isrc',
    entityType: 'recording',
    entityMbid: recording,
    service: 'musicbrainz',
    kind: 'recording',
    value: recording,
    sourceType: 'recording',
    sourceMbid: recording,
    ended: false,
  })
}

async function seedLibrary() {
  await addTrack(tracks.contradicted, isrcs.lantern)
  await addTrack(tracks.consistent, isrcs.tinRoof)
  await addTrack(tracks.noIds)
  await addTrack(tracks.moved, isrcs.wireBridge)
  await addTrack(tracks.holder)
  await addIdentity(tracks.holder, ids.recording.wireBridge)
  await addTrack(tracks.conflicting)
  await addIdentity(tracks.conflicting, ids.recording.lantern)
  await databaseClient.insert(schema.artist).values([
    {
      id: artists.contradicted,
      name: 'Coral Vane',
      catalogProvider: 'spotify',
      catalogExternalId: spotifyArtists.coral,
    },
    {
      id: artists.consistent,
      name: 'Pell Arbor',
      catalogProvider: 'spotify',
      catalogExternalId: spotifyArtists.pell,
    },
  ])
}

/** Writes the series and members with a normal run of the pass. */
async function applySeriesPass(runId: string) {
  const session = await openMusicBrainzSeriesPassSession(local.url)
  try {
    const plan = await planMusicBrainzSeriesPassWindow(
      databaseClient,
      session,
      {
        runId,
        after: null,
        limit: 5000,
      },
    )
    await databaseClient.transaction((tx) =>
      persistMusicBrainzSeriesPassPlan(tx, plan, {
        runId,
        jobId: null,
        exportName: plan.exportName,
      }),
    )
  } finally {
    await session.end()
  }
}

/** Sets a link as the retired importer did: no basis, no run. */
async function importerLink(
  seriesId: string,
  relationId: number,
  column: 'local_track_id' | 'local_artist_id',
  itemId: string | null,
) {
  await pool.query(
    `update typed_series_member set ${column} = $1, link_basis = null, link_run_id = null
    where series_id = $2 and relation_id = $3`,
    [itemId, seriesId, relationId],
  )
}

async function withLocal<T>(
  work: (session: pg.Client) => Promise<T>,
): Promise<T> {
  const session = await openMusicBrainzSeriesPassSession(local.url)
  try {
    return await work(session)
  } finally {
    await session.end()
  }
}

const MemberSchema = z.object({
  seriesId: z.string(),
  relationId: z.number(),
  localTrackId: z.string().nullable(),
  localArtistId: z.string().nullable(),
  linkBasis: z.string().nullable(),
  runId: z.string().nullable(),
  linkRunId: z.string().nullable(),
})

async function member(seriesId: string, relationId: number) {
  return MemberSchema.parse(
    (
      await pool.query(
        `select series_id as "seriesId", relation_id as "relationId",
          local_track_id as "localTrackId", local_artist_id as "localArtistId",
          link_basis as "linkBasis", run_id as "runId", link_run_id as "linkRunId"
        from typed_series_member where series_id = $1 and relation_id = $2`,
        [seriesId, relationId],
      )
    ).rows[0],
  )
}

/** Every member row and history row, to compare before and after. */
async function dump() {
  return {
    members: (
      await pool.query(
        `select to_jsonb(m) - 'updated_at' - 'created_at' as row
        from typed_series_member m order by series_id, relation_id`,
      )
    ).rows,
    history: (
      await pool.query(
        `select to_jsonb(h) - 'created_at' as row
        from typed_series_member_history h order by changed_run_id, series_id, relation_id`,
      )
    ).rows,
  }
}

async function verify() {
  return withLocal((session) =>
    verifyMusicBrainzSeriesPass(databaseClient, session),
  )
}

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(databaseClient, { migrationsFolder: './drizzle' })
  fixture = await createMusicBrainzLocalFixture(
    { ...connection, database: env.DATABASE_NAME },
    { extraSql },
  )
  local.url = fixture.connectionString
  await seedLibrary()
  await applySeriesPass('run-1')
  const recordings = ids.series.recording
  await importerLink(
    recordings,
    relation.signal,
    'local_track_id',
    tracks.contradicted,
  )
  await importerLink(
    recordings,
    relation.tinRoof,
    'local_track_id',
    tracks.consistent,
  )
  await importerLink(
    recordings,
    relation.paperMoon,
    'local_track_id',
    tracks.noIds,
  )
  await importerLink(
    recordings,
    relation.wireBridge,
    'local_track_id',
    tracks.moved,
  )
  await importerLink(
    recordings,
    relation.glassBell,
    'local_track_id',
    tracks.conflicting,
  )
  await importerLink(
    ids.series.artist,
    relation.coral,
    'local_artist_id',
    artists.contradicted,
  )
  await importerLink(
    ids.series.artist,
    relation.pell,
    'local_artist_id',
    artists.consistent,
  )
}, 60000)

afterAll(async () => {
  await fixture?.end()
  await pool.end()
  if (created) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

const key = (seriesId: string, relationId: number) =>
  `${seriesId}/${String(relationId)}`

describe('MusicBrainz series relink', () => {
  it('classifies links set before the pass and writes nothing in the dry run', async () => {
    const before = await dump()
    const summary = await withLocal(async (session) =>
      summarizeMusicBrainzSeriesRelink(
        await databaseClient.transaction(async (tx) => {
          await tx.execute(
            sql`set transaction isolation level repeatable read, read only`,
          )
          return planMusicBrainzSeriesRelink(tx, session)
        }),
      ),
    )
    expect(summary.links).toEqual({
      track: { cleared: 1, moved: 1, consistent: 1, 'no-ids': 2 },
      artist: { cleared: 1, moved: 0, consistent: 1, 'no-ids': 0 },
    })
    expect(summary.historyRows).toBe(3)
    const recordings = ids.series.recording
    expect(summary.examples).toEqual({
      cleared: [
        `${key(recordings, relation.signal)} → ${tracks.contradicted}`,
        `${key(ids.series.artist, relation.coral)} → ${artists.contradicted}`,
      ].sort(),
      moved: [
        `${key(recordings, relation.wireBridge)} → ${tracks.moved} → ${tracks.holder}`,
      ],
      consistent: [
        `${key(recordings, relation.tinRoof)} → ${tracks.consistent}`,
        `${key(ids.series.artist, relation.pell)} → ${artists.consistent}`,
      ].sort(),
      'no-ids': [
        `${key(recordings, relation.paperMoon)} → ${tracks.noIds}`,
        `${key(recordings, relation.glassBell)} → ${tracks.conflicting}`,
      ].sort(),
    })
    expect(await dump()).toEqual(before)
  })

  it('splits links that disagree with identity in verify', async () => {
    const result = await verify()
    expect(result.links.conflicting).toMatchObject({
      count: 1,
      groups: { track: 1 },
      examples: [key(ids.series.recording, relation.glassBell)],
    })
    expect(result.links.unverifiable.count).toBe(0)
    expect(result.links.unverifiablePrePass).toMatchObject({
      count: 6,
      groups: { track: 4, artist: 2 },
    })
    expect(result.links.disagreeWithIdentity.count).toBe(7)
    expect(result.ok).toBe(false)

    // Only links verify cannot check, all set before the pass: not a failure.
    await importerLink(
      ids.series.recording,
      relation.glassBell,
      'local_track_id',
      null,
    )
    const prePassOnly = await verify()
    expect(prePassOnly.links.conflicting.count).toBe(0)
    expect(prePassOnly.links.unverifiablePrePass.count).toBe(6)
    expect(prePassOnly.ok).toBe(true)

    // A link a run set whose item has lost its identity is a failure.
    await pool.query(
      `update typed_series_member set link_run_id = 'run-1'
      where series_id = $1 and relation_id = $2`,
      [ids.series.recording, relation.paperMoon],
    )
    const passSet = await verify()
    expect(passSet.links.unverifiable).toMatchObject({
      count: 1,
      groups: { track: 1 },
      examples: [key(ids.series.recording, relation.paperMoon)],
    })
    expect(passSet.links.unverifiablePrePass.count).toBe(5)
    expect(passSet.ok).toBe(false)

    await importerLink(
      ids.series.recording,
      relation.paperMoon,
      'local_track_id',
      tracks.noIds,
    )
    await importerLink(
      ids.series.recording,
      relation.glassBell,
      'local_track_id',
      tracks.conflicting,
    )
  })

  it('clears and moves contradicted links under a run, and revert restores them exactly', async () => {
    const before = await dump()
    const applied = await withLocal((session) =>
      databaseClient.transaction((tx) =>
        applyMusicBrainzSeriesRelink(tx, session, 'relink-1'),
      ),
    )
    expect(applied.written).toEqual({ cleared: 2, moved: 1, historyRows: 3 })
    expect(await member(ids.series.recording, relation.signal)).toMatchObject({
      localTrackId: null,
      linkBasis: null,
      runId: 'run-1',
      linkRunId: null,
    })
    expect(await member(ids.series.artist, relation.coral)).toMatchObject({
      localArtistId: null,
      linkBasis: null,
      runId: 'run-1',
      linkRunId: null,
    })
    expect(
      await member(ids.series.recording, relation.wireBridge),
    ).toMatchObject({
      localTrackId: tracks.holder,
      linkBasis: 'recording',
      linkRunId: 'relink-1',
    })
    const left: [number, string][] = [
      [relation.tinRoof, tracks.consistent],
      [relation.paperMoon, tracks.noIds],
    ]
    for (const [relationId, linked] of left)
      expect(await member(ids.series.recording, relationId)).toMatchObject({
        localTrackId: linked,
        linkRunId: null,
      })

    // Nothing is left to change, and a used run ID is refused.
    const again = await withLocal((session) =>
      databaseClient.transaction((tx) =>
        applyMusicBrainzSeriesRelink(tx, session, 'relink-2'),
      ),
    )
    expect(again.written).toEqual({ cleared: 0, moved: 0, historyRows: 0 })
    await expect(
      withLocal((session) =>
        databaseClient.transaction((tx) =>
          applyMusicBrainzSeriesRelink(tx, session, 'run-1'),
        ),
      ),
    ).rejects.toThrow('relink needs a new run ID')

    await databaseClient.transaction((tx) =>
      revertMusicBrainzSeriesPassRun(tx, 'relink-1'),
    )
    expect(await dump()).toEqual(before)
  })

  it('clears one member link only while it still names the item', async () => {
    const before = await dump()
    const recordings = ids.series.recording
    const stale = await databaseClient.transaction((tx) =>
      clearMusicBrainzSeriesMemberLink(tx, 'undo-1', {
        seriesId: recordings,
        relationId: relation.tinRoof,
        itemId: tracks.contradicted,
      }),
    )
    expect(stale).toEqual({ cleared: 0, historyRows: 0 })
    const cleared = await databaseClient.transaction((tx) =>
      clearMusicBrainzSeriesMemberLink(tx, 'undo-1', {
        seriesId: recordings,
        relationId: relation.tinRoof,
        itemId: tracks.consistent,
      }),
    )
    expect(cleared).toEqual({ cleared: 1, historyRows: 1 })
    expect(await member(recordings, relation.tinRoof)).toMatchObject({
      localTrackId: null,
      linkBasis: null,
    })
    await databaseClient.transaction((tx) =>
      revertMusicBrainzSeriesPassRun(tx, 'undo-1'),
    )
    expect(await dump()).toEqual(before)
  })
})
