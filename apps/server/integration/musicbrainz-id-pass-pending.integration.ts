import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MUSICBRAINZ_ID_PASS_TASK,
  MusicBrainzIdPassItemKindSchema,
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassItemKind,
} from '@repo/schemas/musicbrainz-id-pass'
import { env } from '@/env'
import { musicbrainzPlugin } from '@/plugins/builtin/musicbrainz'
import * as schema from '@/schemas/db'
import {
  createMusicBrainzLocalFixture,
  fixtureExternalIds,
  fixtureMbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

const database = `musicbrainz_id_pass_pending_${randomUUID().replaceAll('-', '')}`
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
/** How the lookup behaves: as itself, or away in one of two ways. */
const lookup = vi.hoisted(() => {
  const state: {
    away: 'unreachable' | 'error' | null
    calls: string[][]
    onCall: ((ids: readonly string[]) => Promise<void>) | null
  } = { away: null, calls: [], onCall: null }
  return state
})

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
vi.mock('@/services/musicbrainz-local/lookup', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/musicbrainz-local/lookup')>()
  return {
    ...actual,
    readMusicBrainzLocalLookupStatus: async () => {
      const status = await actual.readMusicBrainzLocalLookupStatus()
      return lookup.away === 'unreachable'
        ? { ...status, reachable: false, reason: 'unreachable' }
        : status
    },
    lookupMusicBrainzLocalIdPass: async (
      kind: MusicBrainzIdPassItemKind,
      items: readonly MusicBrainzIdPassItem[],
      options?: { timeoutMs?: number },
    ) => {
      const ids = items.map((item) => item.id)
      lookup.calls.push(ids)
      await lookup.onCall?.(ids)
      if (lookup.away === 'error')
        return { status: 'unavailable', reason: 'error', retryAfterMs: 60_000 }
      return actual.lookupMusicBrainzLocalIdPass(kind, items, options)
    },
  }
})

import { createTaskJob } from '@/services/jobs'
import {
  readMusicBrainzIdPassItems,
  readMusicBrainzIdPassItemsById,
} from '@/services/musicbrainz-id-pass/library'
import {
  musicBrainzIdPassHostedRunId,
  readMusicBrainzIdPassMarkPage,
  refreshMusicBrainzIdPassForMaintenance,
} from '@/services/musicbrainz-id-pass/pending'
import { revertMusicBrainzIdPassRun } from '@/services/musicbrainz-id-pass/persist'

/** Invented MBIDs for this test's own MusicBrainz rows (row IDs 500 and up). */
const mb = (prefix: string, n: number) =>
  `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`

const recordings = { bellA: mb('7a', 1), bellB: mb('7a', 2), weir: mb('7a', 3) }
const artistsMb = { ilse: mb('7b', 1), odoA: mb('7b', 2), odoB: mb('7b', 3) }
const isrcs = { bell: 'XXPND2600001', weir: 'XXPND2600002' }
const spotify = {
  weirTrack: 'PendWeirTrack000000001',
  odoArtist: 'PendOdoArtist000000001',
}

const extraSql = `
  insert into musicbrainz.artist (id, gid, name, sort_name, type) values
    (500, '${artistsMb.ilse}', 'Ilse Marrow', 'Marrow, Ilse', 2),
    (501, '${artistsMb.odoA}', 'Odo Brand', 'Brand, Odo', 2),
    (502, '${artistsMb.odoB}', 'Odo Brand', 'Brand, Odo', 2);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (500, 'Ilse Marrow', 1, '${mb('7c', 1)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values (500, 0, 500, 'Ilse Marrow', '');
  insert into musicbrainz.recording (id, gid, name, artist_credit, length, comment) values
    (500, '${recordings.bellA}', 'Tin Bell', 500, 200000, ''),
    (501, '${recordings.bellB}', 'Tin Bell', 500, 201000, ''),
    (502, '${recordings.weir}', 'Clear Weir', 500, 180000, '');
  insert into musicbrainz.isrc (id, recording, isrc) values
    (500, 500, '${isrcs.bell}'), (501, 501, '${isrcs.bell}'), (502, 502, '${isrcs.weir}');
  insert into musicbrainz.url (id, gid, url) values
    (500, '${mb('7d', 1)}', 'https://open.spotify.com/artist/${spotify.odoArtist}'),
    (501, '${mb('7d', 2)}', 'https://open.spotify.com/track/${spotify.weirTrack}');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (500, 4, 0, false), (501, 5, 0, false);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values
    (500, 500, 501, 500), (501, 500, 502, 500);
  insert into musicbrainz.l_recording_url (id, link, entity0, entity1) values
    (500, 501, 502, 501);
`

