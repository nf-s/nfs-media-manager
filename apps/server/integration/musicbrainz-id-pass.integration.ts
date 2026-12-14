import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_ID_PASS_TASK,
  type MusicBrainzIdPassItemKind,
} from '@repo/schemas/musicbrainz-id-pass'
import { MusicBrainzLocalIdPassLookupResultSchema } from '@repo/schemas/musicbrainz-local-id-pass'
import { env } from '@/env'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  createMusicBrainzLocalFixture,
  fixtureExternalIds,
  fixtureMbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_id_pass_${randomUUID().replaceAll('-', '')}`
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

import { collectAlbumCsv } from '@/lib/album-import-candidates'
import { matchAlbumCandidates } from '@/services/album-imports'
import { resolveCatalogReferences } from '@/services/catalog-discoveries'
import { effectiveRecordingMbid } from '@/services/effective-recording-mbid'
import { createTaskJob } from '@/services/jobs'
import {
  persistMusicBrainzIdPassDecisions,
  revertMusicBrainzIdPassRun,
} from '@/services/musicbrainz-id-pass/persist'
import {
  coreSpotifyAlbumLinkType,
  decideMusicBrainzIdPassResolved,
  planMusicBrainzIdPassWindow,
  readMusicBrainzIdPassWindowLibrary,
  resolveMusicBrainzIdPassItems,
  type MusicBrainzIdPassPlan,
} from '@/services/musicbrainz-id-pass/plan'
import { createMusicBrainzIdPassReport } from '@/services/musicbrainz-id-pass/report'
import { openMusicBrainzIdPassSession } from '@/services/musicbrainz-id-pass/task'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 200-299). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`
const spotify = (n: number) => `PassAlbum${String(n).padStart(13, '0')}`

const ids = {
  artist: mb('fa', 1),
  credit: mb('fb', 1),
  group: {
    saltmarsh: mb('fc', 1),
    copper: mb('fc', 2),
    lantern: mb('fc', 3),
    hollow: mb('fc', 4),
    twinA: mb('fc', 5),
    twinB: mb('fc', 6),
    field: mb('fc', 7),
    second: mb('fc', 8),
  },
  release: {
    saltCd: mb('fd', 1),
    saltDigital: mb('fd', 2),
    copperDigital: mb('fd', 3),
    copperPromo: mb('fd', 4),
    lanternA: mb('fd', 5),
    lanternB: mb('fd', 6),
    lanternC: mb('fd', 7),
    hollow: mb('fd', 8),
    twinA: mb('fd', 9),
    twinB: mb('fd', 10),
    field: mb('fd', 11),
    second: mb('fd', 12),
  },
  spotify: {
    salt: spotify(1),
    copper: spotify(2),
    copperPromo: spotify(3),
    lanternTwice: spotify(4),
    lanternOnce: spotify(5),
    hollow: spotify(6),
    fieldCore: spotify(7),
    second: spotify(8),
    hollowLibrary: spotify(9),
  },
  deezer: { salt: '9200001', field: '9200002' },
  appleMusic: { salt: '9200003' },
  bleep: { salt: '9200004' },
}

const release = (
  id: number,
  gid: string,
  name: string,
  group: number,
  status: number,
  comment: string,
) =>
  `(${id}, '${gid}', '${name}', 200, ${group}, ${status}, null, null, '${comment}')`
const spotifyUrl = (id: string) => `https://open.spotify.com/album/${id}`

const extraSql = `
  insert into musicbrainz.release_status (id, name) values (200, 'Promotion');
  insert into musicbrainz.artist (id, gid, name, sort_name, type) values
    (200, '${ids.artist}', 'Orrin Vale', 'Vale, Orrin', 2);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (200, 'Orrin Vale', 1, '${ids.credit}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values (200, 0, 200, 'Orrin Vale', '');
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (200, '${ids.group.saltmarsh}', 'Saltmarsh Lines', 200, 1),
    (201, '${ids.group.copper}', 'Copper Weather', 200, 1),
    (202, '${ids.group.lantern}', 'Lantern Rooms', 200, 1),
    (203, '${ids.group.hollow}', 'Hollow Bells', 200, 1),
    (204, '${ids.group.twinA}', 'Twin Signals', 200, 1),
    (205, '${ids.group.twinB}', 'Twin Signals', 200, 1),
    (206, '${ids.group.field}', 'Field Notes', 200, 1),
    (207, '${ids.group.second}', 'Second Pressing', 200, 1);
  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, packaging, barcode, comment)
    values
    ${[
      release(200, ids.release.saltCd, 'Saltmarsh Lines', 200, 1, 'cd'),
      release(
        201,
        ids.release.saltDigital,
        'Saltmarsh Lines',
        200,
        1,
        'digital',
      ),
      release(202, ids.release.copperDigital, 'Copper Weather', 201, 1, ''),
      release(
        203,
        ids.release.copperPromo,
        'Copper Weather',
        201,
        200,
        'promo',
      ),
      release(204, ids.release.lanternA, 'Lantern Rooms', 202, 1, 'a'),
      release(205, ids.release.lanternB, 'Lantern Rooms', 202, 1, 'b'),
      release(206, ids.release.lanternC, 'Lantern Rooms', 202, 1, 'c'),
      release(207, ids.release.hollow, 'Hollow Bells', 203, 1, ''),
      release(208, ids.release.twinA, 'Twin Signals', 204, 1, ''),
      release(209, ids.release.twinB, 'Twin Signals', 205, 1, ''),
      release(210, ids.release.field, 'Field Notes', 206, 1, ''),
      release(211, ids.release.second, 'Second Pressing', 207, 1, ''),
    ].join(',\n')};
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    ${[200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211]
      .map(
        (id) =>
          `(${id}, ${id}, 1, ${id === 200 || id === 203 ? 1 : 2}, 0, '${mb('fe', id)}')`,
      )
      .join(', ')};
  insert into musicbrainz.url (id, gid, url) values
    (200, '${mb('ff', 200)}', '${spotifyUrl(ids.spotify.salt)}'),
    (201, '${mb('ff', 201)}', 'https://www.deezer.com/album/${ids.deezer.salt}'),
    (202, '${mb('ff', 202)}', '${spotifyUrl(ids.spotify.copper)}'),
    (203, '${mb('ff', 203)}', '${spotifyUrl(ids.spotify.copperPromo)}'),
    (204, '${mb('ff', 204)}', '${spotifyUrl(ids.spotify.lanternTwice)}'),
    (205, '${mb('ff', 205)}', '${spotifyUrl(ids.spotify.lanternOnce)}'),
    (206, '${mb('ff', 206)}', '${spotifyUrl(ids.spotify.hollow)}'),
    (207, '${mb('ff', 207)}', 'https://www.deezer.com/album/${ids.deezer.field}'),
    (208, '${mb('ff', 208)}', '${spotifyUrl(ids.spotify.second)}'),
    (209, '${mb('ff', 209)}', 'https://music.apple.com/xa/album/saltmarsh-lines/${ids.appleMusic.salt}'),
    (210, '${mb('ff', 210)}', 'https://bleep.com/release/${ids.bleep.salt}-saltmarsh-lines');
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (200, 1, 201, 200), (201, 1, 201, 201), (202, 1, 202, 202), (203, 1, 203, 203),
    (204, 1, 204, 204), (205, 1, 205, 204), (206, 1, 206, 205), (207, 1, 207, 206),
    (208, 1, 210, 207), (209, 1, 211, 208), (210, 1, 201, 209), (211, 1, 201, 210);
`

