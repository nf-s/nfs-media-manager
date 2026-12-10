import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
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
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_id_pass_held_${randomUUID().replaceAll('-', '')}`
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

import { createTaskJob } from '@/services/jobs'
import { revertMusicBrainzIdPassRun } from '@/services/musicbrainz-id-pass/persist'
import {
  decideMusicBrainzIdPassResolved,
  decideMusicBrainzIdPassWindow,
  planMusicBrainzIdPassDryRun,
  planMusicBrainzIdPassWindow,
  readMusicBrainzIdPassWindowLibrary,
  resolveMusicBrainzIdPassItems,
  type MusicBrainzIdPassPlan,
  type MusicBrainzIdPassPlanWindow,
} from '@/services/musicbrainz-id-pass/plan'
import { createMusicBrainzIdPassReport } from '@/services/musicbrainz-id-pass/report'
import { openMusicBrainzIdPassSession } from '@/services/musicbrainz-id-pass/task'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 400 and up). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`

const recordings = {
  kite: mb('6c', 1),
  kiteClean: mb('6c', 2),
  boat: mb('6c', 3),
  boatTwin: mb('6c', 4),
  chapter: mb('6c', 5),
  coat: mb('6c', 6),
  coatExplicit: mb('6c', 7),
  roadA: mb('6c', 8),
  roadB: mb('6c', 9),
  roadHeld: mb('6c', 10),
  plain: mb('6c', 11),
}
const artistsMb = { junoA: mb('6d', 1), junoB: mb('6d', 2) }
const isrcs = {
  kite: 'XXHLD2600001',
  boat: 'XXHLD2600002',
  coat: 'XXHLD2600003',
  road: 'XXHLD2600004',
  plain: 'XXHLD2600005',
}
const spotify = {
  kite: 'SonoKiteTrack000000001',
  kiteByIsrc: 'SonoKiteTrack000000002',
  juno: 'JunoHaldeSpotify000001',
  plain: 'PlainLarkTrack00000001',
}

const extraSql = `
  insert into musicbrainz.artist (id, gid, name, sort_name, type) values
    (400, '${mb('6d', 9)}', 'Ondine Ferro', 'Ferro, Ondine', 2),
    (401, '${artistsMb.junoA}', 'Juno Halde', 'Halde, Juno', 2),
    (402, '${artistsMb.junoB}', 'Juno Halde', 'Halde, Juno', 2);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (400, 'Ondine Ferro', 1, '${mb('6e', 1)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values (400, 0, 400, 'Ondine Ferro', '');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length, comment) values
    (400, '${recordings.kite}', 'Night Kite', 400, 200000, ''),
    (401, '${recordings.kiteClean}', 'Night Kite', 400, 200000, 'clean'),
    (402, '${recordings.boat}', 'Paper Boat', 400, 210000, ''),
    (403, '${recordings.boatTwin}', 'Paper Boat', 400, 211000, ''),
    (404, '${recordings.chapter}', 'Chapter Four', 400, 600000, ''),
    (405, '${recordings.coat}', 'Glass Coat', 400, 190000, ''),
    (406, '${recordings.coatExplicit}', 'Glass Coat', 400, 190000, 'explicit'),
    (407, '${recordings.roadA}', 'Salt Road', 400, null, ''),
    (408, '${recordings.roadB}', 'Salt Road', 400, null, ''),
    (409, '${recordings.roadHeld}', 'Salt Road', 400, null, ''),
    (410, '${recordings.plain}', 'Plain Lark', 400, 180000, '');
  insert into musicbrainz.isrc (id, recording, isrc) values
    (400, 400, '${isrcs.kite}'), (401, 401, '${isrcs.kite}'),
    (402, 402, '${isrcs.boat}'), (403, 403, '${isrcs.boat}'), (404, 404, '${isrcs.boat}'),
    (405, 405, '${isrcs.coat}'), (406, 406, '${isrcs.coat}'),
    (407, 407, '${isrcs.road}'), (408, 408, '${isrcs.road}'), (409, 410, '${isrcs.plain}');
  insert into musicbrainz.url (id, gid, url) values
    (400, '${mb('6f', 1)}', 'https://open.spotify.com/artist/${spotify.juno}'),
    (401, '${mb('6f', 2)}', 'https://open.spotify.com/track/${spotify.plain}');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (400, 4, 0, false), (401, 5, 0, false);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (400, 400, 401, 400), (401, 400, 402, 400);
  insert into musicbrainz.l_recording_url (id, link, entity0, entity1) values
    (400, 401, 410, 401);
`