const albums = { harbour: 'album-pend-harbour', hidden: 'album-pend-hidden' }
const tracks = {
  harbour: 'track-pend-harbour',
  weir: 'track-pend-weir',
  /** Identified only by the held-MBID rule, from its scrobbles. */
  bell: 'track-pend-bell',
}
const artists = {
  fjord: 'artist-pend-fjord',
  /** Identified only by the held-MBID rule, from its Last.fm profile. */
  odo: 'artist-pend-odo',
  merged: 'artist-pend-merged',
}

let fixture: MusicBrainzLocalFixture | undefined
let created = false

async function query(text: string, values: unknown[] = []) {
  return (await pool.query(text, values)).rows
}

async function creditArtist(name: string) {
  const id = `artist-pend-credit-${name.toLowerCase().replace(/[^a-z]+/g, '-')}`
  await query(
    `insert into artist (id, name) values ($1, $2) on conflict do nothing`,
    [id, name],
  )
  return id
}

async function addMedia(input: {
  id: string
  type: 'album' | 'track'
  title: string
  artist: string
  metadata?: Record<string, unknown>
}) {
  await query(
    `insert into media_item (id, slug, media_type, title, metadata) values ($1, $1, $2, $3, $4)`,
    [input.id, input.type, input.title, JSON.stringify(input.metadata ?? {})],
  )
  await query(
    `insert into media_credit (media_item_id, artist_id, role) values ($1, $2, 'artist')`,
    [input.id, await creditArtist(input.artist)],
  )
}

async function addTrack(input: {
  id: string
  title: string
  isrc: string
  durationSec?: number
}) {
  await addMedia({ ...input, type: 'track', artist: 'Ilse Marrow' })
  await query(
    `insert into library_track (media_item_id, isrc, duration_sec) values ($1, $2, $3)`,
    [input.id, input.isrc, input.durationSec ?? null],
  )
}

