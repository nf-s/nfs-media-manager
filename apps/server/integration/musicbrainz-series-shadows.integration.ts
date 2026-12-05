import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { MUSICBRAINZ_ID_PASS_TASK } from '@repo/schemas/musicbrainz-id-pass'
import { MUSICBRAINZ_SERIES_PASS_TASK } from '@repo/schemas/musicbrainz-series-pass'
import { coreSeriesAlbumMetadataKey } from '@repo/schemas/musicbrainz-series-directory'
import {
  MUSICBRAINZ_SERIES_SHADOWS_TASK,
  MusicBrainzSeriesShadowsWritesSchema,
  musicBrainzSeriesShadowsSource,
} from '@repo/schemas/musicbrainz-series-shadows'
import { env } from '@/env'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  createMusicBrainzLocalFixture,
  fixtureExport,
  fixtureMbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_series_shadows_${randomUUID().replaceAll('-', '')}`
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

import { createStableId, nativeCollectionId } from '@/lib/media-utils'
import { createTaskJob } from '@/services/jobs'
import { revertMusicBrainzIdPassRun } from '@/services/musicbrainz-id-pass/persist'
import { seriesMembershipLinkTypes } from '@/services/musicbrainz-local/derived-tables'
import { revertMusicBrainzSeriesPassRun } from '@/services/musicbrainz-series-pass/persist'
import { eachMusicBrainzSeriesPassWindow } from '@/services/musicbrainz-series-pass/plan'
import { openMusicBrainzSeriesPassSession } from '@/services/musicbrainz-series-pass/task'
import { verifyMusicBrainzSeriesPass } from '@/services/musicbrainz-series-pass/verify'
import {
  addMusicBrainzSeriesShadowsWrites,
  emptyMusicBrainzSeriesShadowsWrites,
  persistMusicBrainzSeriesShadowsPlan,
  revertMusicBrainzSeriesShadowsRun,
} from '@/services/musicbrainz-series-shadows/persist'
import { planMusicBrainzSeriesShadowsWindow } from '@/services/musicbrainz-series-shadows/plan'
import { createMusicBrainzSeriesShadowsReport } from '@/services/musicbrainz-series-shadows/report'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 100 and up). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`

const g = fixtureMbids
const ids = {
  series: { editions: mb('aa', 1) },
  group: { edition: mb('ac', 1), editionHeld: mb('ac', 2) },
  release: { edition: mb('ad', 1), editionHeld: mb('ad', 2) },
}

// An edition series of two releases whose groups are in no other series.
const extraSql = `
  insert into musicbrainz.series_type (id, name, entity_type, gid) values
    (100, 'Release series', 'release', '${mb('ab', 1)}');
  insert into musicbrainz.series (id, gid, name, type, ordering_type) values
    (100, '${ids.series.editions}', 'Invented Editions', 100, 2);
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (100, '${ids.group.edition}', 'Edition Rooms', 4, 1),
    (101, '${ids.group.editionHeld}', 'Held Edition', 1, 1);
  insert into musicbrainz.release_group_meta (id, release_count,
    first_release_date_year, first_release_date_month, first_release_date_day)
    values (100, 1, 2021, 7, null);
  insert into musicbrainz.release (id, gid, name, artist_credit, release_group, status) values
    (100, '${ids.release.edition}', 'Edition Rooms', 4, 100, 1),
    (101, '${ids.release.editionHeld}', 'Held Edition', 1, 101, 1);
  insert into musicbrainz.release_meta (id, cover_art_presence) values (100, 'present');
  insert into musicbrainz.link_type (id, gid, entity_type0, entity_type1, name) values
    (100, '${seriesMembershipLinkTypes.release}', 'release', 'series', 'part of');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (100, 100, 1, false), (101, 100, 1, false);
  insert into musicbrainz.link_attribute (link, attribute_type) values (100, 1), (101, 1);
  insert into musicbrainz.link_attribute_text_value (link, attribute_type, text_value) values
    (100, 1, '1'), (101, 1, '2');
  insert into musicbrainz.l_release_series (id, link, entity0, entity1, link_order) values
    (100, 100, 100, 100, 1), (101, 101, 101, 100, 2);
`

/** The ID the shadow of a release group has. */
const shadowOf = (groupId: string) =>
  createStableId(
    'catalog-album',
    JSON.stringify(['musicbrainz', 'release-group', groupId]),
  )

