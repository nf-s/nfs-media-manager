import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_SERIES_PASS_TASK,
  MusicBrainzSeriesPassWritesSchema,
} from '@repo/schemas/musicbrainz-series-pass'
import { env } from '@/env'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  fixtureMbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_series_pass_${randomUUID().replaceAll('-', '')}`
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
vi.mock('@/env', async (importOriginal) => {
  const { env: actual } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual,
      RUNTIME_KIND: 'node',
      get MUSICBRAINZ_LOCAL_DATABASE_URL() {
        return local.url
      },
    },
  }
})
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'musicbrainz' ? musicbrainzPlugin : null,
  listLoadedScrapePlugins: async () => [musicbrainzPlugin],
}))

import { nativeCollectionId } from '@/lib/media-utils'
import { createTaskJob } from '@/services/jobs'
import {
  buildDerivedTables,
  seriesMembershipLinkTypes,
} from '@/services/musicbrainz-local/derived-tables'
import {
  addMusicBrainzSeriesPassWrites,
  emptyMusicBrainzSeriesPassWrites,
  revertMusicBrainzSeriesPassRun,
} from '@/services/musicbrainz-series-pass/persist'
import {
  eachMusicBrainzSeriesPassWindow,
  planMusicBrainzSeriesPassWindow,
} from '@/services/musicbrainz-series-pass/plan'
import { createMusicBrainzSeriesPassReport } from '@/services/musicbrainz-series-pass/report'
import { refreshSeriesLinks } from '@/services/musicbrainz-series-pass/refresh'
import { SeriesMemberListQuerySchema } from '@repo/schemas/musicbrainz-series-directory'
import {
  readSeriesMembers,
  undoSeriesMemberMatch,
} from '@/services/musicbrainz-series-members'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import { verifyMusicBrainzSeriesPass } from '@/services/musicbrainz-series-pass/verify'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 100 and up). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`

const g = fixtureMbids
const ids = {
  // Before the fixture's own series in MBID order; the gone series sorts last.
  series: {
    release: mb('9a', 1),
    recording: mb('9a', 2),
    artist: mb('9a', 3),
    group: mb('9a', 4),
    gone: mb('ff', 1),
  },
  group: {
    amber: mb('9c', 1),
    bright: mb('9c', 2),
    cold: mb('9c', 3),
    distant: mb('9c', 4),
    reelOne: mb('9c', 5),
    reelTwo: mb('9c', 6),
    reelThree: mb('9c', 7),
  },
  release: {
    reelOne: mb('9d', 1),
    reelTwo: mb('9d', 2),
    reelThree: mb('9d', 3),
  },
  recording: { unheld: mb('9e', 1) },
}

const extraSql = `
  insert into musicbrainz.series_type (id, name, entity_type, gid) values
    (100, 'Release series', 'release', '${mb('9b', 1)}'),
    (101, 'Recording series', 'recording', '${mb('9b', 2)}'),
    (102, 'Artist series', 'artist', '${mb('9b', 3)}');
  insert into musicbrainz.series (id, gid, name, type, ordering_type) values
    (100, '${ids.series.release}', 'Reel Editions', 100, 2),
    (101, '${ids.series.recording}', 'Harbour Takes', 101, 2),
    (102, '${ids.series.artist}', 'Harbour Players', 102, 2),
    (103, '${ids.series.group}', 'Amber Shelf', 1, 2);
  insert into musicbrainz.series_alias (id, series, name) values
    (100, 103, 'Shelf B'), (101, 103, 'Shelf A'),
    (102, 4, 'Songbook Two'), (103, 4, 'Songbook One');
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (100, '${ids.group.amber}', 'Amber Rooms', 1, 1),
    (101, '${ids.group.bright}', 'Bright Water', 1, 1),
    (102, '${ids.group.cold}', 'Cold Signal', 1, 1),
    (103, '${ids.group.distant}', 'Distant Pier', 1, 1),
    (104, '${ids.group.reelOne}', 'Reel One', 1, 1),
    (105, '${ids.group.reelTwo}', 'Reel Two', 1, 1),
    (106, '${ids.group.reelThree}', 'Reel Three', 1, 1);
  insert into musicbrainz.release (id, gid, name, artist_credit, release_group, status) values
    (100, '${ids.release.reelOne}', 'Reel One', 1, 104, 1),
    (101, '${ids.release.reelTwo}', 'Reel Two', 1, 105, 1),
    (102, '${ids.release.reelThree}', 'Reel Three', 1, 106, 1);
  insert into musicbrainz.recording (id, gid, name, artist_credit) values
    (100, '${ids.recording.unheld}', 'Unheld Take', 1);
  insert into musicbrainz.link_type (id, gid, entity_type0, entity_type1, name) values
    (100, '${seriesMembershipLinkTypes.release}', 'release', 'series', 'part of'),
    (101, '${seriesMembershipLinkTypes.recording}', 'recording', 'series', 'part of'),
    (102, '${seriesMembershipLinkTypes.artist}', 'artist', 'series', 'part of');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (100, 100, 1, false), (101, 100, 1, false), (102, 100, 0, false),
    (103, 101, 0, false), (104, 101, 0, false), (115, 101, 0, false),
    (105, 102, 0, false), (106, 102, 0, true), (107, 102, 0, false),
    (108, 6, 1, false), (109, 6, 1, false), (110, 6, 1, false),
    (111, 6, 0, false), (112, 6, 0, false), (113, 6, 1, false),
    (114, 11, 0, false);
  insert into musicbrainz.link_attribute (link, attribute_type) values
    (100, 1), (101, 1), (108, 1), (109, 1), (110, 1), (113, 1);
  insert into musicbrainz.link_attribute_text_value (link, attribute_type, text_value) values
    (100, 1, '1'), (101, 1, '2'), (108, 1, '1'), (109, 1, '2'), (110, 1, '3'),
    (113, 1, '9999999999');
  insert into musicbrainz.l_release_series (id, link, entity0, entity1, link_order) values
    (100, 100, 100, 100, 1), (101, 101, 101, 100, 2), (102, 102, 102, 100, 3);
  insert into musicbrainz.l_recording_series (id, link, entity0, entity1, link_order) values
    (103, 103, 1, 101, 1), (104, 104, 100, 101, 2);
  insert into musicbrainz.l_artist_series (id, link, entity0, entity1, link_order) values
    (105, 105, 1, 102, 1), (106, 106, 4, 102, 2), (107, 107, 5, 102, 3);
  insert into musicbrainz.l_release_group_series (id, link, entity0, entity1, link_order) values
    (108, 108, 100, 103, 1), (109, 109, 101, 103, 2), (110, 110, 100, 103, 3),
    (111, 111, 102, 103, 4), (112, 112, 103, 103, 5), (113, 113, 1, 103, 6);
  insert into musicbrainz.l_series_series (id, link, entity0, entity1, link_order) values
    (100, 114, 103, 100, 0);
`