async function seedLibrary() {
  await addMedia({
    id: albums.harbour,
    type: 'album',
    title: 'Glass Harbour',
    artist: 'Fjørd Æsthetik',
  })
  await query(`insert into album (media_item_id) values ($1)`, [albums.harbour])
  await query(
    `insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
      values ('pend-ref-harbour', $1, 'musicbrainz', 'release-group', $2, '{}')`,
    [albums.harbour, fixtureMbids.releaseGroup.glassHarbour],
  )
  await addMedia({
    id: albums.hidden,
    type: 'album',
    title: 'Glass Harbour',
    artist: 'Fjørd Æsthetik',
    metadata: { legacyHidden: true },
  })
  await query(`insert into album (media_item_id) values ($1)`, [albums.hidden])
  await addTrack({
    id: tracks.harbour,
    title: 'Harbour Lights',
    isrc: fixtureExternalIds.isrc,
  })
  await query(
    `insert into track (id, album_media_item_id, track_media_item_id, title, position)
      values ('pend-track-harbour', $1, $2, 'Harbour Lights', 1)`,
    [albums.harbour, tracks.harbour],
  )
  await addTrack({ id: tracks.weir, title: 'Clear Weir', isrc: isrcs.weir })
  await addTrack({
    id: tracks.bell,
    title: 'Tin Bell',
    isrc: isrcs.bell,
    durationSec: 200,
  })
  const name = {
    username: 'listener',
    artistKey: 'ilse marrow',
    trackKey: 'tin bell',
  }
  await databaseClient
    .insert(schema.lastfmTrackSource)
    .values({ ...name, trackMediaItemId: tracks.bell })
  for (const day of [1, 2])
    await databaseClient.insert(schema.lastfmScrobble).values({
      ...name,
      id: `pend-scrobble-${String(day)}`,
      listenedAt: new Date(`2026-11-0${String(day)}T00:00:00Z`),
      artistName: 'Ilse Marrow',
      trackName: 'Tin Bell',
      trackMbid: recordings.bellA,
    })
  await query(
    `insert into artist (id, name, catalog_provider, catalog_external_id) values
      ($1, 'Fjørd Æsthetik', 'spotify', $2), ($3, 'Odo Brand', 'spotify', $4)`,
    [
      artists.fjord,
      fixtureExternalIds.spotifyArtist,
      artists.odo,
      spotify.odoArtist,
    ],
  )
  await query(
    `insert into artist (id, name, merged_into_id) values ($1, 'Fjord Aesthetik', $2)`,
    [artists.merged, artists.fjord],
  )
  await query(
    `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
      values ('pend-snapshot-odo', $1, 'lastfm', '{}', $2)`,
    [artists.odo, JSON.stringify({ externalId: artistsMb.odoB })],
  )
  await query(
    `insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
      values ($1, 'lastfm', 'pend-snapshot-odo')`,
    [artists.odo],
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

const MarkRowsSchema = z.array(
  z.object({
    key: z.coerce.number(),
    kind: MusicBrainzIdPassItemKindSchema,
    id: z.string(),
  }),
)

async function marks(after = 0) {
  return MarkRowsSchema.parse(
    await query(
      `select key, kind, id from musicbrainz_id_pass_dirty where key > $1 order by key`,
      [after],
    ),
  )
}

async function lastKey() {
  return (await marks()).at(-1)?.key ?? 0
}

/** The distinct items `write` marks, as `kind:id`. */
async function marked(write: () => Promise<unknown>) {
  const before = await lastKey()
  await write()
  return [
    ...new Set((await marks(before)).map(({ kind, id }) => `${kind}:${id}`)),
  ].sort()
}

/** What a run of the pass writes, without what names the run. */
async function passWrites() {
  return {
    references:
      await query(`select id, media_item_id, provider, reference_type, external_id, is_primary,
        (metadata - 'recordedAt') #- '{musicBrainzLocal,runId}' #- '{musicBrainzLocal,jobId}' as metadata
      from provider_reference where metadata ? 'musicBrainzLocal' order by id`),
    evidence:
      await query(`select to_jsonb(e) - 'run_id' - 'job_id' - 'created_at' as row
      from musicbrainz_local_identity e order by id`),
    columns: await query(`select media_item_id, spotify_url as value from album
      union all select media_item_id, spotify_track_id from library_track order by 1`),
  }
}

const JobRowsSchema = z.array(
  z.object({
    status: z.string(),
    error_message: z.string().nullable(),
    options: z.object({
      kind: MusicBrainzIdPassItemKindSchema,
      ids: z.array(z.string()).optional(),
      written: z.record(z.string(), z.number()).optional(),
    }),
  }),
)

async function hostedJobs() {
  return JobRowsSchema.parse(
    await query(
      `select status, error_message, options from scrape_job
        where options->>'task' = $1 and options->>'batchId' = $2 order by created_at, id`,
      [MUSICBRAINZ_ID_PASS_TASK, musicBrainzIdPassHostedRunId(new Date())],
    ),
  )
}

/** One bulk run over `kinds`, one window job per kind, as `apply` creates them. */
async function applyBulk(
  runId: string,
  kinds: MusicBrainzIdPassItemKind[],
  heldMbid: boolean,
) {
  for (const kind of kinds) {
    const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
      taskOptions: {
        runId,
        kind,
        after: null,
        limit: 100,
        nameFallback: false,
        ...(heldMbid ? { heldMbid: true } : {}),
        batchId: runId,
      },
    })
    expect(job.status).toBe('succeeded')
  }
}