const albums = { held: 'album-held', editionHeld: 'album-edition-held' }
// The groups that get a shadow: every album series member the library lacks.
const created = [
  ids.group.edition,
  g.releaseGroup.otherGlassHarbour,
  g.releaseGroup.paperLanterns,
  g.releaseGroup.quietEngines,
  g.releaseGroup.tidewater10,
  g.releaseGroup.tidewater9,
]
const shadows = created.map(shadowOf)

let fixture: MusicBrainzLocalFixture | undefined
let createdDatabase = false

async function addAlbum(
  id: string,
  facts: Partial<typeof schema.mediaItem.$inferInsert> = {},
) {
  await databaseClient.insert(schema.mediaItem).values({
    id,
    mediaType: 'album',
    slug: id,
    title: id,
    inLibrary: true,
    ...facts,
  })
  await databaseClient.insert(schema.album).values({ mediaItemId: id })
}

async function addReference(
  mediaItemId: string,
  referenceType: string,
  externalId: string,
  metadata: Record<string, string | boolean> = {},
) {
  await databaseClient.insert(schema.providerReference).values({
    id: `${mediaItemId}-${referenceType}`,
    mediaItemId,
    provider: 'musicbrainz',
    referenceType,
    externalId,
    metadata,
  })
}

/**
 * The library: an album of a series group, an album of an edition's release
 * and, under the ID one group's shadow would have, a hidden legacy album.
 */
async function seedLibrary() {
  await addAlbum(albums.held)
  await addReference(albums.held, 'release-group', g.releaseGroup.glassHarbour)
  await addAlbum(albums.editionHeld)
  await addReference(albums.editionHeld, 'release', ids.release.editionHeld)
  await addAlbum(shadowOf(g.releaseGroup.lowTide), {
    inLibrary: false,
    metadata: { legacyHidden: true },
  })
}

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  createdDatabase = true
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
  if (createdDatabase) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

const TableRowsSchema = z.array(z.object({ name: z.string() }))
const RowsSchema = z.array(z.object({ row: z.string() }))

/** Job records, and markers and caches that triggers and maintenance keep. */
const unrelatedTables =
  /^(scrape_job|scrape_job_item|scrape_job_log|provider_request_state|provider_request_event|library_write_revision)$|_dirty$|_state$/

/**
 * Every row of every table, or of every table but job records and derived
 * markers, without `updated_at`: the series and ID passes touch it on
 * library albums they read.
 */
async function dump(options: { all: boolean }) {
  const tables = TableRowsSchema.parse(
    (
      await pool.query(
        `select table_name as name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`,
      )
    ).rows,
  )
    .map((row) => row.name)
    .filter((name) => options.all || !unrelatedTables.test(name))
  const rows: Record<string, string[]> = {}
  for (const table of tables)
    rows[table] = RowsSchema.parse(
      (
        await pool.query(
          `select (to_jsonb(t)${options.all ? '' : " - 'updated_at'"})::text as row
          from "${table}" t order by 1`,
        )
      ).rows,
    ).map((row) => row.row)
  return rows
}

const CountSchema = z.array(z.object({ count: z.coerce.number() }))

async function countOf(query: string, values: unknown[] = []) {
  return CountSchema.parse((await pool.query(query, values)).rows)[0]?.count
}

/** The dry run as the command runs it: every window in one read-only transaction. */
async function planAll(window: number, limit?: number) {
  const session = await openMusicBrainzSeriesPassSession(local.url)
  const report = createMusicBrainzSeriesShadowsReport()
  const decisions = new Map<string, string>()
  try {
    await databaseClient.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      await eachMusicBrainzSeriesPassWindow({ window, limit }, async (step) => {
        const planned = await planMusicBrainzSeriesShadowsWindow(
          tx,
          session,
          step,
        )
        report.add(planned)
        for (const row of planned.decisions)
          decisions.set(row.groupId, row.decision)
        return { series: planned.groups, next: planned.next }
      })
    })
  } finally {
    await session.end()
  }
  return { report: report.result(0), decisions }
}

const JobOptionsSchema = z.object({
  next: z.string().nullable(),
  counts: z.object({ groups: z.number(), create: z.number() }),
  written: MusicBrainzSeriesShadowsWritesSchema,
})