const albums = {
  amberOwned: 'album-amber-owned',
  amberShadow: 'album-amber-shadow',
  brightVetoed: 'album-bright-vetoed',
  brightShadow: 'album-bright-shadow',
  reelOneRelease: 'album-reel-one-release',
  reelOneGroup: 'album-reel-one-group',
  reelTwo: 'album-reel-two',
  glass: 'album-glass',
  outside: 'album-outside',
  distant: 'album-distant',
}
const tracks = { owned: 'track-harbour-owned', shadow: 'track-harbour-shadow' }
const artists = {
  fjord: 'artist-fjord',
  marla: 'artist-marla',
  tessaly: 'artist-tessaly',
  tessalyOld: 'artist-tessaly-old',
}
const revision = '0123456789abcdef0123456789abcdef01234567'
const harbourCollection = nativeCollectionId(
  'musicbrainz',
  g.series.harbourCycle,
)
const groupCollection = nativeCollectionId('musicbrainz', ids.series.group)

let fixture: MusicBrainzLocalFixture | undefined
let created = false

function localPool() {
  if (!fixture) throw new Error('The local fixture was not created')
  return fixture.pool
}

async function addAlbum(id: string, inLibrary = true) {
  await databaseClient.insert(schema.mediaItem).values({
    id,
    mediaType: 'album',
    slug: id,
    title: id,
    inLibrary,
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: id })
}

async function addTrack(id: string, inLibrary = true) {
  await databaseClient.insert(schema.mediaItem).values({
    id,
    mediaType: 'track',
    slug: id,
    title: id,
    inLibrary,
  })
  await databaseClient.insert(schema.libraryTrack).values({ mediaItemId: id })
}

async function addReference(
  mediaItemId: string,
  referenceType: string,
  externalId: string,
) {
  await databaseClient.insert(schema.providerReference).values({
    id: `${mediaItemId}-${referenceType}`,
    mediaItemId,
    provider: 'musicbrainz',
    referenceType,
    externalId,
    metadata: {},
  })
}

async function addIdentity(input: {
  itemKind: 'album' | 'track' | 'artist'
  itemId: string
  kind: string
  value: string
}) {
  await databaseClient.insert(schema.musicBrainzLocalIdentity).values({
    id: `identity-${input.itemId}`,
    runId: 'id-pass-run',
    itemKind: input.itemKind,
    mediaItemId: input.itemKind === 'artist' ? null : input.itemId,
    artistId: input.itemKind === 'artist' ? input.itemId : null,
    exportName: 'id-pass-export',
    basis: 'id',
    matchMethod: 'id',
    entityType: input.kind,
    entityMbid: input.value,
    service: 'musicbrainz',
    kind: input.kind,
    value: input.value,
    sourceType: input.kind,
    sourceMbid: input.value,
    ended: false,
  })
}

const FixtureSeriesSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    typeId: z.string(),
    entityType: z.string(),
    ordering: z.string(),
    disambiguation: z.string(),
    aliases: z.array(z.string()),
  }),
)

const FixtureMembersSchema = z.array(
  z.object({
    relationId: z.number(),
    ordinal: z.number(),
    entityId: z.string(),
    title: z.string(),
    linkOrder: z.number(),
    number: z.string().nullable(),
    ended: z.boolean(),
  }),
)

/** Series as the fixture holds them, aliases in reverse order. */
async function fixtureSeries(seriesIds: string[]) {
  return FixtureSeriesSchema.parse(
    (
      await localPool().query(
        `select s.gid::text as id, s.name::text as name, t.name::text as type,
          t.gid::text as "typeId", t.entity_type::text as "entityType",
          o.name::text as ordering, s.comment::text as disambiguation,
          array(select a.name::text from musicbrainz.series_alias a
            where a.series = s.id order by a.name desc) as aliases
        from musicbrainz.series s
        join musicbrainz.series_type t on t.id = s.type
        join musicbrainz.series_ordering_type o on o.id = s.ordering_type
        where s.gid = any($1::uuid[]) order by s.gid`,
        [seriesIds],
      )
    ).rows,
  )
}