async function revert(runId: string) {
  await databaseClient.transaction((tx) =>
    revertMusicBrainzIdPassRun(tx, runId),
  )
}

const seededItems = [
  `album:${albums.harbour}`,
  `album:${albums.hidden}`,
  `artist:${artists.fjord}`,
  `artist:${artists.odo}`,
  `track:${tracks.harbour}`,
  `track:${tracks.weir}`,
  `track:${tracks.bell}`,
]

describe('MusicBrainz ID pass marks', () => {
  it('marks every added album, track and artist', async () => {
    const all = new Set((await marks()).map(({ kind, id }) => `${kind}:${id}`))
    for (const item of seededItems) expect(all).toContain(item)
    // A merged artist marks the artist it was merged into.
    expect(all).not.toContain(`artist:${artists.merged}`)
  })

  it('marks writes that give an item an identifier, and nothing else', async () => {
    const start = await lastKey()
    const album = 'mark-album'
    const track = 'mark-track'
    const artist = 'mark-artist'
    const other = 'mark-artist-other'
    const gone = 'mark-album-gone'
    expect(
      await marked(async () => {
        await addMedia({
          id: album,
          type: 'album',
          title: 'Marked Album',
          artist: 'Mark Artist',
        })
        await query(`insert into album (media_item_id) values ($1)`, [album])
      }),
    ).toEqual([`album:${album}`, 'artist:artist-pend-credit-mark-artist'])
    expect(
      await marked(() =>
        addTrack({ id: track, title: 'Marked Track', isrc: 'XXMRK2600001' }),
      ),
    ).toEqual([`track:${track}`])
    // The album gains a track: its count and its tracks' identifiers.
    expect(
      await marked(() =>
        query(
          `insert into track (id, album_media_item_id, track_media_item_id, title, position)
          values ('mark-track-row', $1, $2, 'Marked Track', 1)`,
          [album, track],
        ),
      ),
    ).toEqual([`album:${album}`])
    expect(
      await marked(() =>
        query(`update track set position = 2 where id = 'mark-track-row'`),
      ),
    ).toEqual([])
    // References: an album's, a track's ISRC (its albums too), the pass's own.
    expect(
      await marked(() =>
        query(
          `insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
          values ('mark-ref-album', $1, 'deezer', 'album', '1000001', '{"verified": false}')`,
          [album],
        ),
      ),
    ).toEqual([`album:${album}`])
    expect(
      await marked(() =>
        query(
          `insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
          values ('mark-ref-isrc', $1, 'spotify', 'isrc', 'XXMRK2600002', '{}')`,
          [track],
        ),
      ),
    ).toEqual([`album:${album}`, `track:${track}`])
    expect(
      await marked(() =>
        query(
          `insert into provider_reference (id, media_item_id, provider, reference_type, external_id, metadata)
          values ('mark-ref-pass', $1, 'spotify', 'album', 'MarkPassAlbum000000001',
            '{"musicBrainzLocal": {"runId": "mark-run", "columns": []}}')`,
          [album],
        ),
      ),
    ).toEqual([])
    // A reference that comes to count marks; other metadata does not.
    expect(
      await marked(() =>
        query(
          `update provider_reference set metadata = metadata || '{"verified": true}' where id = 'mark-ref-album'`,
        ),
      ),
    ).toEqual([`album:${album}`])
    expect(
      await marked(() =>
        query(`update provider_reference set metadata = metadata || '{"note": "seen"}', is_primary = true
          where id = 'mark-ref-album'`),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update provider_reference set external_id = '1000002' where id = 'mark-ref-album'`,
        ),
      ),
    ).toEqual([`album:${album}`])
    // Manual reference choices.
    expect(
      await marked(() =>
        query(
          `insert into provider_reference_override (id, media_item_id, provider, reference_type, external_id)
          values ('mark-override', $1, 'musicbrainz', 'recording', $2)`,
          [track, mb('7e', 1)],
        ),
      ),
    ).toEqual([`track:${track}`])
    expect(
      await marked(() =>
        query(
          `update provider_reference_override set note = 'checked' where id = 'mark-override'`,
        ),
      ),
    ).toEqual([])
    // Native columns: a new value marks, the pass's own value and clearing do not.
    expect(
      await marked(() =>
        query(
          `update album set spotify_url = 'https://open.spotify.com/album/MarkPassAlbum000000001'
          where media_item_id = $1`,
          [album],
        ),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(`update album set spotify_url = null where media_item_id = $1`, [
          album,
        ]),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update album set spotify_url = 'https://open.spotify.com/album/MarkOwnAlbum0000000001',
          track_count = 3 where media_item_id = $1`,
          [album],
        ),
      ),
    ).toEqual([`album:${album}`])
    expect(
      await marked(() =>
        query(
          `update library_track set scrobble_count = 4, duration_sec = 200 where media_item_id = $1`,
          [track],
        ),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update library_track set isrc = 'XXMRK2600003' where media_item_id = $1`,
          [track],
        ),
      ),
    ).toEqual([`album:${album}`, `track:${track}`])
    expect(
      await marked(() =>
        query(
          `update library_track set spotify_track_id = 'MarkOwnTrack0000000001' where media_item_id = $1`,
          [track],
        ),
      ),
    ).toEqual([`album:${album}`, `track:${track}`])
    // An album losing a track.
    expect(
      await marked(() =>
        query(`delete from track where id = 'mark-track-row'`),
      ),
    ).toEqual([`album:${album}`])
    // Artists: a new catalog ID or merge marks, a new name or play count does not.
    expect(
      await marked(() =>
        query(
          `insert into artist (id, name) values ($1, 'Mark Artist Two'), ($2, 'Mark Other')`,
          [artist, other],
        ),
      ),
    ).toEqual([`artist:${artist}`, `artist:${other}`])
    expect(
      await marked(() =>
        query(
          `update artist set name = 'Mark Artist Renamed', scrobble_count = 9 where id = $1`,
          [artist],
        ),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update artist set catalog_provider = 'spotify', catalog_external_id = 'MarkArtist000000000001'
          where id = $1`,
          [artist],
        ),
      ),
    ).toEqual([`artist:${artist}`])
    expect(
      await marked(() =>
        query(`update artist set merged_into_id = $1 where id = $2`, [
          artist,
          other,
        ]),
      ),
    ).toEqual([`artist:${artist}`])
    // Profiles: a new external ID marks, a new snapshot with the same ID does not.
    await query(
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data) values
        ('mark-snapshot-1', $1, 'lastfm', '{}', '{"externalId": "mark-one"}'),
        ('mark-snapshot-2', $1, 'lastfm', '{}', '{"externalId": "mark-one", "listeners": 2}'),
        ('mark-snapshot-3', $1, 'lastfm', '{}', '{"externalId": "mark-two"}')`,
      [other],
    )
    expect(
      await marked(() =>
        query(
          `insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
          values ($1, 'lastfm', 'mark-snapshot-1')`,
          [other],
        ),
      ),
    ).toEqual([`artist:${artist}`])
    expect(
      await marked(() =>
        query(
          `update artist_provider_current_state set latest_snapshot_id = 'mark-snapshot-2'
          where artist_id = $1`,
          [other],
        ),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update artist_provider_current_state set latest_snapshot_id = 'mark-snapshot-3'
          where artist_id = $1`,
          [other],
        ),
      ),
    ).toEqual([`artist:${artist}`])
    // Core matches that count: automatic or manual, for an artist or a track.
    expect(
      await marked(() =>
        query(
          `insert into musicbrainz_core_match (id, artist_id, status, evidence) values
          ('mark-core-artist', $1, 'dismissed', '{"identities": []}')`,
          [artist],
        ),
      ),
    ).toEqual([])
    expect(
      await marked(() =>
        query(
          `update musicbrainz_core_match set status = 'manual' where id = 'mark-core-artist'`,
        ),
      ),
    ).toEqual([`artist:${artist}`])
    expect(
      await marked(() =>
        query(
          `insert into musicbrainz_core_match (id, media_item_id, status, evidence) values
          ('mark-core-track', $1, 'automatic', '{"identities": []}')`,
          [track],
        ),
      ),
    ).toEqual([`track:${track}`])
    // Nothing else of the library marks.
    expect(
      await marked(() =>
        query(
          `update media_item set title = 'Marked Album Renamed' where id = $1`,
          [album],
        ),
      ),
    ).toEqual([])

    // The items stay in the library unidentified; their marks and the
    // invented pass row go.
    await query(`delete from provider_reference where id = 'mark-ref-pass'`)
    await query(`delete from musicbrainz_id_pass_dirty where key > $1`, [start])
    // An album that is gone leaves its mark for the maintenance run.
    expect(
      await marked(async () => {
        await addMedia({
          id: gone,
          type: 'album',
          title: 'Gone Album',
          artist: 'Mark Artist',
        })
        await query(`insert into album (media_item_id) values ($1)`, [gone])
        await query(`delete from media_item where id = $1`, [gone])
      }),
    ).toEqual([`album:${gone}`])
  })
})