const tracks = {
  sonovault: 'track-held-sonovault',
  sonovaultByIsrc: 'track-held-sonovault-isrc',
  duplicate: 'track-held-duplicate',
  version: 'track-held-version',
  contradicted: 'track-held-contradicted',
  /** Identified by its ISRC alone; a full pass gives it working IDs. */
  plain: 'track-held-plain',
}
const artistId = 'artist-held-juno'

let fixture: MusicBrainzLocalFixture | undefined
let created = false

async function addTrack(input: {
  id: string
  title: string
  isrc: string
  durationSec?: number
  spotifyTrackId?: string
}) {
  await databaseClient.insert(schema.mediaItem).values({
    id: input.id,
    mediaType: 'track',
    slug: input.id,
    title: input.title,
  })
  await databaseClient.insert(schema.libraryTrack).values({
    mediaItemId: input.id,
    isrc: input.isrc,
    durationSec: input.durationSec ?? null,
    spotifyTrackId: input.spotifyTrackId ?? null,
  })
}

/** A verified Sonovault recording from a lookup by Spotify track ID or by ISRC. */
async function addSonovault(
  trackId: string,
  recording: string,
  input: { type: 'spotify_id' | 'isrc'; value: string },
) {
  await databaseClient.insert(schema.providerReference).values({
    id: `${trackId}-sonovault`,
    mediaItemId: trackId,
    provider: 'sonovault',
    referenceType: 'musicbrainz-recording',
    externalId: recording,
    metadata: { verified: true, inputType: input.type },
  })
  await databaseClient.insert(schema.sonovaultTrackLookup).values({
    mediaItemId: trackId,
    inputType: input.type,
    input: input.value,
    status: 'matched',
    verified: true,
    lookedUpAt: new Date('2026-12-01T00:00:00Z'),
  })
}

/** Two scrobbles of the track, both carrying the recording MBID. */
async function addScrobbles(trackId: string, recording: string) {
  const name = {
    username: 'listener',
    artistKey: 'ondine ferro',
    trackKey: trackId,
  }
  await databaseClient.insert(schema.lastfmTrackSource).values({
    ...name,
    trackMediaItemId: trackId,
  })
  for (const day of [1, 2])
    await databaseClient.insert(schema.lastfmScrobble).values({
      ...name,
      id: `${trackId}-scrobble-${String(day)}`,
      listenedAt: new Date(`2026-11-0${String(day)}T00:00:00Z`),
      artistName: 'Ondine Ferro',
      trackName: trackId,
      trackMbid: recording,
    })
}

async function seedLibrary() {
  await addTrack({
    id: tracks.sonovault,
    title: 'Night Kite',
    isrc: isrcs.kite,
    spotifyTrackId: spotify.kite,
  })
  await addSonovault(tracks.sonovault, recordings.kite, {
    type: 'spotify_id',
    value: spotify.kite,
  })
  await addTrack({
    id: tracks.sonovaultByIsrc,
    title: 'Night Kite',
    isrc: isrcs.kite,
    spotifyTrackId: spotify.kiteByIsrc,
  })
  await addSonovault(tracks.sonovaultByIsrc, recordings.kite, {
    type: 'isrc',
    value: isrcs.kite,
  })
  await addTrack({
    id: tracks.duplicate,
    title: 'Paper Boat',
    isrc: isrcs.boat,
    durationSec: 210,
  })
  await addScrobbles(tracks.duplicate, recordings.boat)
  await addTrack({
    id: tracks.version,
    title: 'Glass Coat',
    isrc: isrcs.coat,
    durationSec: 190,
  })
  await addScrobbles(tracks.version, recordings.coat)
  await addTrack({
    id: tracks.contradicted,
    title: 'Salt Road',
    isrc: isrcs.road,
  })
  await addScrobbles(tracks.contradicted, recordings.roadHeld)
  await addTrack({ id: tracks.plain, title: 'Plain Lark', isrc: isrcs.plain })
  await databaseClient.insert(schema.artist).values({
    id: artistId,
    name: 'Juno Halde',
    catalogProvider: 'spotify',
    catalogExternalId: spotify.juno,
  })
  await pool.query(
    `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
      values ('snapshot-juno-lastfm', $1, 'lastfm', '{}', $2)`,
    [artistId, JSON.stringify({ externalId: artistsMb.junoB })],
  )
  await pool.query(
    `insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
      values ($1, 'lastfm', 'snapshot-juno-lastfm')`,
    [artistId],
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
}, 60000)