/** The library and what the earlier importer left: stored series, typed members, a collection. */
async function seedLibrary() {
  await addAlbum(albums.amberOwned)
  await addIdentity({
    itemKind: 'album',
    itemId: albums.amberOwned,
    kind: 'release-group',
    value: ids.group.amber,
  })
  await addAlbum(albums.amberShadow, false)
  await addReference(albums.amberShadow, 'release-group', ids.group.amber)
  await addAlbum(albums.brightVetoed)
  await addReference(albums.brightVetoed, 'release-group', ids.group.bright)
  await addAlbum(albums.brightShadow, false)
  await addIdentity({
    itemKind: 'album',
    itemId: albums.brightShadow,
    kind: 'release-group',
    value: ids.group.bright,
  })
  await addAlbum(albums.reelOneRelease, false)
  await addReference(albums.reelOneRelease, 'release', ids.release.reelOne)
  await addAlbum(albums.reelOneGroup)
  await addReference(albums.reelOneGroup, 'release-group', ids.group.reelOne)
  await addAlbum(albums.reelTwo)
  await addIdentity({
    itemKind: 'album',
    itemId: albums.reelTwo,
    kind: 'release-group',
    value: ids.group.reelTwo,
  })
  await addAlbum(albums.glass)
  await addReference(albums.glass, 'release-group', g.releaseGroup.glassHarbour)
  await addAlbum(albums.outside)

  await addTrack(tracks.owned)
  await addReference(tracks.owned, 'recording', g.recording.harbourLights)
  await addTrack(tracks.shadow, false)
  await addIdentity({
    itemKind: 'track',
    itemId: tracks.shadow,
    kind: 'recording',
    value: g.recording.harbourLights,
  })

  await databaseClient.insert(schema.artist).values([
    {
      id: artists.fjord,
      name: 'Fjord Player',
      catalogProvider: 'musicbrainz',
      catalogExternalId: g.artist.fjord,
    },
    { id: artists.marla, name: 'Marla Player' },
    { id: artists.tessaly, name: 'Tessaly Player' },
  ])
  await databaseClient.insert(schema.artist).values({
    id: artists.tessalyOld,
    name: 'Tessaly Old Name',
    catalogProvider: 'musicbrainz',
    catalogExternalId: g.artist.tessaly,
    mergedIntoId: artists.tessaly,
  })
  await addIdentity({
    itemKind: 'artist',
    itemId: artists.marla,
    kind: 'artist',
    value: g.artist.marla,
  })

  const stored = await fixtureSeries([g.series.harbourCycle, g.series.songbook])
  await databaseClient.insert(schema.musicBrainzSeries).values([
    // An earlier name: the pass updates it. Aliases in another order: no change.
    ...stored.map((row) => ({
      ...row,
      name: row.id === g.series.harbourCycle ? `${row.name} (2019)` : row.name,
      revision,
      snapshotDate: '2019-06-01',
    })),
    {
      id: ids.series.gone,
      name: 'Retired Songs',
      type: 'Work series',
      typeId: mb('9b', 9),
      entityType: 'work',
      ordering: 'Manual',
      disambiguation: '',
      aliases: [],
      revision,
      snapshotDate: '2019-06-01',
    },
  ])
  const partOf = {
    type: 'part of',
    typeId: seriesMembershipLinkTypes.series,
    forward: 'part of',
    reverse: 'has parts',
    ended: false,
    linkOrder: 0,
    number: null,
  }
  await databaseClient.insert(schema.musicBrainzSeriesRelationship).values([
    { id: 900, source: ids.series.gone, target: g.series.songbook, ...partOf },
    {
      id: 901,
      source: g.series.harbourCycle,
      target: g.series.songbook,
      ...partOf,
    },
  ])
  await databaseClient.insert(schema.seriesCollectionScope).values(
    [
      { seriesId: g.series.songbook, entityType: 'work' },
      { seriesId: g.series.harbourCycle, entityType: 'release_group' },
    ].map((row) => ({
      ...row,
      eligible: true,
      reason: 'Published series',
      mirrorCommit: revision,
      sourceCount: 3,
      importedRevision: revision,
    })),
  )
  const songbook = FixtureMembersSchema.parse(
    (
      await localPool().query(
        `select m.relationship_id as "relationId", m.position as ordinal,
          m.member_gid::text as "entityId", w.name::text as title,
          m.link_order as "linkOrder", m.number, m.ended
        from media_manager.series_member m join musicbrainz.work w on w.id = m.member_id
        where m.series_gid = $1 order by m.position`,
        [g.series.songbook],
      )
    ).rows,
  )
  expect(songbook.length).toBeGreaterThan(1)
  await databaseClient.insert(schema.typedSeriesMember).values([
    ...songbook.map((row, index) => ({
      seriesId: g.series.songbook,
      entityType: 'work',
      artistCredit: null,
      ...row,
      title: index === 0 ? `${row.title} (old title)` : row.title,
    })),
    ...[1, 2].map((n) => ({
      seriesId: ids.series.gone,
      relationId: 949 + n,
      ordinal: n,
      entityType: 'work',
      entityId: mb('9f', n),
      title: `Retired song ${n}`,
      linkOrder: 0,
      ended: false,
    })),
  ])
  await databaseClient.insert(schema.playlist).values({
    id: harbourCollection,
    name: 'Harbour Cycle',
    kind: 'collection',
    catalogProvider: 'musicbrainz',
    catalogExternalId: g.series.harbourCycle,
  })
  await databaseClient.insert(schema.playlistItem).values([
    { playlistId: harbourCollection, mediaItemId: albums.glass, position: 2 },
    { playlistId: harbourCollection, mediaItemId: albums.outside, position: 0 },
  ])
  await databaseClient.insert(schema.musicBrainzSeriesMatchVeto).values({
    seriesId: ids.series.group,
    relationId: 109,
    groupId: ids.group.bright,
    albumId: albums.brightVetoed,
  })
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
}, 60000)

afterAll(async () => {
  await fixture?.end()
  await pool.end()
  if (created) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

const passTables = [
  'musicbrainz_series',
  'musicbrainz_series_relationship',
  'typed_series_member',
  'typed_series_member_history',
  'musicbrainz_series_pass_change',
  'playlist',
  'playlist_item',
  'series_collection_scope',
  'musicbrainz_series_match_veto',
]

const RowsSchema = z.array(z.object({ row: z.string() }))

/** Every row of every table the pass reads or writes. */
async function dump() {
  const tables: Record<string, string[]> = {}
  for (const table of passTables)
    tables[table] = RowsSchema.parse(
      (
        await pool.query(
          `select to_jsonb(t)::text as row from ${table} t order by 1`,
        )
      ).rows,
    ).map((row) => row.row)
  return tables
}

const CountSchema = z.array(z.object({ count: z.coerce.number() }))

async function countOf(query: string, values: unknown[] = []) {
  return CountSchema.parse((await pool.query(query, values)).rows)[0]?.count
}

async function localCount(query: string) {
  return CountSchema.parse((await localPool().query(query)).rows)[0]?.count
}

/** The dry run as the command runs it: every window in one read-only transaction. */
async function planAll(window: number, limit?: number) {
  const session = await openMusicBrainzSeriesPassSession(local.url)
  const report = createMusicBrainzSeriesPassReport()
  try {
    await databaseClient.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      await eachMusicBrainzSeriesPassWindow({ window, limit }, async (step) => {
        const planned = await planMusicBrainzSeriesPassWindow(tx, session, step)
        report.add(planned)
        return { series: planned.windowIds.length, next: planned.next }
      })
    })
  } finally {
    await session.end()
  }
  return report.result(0)
}

const JobOptionsSchema = z.object({
  next: z.string().nullable(),
  counts: z.object({ series: z.number() }),
  written: MusicBrainzSeriesPassWritesSchema,
})

/** The apply as the command runs it: one job per window. */
async function applyAll(runId: string, window: number, limit?: number) {
  let written = emptyMusicBrainzSeriesPassWrites()
  let jobs = 0
  let series = 0
  await eachMusicBrainzSeriesPassWindow(
    { window, limit },
    async ({ after, limit: size }) => {
      const job = await createTaskJob(MUSICBRAINZ_SERIES_PASS_TASK, null, {
        taskOptions: { runId, after, limit: size, batchId: runId },
      })
      if (job.status !== 'succeeded')
        throw new Error(`Job ended ${job.status}: ${job.errorMessage ?? ''}`)
      expect(job.provider).toBe('musicbrainz')
      const options = JobOptionsSchema.parse(job.options)
      written = addMusicBrainzSeriesPassWrites(written, options.written)
      jobs += 1
      series += options.counts.series
      return { series: options.counts.series, next: options.next }
    },
  )
  return { written, jobs, series }
}

async function revert(runId: string) {
  return databaseClient.transaction((tx) =>
    revertMusicBrainzSeriesPassRun(tx, runId),
  )
}