describe('MusicBrainz ID pass items by ID', () => {
  it('reads each item as the window reads it, without hidden, merged or missing items', async () => {
    const extra: Record<MusicBrainzIdPassItemKind, string[]> = {
      album: [albums.hidden],
      artist: [artists.merged],
      track: [],
    }
    for (const kind of MusicBrainzIdPassItemKindSchema.options) {
      const window = await readMusicBrainzIdPassItems(databaseClient, {
        kind,
        after: null,
        limit: 1000,
      })
      expect(window.items.length).toBeGreaterThan(0)
      const ids = [
        ...window.items.map((item) => item.id).reverse(),
        ...extra[kind],
        'pend-missing-item',
      ]
      const byId = await readMusicBrainzIdPassItemsById(databaseClient, {
        kind,
        ids,
      })
      expect(byId).toEqual({
        items: window.items,
        next: null,
        coreSpotifyAlbums: window.coreSpotifyAlbums,
      })
    }
  })
})

describe('MusicBrainz ID pass maintenance', () => {
  let bulk: Awaited<ReturnType<typeof passWrites>> | undefined

  it('takes the bulk pass result for the same items, without marking its own writes or a revert', async () => {
    const start = await lastKey()
    const before = await passWrites()
    await applyBulk('bulk-normal', ['album', 'artist', 'track'], false)
    await applyBulk('bulk-held', ['track', 'artist'], true)
    bulk = await passWrites()
    const identified = new Set(
      bulk.evidence
        .map(
          (row) =>
            z
              .object({
                row: z.object({
                  media_item_id: z.string().nullable(),
                  artist_id: z.string().nullable(),
                }),
              })
              .parse(row).row,
        )
        .map((row) => row.media_item_id ?? row.artist_id),
    )
    for (const id of [
      albums.harbour,
      tracks.harbour,
      tracks.weir,
      tracks.bell,
      artists.fjord,
      artists.odo,
    ])
      expect(identified).toContain(id)
    expect(bulk.references.length).toBeGreaterThan(0)
    await revert('bulk-held')
    await revert('bulk-normal')
    expect(await passWrites()).toEqual(before)
    expect(await marks(start)).toEqual([])
  })

  it('creates no job and writes nothing while the lookup is not configured or unreachable', async () => {
    const pending = await marks()
    const before = await passWrites()
    const url = local.url
    local.url = ''
    try {
      expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(false)
    } finally {
      local.url = url
    }
    lookup.away = 'unreachable'
    try {
      expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(false)
    } finally {
      lookup.away = null
    }
    expect(lookup.calls).toEqual([])
    expect(await hostedJobs()).toEqual([])
    expect(await passWrites()).toEqual(before)
    expect(await marks()).toEqual(pending)
  })

  it('fails the page when the lookup errors, keeps the marks and tries again on the next run', async () => {
    const pending = await marks()
    const before = await passWrites()
    lookup.away = 'error'
    try {
      expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(false)
      const [failed, ...rest] = await hostedJobs()
      expect(rest).toEqual([])
      expect(failed).toMatchObject({ status: 'failed' })
      expect(failed?.error_message).toContain('(error)')
      expect(lookup.calls).toHaveLength(1)
      expect(await passWrites()).toEqual(before)
      expect(await marks()).toEqual(pending)
      // The next run asks again for the same page, as a job of its own.
      expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(false)
      expect(await hostedJobs()).toHaveLength(2)
      expect(lookup.calls).toHaveLength(2)
      expect(lookup.calls[1]).toEqual(lookup.calls[0])
      expect(await passWrites()).toEqual(before)
      expect(await marks()).toEqual(pending)
    } finally {
      lookup.away = null
    }
    lookup.calls = []
  })

  it('writes what the bulk pass writes, removes the marks it read and keeps one made meanwhile', async () => {
    const page = await readMusicBrainzIdPassMarkPage(databaseClient)
    expect(page?.ids.length).toBeGreaterThan(0)
    // While the weir track's page is looked up, the track is marked again.
    lookup.onCall = async (ids) => {
      if (!ids.includes(tracks.weir)) return
      lookup.onCall = null
      await query(
        `insert into musicbrainz_id_pass_dirty (kind, id) values ('track', $1)`,
        [tracks.weir],
      )
    }
    try {
      expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(true)
    } finally {
      lookup.onCall = null
    }
    expect(await passWrites()).toEqual(bulk)
    expect(await marks()).toEqual([])
    // The mark made during its page survived it and brought the track back.
    const weirCalls = lookup.calls.filter((ids) => ids.includes(tracks.weir))
    expect(weirCalls).toHaveLength(2)
    expect(weirCalls[1]).toEqual([tracks.weir])
    // Every page succeeded, after the two failed above.
    const jobs = await hostedJobs()
    expect(jobs.filter((job) => job.status === 'succeeded')).toHaveLength(
      jobs.length - 2,
    )
    // The marked album that is gone (deleted above) needed no lookup.
    expect(lookup.calls.flat()).not.toContain('mark-album-gone')
  })

  it('writes nothing for the same items marked again, and reverts a day of hosted writes without marking', async () => {
    const written = await passWrites()
    await query(`insert into musicbrainz_id_pass_dirty (kind, id)
      select 'album', media_item_id from album
      union all select 'track', media_item_id from library_track
      union all select 'artist', id from artist`)
    const jobsBefore = (await hostedJobs()).length
    expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(true)
    expect(await marks()).toEqual([])
    expect(await passWrites()).toEqual(written)
    const jobs = (await hostedJobs()).slice(jobsBefore)
    expect(jobs.length).toBeGreaterThan(0)
    for (const job of jobs) {
      expect(job.status).toBe('succeeded')
      for (const count of Object.values(job.options.written ?? {}))
        expect(count).toBe(0)
    }
    expect(await refreshMusicBrainzIdPassForMaintenance()).toBe(false)

    await revert(musicBrainzIdPassHostedRunId(new Date()))
    const reverted = await passWrites()
    expect(reverted.references).toEqual([])
    expect(reverted.evidence).toEqual([])
    expect(await marks()).toEqual([])
  })
})