let fixture: MusicBrainzLocalFixture | undefined
let created = false

type Reference = {
  provider: string
  referenceType: string
  externalId: string
  metadata?: Record<string, unknown>
}

async function creditArtist(name: string) {
  const id = `artist-credit-${name.toLowerCase().replace(/[^a-z]+/g, '-')}`
  await databaseClient
    .insert(schema.artist)
    .values({ id, name })
    .onConflictDoNothing()
  return id
}

async function addAlbum(input: {
  id: string
  title: string
  artist: string
  inLibrary?: boolean
  spotifyUrl?: string
  references?: Reference[]
}) {
  await databaseClient.insert(schema.mediaItem).values({
    id: input.id,
    mediaType: 'album',
    slug: input.id,
    title: input.title,
    inLibrary: input.inLibrary ?? true,
  })
  await databaseClient
    .insert(schema.album)
    .values({ mediaItemId: input.id, spotifyUrl: input.spotifyUrl ?? null })
  await databaseClient.insert(schema.mediaCredit).values({
    mediaItemId: input.id,
    artistId: await creditArtist(input.artist),
    role: 'artist',
  })
  for (const [index, reference] of (input.references ?? []).entries())
    await databaseClient.insert(schema.providerReference).values({
      id: `${input.id}-ref-${index}`,
      mediaItemId: input.id,
      provider: reference.provider,
      referenceType: reference.referenceType,
      externalId: reference.externalId,
      metadata: {},
    })
}

const albums = {
  saltmarsh: 'album-saltmarsh',
  copper: 'album-copper',
  lantern: 'album-lantern',
  hollow: 'album-hollow',
  redirect: 'album-redirect',
  paper: 'album-paper',
  twin: 'album-twin',
  field: 'album-field',
  shadow: 'album-shadow',
  second: 'album-second',
}
const trackId = 'track-harbour'
const artistId = 'artist-fjord-catalog'