/** The revert without `--confirm`: run in a savepoint and rolled back. */
async function previewRevert(runId: string) {
  const preview = new Error('preview')
  let counts: Awaited<ReturnType<typeof revert>> | undefined
  await databaseClient.transaction(async (tx) => {
    try {
      await tx.transaction(async (savepoint) => {
        counts = await revertMusicBrainzSeriesPassRun(savepoint, runId)
        throw preview
      })
    } catch (error) {
      if (error !== preview) throw error
    }
  })
  return counts
}

async function verify() {
  const session = await openMusicBrainzSeriesPassSession(local.url)
  try {
    return await verifyMusicBrainzSeriesPass(databaseClient, session)
  } finally {
    await session.end()
  }
}

const MemberRowsSchema = z.array(
  z.object({
    relationId: z.number(),
    ordinal: z.number(),
    title: z.string(),
    number: z.string().nullable(),
    albumId: z.string().nullable(),
    localTrackId: z.string().nullable(),
    localArtistId: z.string().nullable(),
    memberSeriesId: z.string().nullable(),
    linkBasis: z.string().nullable(),
    runId: z.string().nullable(),
    linkRunId: z.string().nullable(),
  }),
)

async function members(seriesId: string) {
  return MemberRowsSchema.parse(
    (
      await pool.query(
        `select relation_id as "relationId", ordinal, title, number, album_id as "albumId",
          local_track_id as "localTrackId", local_artist_id as "localArtistId",
          member_series_id as "memberSeriesId", link_basis as "linkBasis",
          run_id as "runId", link_run_id as "linkRunId"
        from typed_series_member where series_id = $1 order by relation_id`,
        [seriesId],
      )
    ).rows,
  )
}

async function member(seriesId: string, relationId: number) {
  const found = (await members(seriesId)).find(
    (row) => row.relationId === relationId,
  )
  if (!found) throw new Error(`No member ${seriesId}/${relationId}`)
  return found
}

const ItemRowsSchema = z.array(
  z.object({
    mediaItemId: z.string(),
    position: z.number(),
    admitsToLibrary: z.boolean(),
    runId: z.string().nullable(),
  }),
)

async function collectionItems(playlistId: string) {
  return ItemRowsSchema.parse(
    (
      await pool.query(
        `select media_item_id as "mediaItemId", position, admits_to_library as "admitsToLibrary",
          musicbrainz_series_run_id as "runId"
        from playlist_item where playlist_id = $1 order by media_item_id`,
        [playlistId],
      )
    ).rows,
  )
}

const linkTargetOf: Record<string, string> = {
  release: 'album',
  release_group: 'album',
  recording: 'track',
  artist: 'artist',
  series: 'series',
}

const LinkCountsSchema = z.array(
  z.object({
    entityType: z.string(),
    basis: z.string(),
    count: z.coerce.number(),
  }),
)

/** Links a run set, keyed like `writes.links`. */
async function runLinks(runId: string) {
  const rows = LinkCountsSchema.parse(
    (
      await pool.query(
        `select entity_type as "entityType", link_basis as basis, count(*) as count
        from typed_series_member where link_run_id = $1 group by 1, 2`,
        [runId],
      )
    ).rows,
  )
  const links: Record<string, number> = {}
  for (const row of rows) {
    const key = `${linkTargetOf[row.entityType] ?? row.entityType}/${row.basis}`
    links[key] = (links[key] ?? 0) + row.count
  }
  return links
}

const changeCount = (runId: string, kind: string, change: string) =>
  countOf(
    `select count(*) from musicbrainz_series_pass_change
    where run_id = $1 and kind = $2 and change = $3`,
    [runId, kind, change],
  )

const IdRowsSchema = z.array(z.object({ id: z.string() }))

async function localSeriesIds() {
  return IdRowsSchema.parse(
    (
      await localPool().query(
        'select gid::text as id from musicbrainz.series order by gid',
      )
    ).rows,
  ).map((row) => row.id)
}