afterAll(async () => {
  await fixture?.end()
  await pool.end()
  if (created) await admin.query(`drop database if exists ${database}`)
  await admin.end()
})

/** Plans tracks and artists in a read-only transaction, as the dry run does. */
async function plan(heldMbid: boolean) {
  const session = await openMusicBrainzIdPassSession(local.url)
  const report = createMusicBrainzIdPassReport({ heldMbid })
  try {
    const kinds: MusicBrainzIdPassItemKind[] = ['track', 'artist']
    const planned = await databaseClient.transaction(async (tx) => {
      await tx.execute(
        sql`set transaction isolation level repeatable read, read only`,
      )
      const windows = []
      for (const kind of kinds) {
        const window = await planMusicBrainzIdPassWindow(tx, session, {
          runId: 'plan',
          kind,
          after: null,
          limit: 100,
          nameFallback: false,
          heldMbid,
        })
        report.add(window)
        windows.push(window)
      }
      return windows
    })
    const decisions = new Map(
      planned.flatMap((window) =>
        window.decisions.map((decision) => [decision.id, decision]),
      ),
    )
    return { decisions, report: report.result(0) }
  } finally {
    await session.end()
  }
}

/** Every row a run of the pass can write or remove, apart from jobs. */
async function dump() {
  const rows = async (table: string, order: string) =>
    (
      await pool.query(
        `select to_jsonb(t) - 'created_at' - 'updated_at' as row from ${table} t order by ${order}`,
      )
    ).rows
  return {
    references: await rows('provider_reference', 'id'),
    tracks: await rows('library_track', 'media_item_id'),
    evidence: await rows('musicbrainz_local_identity', 'id'),
  }
}