async function seedLibrary() {
  const group = (mbid: string): Reference[] => [
    {
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: mbid,
    },
  ]
  await addAlbum({
    id: albums.saltmarsh,
    title: 'Saltmarsh Lines',
    artist: 'Orrin Vale',
    references: group(ids.group.saltmarsh),
  })
  await addAlbum({
    id: albums.copper,
    title: 'Copper Weather',
    artist: 'Orrin Vale',
    references: group(ids.group.copper),
  })
  await addAlbum({
    id: albums.lantern,
    title: 'Lantern Rooms',
    artist: 'Orrin Vale',
    references: group(ids.group.lantern),
  })
  await addAlbum({
    id: albums.hollow,
    title: 'Hollow Bells',
    artist: 'Orrin Vale',
    spotifyUrl: spotifyUrl(ids.spotify.hollowLibrary),
    references: [
      ...group(ids.group.hollow),
      {
        provider: 'spotify',
        referenceType: 'album',
        externalId: ids.spotify.hollowLibrary,
      },
    ],
  })
  await addAlbum({
    id: albums.redirect,
    title: 'Glass Harbour',
    artist: 'Fjørd Æsthetik',
    references: group(fixtureMbids.redirect.releaseGroup),
  })
  await addAlbum({
    id: albums.paper,
    title: 'Paper Lanterns',
    artist: 'Strassenlicht',
  })
  await addAlbum({
    id: albums.twin,
    title: 'Twin Signals',
    artist: 'Orrin Vale',
  })
  await addAlbum({
    id: albums.field,
    title: 'Field Notes',
    artist: 'Orrin Vale',
    references: [
      {
        provider: 'musicbrainz-core',
        referenceType: 'release-group',
        externalId: ids.group.field,
      },
      {
        provider: 'musicbrainz-core',
        referenceType: 'spotify-album',
        externalId: ids.spotify.fieldCore,
      },
    ],
  })
  await addAlbum({
    id: albums.shadow,
    title: 'Low Tide Signals',
    artist: 'Fjørd Æsthetik',
    inLibrary: false,
    references: group(fixtureMbids.releaseGroup.lowTide),
  })
  await databaseClient.insert(schema.mediaItem).values({
    id: trackId,
    mediaType: 'track',
    slug: trackId,
    title: 'Harbour Lights',
  })
  await databaseClient
    .insert(schema.libraryTrack)
    .values({ mediaItemId: trackId, isrc: fixtureExternalIds.isrc })
  await databaseClient.insert(schema.mediaCredit).values({
    mediaItemId: trackId,
    artistId: await creditArtist('Fjørd Æsthetik'),
    role: 'artist',
  })
  await databaseClient.insert(schema.artist).values({
    id: artistId,
    name: 'Fjørd Æsthetik',
    catalogProvider: 'spotify',
    catalogExternalId: fixtureExternalIds.spotifyArtist,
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

type Reader = Parameters<typeof planMusicBrainzIdPassWindow>[0]

/** Plans one window of a kind on its own session of the local database. */
async function plan(
  reader: Reader,
  kind: MusicBrainzIdPassItemKind,
  runId = 'plan',
) {
  const session = await openMusicBrainzIdPassSession(local.url)
  try {
    return await planMusicBrainzIdPassWindow(reader, session, {
      runId,
      kind,
      after: null,
      limit: 100,
      nameFallback: false,
    })
  } finally {
    await session.end()
  }
}

async function persist(planned: MusicBrainzIdPassPlan, runId: string) {
  return databaseClient.transaction((tx) =>
    persistMusicBrainzIdPassDecisions(tx, planned.decisions, {
      runId,
      jobId: null,
      exportName: planned.exportName,
    }),
  )
}

async function run(runId: string) {
  const planned = {
    album: await plan(databaseClient, 'album', runId),
    track: await plan(databaseClient, 'track', runId),
    artist: await plan(databaseClient, 'artist', runId),
  }
  const written = {
    album: await persist(planned.album, runId),
    track: await persist(planned.track, runId),
    artist: await persist(planned.artist, runId),
  }
  return { planned, written }
}

function decision(planned: MusicBrainzIdPassPlan, id: string) {
  const found = planned.decisions.find((entry) => entry.id === id)
  if (!found) throw new Error(`No decision for ${id}`)
  return found
}

function selection(
  planned: MusicBrainzIdPassPlan,
  id: string,
  service: string,
  kind: string,
) {
  return decision(planned, id).selections.find(
    (entry) => entry.service === service && entry.kind === kind,
  )
}

type ItemReader = Pick<typeof databaseClient, 'select'>

async function references(itemId: string, reader: ItemReader = databaseClient) {
  return reader
    .select({
      provider: schema.providerReference.provider,
      referenceType: schema.providerReference.referenceType,
      externalId: schema.providerReference.externalId,
      metadata: schema.providerReference.metadata,
    })
    .from(schema.providerReference)
    .where(eq(schema.providerReference.mediaItemId, itemId))
}

async function passReferences(runId?: string) {
  return databaseClient
    .select({
      mediaItemId: schema.providerReference.mediaItemId,
      provider: schema.providerReference.provider,
      referenceType: schema.providerReference.referenceType,
      externalId: schema.providerReference.externalId,
    })
    .from(schema.providerReference)
    .where(
      runId
        ? sql`${schema.providerReference.metadata}->'musicBrainzLocal'->>'runId' = ${runId}`
        : sql`${schema.providerReference.metadata} ? 'musicBrainzLocal'`,
    )
    .orderBy(
      schema.providerReference.mediaItemId,
      schema.providerReference.provider,
      schema.providerReference.referenceType,
    )
}

async function evidence(
  where: { itemId?: string; runId?: string },
  reader: ItemReader = databaseClient,
) {
  return reader
    .select()
    .from(schema.musicBrainzLocalIdentity)
    .where(
      and(
        where.itemId
          ? sql`coalesce(${schema.musicBrainzLocalIdentity.mediaItemId}, ${schema.musicBrainzLocalIdentity.artistId}) = ${where.itemId}`
          : undefined,
        where.runId
          ? eq(schema.musicBrainzLocalIdentity.runId, where.runId)
          : undefined,
      ),
    )
}

async function albumSpotifyUrl(
  id: string,
  reader: ItemReader = databaseClient,
) {
  const [row] = await reader
    .select({ spotifyUrl: schema.album.spotifyUrl })
    .from(schema.album)
    .where(eq(schema.album.mediaItemId, id))
  return row?.spotifyUrl ?? null
}

const CountsSchema = z.array(
  z.object({
    refs: z.coerce.number(),
    albumUrls: z.coerce.number(),
    trackIds: z.coerce.number(),
    jobs: z.coerce.number(),
    items: z.coerce.number(),
    artists: z.coerce.number(),
  }),
)

/** Row counts of every table the pass can write, except its own evidence table. */
async function libraryCounts() {
  const [counts] = CountsSchema.parse(
    (
      await databaseClient.execute(sql`select
        (select count(*) from provider_reference) as refs,
        (select count(*) from album where spotify_url is not null) as "albumUrls",
        (select count(*) from library_track where spotify_track_id is not null) as "trackIds",
        (select count(*) from scrape_job) as jobs,
        (select count(*) from media_item) as items,
        (select count(*) from artist) as artists`)
    ).rows,
  )
  return counts
}

async function evidenceCount() {
  return (await evidence({})).length
}

const kinds = ['album', 'track', 'artist'] as const

/** Saltmarsh's Spotify album rows and the run that wrote each. */
async function saltmarshSpotify() {
  return z
    .array(z.object({ externalId: z.string(), runId: z.string().nullable() }))
    .parse(
      (
        await databaseClient.execute(sql`
          select external_id as "externalId", metadata->'musicBrainzLocal'->>'runId' as "runId"
          from provider_reference
          where media_item_id = ${albums.saltmarsh} and provider = 'spotify'
          order by external_id`)
      ).rows,
    )
}

const referenceKeys = (rows: Awaited<ReturnType<typeof passReferences>>) =>
  rows
    .map((row) =>
      JSON.stringify([
        row.mediaItemId,
        row.provider,
        row.referenceType,
        row.externalId,
      ]),
    )
    .sort()
/** Working IDs runs 1 and 3 wrote directly, before they were reverted. */
const directKeys = new Set<string>()

describe('MusicBrainz ID pass', () => {
  let first: Awaited<ReturnType<typeof run>> | undefined
  const firstRun = () => {
    if (!first) throw new Error('The first run did not complete')
    return first
  }

  it('plans read-only, writes nothing and runs before the evidence table exists', async () => {
    const before = await libraryCounts()
    const evidenceBefore = await evidenceCount()
    await databaseClient.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      for (const kind of kinds) await plan(tx, kind)
    })
    const rollback = new Error('Rolled back')
    await expect(
      databaseClient.transaction(async (tx) => {
        await tx.execute(sql`drop table musicbrainz_local_identity`)
        const planned = await plan(tx, 'album')
        expect(planned.decisions.length).toBeGreaterThan(0)
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(await libraryCounts()).toEqual(before)
    expect(await evidenceCount()).toBe(evidenceBefore)
  })

  it('decides the same from resolutions sent as JSON as the pass decides in-process', async () => {
    const session = await openMusicBrainzIdPassSession(local.url)
    try {
      for (const kind of kinds) {
        const window = {
          runId: 'plan',
          kind,
          after: null,
          limit: 100,
          nameFallback: false,
        }
        const read = await readMusicBrainzIdPassWindowLibrary(
          databaseClient,
          window,
        )
        const planned = await planMusicBrainzIdPassWindow(
          databaseClient,
          session,
          window,
        )
        const sent = MusicBrainzLocalIdPassLookupResultSchema.parse(
          JSON.parse(
            JSON.stringify({
              status: 'ok',
              elapsedMs: 0,
              ...(await resolveMusicBrainzIdPassItems(
                session,
                read.library.items,
                { recordingFacts: () => true },
              )),
            }),
          ),
        )
        if (sent.status !== 'ok') throw new Error('Not answered')
        expect(planned.decisions.length).toBeGreaterThan(0)
        expect(decideMusicBrainzIdPassResolved(window, read, sent)).toEqual(
          planned.decisions,
        )
      }
    } finally {
      await session.end()
    }
  })

  it('holds competing Spotify album claims as evidence', async () => {
    const rollback = new Error('Rolled back')
    const saltRival = 'album-salt-rival'
    const lanternRival = 'album-lantern-rival'
    const copperOwner = 'album-copper-owner'
    const fieldOwner = 'album-field-owner'
    const oldCopper = spotify(98)
    await expect(
      databaseClient.transaction(async (tx) => {
        const fixtureIds = [saltRival, lanternRival, copperOwner, fieldOwner]
        await tx.insert(schema.mediaItem).values(
          fixtureIds.map((id) => ({
            id,
            mediaType: 'album',
            slug: id,
            title: id,
            inLibrary: false,
            metadata: id === fieldOwner ? { legacyHidden: true } : {},
          })),
        )
        await tx
          .insert(schema.album)
          .values(fixtureIds.map((mediaItemId) => ({ mediaItemId })))
        await tx.insert(schema.providerReference).values([
          {
            id: `${saltRival}-group`,
            mediaItemId: saltRival,
            provider: 'musicbrainz',
            referenceType: 'release-group',
            externalId: ids.group.saltmarsh,
          },
          {
            id: `${lanternRival}-group`,
            mediaItemId: lanternRival,
            provider: 'musicbrainz',
            referenceType: 'release-group',
            externalId: ids.group.lantern,
          },
          {
            id: 'earlier-copper-pass-reference',
            mediaItemId: albums.copper,
            provider: 'spotify',
            referenceType: 'album',
            externalId: oldCopper,
            metadata: {
              musicBrainzLocal: {
                runId: 'earlier-window',
                columns: ['album.spotify_url'],
              },
            },
          },
        ])
        await tx
          .update(schema.album)
          .set({ spotifyUrl: spotifyUrl(oldCopper) })
          .where(eq(schema.album.mediaItemId, albums.copper))
        const planned = await plan(tx, 'album')
        expect(
          selection(planned, albums.copper, 'spotify', 'album'),
        ).toMatchObject({
          state: 'replaced',
          value: ids.spotify.copper,
        })
        const apply = (runId: string, itemIds: string[]) =>
          persistMusicBrainzIdPassDecisions(
            tx,
            itemIds.map((id) => decision(planned, id)),
            { runId, jobId: null, exportName: planned.exportName },
          )

        // The existing owners were recorded after the plan, under different
        // accepted spellings. Neither owner is in the pass's window.
        await tx.insert(schema.providerReference).values({
          id: `${copperOwner}-legacy`,
          mediaItemId: copperOwner,
          provider: 'lastfm',
          referenceType: 'spotify',
          externalId: `spotify:album:${ids.spotify.copper}`,
        })
        await tx
          .update(schema.album)
          .set({ spotifyUrl: spotifyUrl(ids.spotify.fieldCore) })
          .where(eq(schema.album.mediaItemId, fieldOwner))

        expect(
          await apply('conflicting-window', [
            albums.saltmarsh,
            saltRival,
            albums.copper,
            albums.field,
            albums.lantern,
          ]),
        ).toMatchObject({ blocked: 4, columns: 1, superseded: 0 })
        expect(await apply('later-window', [lanternRival])).toMatchObject({
          blocked: 1,
          columns: 0,
          references: 0,
        })

        const blocked = [
          [albums.saltmarsh, ids.spotify.salt],
          [saltRival, ids.spotify.salt],
          [albums.copper, ids.spotify.copper],
          [albums.field, ids.spotify.fieldCore],
          [lanternRival, ids.spotify.lanternTwice],
        ]
        for (const [mediaItemId, value] of blocked) {
          const expectedIds = mediaItemId === albums.copper ? [oldCopper] : []
          expect(
            (await references(mediaItemId, tx))
              .filter((reference) => reference.provider === 'spotify')
              .map((reference) => reference.externalId),
          ).toEqual(expectedIds)
          expect(await albumSpotifyUrl(mediaItemId, tx)).toBe(
            mediaItemId === albums.copper ? spotifyUrl(oldCopper) : null,
          )
          expect(await evidence({ itemId: mediaItemId }, tx)).toContainEqual(
            expect.objectContaining({ service: 'spotify', value }),
          )
        }
        expect(await references(albums.saltmarsh, tx)).toContainEqual(
          expect.objectContaining({
            provider: 'deezer',
            externalId: ids.deezer.salt,
          }),
        )
        throw rollback
      }),
    ).rejects.toBe(rollback)
  })

  it('writes working IDs from the release that holds them, in the selection order', async () => {
    first = await run('run-1')
    const { planned } = first

    // (1) The only Spotify and Deezer IDs are on the digital release.
    expect(
      selection(planned.album, albums.saltmarsh, 'spotify', 'album'),
    ).toMatchObject({
      state: 'new',
      value: ids.spotify.salt,
      decidedBy: 'only',
    })
    expect(await references(albums.saltmarsh)).toContainEqual({
      provider: 'spotify',
      referenceType: 'album',
      externalId: ids.spotify.salt,
      metadata: {
        musicBrainzLocal: expect.objectContaining({
          runId: 'run-1',
          basis: 'id',
          entity: { entityType: 'release-group', mbid: ids.group.saltmarsh },
          source: { entityType: 'release', mbid: ids.release.saltDigital },
          decidedBy: 'only',
          columns: ['album.spotify_url'],
        }),
      },
    })
    // Allow-listed services become working IDs; Bleep stays evidence only.
    const saltmarsh = await references(albums.saltmarsh)
    for (const [provider, externalId] of [
      ['deezer', ids.deezer.salt],
      ['applemusic', ids.appleMusic.salt],
    ])
      expect(saltmarsh).toContainEqual(
        expect.objectContaining({
          provider,
          referenceType: 'album',
          externalId,
        }),
      )
    expect(
      selection(planned.album, albums.saltmarsh, 'bleep', 'release'),
    ).toMatchObject({ state: 'new', value: ids.bleep.salt })
    expect(
      saltmarsh.filter((reference) => reference.provider === 'bleep'),
    ).toEqual([])
    expect(await evidence({ itemId: albums.saltmarsh })).toContainEqual(
      expect.objectContaining({
        service: 'bleep',
        kind: 'release',
        value: ids.bleep.salt,
      }),
    )
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBe(
      spotifyUrl(ids.spotify.salt),
    )
    expect(await evidence({ itemId: albums.saltmarsh })).toContainEqual(
      expect.objectContaining({
        runId: 'run-1',
        itemKind: 'album',
        basis: 'id',
        entityType: 'release-group',
        entityMbid: ids.group.saltmarsh,
        service: 'spotify',
        kind: 'album',
        value: ids.spotify.salt,
        sourceType: 'release',
        sourceMbid: ids.release.saltDigital,
        ended: false,
      }),
    )

    // (2) Official beats a promotional release; then the most linked value wins.
    expect(
      selection(planned.album, albums.copper, 'spotify', 'album'),
    ).toMatchObject({
      state: 'new',
      value: ids.spotify.copper,
      decidedBy: 'official',
    })
    expect(
      selection(planned.album, albums.lantern, 'spotify', 'album'),
    ).toMatchObject({
      state: 'new',
      value: ids.spotify.lanternTwice,
      decidedBy: 'most-linked',
    })
    expect(await references(albums.lantern)).toContainEqual(
      expect.objectContaining({
        provider: 'spotify',
        referenceType: 'album',
        externalId: ids.spotify.lanternTwice,
      }),
    )

    // (3) A different library Spotify ID stays and is reported.
    expect(
      selection(planned.album, albums.hollow, 'spotify', 'album'),
    ).toMatchObject({
      state: 'conflict',
      value: null,
      heldValues: [ids.spotify.hollowLibrary],
    })
    expect(
      (await references(albums.hollow)).filter(
        (reference) => reference.provider === 'spotify',
      ),
    ).toEqual([
      {
        provider: 'spotify',
        referenceType: 'album',
        externalId: ids.spotify.hollowLibrary,
        metadata: {},
      },
    ])
    expect(await albumSpotifyUrl(albums.hollow)).toBe(
      spotifyUrl(ids.spotify.hollowLibrary),
    )
    const report = createMusicBrainzIdPassReport()
    report.add(planned.album)
    report.add(planned.track)
    report.add(planned.artist)
    const result = report.result(0)
    expect(result.selections.evidenceOnly['album bleep/release']).toMatchObject(
      { states: { new: { owned: 1, shadow: 0 } } },
    )
    expect(result.selections.workingIds['album bleep/release']).toBeUndefined()
    expect(
      result.selections.workingIds['album applemusic/album'],
    ).toMatchObject({ states: { new: { owned: 1, shadow: 0 } } })
    // Saltmarsh, Copper, Lantern, the redirected group, Paper Lanterns
    // (its group MBID) and Field Notes gain IDs; Hollow, Twin and the shadow
    // (whose group links nothing) do not.
    expect(result.kinds.album?.itemsGainingWorkingIds).toEqual({
      owned: 6,
      shadow: 0,
    })
    // Paper Lanterns and Twin Signals hold no ID; Hollow Bells holds two.
    expect(result.kinds.album?.heldIdentities).toEqual({
      none: { owned: 2, shadow: 0 },
      one: { owned: 5, shadow: 1 },
      several: { owned: 1, shadow: 0 },
    })
    expect(
      result.conflicts.libraryNotCandidate['album spotify/album'],
    ).toMatchObject({
      count: 1,
      examples: [
        {
          id: albums.hollow,
          title: 'Hollow Bells',
          artist: 'Orrin Vale',
          held: [ids.spotify.hollowLibrary],
          candidates: [ids.spotify.hollow],
        },
      ],
    })

    // (4) A redirected release-group MBID identifies the current group.
    expect(decision(planned.album, albums.redirect)).toMatchObject({
      basis: 'id',
      identity: {
        target: {
          entityType: 'release-group',
          mbid: fixtureMbids.releaseGroup.glassHarbour,
        },
      },
    })
    expect(await references(albums.redirect)).toContainEqual(
      expect.objectContaining({
        provider: 'spotify',
        referenceType: 'album',
        externalId: fixtureExternalIds.spotifyDigitalAlbum,
      }),
    )

    // (5) A letter-folded credit and its title identify an album without IDs.
    expect(decision(planned.album, albums.paper)).toMatchObject({
      basis: 'name',
      identity: {
        input: null,
        target: { mbid: fixtureMbids.releaseGroup.paperLanterns },
      },
    })
    const paper = await evidence({ itemId: albums.paper })
    expect(paper.length).toBeGreaterThan(0)
    expect(paper.every((row) => row.basis === 'name')).toBe(true)
    expect(paper.every((row) => row.matchInput === null)).toBe(true)

    // (6) Two groups share the artist and title: nothing is matched.
    expect(decision(planned.album, albums.twin)).toMatchObject({
      unresolved: 'ambiguous-name',
      identity: null,
    })
    expect(await evidence({ itemId: albums.twin })).toEqual([])
    expect(await references(albums.twin)).toEqual([])

    // (10) Core's Spotify album becomes the album's findable working ID.
    expect(
      selection(planned.album, albums.field, 'spotify', 'album'),
    ).toMatchObject({
      state: 'new',
      value: ids.spotify.fieldCore,
      candidate: { linkType: coreSpotifyAlbumLinkType },
    })
    expect(result.coreSpotifyAlbums).toEqual({
      rows: 1,
      albums: 1,
      albumsGainingSpotifyId: 1,
    })

    // (12) A shadow album, a track and an artist each resolve.
    expect(decision(planned.album, albums.shadow)).toMatchObject({
      inLibrary: false,
      basis: 'id',
      identity: { target: { mbid: fixtureMbids.releaseGroup.lowTide } },
    })
    expect((await evidence({ itemId: albums.shadow })).length).toBeGreaterThan(
      0,
    )
    expect(decision(planned.track, trackId)).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: fixtureMbids.recording.harbourLights } },
    })
    const [track] = await databaseClient
      .select({ spotifyTrackId: schema.libraryTrack.spotifyTrackId })
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, trackId))
    expect(track?.spotifyTrackId).toBe(fixtureExternalIds.spotifyTrack)
    const [recording] = z
      .array(z.object({ mbid: z.string().nullable() }))
      .parse(
        (
          await databaseClient.execute(
            sql`select ${effectiveRecordingMbid(sql`${trackId}`)} as mbid`,
          )
        ).rows,
      )
    expect(recording?.mbid).toBe(fixtureMbids.recording.harbourLights)
    expect(decision(planned.artist, artistId)).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: fixtureMbids.artist.fjord } },
    })
    expect(await evidence({ itemId: artistId })).toContainEqual(
      expect.objectContaining({
        itemKind: 'artist',
        artistId,
        mediaItemId: null,
        entityMbid: fixtureMbids.artist.fjord,
      }),
    )
    expect(result.kinds.artist?.nameNotAccepted.artists).toBeGreaterThan(0)
  })

  it('makes a written ID visible to the Spotify album lookup and the album import', async () => {
    firstRun()
    for (const { album, value } of [
      { album: albums.saltmarsh, value: ids.spotify.salt },
      { album: albums.field, value: ids.spotify.fieldCore },
    ]) {
      const found = await databaseClient.transaction((tx) =>
        resolveCatalogReferences(tx, [
          {
            kind: 'album',
            title: 'Unrelated title',
            provider: 'spotify',
            referenceType: 'spotify',
            externalId: value,
          },
        ]),
      )
      expect([...(found.get(value)?.references ?? [])]).toEqual([album])
    }
    const imported = collectAlbumCsv({
      format: 'album-csv',
      fileName: 'albums.csv',
      content: `title,artist,spotify\nUnrelated Title,Unrelated Artist,${ids.spotify.salt}`,
    })
    expect(
      await matchAlbumCandidates(imported.records, databaseClient),
    ).toEqual([{ id: albums.saltmarsh, error: null }])
  })

  it('writes nothing on a second run, with the same or a new run ID', async () => {
    const { planned } = firstRun()
    const before = await libraryCounts()
    const evidenceBefore = await evidenceCount()
    for (const kind of kinds)
      expect(await persist(planned[kind], 'run-1')).toEqual({
        evidence: 0,
        references: 0,
        columns: 0,
        superseded: 0,
        clearedColumns: 0,
        referencesKeptAsLibrary: 0,
        stale: 0,
        blocked: 0,
      })
    const again = await run('run-2')
    for (const kind of kinds)
      expect(again.written[kind]).toMatchObject({
        evidence: 0,
        references: 0,
        columns: 0,
        superseded: 0,
      })
    expect(
      selection(again.planned.album, albums.saltmarsh, 'spotify', 'album'),
    ).toMatchObject({ state: 'kept', value: ids.spotify.salt })
    expect(await libraryCounts()).toEqual(before)
    expect(await evidenceCount()).toBe(evidenceBefore)
  })

  it('reverts exactly one run', async () => {
    const runOne = await passReferences('run-1')
    await addAlbum({
      id: albums.second,
      title: 'Second Pressing',
      artist: 'Orrin Vale',
      references: [
        {
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: ids.group.second,
        },
      ],
    })
    const third = await run('run-3')
    expect(third.written.album.references).toBeGreaterThan(0)
    const runThree = await passReferences('run-3')
    expect(new Set(runThree.map((row) => row.mediaItemId))).toEqual(
      new Set([albums.second]),
    )
    const evidenceOne = (await evidence({ runId: 'run-1' })).length
    for (const key of referenceKeys([...runOne, ...runThree]))
      directKeys.add(key)

    const removed = await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'run-1'),
    )
    expect(removed).toEqual({
      evidence: evidenceOne,
      evidenceKept: 0,
      references: runOne.length,
      // Saltmarsh, Copper, Lantern, the redirected group and Field Notes, and the track.
      columns: 6,
      restored: 0,
      restoredColumns: 0,
      referencesKeptAsLibrary: 0,
    })
    expect(await passReferences('run-1')).toEqual([])
    expect(await evidence({ runId: 'run-1' })).toEqual([])
    expect(await passReferences('run-3')).toEqual(runThree)
    expect((await evidence({ runId: 'run-3' })).length).toBeGreaterThan(0)
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBeNull()
    expect(await albumSpotifyUrl(albums.second)).toBe(
      spotifyUrl(ids.spotify.second),
    )
    expect(await albumSpotifyUrl(albums.hollow)).toBe(
      spotifyUrl(ids.spotify.hollowLibrary),
    )
    expect(await references(albums.hollow)).toHaveLength(2)
    expect(await references(albums.field)).toHaveLength(2)
    const [track] = await databaseClient
      .select({
        spotifyTrackId: schema.libraryTrack.spotifyTrackId,
        isrc: schema.libraryTrack.isrc,
      })
      .from(schema.libraryTrack)
      .where(eq(schema.libraryTrack.mediaItemId, trackId))
    expect(track).toEqual({
      spotifyTrackId: null,
      isrc: fixtureExternalIds.isrc,
    })
    await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'run-3'),
    )
    expect(await passReferences()).toEqual([])
  })

  it('writes the same rows through a task job, marked with the job', async () => {
    expect(directKeys.size).toBeGreaterThan(0)
    const jobs: string[] = []
    for (const kind of kinds) {
      const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
        taskOptions: {
          runId: 'run-job',
          kind,
          after: null,
          limit: 100,
          nameFallback: false,
          batchId: 'run-job',
        },
      })
      expect(job).toMatchObject({
        status: 'succeeded',
        provider: 'musicbrainz',
        options: { task: MUSICBRAINZ_ID_PASS_TASK, kind, next: null },
      })
      jobs.push(job.id)
    }
    const albumJob = jobs[0]
    const written = await references(albums.saltmarsh)
    expect(written).toContainEqual(
      expect.objectContaining({
        provider: 'spotify',
        referenceType: 'album',
        externalId: ids.spotify.salt,
        metadata: {
          musicBrainzLocal: expect.objectContaining({
            runId: 'run-job',
            jobId: albumJob,
          }),
        },
      }),
    )
    const rows = await evidence({ runId: 'run-job' })
    expect(rows.length).toBeGreaterThan(0)
    expect(
      rows
        .filter((row) => row.itemKind === 'album')
        .every((row) => row.jobId === albumJob),
    ).toBe(true)
    // The same working IDs as the direct runs 1 and 3 wrote.
    expect(referenceKeys(await passReferences('run-job'))).toEqual(
      [...directKeys].sort(),
    )
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBe(
      spotifyUrl(ids.spotify.salt),
    )
  })

  it("replaces only the pass's own earlier ID and the column it filled", async () => {
    const earlier = spotify(99)
    await databaseClient.execute(sql`
      update provider_reference set external_id = ${earlier}
      where media_item_id = ${albums.saltmarsh} and provider = 'spotify'
        and metadata ? 'musicBrainzLocal'`)
    await databaseClient
      .update(schema.album)
      .set({ spotifyUrl: spotifyUrl(earlier) })
      .where(eq(schema.album.mediaItemId, albums.saltmarsh))
    const planned = await plan(databaseClient, 'album', 'run-replace')
    expect(
      selection(planned, albums.saltmarsh, 'spotify', 'album'),
    ).toMatchObject({
      state: 'replaced',
      value: ids.spotify.salt,
      heldValues: [earlier],
    })
    expect(await persist(planned, 'run-replace')).toMatchObject({
      references: 1,
      superseded: 1,
      clearedColumns: 1,
      columns: 1,
    })
    expect(await saltmarshSpotify()).toEqual([
      { externalId: ids.spotify.salt, runId: 'run-replace' },
    ])
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBe(
      spotifyUrl(ids.spotify.salt),
    )
    const [row] = (await references(albums.saltmarsh)).filter(
      (reference) => reference.provider === 'spotify',
    )
    expect(row?.metadata).toMatchObject({
      musicBrainzLocal: {
        supersedes: [
          {
            externalId: earlier,
            columns: ['album.spotify_url'],
            metadata: {
              musicBrainzLocal: expect.objectContaining({ runId: 'run-job' }),
            },
          },
        ],
      },
    })
  })

  it('reverting the replacing run restores the ID and column it replaced', async () => {
    const earlier = spotify(99)
    const removed = await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'run-replace'),
    )
    expect(removed).toMatchObject({
      references: 1,
      columns: 1,
      restored: 1,
      restoredColumns: 1,
    })
    expect(await saltmarshSpotify()).toEqual([
      { externalId: earlier, runId: 'run-job' },
    ])
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBe(spotifyUrl(earlier))
    // The pass replaces it again for the next test.
    const planned = await plan(databaseClient, 'album', 'run-replace')
    expect(await persist(planned, 'run-replace')).toMatchObject({
      superseded: 1,
    })
  })

  it('reverting the earlier run keeps the later ID, its evidence and IDs the library also holds', async () => {
    // Copper: the app also holds the ID under the legacy spelling.
    await databaseClient.insert(schema.providerReference).values({
      id: 'app-legacy-copper',
      mediaItemId: albums.copper,
      provider: 'lastfm',
      referenceType: 'spotify',
      externalId: ids.spotify.copper,
      metadata: {},
    })
    // Lantern: a catalog observation of the album names the ID.
    await databaseClient.insert(schema.catalogObservation).values({
      id: 'app-observation-lantern',
      mediaItemId: albums.lantern,
      targetKind: 'album',
      targetId: albums.lantern,
      provider: 'spotify',
      operation: 'search',
      details: { albumId: ids.spotify.lanternTwice },
    })
    // Redirect: the app's no-op insert onto the pass's row leaves no trace.
    await databaseClient
      .insert(schema.providerReference)
      .values({
        id: 'app-noop-redirect',
        mediaItemId: albums.redirect,
        provider: 'spotify',
        referenceType: 'album',
        externalId: fixtureExternalIds.spotifyDigitalAlbum,
        metadata: {},
      })
      .onConflictDoNothing()
    // A changed rule cannot move IDs the library also holds.
    const planned = await plan(databaseClient, 'album', 'run-check')
    for (const album of [albums.copper, albums.lantern])
      expect(selection(planned, album, 'spotify', 'album')).toMatchObject({
        state: 'confirmed',
      })
    expect(
      selection(planned, albums.redirect, 'spotify', 'album'),
    ).toMatchObject({ state: 'kept' })

    const removed = await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'run-job'),
    )
    expect(removed).toMatchObject({ referencesKeptAsLibrary: 2, restored: 0 })
    expect(removed.evidenceKept).toBeGreaterThan(0)
    // The later run's ID, column and backing evidence stay.
    expect(await saltmarshSpotify()).toEqual([
      { externalId: ids.spotify.salt, runId: 'run-replace' },
    ])
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBe(
      spotifyUrl(ids.spotify.salt),
    )
    expect(await evidence({ itemId: albums.saltmarsh })).toContainEqual(
      expect.objectContaining({
        runId: 'run-job',
        service: 'spotify',
        kind: 'album',
        value: ids.spotify.salt,
      }),
    )
    // IDs the library also holds stay, unmarked, with their columns.
    for (const { album, value } of [
      { album: albums.copper, value: ids.spotify.copper },
      { album: albums.lantern, value: ids.spotify.lanternTwice },
    ]) {
      expect(await references(album)).toContainEqual({
        provider: 'spotify',
        referenceType: 'album',
        externalId: value,
        metadata: expect.not.objectContaining({
          musicBrainzLocal: expect.anything(),
        }),
      })
      expect(await albumSpotifyUrl(album)).toBe(spotifyUrl(value))
    }
    // Without independent evidence the row goes (the documented limit).
    expect(
      (await references(albums.redirect)).filter(
        (reference) => reference.provider === 'spotify',
      ),
    ).toEqual([])
    expect(await albumSpotifyUrl(albums.redirect)).toBeNull()

    const later = await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'run-replace'),
    )
    expect(later).toMatchObject({ references: 1, restored: 0 })
    expect(await saltmarshSpotify()).toEqual([])
    expect(await albumSpotifyUrl(albums.saltmarsh)).toBeNull()
  })
})