describe('MusicBrainz series pass', () => {
  let initial: Awaited<ReturnType<typeof dump>> | undefined
  let planned: Awaited<ReturnType<typeof planAll>> | undefined
  const initialDump = () => {
    if (!initial) throw new Error('No initial dump')
    return initial
  }

  it('plans without writing, also before migration 0100', async () => {
    initial = await dump()
    const jobs = await countOf('select count(*) from scrape_job')
    planned = await planAll(2)
    expect(planned.windows).toBeGreaterThan(1)
    expect(planned.writes.seriesInserted).toBeGreaterThan(0)
    expect(planned.writes.membersInserted).toBeGreaterThan(0)
    expect(planned.collectionItemsWithoutMember).toBe(1)
    expect(await dump()).toEqual(initial)
    expect(await countOf('select count(*) from scrape_job')).toBe(jobs)

    const rollback = new Error('Rolled back')
    await expect(
      databaseClient.transaction(async (tx) => {
        await tx.execute(sql`
          alter table typed_series_member drop column album_id, drop column member_series_id,
            drop column link_basis, drop column export_name, drop column run_id,
            drop column link_run_id;
          alter table playlist drop column musicbrainz_series_run_id;
          alter table playlist_item drop column musicbrainz_series_run_id;
          alter table musicbrainz_series drop column export_name`)
        const session = await openMusicBrainzSeriesPassSession(local.url)
        try {
          const old = await planMusicBrainzSeriesPassWindow(tx, session, {
            after: null,
            limit: 100,
          })
          expect(old.members.insert.length).toBeGreaterThan(0)
        } finally {
          await session.end()
        }
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(await dump()).toEqual(initial)
  })

  it('applies in several windows exactly what the plan predicted', async () => {
    const applied = await applyAll('run-1', 2)
    expect(applied.jobs).toBeGreaterThan(1)
    expect(applied.written).toEqual(planned?.writes)
    const { written } = applied

    // The app now holds every series, relationship and member of the source.
    const storedSeries = IdRowsSchema.parse(
      (await pool.query('select id from musicbrainz_series order by id')).rows,
    ).map((row) => row.id)
    expect(storedSeries).toEqual(await localSeriesIds())
    expect(await countOf('select count(*) from typed_series_member')).toBe(
      await localCount('select count(*) from media_manager.series_member'),
    )
    expect(
      await countOf('select count(*) from musicbrainz_series_relationship'),
    ).toBe(await localCount('select count(*) from musicbrainz.l_series_series'))

    // Row counts agree with the counts the jobs stored.
    expect(
      await countOf(
        "select count(*) from typed_series_member where run_id = 'run-1'",
      ),
    ).toBe(written.membersInserted + written.membersUpdated)
    expect(
      await countOf(
        "select count(*) from typed_series_member_history where changed_run_id = 'run-1'",
      ),
    ).toBe(written.historyRows)
    expect(await changeCount('run-1', 'series', 'inserted')).toBe(
      written.seriesInserted,
    )
    expect(await changeCount('run-1', 'series', 'updated')).toBe(
      written.seriesUpdated,
    )
    expect(await changeCount('run-1', 'series', 'deleted')).toBe(
      written.seriesRemoved,
    )
    expect(await changeCount('run-1', 'relationship', 'inserted')).toBe(
      written.relationshipsInserted,
    )
    expect(await changeCount('run-1', 'relationship', 'deleted')).toBe(
      written.relationshipsRemoved,
    )
    expect(await runLinks('run-1')).toEqual(written.links)
    expect(
      await countOf(
        "select count(*) from playlist where musicbrainz_series_run_id = 'run-1'",
      ),
    ).toBe(written.collectionsCreated)
    expect(
      await countOf(
        "select count(*) from playlist_item where musicbrainz_series_run_id = 'run-1'",
      ),
    ).toBe(written.collectionItemsAdded)
    expect(written).toMatchObject({
      seriesUpdated: 1,
      seriesRemoved: 1,
      relationshipsRemoved: 2,
      membersUpdated: 1,
      membersRemoved: 2,
      historyRows: 3,
    })

    // The earlier importer's stale row is current, and the gone series has gone.
    const songbook = await members(g.series.songbook)
    expect(songbook.filter((row) => row.runId === 'run-1')).toHaveLength(1)
    expect(songbook.every((row) => !row.title.includes('old title'))).toBe(true)
    expect(await members(ids.series.gone)).toEqual([])
    const [harbour] = z
      .array(
        z.object({
          name: z.string(),
          revision: z.string(),
          exportName: z.string().nullable(),
        }),
      )
      .parse(
        (
          await pool.query(
            'select name, revision, export_name as "exportName" from musicbrainz_series where id = $1',
            [g.series.harbourCycle],
          )
        ).rows,
      )
    expect(harbour).toEqual({
      name: 'Harbour Cycle',
      revision,
      exportName: fixtureExport.exportName,
    })
  })

  it('writes nothing on a second apply, with the same or a new run ID', async () => {
    const before = await dump()
    const empty = emptyMusicBrainzSeriesPassWrites()
    expect((await applyAll('run-1', 2)).written).toEqual(empty)
    expect((await applyAll('run-2', 3)).written).toEqual(empty)
    expect(await dump()).toEqual(before)
  })

  it('verifies every row in both directions and every link', async () => {
    const result = await verify()
    expect(result.ok).toBe(true)
    for (const set of [result.series, result.relationships, result.members]) {
      expect(set.sourceOnly.count).toBe(0)
      expect(set.storedOnly.count).toBe(0)
    }
    expect(result.links.disagreeWithIdentity.count).toBe(0)
    expect(result.links.linkableUnlinked.count).toBe(0)
    expect(result.collections.missingItems.count).toBe(0)
    expect(result.collections.itemsWithoutMember).toBe(1)
  })

  it('verifies an explicit member choice independently of automatic MBID matching', async () => {
    const { chooseReviewTarget } =
      await import('@/services/match-review-choices')
    const seriesId = ids.series.group
    const [row] = await databaseClient
      .select({
        revision: schema.musicBrainzSeries.revision,
        entityId: schema.typedSeriesMember.entityId,
      })
      .from(schema.typedSeriesMember)
      .innerJoin(
        schema.musicBrainzSeries,
        sql`musicbrainz_series.id=typed_series_member.series_id`,
      )
      .where(
        sql`typed_series_member.series_id=${seriesId} and typed_series_member.relation_id=111`,
      )
    if (!row) throw new Error('Missing fixture member')
    const id = 'series:' + seriesId + ':111'
    await databaseClient.insert(schema.user).values({
      id: 'choice-owner',
      name: 'Fixture',
      email: 'choice@example.test',
    })
    try {
      await chooseReviewTarget(
        {
          id,
          revision: row.revision + ':' + row.entityId,
          targetId: albums.amberOwned,
        },
        'choice-owner',
      )
      expect((await verify()).ok).toBe(true)
    } finally {
      await pool.query(
        'update typed_series_member set album_id=null,link_run_id=null where series_id=$1 and relation_id=111',
        [seriesId],
      )
      await pool.query('delete from match_decision where subject_id=$1', [id])
      await pool.query('delete from "user" where id=\'choice-owner\'')
    }
  })

  it('links members by MBID in the link order', async () => {
    const group = await members(ids.series.group)
    expect(group.map((row) => [row.relationId, row.albumId])).toEqual([
      [108, albums.amberOwned],
      [109, albums.brightShadow],
      [110, albums.amberOwned],
      [111, null],
      [112, null],
      [113, albums.glass],
    ])
    expect(
      group
        .filter((row) => row.albumId !== null)
        .every(
          (row) =>
            row.linkBasis === 'release-group' && row.linkRunId === 'run-1',
        ),
    ).toBe(true)
    expect(await member(ids.series.release, 100)).toMatchObject({
      albumId: albums.reelOneRelease,
      linkBasis: 'release',
    })
    expect(await member(ids.series.release, 101)).toMatchObject({
      albumId: albums.reelTwo,
      linkBasis: 'release-group',
    })
    expect(await member(ids.series.release, 102)).toMatchObject({
      albumId: null,
    })
    expect(
      (await members(ids.series.recording)).map((row) => row.localTrackId),
    ).toEqual([tracks.owned, null])
    expect(
      (await members(ids.series.artist)).map((row) => [
        row.localArtistId,
        row.linkBasis,
      ]),
    ).toEqual([
      [artists.fjord, 'artist'],
      [artists.marla, 'artist'],
      [null, null],
    ])
    expect(await member(g.series.coastalAnthology, 30)).toMatchObject({
      memberSeriesId: g.series.harbourCycle,
      linkBasis: 'series',
    })
    // The repeated album is one collection item, at its first member's number.
    expect(await collectionItems(groupCollection)).toEqual([
      {
        mediaItemId: albums.amberOwned,
        position: 1,
        admitsToLibrary: false,
        runId: 'run-1',
      },
      {
        mediaItemId: albums.brightShadow,
        position: 2,
        admitsToLibrary: false,
        runId: 'run-1',
      },
      {
        mediaItemId: albums.glass,
        position: 0,
        admitsToLibrary: false,
        runId: 'run-1',
      },
    ])
    // The earlier collection keeps its own items and gains none.
    expect(await collectionItems(harbourCollection)).toEqual([
      {
        mediaItemId: albums.glass,
        position: 2,
        admitsToLibrary: true,
        runId: null,
      },
      {
        mediaItemId: albums.outside,
        position: 0,
        admitsToLibrary: true,
        runId: null,
      },
    ])
  })

  it('refreshes only new artist and track links and makes a repeat run a no-op', async () => {
    const session = await openMusicBrainzSeriesPassSession(local.url)
    const before = await dump()
    try {
      await pool.query(
        `update typed_series_member set local_track_id=null,local_artist_id=null,
          link_basis=null,link_run_id=null
        where (series_id=$1 and local_track_id is not null)
          or (series_id=$2 and local_artist_id is not null)`,
        [ids.series.recording, ids.series.artist],
      )
      expect((await verify()).links.linkableUnlinked.groups).toEqual({
        track: 1,
        artist: 2,
      })
      const first = await refreshSeriesLinks(
        databaseClient,
        session,
        'refresh-links',
      )
      expect(first.linked).toBe(3)
      expect((await verify()).ok).toBe(true)
      expect(
        await refreshSeriesLinks(databaseClient, session, 'refresh-again'),
      ).toEqual({ linked: 0, weights: 0 })
      await pool.query(`update typed_series_member set link_run_id='run-1'
        where link_run_id='refresh-links'`)
      expect(await dump()).toEqual(before)
    } finally {
      await session.end()
    }
  })

  it('keeps an existing link and reports one that disagrees', async () => {
    await pool.query(
      `update typed_series_member set album_id = $1
      where series_id = $2 and relation_id = 108`,
      [albums.brightVetoed, ids.series.group],
    )
    const report = await planAll(5)
    expect(report.links.album?.conflicts.count).toBe(1)
    expect(report.links.album?.conflicts.examples).toEqual([
      expect.objectContaining({
        seriesId: ids.series.group,
        relationId: 108,
        linked: albums.brightVetoed,
      }),
    ])
    expect(report.links.album?.vetoed.count).toBe(1)
    const kept = await applyAll('run-keep', 5)
    expect(kept.written.links).toEqual({})
    expect(await member(ids.series.group, 108)).toMatchObject({
      albumId: albums.brightVetoed,
      linkRunId: 'run-1',
    })
    const result = await verify()
    expect(result.ok).toBe(false)
    expect(result.links.disagreeWithIdentity).toMatchObject({
      count: 1,
      groups: { album: 1 },
      examples: [`${ids.series.group}/108`],
    })
    await revert('run-keep')
    await pool.query(
      `update typed_series_member set album_id = $1
      where series_id = $2 and relation_id = 108`,
      [albums.amberOwned, ids.series.group],
    )
    expect((await verify()).ok).toBe(true)
  })

  it('undoes one album link through the pass and keeps verify ok', async () => {
    const ownerId = 'series-undo-owner'
    await databaseClient
      .insert(schema.user)
      .values({
        id: ownerId,
        name: 'Fixture Owner',
        email: 'series-undo@example.invalid',
      })
      .onConflictDoNothing()
    const decisions = (subjectId: string) =>
      databaseClient
        .select()
        .from(schema.matchDecision)
        .where(sql`${schema.matchDecision.subjectId} = ${subjectId}`)
    const groupOf = async (relationId: number) => {
      const [row] = z.array(z.object({ groupId: z.string() })).parse(
        (
          await pool.query(
            `select entity_id as "groupId" from typed_series_member
              where series_id = $1 and relation_id = $2`,
            [ids.series.group, relationId],
          )
        ).rows,
      )
      if (!row) throw new Error(`No member ${relationId}`)
      return row.groupId
    }
    const before = await dump()
    const matchIds = new Map(
      (
        await readSeriesMembers(
          ids.series.group,
          SeriesMemberListQuerySchema.parse({}),
        )
      ).members.map((row) => [row.relationId, row.matchId]),
    )
    const undoRun = async (relationId: number) => {
      const [row] = z.array(z.object({ run: z.string() })).parse(
        (
          await pool.query(
            `select changed_run_id as run from typed_series_member_history
              where series_id = $1 and relation_id = $2 and changed_run_id like 'undo-%'`,
            [ids.series.group, relationId],
          )
        ).rows,
      )
      if (!row) throw new Error(`No undo run for ${relationId}`)
      return row.run
    }
    const removeVeto = (relationId: number, albumId: string) =>
      pool.query(
        `delete from musicbrainz_series_match_veto
        where series_id = $1 and relation_id = $2 and album_id = $3`,
        [ids.series.group, relationId, albumId],
      )

    // A repeated album keeps its collection item while another member links it.
    const repeated = matchIds.get(110)
    if (!repeated) throw new Error('No match ID for the repeated album')
    const repeatedGroup = await groupOf(110)
    expect(await undoSeriesMemberMatch(repeated, ownerId)).toEqual({
      undone: true,
    })
    expect(await member(ids.series.group, 110)).toMatchObject({
      albumId: null,
      linkBasis: null,
    })
    expect(
      (await collectionItems(groupCollection)).map((row) => row.mediaItemId),
    ).toContain(albums.amberOwned)
    const repeatedRun = await undoRun(110)
    expect(await decisions(albums.amberOwned)).toEqual([
      expect.objectContaining({
        subjectKind: 'album',
        subjectId: albums.amberOwned,
        provider: 'musicbrainz',
        step: 'series-member',
        action: 'reject-match',
        origin: 'current-match',
        chosenReferenceType: 'release-group',
        chosenExternalId: repeatedGroup,
        decidedByUserId: ownerId,
        details: {
          seriesId: ids.series.group,
          relationId: 110,
          runId: repeatedRun,
        },
      }),
    ])
    expect(
      await countOf(
        'select count(*) from musicbrainz_series_pass_change where run_id = $1',
        [repeatedRun],
      ),
    ).toBe(0)
    await revert(repeatedRun)
    await removeVeto(110, albums.amberOwned)
    expect(await dump()).toEqual(before)

    // The only link to an album: its item goes, with a change-log row.
    const only = matchIds.get(109)
    if (!only) throw new Error('No match ID for the linked album')
    const onlyGroup = await groupOf(109)
    expect(await undoSeriesMemberMatch(only, ownerId)).toEqual({
      undone: true,
    })
    // A repeated undo and an unreadable token write nothing.
    expect(await undoSeriesMemberMatch(only, ownerId)).toEqual({
      undone: false,
    })
    expect(await undoSeriesMemberMatch('not-a-token', ownerId)).toEqual({
      undone: false,
    })
    expect(await decisions(albums.brightShadow)).toEqual([
      expect.objectContaining({
        action: 'reject-match',
        chosenExternalId: onlyGroup,
        details: expect.objectContaining({ relationId: 109 }),
      }),
    ])
    expect(await member(ids.series.group, 109)).toMatchObject({
      albumId: null,
      linkBasis: null,
    })
    expect(
      (await collectionItems(groupCollection)).map((row) => row.mediaItemId),
    ).not.toContain(albums.brightShadow)
    const onlyRun = await undoRun(109)
    expect(await changeCount(onlyRun, 'collection-item', 'deleted')).toBe(1)
    expect(
      await countOf(
        `select count(*) from musicbrainz_series_match_veto
        where series_id = $1 and relation_id = 109 and album_id = $2`,
        [ids.series.group, albums.brightShadow],
      ),
    ).toBe(1)
    expect((await verify()).ok).toBe(true)
    // The next pass leaves the vetoed album unlinked.
    const after = await applyAll('run-after-undo', 5)
    expect(after.written).toEqual(emptyMusicBrainzSeriesPassWrites())
    expect(await member(ids.series.group, 109)).toMatchObject({ albumId: null })

    await revert('run-after-undo')
    await revert(onlyRun)
    await removeVeto(109, albums.brightShadow)
    expect(await dump()).toEqual(before)
    expect((await verify()).ok).toBe(true)
  })

  it('links an album that appears later in a later run', async () => {
    await addAlbum(albums.distant)
    await addReference(albums.distant, 'release-group', ids.group.distant)
    const session = await openMusicBrainzSeriesPassSession(local.url)
    try {
      const before = await dump()
      await expect(
        refreshSeriesLinks(databaseClient, session, 'refresh-album'),
      ).rejects.toThrow('Unexpected series differences')
      expect(await dump()).toEqual(before)
    } finally {
      await session.end()
    }
    const applied = await applyAll('run-3', 4)
    expect(applied.written).toEqual({
      ...emptyMusicBrainzSeriesPassWrites(),
      links: { 'album/release-group': 1 },
      collectionItemsAdded: 1,
    })
    expect(await member(ids.series.group, 112)).toMatchObject({
      albumId: albums.distant,
      linkRunId: 'run-3',
    })
    expect(await collectionItems(groupCollection)).toContainEqual({
      mediaItemId: albums.distant,
      position: 0,
      admitsToLibrary: false,
      runId: 'run-3',
    })
  })

  it('follows a second export and reverts that run to the state before it', async () => {
    const before = await dump()
    const source = localPool()
    await source.query(`
      update musicbrainz.link_attribute_text_value set text_value = '2a' where link = 109;
      update musicbrainz.l_release_series set link_order = 5 where id = 100;
      delete from musicbrainz.l_series_series where id = 100;
      delete from musicbrainz.l_release_group_series where id = 113;
      insert into musicbrainz.l_recording_series (id, link, entity0, entity1, link_order)
        values (114, 115, 2, 101, 3);
      insert into media_manager.export_info (export_name, export_timestamp,
          schema_sequence, schema_commit, archives, loaded_tables, skipped_tables, built_at)
        values ('fixture-export-20261205', '2026-12-05 00:00:00+00', 31, 'fixture',
          '[]', '[]', '[]', now() + interval '1 day')`)
    const session = await source.connect()
    try {
      await buildDerivedTables(session)
    } finally {
      session.release()
    }

    const applied = await applyAll('run-4', 2)
    expect(applied.written).toMatchObject({
      membersInserted: 1,
      membersUpdated: 4,
      membersRemoved: 1,
      historyRows: 5,
      relationshipsRemoved: 1,
      collectionItemsRemoved: 1,
    })
    const history = z
      .array(z.object({ key: z.string(), change: z.string() }))
      .parse(
        (
          await pool.query(
            `select series_id || '/' || relation_id::text as key, change
            from typed_series_member_history where changed_run_id = 'run-4' order by 1`,
          )
        ).rows,
      )
    expect(history.map((row) => [row.key, row.change])).toEqual(
      [
        [`${ids.series.release}/100`, 'updated'],
        [`${ids.series.release}/101`, 'updated'],
        [`${ids.series.release}/102`, 'updated'],
        [`${ids.series.group}/109`, 'updated'],
        [`${ids.series.group}/113`, 'deleted'],
      ].sort(),
    )
    expect(
      (await members(ids.series.release)).map((row) => [
        row.relationId,
        row.ordinal,
        row.albumId,
      ]),
    ).toEqual([
      [100, 3, albums.reelOneRelease],
      [101, 1, albums.reelTwo],
      [102, 2, null],
    ])
    expect(await member(ids.series.group, 109)).toMatchObject({
      number: '2a',
      runId: 'run-4',
      albumId: albums.brightShadow,
    })
    expect(await member(ids.series.recording, 114)).toMatchObject({
      runId: 'run-4',
      localTrackId: null,
    })
    expect(
      (await collectionItems(groupCollection)).map((row) => row.mediaItemId),
    ).not.toContain(albums.glass)
    expect(await changeCount('run-4', 'collection-item', 'deleted')).toBe(1)
    expect(await changeCount('run-4', 'relationship', 'deleted')).toBe(1)
    expect((await verify()).ok).toBe(true)

    expect(await revert('run-4')).toMatchObject({
      membersRemoved: 1,
      membersRestored: 5,
      relationshipsRestored: 1,
      collectionItemsRestored: 1,
    })
    expect(await dump()).toEqual(before)
  })

  it('reverts every run back to the rows the earlier importer left', async () => {
    const before = await dump()
    const preview = await previewRevert('run-3')
    expect(preview).toMatchObject({
      linksCleared: 1,
      collectionItemsRemoved: 1,
    })
    expect(await dump()).toEqual(before)

    for (const runId of ['run-3', 'run-2', 'run-1']) await revert(runId)
    expect(await dump()).toEqual(initialDump())
    const songbook = await members(g.series.songbook)
    const stale = songbook.filter((row) => row.title.endsWith('(old title)'))
    expect(stale).toHaveLength(1)
    expect(stale[0]).toMatchObject({ ordinal: 1, runId: null, linkRunId: null })
    expect(songbook.every((row) => row.runId === null)).toBe(true)
  })

  it('stops after --limit series and leaves later series untouched', async () => {
    const first = (await localSeriesIds()).slice(0, 3)
    const applied = await applyAll('run-5', 2, 3)
    expect(applied).toMatchObject({ jobs: 2, series: 3 })
    const touched = IdRowsSchema.parse(
      (
        await pool.query(
          "select distinct series_id as id from typed_series_member where run_id = 'run-5' order by 1",
        )
      ).rows,
    ).map((row) => row.id)
    expect(touched.length).toBeGreaterThan(0)
    expect(touched.every((id) => first.includes(id))).toBe(true)
    expect(
      await countOf('select count(*) from musicbrainz_series where id = $1', [
        ids.series.group,
      ]),
    ).toBe(0)
    expect(
      await countOf(
        'select count(*) from musicbrainz_series where id = $1 and export_name is null',
        [g.series.harbourCycle],
      ),
    ).toBe(1)
    expect(
      await countOf(
        'select count(*) from typed_series_member where series_id = $1',
        [ids.series.gone],
      ),
    ).toBe(2)
    await revert('run-5')
    expect(await dump()).toEqual(initialDump())
  })

  it('clears a link to a gone series with history and restores it on revert', async () => {
    // A gone series that a stored series of series lists as a member. Its
    // window (after Amber Shelf) runs before Coastal Anthology's.
    const goneMember = mb('9a', 9)
    const [coastal] = await fixtureSeries([g.series.coastalAnthology])
    if (!coastal) throw new Error('No Coastal Anthology in the fixture')
    await databaseClient.insert(schema.musicBrainzSeries).values([
      { ...coastal, revision, snapshotDate: '2019-06-01' },
      {
        id: goneMember,
        name: 'Retired Anthology',
        type: 'Release group series',
        typeId: mb('9b', 9),
        entityType: 'release_group',
        ordering: 'Manual',
        disambiguation: '',
        aliases: [],
        revision,
        snapshotDate: '2019-06-01',
      },
    ])
    await databaseClient.insert(schema.typedSeriesMember).values({
      seriesId: g.series.coastalAnthology,
      relationId: 960,
      ordinal: 2,
      entityType: 'series',
      entityId: goneMember,
      title: 'Retired Anthology',
      linkOrder: 0,
      ended: false,
      memberSeriesId: goneMember,
      linkBasis: 'series',
    })
    const before = await dump()

    const predicted = (await planAll(1)).writes
    const applied = await applyAll('run-6', 1)
    expect(applied.written).toEqual(predicted)
    expect(applied.written.memberLinksCleared).toBe(1)
    const history = z
      .array(
        z.object({ change: z.string(), memberSeriesId: z.string().nullable() }),
      )
      .parse(
        (
          await pool.query(
            `select change, member_series_id as "memberSeriesId"
            from typed_series_member_history
            where changed_run_id = 'run-6' and series_id = $1 and relation_id = 960`,
            [g.series.coastalAnthology],
          )
        ).rows,
      )
    expect(history).toEqual([{ change: 'updated', memberSeriesId: goneMember }])
    // Coastal Anthology's own window then removed the row; its image stays.
    expect(
      (await members(g.series.coastalAnthology)).map((row) => row.relationId),
    ).toEqual([30])

    await revert('run-6')
    expect(await dump()).toEqual(before)
    expect(await member(g.series.coastalAnthology, 960)).toMatchObject({
      memberSeriesId: goneMember,
      linkBasis: 'series',
    })

    await pool.query(
      'delete from musicbrainz_series where id = any($1::text[])',
      [[g.series.coastalAnthology, goneMember]],
    )
    expect(await dump()).toEqual(initialDump())
  })

  it('leaves no trace of rows a run inserted and then changed or removed', async () => {
    const before = await dump()
    await applyAll('run-7', 5)
    const historyRows = () =>
      countOf(
        "select count(*) from typed_series_member_history where changed_run_id = 'run-7'",
      )
    const firstHistory = await historyRows()
    const firstDeleted = await changeCount('run-7', 'relationship', 'deleted')
    expect(await member(ids.series.group, 112)).toMatchObject({
      albumId: albums.distant,
      runId: 'run-7',
    })

    // Change a member the run inserted, and remove a member, its collection
    // item and a relationship the run inserted.
    const source = localPool()
    await source.query(`
      insert into musicbrainz.link_attribute_text_value (link, attribute_type, text_value)
        values (111, 1, '4');
      delete from musicbrainz.l_release_group_series where id = 112;
      delete from musicbrainz.l_series_series where id = 32;`)
    const session = await source.connect()
    try {
      await buildDerivedTables(session)
    } finally {
      session.release()
    }

    const again = await applyAll('run-7', 5)
    expect(again.written).toMatchObject({
      membersUpdated: 1,
      membersRemoved: 1,
      relationshipsRemoved: 1,
      collectionItemsRemoved: 1,
      historyRows: 0,
    })
    expect(await member(ids.series.group, 111)).toMatchObject({
      number: '4',
      runId: 'run-7',
    })
    expect(await historyRows()).toBe(firstHistory)
    expect(await changeCount('run-7', 'relationship', 'deleted')).toBe(
      firstDeleted,
    )
    expect(await changeCount('run-7', 'collection-item', 'deleted')).toBe(0)
    expect(
      await countOf(
        `select count(*) from musicbrainz_series_pass_change
        where run_id = 'run-7' and kind = 'relationship' and row_id = '32'`,
      ),
    ).toBe(0)

    await revert('run-7')
    expect(await dump()).toEqual(before)
  })

  it('moves every member of a long series up one place', async () => {
    const before = await dump()
    const longShelf = mb('9a', 5)
    const source = localPool()
    const rebuild = async () => {
      const session = await source.connect()
      try {
        await buildDerivedTables(session)
      } finally {
        session.release()
      }
    }
    // More members than one write batch holds, so the move spans batches.
    await source.query(`
      insert into musicbrainz.series (id, gid, name, type, ordering_type) values
        (1000, '${longShelf}', 'Long Shelf', 1, 2);
      insert into musicbrainz.release_group (id, gid, name, artist_credit, type)
        select 1000 + i, ('00000000-0000-4000-8000-9f' || lpad(i::text, 10, '0'))::uuid,
          'Long Shelf ' || i, 1, 1
        from generate_series(1, 1002) i;
      insert into musicbrainz.link (id, link_type, attribute_count, ended) values
        (1000, 6, 0, false);
      insert into musicbrainz.l_release_group_series (id, link, entity0, entity1, link_order)
        select 10000 + i, 1000, 1000 + i, 1000, i from generate_series(1, 1001) i;`)
    await rebuild()
    await applyAll('run-8', 5000)
    expect(await members(longShelf)).toHaveLength(1001)

    await source.query(`
      insert into musicbrainz.l_release_group_series (id, link, entity0, entity1, link_order)
        values (20000, 1000, 2002, 1000, 0)`)
    await rebuild()
    const moved = await applyAll('run-9', 5000)
    expect(moved.written).toMatchObject({
      membersInserted: 1,
      membersUpdated: 1001,
      historyRows: 1001,
    })
    const rows = await members(longShelf)
    expect(rows.find((row) => row.relationId === 20000)?.ordinal).toBe(1)
    expect(
      rows
        .filter((row) => row.relationId !== 20000)
        .every((row) => row.ordinal === row.relationId - 10000 + 1),
    ).toBe(true)

    await revert('run-9')
    expect(
      (await members(longShelf)).every(
        (row) => row.ordinal === row.relationId - 10000,
      ),
    ).toBe(true)
    await revert('run-8')
    expect(await dump()).toEqual(before)
  }, 120000)
})