/** The apply as the command runs it: one job per window. */
async function applyAll(runId: string, window: number, limit?: number) {
  let written = emptyMusicBrainzSeriesShadowsWrites()
  let jobs = 0
  let groups = 0
  await eachMusicBrainzSeriesPassWindow(
    { window, limit },
    async ({ after, limit: size }) => {
      const job = await createTaskJob(MUSICBRAINZ_SERIES_SHADOWS_TASK, null, {
        taskOptions: { runId, after, limit: size, batchId: runId },
      })
      if (job.status !== 'succeeded')
        throw new Error(`Job ended ${job.status}: ${job.errorMessage ?? ''}`)
      expect(job.provider).toBe('musicbrainz')
      const options = JobOptionsSchema.parse(job.options)
      written = addMusicBrainzSeriesShadowsWrites(written, options.written)
      jobs += 1
      groups += options.counts.groups
      return { series: options.counts.groups, next: options.next }
    },
  )
  return { written, jobs, groups }
}

/** The series pass apply, one job over every series. */
async function applySeriesPass(runId: string) {
  const job = await createTaskJob(MUSICBRAINZ_SERIES_PASS_TASK, null, {
    taskOptions: { runId, after: null, limit: 1000, batchId: runId },
  })
  expect(job.status).toBe('succeeded')
}

async function revert(runId: string) {
  return databaseClient.transaction((tx) =>
    revertMusicBrainzSeriesShadowsRun(tx, runId),
  )
}

/** The revert without `--confirm`: run in a savepoint and rolled back. */
async function previewRevert(runId: string) {
  const preview = new Error('preview')
  let counts: Awaited<ReturnType<typeof revert>> | undefined
  await databaseClient.transaction(async (tx) => {
    try {
      await tx.transaction(async (savepoint) => {
        counts = await revertMusicBrainzSeriesShadowsRun(savepoint, runId)
        throw preview
      })
    } catch (error) {
      if (error !== preview) throw error
    }
  })
  return counts
}

const IdRowsSchema = z.array(z.object({ id: z.string() }))

/** The albums the run's observations mark, in ID order. */
async function runAlbums(runId: string) {
  return IdRowsSchema.parse(
    (
      await pool.query(
        `select distinct media_item_id as id from catalog_observation
        where subject_kind = 'import' and subject_id = $1 and operation = $2
        order by 1`,
        [runId, 'musicbrainz-local-series-shadows'],
      )
    ).rows,
  ).map((row) => row.id)
}

const LinkRowsSchema = z.array(
  z.object({
    seriesId: z.string(),
    entityId: z.string(),
    albumId: z.string().nullable(),
    linkBasis: z.string().nullable(),
  }),
)

async function albumLinks() {
  return LinkRowsSchema.parse(
    (
      await pool.query(
        `select series_id as "seriesId", entity_id as "entityId", album_id as "albumId",
          link_basis as "linkBasis"
        from typed_series_member where entity_type in ('release', 'release_group')
        order by series_id, relation_id`,
      )
    ).rows,
  )
}

const ItemRowsSchema = z.array(
  z.object({ mediaItemId: z.string(), position: z.number() }),
)

async function collectionItems(seriesId: string) {
  return ItemRowsSchema.parse(
    (
      await pool.query(
        `select media_item_id as "mediaItemId", position from playlist_item
        where playlist_id = $1 order by media_item_id`,
        [nativeCollectionId('musicbrainz', seriesId)],
      )
    ).rows,
  )
}

const sortedItems = (items: { mediaItemId: string; position: number }[]) =>
  [...items].sort((left, right) =>
    left.mediaItemId < right.mediaItemId ? -1 : 1,
  )