describe('MusicBrainz ID pass held-MBID rule', () => {
  it('leaves ambiguous items unresolved and the report unchanged without the flag', async () => {
    const { decisions, report } = await plan(false)
    for (const id of [
      tracks.sonovault,
      tracks.duplicate,
      tracks.version,
      tracks.contradicted,
      artistId,
    ]) {
      expect(decisions.get(id)).toMatchObject({
        basis: null,
        unresolved: 'ambiguous-id',
      })
      expect(decisions.get(id)).not.toHaveProperty('heldMbid')
    }
    expect(report).not.toHaveProperty('heldMbid')
    // A full pass writes working IDs for the track its ISRC identifies.
    expect(decisions.get(tracks.plain)).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: recordings.plain } },
    })
    expect(report.writes).toMatchObject({ workingIds: 2, nativeColumns: 1 })
    expect(report.kinds.track?.itemsGainingWorkingIds.owned).toBe(1)
  })

  it('identifies by a held MBID only where its source and the other IDs allow, and writes nothing in the dry run', async () => {
    const before = await dump()
    const { decisions, report } = await plan(true)
    expect(decisions.get(tracks.sonovault)).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: recordings.kite } },
      heldMbid: { outcome: 'identified', source: 'sonovault' },
    })
    // A Sonovault lookup keyed by ISRC is not a rule source.
    expect(decisions.get(tracks.sonovaultByIsrc)).toMatchObject({
      unresolved: 'ambiguous-id',
    })
    expect(decisions.get(tracks.sonovaultByIsrc)).not.toHaveProperty('heldMbid')
    expect(decisions.get(tracks.duplicate)).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: recordings.boat } },
      heldMbid: { outcome: 'identified', source: 'lastfm-scrobble' },
    })
    expect(decisions.get(tracks.version)).toMatchObject({
      unresolved: 'ambiguous-id',
      heldMbid: { reason: 'held-mbid-version-unclear' },
    })
    expect(decisions.get(tracks.contradicted)).toMatchObject({
      unresolved: 'ambiguous-id',
      heldMbid: { reason: 'held-mbid-contradicted' },
    })
    expect(decisions.get(artistId)).toMatchObject({
      basis: 'id',
      identity: { target: { entityType: 'artist', mbid: artistsMb.junoB } },
      heldMbid: { outcome: 'identified', source: 'lastfm-artist' },
    })
    const none = { count: 0, examples: [] }
    expect(report.heldMbid).toEqual({
      track: {
        sonovault: {
          identified: 1,
          refused: {
            'held-mbids-disagree': none,
            'held-mbid-contradicted': none,
            'held-mbid-version-unclear': none,
          },
        },
        'lastfm-scrobble': {
          identified: 1,
          refused: {
            'held-mbids-disagree': none,
            'held-mbid-contradicted': {
              count: 1,
              examples: [tracks.contradicted],
            },
            'held-mbid-version-unclear': {
              count: 1,
              examples: [tracks.version],
            },
          },
        },
      },
      artist: {
        'lastfm-artist': {
          identified: 1,
          refused: {
            'held-mbids-disagree': none,
            'held-mbid-contradicted': none,
            'held-mbid-version-unclear': none,
          },
        },
      },
    })
    expect(report.kinds.track?.resolved.id).toBe(3)
    // The run writes only what the rule identified: evidence, no working IDs.
    const evidenceRows = [...decisions.values()]
      .filter((decision) => decision.heldMbid?.outcome === 'identified')
      .reduce(
        (total, decision) =>
          total +
          new Set(
            decision.evidence.map((candidate) =>
              JSON.stringify([
                candidate.service,
                candidate.kind,
                candidate.value,
                candidate.source.mbid,
              ]),
            ),
          ).size,
        0,
      )
    expect(evidenceRows).toBeGreaterThan(0)
    expect(report.writes).toEqual({
      evidenceRows,
      workingIds: 0,
      nativeColumns: 0,
    })
    expect(report.kinds.track?.itemsGainingWorkingIds.owned).toBe(0)
    expect(await dump()).toEqual(before)
  })

  it('applies a run with the flag through jobs and reverts it exactly', async () => {
    const before = await dump()
    const kinds: MusicBrainzIdPassItemKind[] = ['track', 'artist']
    for (const kind of kinds) {
      const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
        taskOptions: {
          runId: 'held-1',
          kind,
          after: null,
          limit: 100,
          nameFallback: false,
          heldMbid: true,
          batchId: 'held-1',
        },
      })
      expect(job).toMatchObject({
        status: 'succeeded',
        options: { heldMbid: true },
      })
    }
    // Items the rule did not identify, the plain track included, are untouched.
    const after = await dump()
    expect(after.references).toEqual(before.references)
    expect(after.tracks).toEqual(before.tracks)
    expect(
      (
        await pool.query(
          `select distinct coalesce(media_item_id, artist_id) as id
          from musicbrainz_local_identity where run_id = 'held-1' order by 1`,
        )
      ).rows,
    ).toEqual([
      { id: artistId },
      { id: tracks.duplicate },
      { id: tracks.sonovault },
    ])
    const evidence = (
      await pool.query(
        `select coalesce(media_item_id, artist_id) as id, match_method as method,
          match_input as input, entity_mbid as entity
        from musicbrainz_local_identity where run_id = 'held-1'
          and service = 'musicbrainz' and kind in ('recording', 'artist')
        order by 1`,
      )
    ).rows
    expect(evidence).toEqual([
      {
        id: artistId,
        method: 'held-mbid',
        input: {
          service: 'musicbrainz',
          kind: 'artist',
          value: artistsMb.junoB,
          source: 'lastfm-artist',
        },
        entity: artistsMb.junoB,
      },
      {
        id: tracks.duplicate,
        method: 'held-mbid',
        input: {
          service: 'musicbrainz',
          kind: 'recording',
          value: recordings.boat,
          source: 'lastfm-scrobble',
        },
        entity: recordings.boat,
      },
      {
        id: tracks.sonovault,
        method: 'held-mbid',
        input: {
          service: 'musicbrainz',
          kind: 'recording',
          value: recordings.kite,
          source: 'sonovault',
        },
        entity: recordings.kite,
      },
    ])
    await databaseClient.transaction((tx) =>
      revertMusicBrainzIdPassRun(tx, 'held-1'),
    )
    expect(await dump()).toEqual(before)
  })

  it('decides the same from resolutions sent as JSON as the pass decides in-process', async () => {
    const session = await openMusicBrainzIdPassSession(local.url)
    try {
      for (const kind of ['track', 'artist'] as const) {
        const window: MusicBrainzIdPassPlanWindow = {
          runId: 'plan',
          kind,
          after: null,
          limit: 100,
          nameFallback: false,
          heldMbid: true,
        }
        const read = await readMusicBrainzIdPassWindowLibrary(
          databaseClient,
          window,
        )
        const planned = await decideMusicBrainzIdPassWindow(
          session,
          window,
          read,
        )
        // As the lookup service answers: facts for every track whose IDs
        // reach several recordings, held MBID or not, read back from JSON.
        const resolved = await resolveMusicBrainzIdPassItems(
          session,
          read.library.items,
          { recordingFacts: () => true },
        )
        const sent = MusicBrainzLocalIdPassLookupResultSchema.parse(
          JSON.parse(
            JSON.stringify({ status: 'ok', elapsedMs: 0, ...resolved }),
          ),
        )
        if (sent.status !== 'ok') throw new Error('Not answered')
        expect(sent.resolutions).toEqual(planned.resolutions)
        expect(sent.exportName).toBe(planned.exportName)
        const decisions = decideMusicBrainzIdPassResolved(window, read, sent)
        expect(decisions).toEqual(planned.decisions)
        if (kind === 'track') {
          // The rule refuses this track only with the other recording's facts.
          expect(sent.recordings).toContainEqual({
            mbid: recordings.coatExplicit,
            name: 'Glass Coat',
            comment: 'explicit',
            length: 190000,
          })
          expect(
            decisions.find((decision) => decision.id === tracks.version),
          ).toMatchObject({ heldMbid: { reason: 'held-mbid-version-unclear' } })
        }
      }
    } finally {
      await session.end()
    }
  })

  it('never leaves an app transaction idle while the local database resolves a window', async () => {
    // Sessions on the app database that end a transaction idle for 1 s.
    const strict = {
      ...connection,
      database,
      options: '-c idle_in_transaction_session_timeout=1000',
    }
    const control = new pg.Client(strict)
    control.on('error', () => undefined)
    await control.connect()
    await control.query('begin')
    await sleep(1500)
    await expect(control.query('select 1')).rejects.toThrow()
    await control.end()

    const strictPool = new pg.Pool({ ...strict, max: 1 })
    const session = await openMusicBrainzIdPassSession(local.url)
    // Resolving each window takes longer than the app database's limit.
    const slow: MusicBrainzLocalDatabase = {
      query: async (text, values) => {
        if (
          text.startsWith('create temporary table musicbrainz_id_pass_target')
        )
          await sleep(1500)
        return session.query(text, values)
      },
    }
    const windows: MusicBrainzIdPassPlan[] = []
    try {
      await planMusicBrainzIdPassDryRun(
        drizzle(strictPool, { schema }),
        slow,
        {
          kinds: ['track', 'artist'],
          window: 4,
          nameFallback: false,
          heldMbid: true,
        },
        (planned) => windows.push(planned),
      )
    } finally {
      await session.end()
      await strictPool.end()
    }
    expect(windows.map((planned) => planned.items.length)).toEqual([4, 2, 1])
    expect(
      windows
        .flatMap((planned) => planned.decisions)
        .find((decision) => decision.id === tracks.sonovault),
    ).toMatchObject({
      heldMbid: { outcome: 'identified', source: 'sonovault' },
    })
  })
})