describe('MusicBrainz series shadows', () => {
  let beforeApply: Awaited<ReturnType<typeof dump>> | undefined
  let planned: Awaited<ReturnType<typeof planAll>> | undefined
  const plannedReport = () => {
    if (!planned) throw new Error('No plan')
    return planned.report
  }

  it('decides each window again when it is written', async () => {
    const session = await openMusicBrainzSeriesPassSession(local.url)
    const plan = await (async () => {
      try {
        return await planMusicBrainzSeriesShadowsWindow(
          databaseClient,
          session,
          { after: null, limit: 100 },
        )
      } finally {
        await session.end()
      }
    })()
    expect(plan.create.map((entry) => entry.group.id).sort()).toEqual(
      [...created].sort(),
    )
    const rollback = new Error('Rolled back')
    await expect(
      databaseClient.transaction(async (tx) => {
        await tx.insert(schema.scrapeJob).values({
          id: 'job-race',
          provider: 'musicbrainz',
          scope: {},
          options: {},
        })
        // Since the plan, one group is held by reference and one by ID pass evidence.
        for (const id of ['album-race-reference', 'album-race-identity']) {
          await tx.insert(schema.mediaItem).values({
            id,
            mediaType: 'album',
            slug: id,
            title: id,
            inLibrary: true,
          })
          await tx.insert(schema.album).values({ mediaItemId: id })
        }
        await tx.insert(schema.providerReference).values({
          id: 'album-race-reference-release-group',
          mediaItemId: 'album-race-reference',
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: g.releaseGroup.paperLanterns,
          metadata: {},
        })
        await tx.insert(schema.musicBrainzLocalIdentity).values({
          id: 'identity-race',
          runId: 'id-pass-race',
          itemKind: 'album',
          mediaItemId: 'album-race-identity',
          artistId: null,
          exportName: fixtureExport.exportName,
          basis: 'id',
          matchMethod: 'id',
          entityType: 'release-group',
          entityMbid: g.releaseGroup.quietEngines,
          service: 'musicbrainz',
          kind: 'release-group',
          value: g.releaseGroup.quietEngines,
          sourceType: 'release-group',
          sourceMbid: g.releaseGroup.quietEngines,
          ended: false,
        })
        const written = await persistMusicBrainzSeriesShadowsPlan(tx, plan, {
          runId: 'run-race',
          jobId: 'job-race',
        })
        expect(written).toEqual({ albums: 4, references: 4, observations: 4 })
        const ids = IdRowsSchema.parse(
          (
            await tx.execute(
              sql`select id from media_item where id = any(${sql.param(shadows)}::text[]) order by 1`,
            )
          ).rows,
        ).map((row) => row.id)
        expect(ids).toEqual(
          created
            .filter(
              (id) =>
                id !== g.releaseGroup.paperLanterns &&
                id !== g.releaseGroup.quietEngines,
            )
            .map(shadowOf)
            .sort(),
        )
        throw rollback
      }),
    ).rejects.toBe(rollback)
  })

  it('plans without writing anything', async () => {
    const before = await dump({ all: true })
    planned = await planAll(2)
    expect(await dump({ all: true })).toEqual(before)
    const report = plannedReport()
    expect(report).toMatchObject({
      exportName: fixtureExport.exportName,
      windows: 5,
      groups: 9,
      members: { release: 2, release_group: 8 },
      decisions: { create: 6, held: 1, linked: 1, taken: 1 },
      writes: { albums: 6, references: 6, observations: 6 },
      create: {
        byMemberType: { release: 1, release_group: 5 },
        bySeriesCount: { '1': 5, '2': 1 },
        withDate: 1,
        withArtwork: 1,
        withCredits: 6,
      },
      taken: {
        count: 1,
        examples: [
          {
            groupId: g.releaseGroup.lowTide,
            id: shadowOf(g.releaseGroup.lowTide),
          },
        ],
      },
    })
    // A group the library holds, or whose every member has an album, gets none.
    expect(planned.decisions.get(g.releaseGroup.glassHarbour)).toBe('held')
    expect(planned.decisions.get(ids.group.editionHeld)).toBe('linked')
  })

  it('stops after --limit release groups', async () => {
    const limited = await planAll(2, 3)
    expect(limited.report).toMatchObject({ windows: 2, groups: 3 })
    beforeApply = await dump({ all: false })
    const applied = await applyAll('run-1', 2, 3)
    expect(applied).toMatchObject({ jobs: 2, groups: 3 })
    expect(applied.written.albums).toBe(limited.report.writes.albums)
    expect(await runAlbums('run-1')).toHaveLength(applied.written.albums)
  })

  it('applies exactly what the plan predicted, and nothing on a second apply', async () => {
    const rest = await applyAll('run-1', 2)
    expect(rest.jobs).toBe(5)
    const all = await runAlbums('run-1')
    expect(all).toEqual([...shadows].sort())
    expect(all).toHaveLength(plannedReport().writes.albums)
    expect(
      await countOf(
        `select count(*) from provider_reference where media_item_id = any($1)`,
        [shadows],
      ),
    ).toBe(plannedReport().writes.references)

    const before = await dump({ all: false })
    expect((await applyAll('run-1', 2)).written).toEqual(
      emptyMusicBrainzSeriesShadowsWrites(),
    )
    expect((await applyAll('run-2', 5)).written).toEqual(
      emptyMusicBrainzSeriesShadowsWrites(),
    )
    expect(await dump({ all: false })).toEqual(before)
  })

  it('writes the album, its reference and its observation', async () => {
    const id = shadowOf(ids.group.edition)
    const [item] = z
      .array(
        z.object({
          mediaType: z.string(),
          title: z.string(),
          artworkUrl: z.string().nullable(),
          releaseDate: z.string().nullable(),
          sourceLabel: z.string().nullable(),
          inLibrary: z.boolean(),
          metadata: z.record(z.string(), z.unknown()),
          trackCount: z.number(),
          spotifyUrl: z.string().nullable(),
        }),
      )
      .parse(
        (
          await pool.query(
            `select m.media_type as "mediaType", m.title, m.artwork_url as "artworkUrl",
              to_char(m.release_date, 'YYYY-MM-DD HH24:MI') as "releaseDate",
              m.source_label as "sourceLabel", m.in_library as "inLibrary", m.metadata,
              a.track_count as "trackCount", a.spotify_url as "spotifyUrl"
            from media_item m join album a on a.media_item_id = m.id where m.id = $1`,
            [id],
          )
        ).rows,
      )
    const pin = {
      revision: fixtureExport.exportName,
      snapshotDate: '2026-11-28',
    }
    expect(item).toEqual({
      mediaType: 'album',
      title: 'Edition Rooms',
      artworkUrl: `https://coverartarchive.org/release/${ids.release.edition}/front-500`,
      releaseDate: '2021-07-01 00:00',
      sourceLabel: 'musicbrainz',
      inLibrary: false,
      metadata: {
        [coreSeriesCreditsMetadataKey]: {
          ...pin,
          credits: [
            {
              name: 'Fjørd Æsthetik',
              musicbrainzId: g.artist.fjord,
              billingOrder: 0,
              joinPhrase: ' & ',
            },
            {
              name: 'Marla Quince',
              musicbrainzId: g.artist.marla,
              billingOrder: 1,
              joinPhrase: '',
            },
          ],
        },
        [coreSeriesAlbumMetadataKey]: {
          ...pin,
          groupId: ids.group.edition,
          releaseDate: '2021-07',
          coverArtReleaseId: ids.release.edition,
          appliedReleaseDate: true,
        },
      },
      trackCount: 0,
      spotifyUrl: null,
    })

    const references = await pool.query(
      `select id, provider, reference_type as "referenceType", external_id as "externalId",
        metadata from provider_reference where media_item_id = $1`,
      [id],
    )
    expect(references.rows).toEqual([
      {
        id: createStableId(
          'catalog-ref',
          JSON.stringify([
            id,
            'musicbrainz',
            'release-group',
            ids.group.edition,
          ]),
        ),
        provider: 'musicbrainz',
        referenceType: 'release-group',
        externalId: ids.group.edition,
        metadata: {
          verified: true,
          source: musicBrainzSeriesShadowsSource,
          sourceRevision: fixtureExport.exportName,
          snapshotDate: '2026-11-28',
        },
      },
    ])

    const observations = await pool.query(
      `select o.target_kind as "targetKind", o.target_id as "targetId",
        o.provider, o.operation, o.subject_kind as "subjectKind", o.subject_id as "subjectId",
        o.relationship_role as "relationshipRole", o.import_id as "importId",
        j.options->>'task' as task, o.details
      from catalog_observation o join scrape_job j on j.id = o.job_id
      where o.media_item_id = $1`,
      [id],
    )
    expect(observations.rows).toEqual([
      {
        targetKind: 'album',
        targetId: id,
        provider: 'musicbrainz',
        operation: 'musicbrainz-local-series-shadows',
        subjectKind: 'import',
        subjectId: 'run-1',
        relationshipRole: 'series-member',
        importId: 'run-1',
        task: MUSICBRAINZ_SERIES_SHADOWS_TASK,
        details: {
          decision: 'newShadow',
          reason: 'No library album is identified with the release group.',
          source: musicBrainzSeriesShadowsSource,
          revision: fixtureExport.exportName,
          snapshotDate: '2026-11-28',
          outcome: 'shadow',
          albumId: id,
          groupId: ids.group.edition,
          releaseDate: '2021-07',
          coverArtReleaseId: ids.release.edition,
          members: [{ seriesId: ids.series.editions, relationId: 100 }],
        },
      },
    ])
    // No credits, tracks or artists of their own.
    expect(
      await countOf(
        'select count(*) from media_credit where media_item_id = any($1)',
        [shadows],
      ),
    ).toBe(0)
    // The hidden item under a shadow's ID is left as it was.
    expect(
      await countOf(
        'select count(*) from provider_reference where media_item_id = $1',
        [shadowOf(g.releaseGroup.lowTide)],
      ),
    ).toBe(0)
  })

  it('lets the series pass link every new album and fill the collections', async () => {
    await applySeriesPass('series-run')
    const links = await albumLinks()
    const byEntity = (seriesId: string, entityId: string) =>
      links.find(
        (row) => row.seriesId === seriesId && row.entityId === entityId,
      )
    for (const groupId of created.filter((id) => id !== ids.group.edition))
      expect(byEntity(g.series.harbourCycle, groupId)).toEqual({
        seriesId: g.series.harbourCycle,
        entityId: groupId,
        albumId: shadowOf(groupId),
        linkBasis: 'release-group',
      })
    // The edition's release is linked to its group's shadow.
    expect(byEntity(ids.series.editions, ids.release.edition)).toMatchObject({
      albumId: shadowOf(ids.group.edition),
      linkBasis: 'release-group',
    })
    expect(
      byEntity(ids.series.editions, ids.release.editionHeld),
    ).toMatchObject({ albumId: albums.editionHeld, linkBasis: 'release' })
    expect(
      byEntity(g.series.harbourCycle, g.releaseGroup.lowTide)?.albumId,
    ).toBeNull()

    expect(await collectionItems(g.series.harbourCycle)).toEqual(
      sortedItems([
        { mediaItemId: albums.held, position: 2 },
        {
          mediaItemId: shadowOf(g.releaseGroup.otherGlassHarbour),
          position: 2,
        },
        { mediaItemId: shadowOf(g.releaseGroup.quietEngines), position: 0 },
        { mediaItemId: shadowOf(g.releaseGroup.paperLanterns), position: 0 },
        { mediaItemId: shadowOf(g.releaseGroup.tidewater10), position: 0 },
        { mediaItemId: shadowOf(g.releaseGroup.tidewater9), position: 0 },
      ]),
    )
    expect(await collectionItems(g.series.laterVolumes)).toEqual([
      { mediaItemId: shadowOf(g.releaseGroup.tidewater10), position: 10 },
    ])
    expect(await collectionItems(ids.series.editions)).toEqual(
      sortedItems([
        { mediaItemId: shadowOf(ids.group.edition), position: 1 },
        { mediaItemId: albums.editionHeld, position: 2 },
      ]),
    )

    const session = await openMusicBrainzSeriesPassSession(local.url)
    try {
      const result = await verifyMusicBrainzSeriesPass(databaseClient, session)
      expect(result.links.linkableUnlinked.count).toBe(0)
      expect(result.ok).toBe(true)
    } finally {
      await session.end()
    }
  })

  it('lets the ID pass identify the new albums by their release group', async () => {
    const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
      taskOptions: {
        runId: 'id-run',
        kind: 'album',
        after: null,
        limit: 100,
        nameFallback: false,
        batchId: 'id-run',
      },
    })
    expect(job.status).toBe('succeeded')
    const identities = z
      .array(z.object({ id: z.string(), value: z.string() }))
      .parse(
        (
          await pool.query(
            `select media_item_id as id, value from musicbrainz_local_identity
            where run_id = 'id-run' and kind = 'release-group' and media_item_id = any($1)
            order by 1`,
            [shadows],
          )
        ).rows,
      )
    expect(identities).toEqual(
      created
        .map((groupId) => ({ id: shadowOf(groupId), value: groupId }))
        .sort((left, right) => (left.id < right.id ? -1 : 1)),
    )
  })

  it('keeps every album while other runs use them, also without --confirm', async () => {
    const before = await dump({ all: true })
    const preview = await previewRevert('run-1')
    expect(await dump({ all: true })).toEqual(before)
    const reverted = await revert('run-1')
    expect(reverted).toEqual(preview)
    expect(reverted).toEqual({
      removed: 0,
      kept: 6,
      keptBy: {
        musicbrainz_local_identity: 6,
        playlist_item: 6,
        typed_series_member: 6,
      },
    })
    expect(await dump({ all: true })).toEqual(before)
  })

  it('keeps an album that series pass history or its change log still holds', async () => {
    const album = shadowOf(g.releaseGroup.paperLanterns)
    const member = sql`series_id = ${g.series.harbourCycle} and entity_id = ${g.releaseGroup.paperLanterns}`
    const collection = nativeCollectionId('musicbrainz', g.series.harbourCycle)
    const memberColumns = sql`series_id, relation_id, ordinal, entity_type, entity_id, title,
      artist_credit, number, link_order, ended, link_basis, export_name, run_id, link_run_id,
      local_track_id, local_artist_id, album_id, member_series_id`
    // A later series pass run cleared the member's link and removed its collection item.
    const laterRun = async (
      tx: Parameters<Parameters<typeof databaseClient.transaction>[0]>[0],
      record: 'history' | 'change-log',
    ) => {
      await revertMusicBrainzIdPassRun(tx, 'id-run')
      if (record === 'history')
        await tx.execute(sql`
          insert into typed_series_member_history (changed_run_id, change, ${memberColumns})
          select 'later-run', 'updated', ${memberColumns} from typed_series_member where ${member}`)
      await tx.execute(sql`
        update typed_series_member set album_id = null, link_basis = null, link_run_id = null
        where ${member}`)
      await tx.execute(sql`
        with removed as (
          delete from playlist_item where playlist_id = ${collection} and media_item_id = ${album}
          returning *)
        insert into musicbrainz_series_pass_change (run_id, kind, row_id, change, before)
        select 'later-run', 'collection-item', jsonb_build_array(playlist_id, media_item_id)::text,
          'deleted', to_jsonb(removed)
        from removed where ${record === 'change-log' ? sql`true` : sql`false`}`)
    }
    const cases: { record: 'history' | 'change-log'; reason: string }[] = [
      { record: 'history', reason: 'typed_series_member_history' },
      { record: 'change-log', reason: 'musicbrainz_series_pass_change' },
    ]
    for (const { record, reason } of cases) {
      const rollback = new Error('Rolled back')
      await expect(
        databaseClient.transaction(async (tx) => {
          await laterRun(tx, record)
          const reverted = await revertMusicBrainzSeriesShadowsRun(tx, 'run-1')
          expect(reverted).toMatchObject({ removed: 0, kept: 6 })
          expect(reverted.keptBy[reason]).toBe(1)
          throw rollback
        }),
      ).rejects.toBe(rollback)
    }
  })

  it('after the other runs are reverted, removes the unused albums and keeps the used ones', async () => {
    await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'id-run'),
    )
    await databaseClient.transaction((tx) =>
      revertMusicBrainzSeriesPassRun(tx, 'series-run'),
    )
    const [inLibrary, playlisted, overridden] = shadows
    if (!inLibrary || !playlisted || !overridden)
      throw new Error('Too few shadows')
    await pool.query('update media_item set in_library = true where id = $1', [
      inLibrary,
    ])
    await databaseClient.insert(schema.playlist).values({
      id: 'playlist-ordinary',
      name: 'Ordinary playlist',
      kind: 'playlist',
    })
    await databaseClient.insert(schema.playlistItem).values({
      playlistId: 'playlist-ordinary',
      mediaItemId: playlisted,
      position: 1,
    })
    await databaseClient.insert(schema.mediaOverride).values({
      id: 'override-title',
      mediaItemId: overridden,
      field: 'title',
      value: 'A chosen title',
    })

    expect(await revert('run-1')).toEqual({
      removed: 3,
      kept: 3,
      keptBy: { in_library: 1, media_override: 1, playlist_item: 1 },
    })
    expect(await runAlbums('run-1')).toEqual(
      [inLibrary, playlisted, overridden].sort(),
    )

    // Once nothing uses them, a second revert removes them too.
    await pool.query('update media_item set in_library = false where id = $1', [
      inLibrary,
    ])
    await pool.query("delete from playlist where id = 'playlist-ordinary'")
    await pool.query("delete from media_override where id = 'override-title'")
    expect(await revert('run-1')).toEqual({ removed: 3, kept: 0, keptBy: {} })
    expect(await dump({ all: false })).toEqual(beforeApply)
  })
})
