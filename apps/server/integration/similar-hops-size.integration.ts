import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  LastfmSuggestionSchema,
  SimilarHopsSchema,
  SpotifyCodeMatchSchema,
  TidalSuggestionSchema,
  type LastfmSuggestion,
  type SimilarHops,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { env } from '@/env'
import { slugifyParts } from '@/lib/media-utils'
import { lastfmPlugin } from '@/plugins/builtin/lastfm'
import { sonovaultPlugin } from '@/plugins/builtin/sonovault'
import { spotifyPlugin } from '@/plugins/builtin/spotify'
import { tidalPlugin } from '@/plugins/builtin/tidal'
import * as schema from '@/schemas/db'
import { ExplainSchema } from './fixtures/track-performance'

/*
 * The Two hops response for a fully read seed of production's shape: 20
 * branches of 20 TIDAL and of 100 Last.fm rows. No provider request is made.
 */

const database = `similar_hops_size_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
const counted = drizzle(pool, { schema, logger: { logQuery } })
vi.mock('@/lib/db', () => ({
  get db() {
    return counted
  },
}))
vi.mock('@/plugins/registry', () => ({
  getScrapePlugin: async (id: string) =>
    id === 'tidal'
      ? tidalPlugin
      : id === 'lastfm'
        ? lastfmPlugin
        : id === 'spotify'
          ? spotifyPlugin
          : id === 'sonovault'
            ? sonovaultPlugin
            : null,
  listLoadedScrapePlugins: async () => [
    tidalPlugin,
    lastfmPlugin,
    spotifyPlugin,
    sonovaultPlugin,
  ],
}))
vi.mock('@/lib/provider-secrets', () => ({
  resolveProviderSecrets: () => ({}),
}))
vi.mock('@/services/musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalRecordings: async () => ({
    status: 'unavailable',
    reason: 'not-configured',
    retryAfterMs: null,
  }),
}))

import {
  compactSimilarHops,
  getSimilarHops,
  hopSuggestions,
} from '@/services/similar-hops'
import { lastfmTrackPath } from '@/services/lastfm-similar'
import {
  lastfmNameCandidates,
  mapLastfmSuggestions,
} from '@/services/similar-library-matches'

const seed = 'seed-track'
const range = (count: number) => Array.from({ length: count }, (_, i) => i)
const pad = (n: number, width = 4) => String(n).padStart(width, '0')
const spotifyId = (prefix: string, n: number) =>
  `${prefix}${String(n).padStart(22 - prefix.length, '0')}`
const isrc = (prefix: string, n: number) => `QZ${prefix}${pad(n, 7)}`
const uuid = (n: number) =>
  `${pad(n, 8)}-1a2b-4c3d-8e4f-${String(n).padStart(12, '0')}`
const readAt = new Date('2026-11-20T10:00:00Z')

/** Production's shape: 20 branches of 20 TIDAL and of 100 Last.fm rows. */
const BRANCHES = 20
const TIDAL_ROWS = 20
const LASTFM_ROWS = 100
/** Distinct tracks across the branch lists, and how many are in the library. */
const TIDAL_POOL = 260
const TIDAL_IN_LIBRARY = 100
const LASTFM_POOL = 790
const LASTFM_IN_LIBRARY = 200
/** Other library tracks, so the queries do not run on near-empty tables. */
const FILLER_TRACKS = 20000

const artistOf = (n: number) => `Synthetic Artist ${pad(n)}`
const tidalArtist = (i: number) => artistOf(1000 + Math.floor(i / 2))
const tidalTitle = (i: number) => `Tidal Hop Song ${pad(i)} Afterglow`
const tidalHopIsrc = (i: number) => isrc('TH1', i)
const lastfmArtist = (j: number) => artistOf(3000 + Math.floor(j / 3))
const lastfmTitle = (j: number) => `Lastfm Hop Song ${pad(j)} Midnight`
const directTidalArtist = (n: number) => artistOf(5000 + n)
const directTidalTitle = (n: number) => `Direct Tidal Song ${pad(n)} Daybreak`
const directLastfmArtist = (n: number) => artistOf(6000 + Math.floor(n / 2))
const directLastfmTitle = (n: number) => `Direct Lastfm Song ${pad(n)} Dusk`
const lastfmUrl = (artist: string, title: string) =>
  `https://www.last.fm/music/${encodeURIComponent(artist).replaceAll('%20', '+')}/_/${encodeURIComponent(title).replaceAll('%20', '+')}`

/** A TIDAL track as the hops read stores it: credits, album, ISRC, position. */
function tidalSuggestion(
  tidalId: string,
  title: string,
  artist: string,
  code: string,
  n: number,
  position: number,
): TidalSuggestion {
  const credits = [
    { id: String(7000000 + (n % 400)), name: artist },
    ...(n % 4 === 0
      ? [{ id: String(7100000 + n), name: `Featured Guest ${pad(n)}` }]
      : []),
  ]
  return TidalSuggestionSchema.parse({
    artistCredits: credits,
    linkedAlbums: [
      {
        id: String(8000000 + n),
        title: `Synthetic Album ${pad(n)} Deluxe Edition`,
        releaseDate: `20${pad(n % 25, 2)}-03-21`,
        artistCredits: credits.slice(0, 1),
      },
    ],
    tidalId,
    catalogPosition: position,
    title,
    version: n % 5 === 0 ? 'Remastered 2011' : null,
    artists: credits.map(({ name }) => name),
    code,
    durationSec: 180 + (n % 120),
    releaseDate: null,
    url: `https://tidal.com/browse/track/${tidalId}`,
  })
}

/**
 * A Last.fm track as the hops read stores it, with the local MusicBrainz
 * outcome: 40% matched (a third of those with a Spotify ID), 40% unmatched,
 * 20% without an outcome.
 */
function lastfmSuggestion(
  artist: string,
  title: string,
  n: number,
  position: number,
): LastfmSuggestion {
  const url = lastfmUrl(artist, title)
  return LastfmSuggestionSchema.parse({
    provider: 'lastfm',
    lastfmPath: lastfmTrackPath(url) ?? `${artist}/_/${title}`,
    title,
    artists: [artist],
    durationSec: n % 3 === 0 ? null : 200 + (n % 90),
    url,
    ...(n % 2 === 0 ? { mbid: uuid(n) } : {}),
    match: Math.max(0, 1 - position / 100),
    playcount: 100000 + n * 37,
    musicbrainz:
      n % 10 < 4
        ? {
            status: 'matched',
            at: readAt.toISOString(),
            recordingMbid: uuid(500000 + n),
            method: 'name',
            lengthMs: 215000 + n,
            isrc: isrc('LM1', n),
            spotifyTrackId: n % 10 === 0 ? spotifyId('spM', n) : null,
          }
        : n % 10 < 8
          ? { status: 'unmatched', at: readAt.toISOString() }
          : undefined,
  })
}

const tidalPoolItem = (i: number, position: number) =>
  tidalSuggestion(
    String(5000000 + i),
    tidalTitle(i),
    tidalArtist(i),
    tidalHopIsrc(i),
    i,
    position,
  )
const lastfmPoolItem = (j: number, position: number) =>
  lastfmSuggestion(lastfmArtist(j), lastfmTitle(j), j, position)

const directTidal = range(TIDAL_ROWS).map((n) =>
  tidalSuggestion(
    String(910000 + n),
    directTidalTitle(n),
    directTidalArtist(n),
    isrc('TD1', n),
    n,
    n + 1,
  ),
)
const directLastfm = range(LASTFM_ROWS).map((n) =>
  lastfmSuggestion(directLastfmArtist(n), directLastfmTitle(n), n, n + 1),
)

type Track = {
  id: string
  title: string
  artist: string
  /** Unique across the fixture: Spotify IDs and artwork derive from it. */
  uid: number
  tidalId?: string
  isrc?: string
  versionGroupId?: string
}

/** Library tracks as production has them: album, artwork, Spotify and plays. */
async function insertLibraryTracks(tracks: readonly Track[]) {
  const artwork = (uid: number) =>
    `https://i.scdn.co/image/ab67616d0000b273${pad(uid, 24)}`
  await fixture
    .insert(schema.artist)
    .values(
      [...new Set(tracks.map(({ artist }) => artist))].map((name) => ({
        id: `artist-${slugifyParts(name)}`,
        name,
      })),
    )
    .onConflictDoNothing()
  const items: (typeof schema.mediaItem.$inferInsert)[] = tracks.flatMap(
    ({ id, title, uid }) => [
      {
        id: `album-${id}`,
        slug: slugifyParts(`album-${id}`),
        title: `Library Album ${pad(uid, 5)} Collected Works`,
        mediaType: 'album',
        sourceLabel: 'spotify',
        artworkUrl: artwork(uid),
        releaseDate: new Date('2012-05-04T00:00:00Z'),
      },
      {
        id,
        slug: slugifyParts(id),
        title,
        mediaType: 'track',
        sourceLabel: 'spotify',
        artworkUrl: artwork(uid),
        releaseDate: new Date('2012-05-04T00:00:00Z'),
      },
    ],
  )
  await fixture.insert(schema.mediaItem).values(items)
  await fixture.insert(schema.album).values(
    tracks.map(({ id, uid }) => ({
      mediaItemId: `album-${id}`,
      trackCount: 12,
      spotifyUrl: `https://open.spotify.com/album/${spotifyId('spA', uid)}`,
    })),
  )
  await fixture.insert(schema.libraryTrack).values(
    tracks.map(({ id, uid, isrc: code, versionGroupId }) => ({
      mediaItemId: id,
      spotifyTrackId: spotifyId('spT', uid),
      isrc: code ?? null,
      durationSec: 200 + (uid % 100),
      dateAdded: new Date('2024-02-03T04:05:06Z'),
      spotifyUrl: `https://open.spotify.com/track/${spotifyId('spT', uid)}`,
      albumName: `Library Album ${pad(uid, 5)} Collected Works`,
      spotifyAlbumId: spotifyId('spA', uid),
      albumMediaItemId: `album-${id}`,
      albumLinkStrategy: 'spotify-album',
      scrobbleCount: uid % 50,
      lastListenedAt: new Date('2026-10-01T12:00:00Z'),
      versionGroupId: versionGroupId ?? null,
    })),
  )
  await fixture.insert(schema.mediaCredit).values(
    tracks.flatMap(({ id, artist }) => [
      {
        mediaItemId: id,
        artistId: `artist-${slugifyParts(artist)}`,
        role: 'artist',
      },
      {
        mediaItemId: `album-${id}`,
        artistId: `artist-${slugifyParts(artist)}`,
        role: 'artist',
      },
    ]),
  )
  const references: (typeof schema.providerReference.$inferInsert)[] =
    tracks.flatMap(({ id, tidalId, isrc: code }) => [
      ...(tidalId
        ? [
            {
              id: `ref-${id}-tidal`,
              mediaItemId: id,
              provider: 'tidal',
              referenceType: 'track',
              externalId: tidalId,
            },
          ]
        : []),
      ...(code
        ? [
            {
              id: `ref-${id}-isrc`,
              mediaItemId: id,
              provider: 'spotify',
              referenceType: 'isrc',
              externalId: code,
            },
          ]
        : []),
    ])
  if (references.length)
    await fixture.insert(schema.providerReference).values(references)
}

/** A stored Spotify lookup by ISRC, as a Spotify or Sonovault lookup leaves it. */
const spotifyLookup = (code: string, uid: number, title: string) => {
  const id = spotifyId('spS', uid)
  return {
    codeType: 'isrc',
    code,
    spotifyId: id,
    source: uid % 2 ? 'sonovault' : 'spotify',
    searchedAt: readAt,
    result: SpotifyCodeMatchSchema.parse({
      spotifyId: id,
      url: `https://open.spotify.com/track/${id}`,
      title,
      artists: [artistOf(uid % 9000)],
      artistCredits: [
        { id: spotifyId('spR', uid), name: artistOf(uid % 9000) },
      ],
      albumName: `Spotify Album ${pad(uid, 5)} Anthology`,
      spotifyAlbumId: spotifyId('spB', uid),
      artworkUrl: `https://i.scdn.co/image/ab67616d0000b273${pad(uid, 24)}`,
      durationSec: 210,
      trackCount: null,
    }),
  } satisfies typeof schema.spotifyCodeLookup.$inferInsert
}

async function seedFixture() {
  // The seed itself.
  await insertLibraryTracks([
    {
      id: seed,
      title: 'Seed Song',
      artist: 'Seed Band',
      uid: 1,
      tidalId: '900000',
      isrc: 'QZFX22900000',
    },
  ])
  // Filler: a library of production's order of size.
  await fixture.execute(sql`
    insert into artist (id, name)
    select 'filler-artist-' || g, 'Filler Artist ' || g from generate_series(1, 5000) g`)
  await fixture.execute(sql`
    insert into media_item (id, slug, title, media_type, source_label, in_library)
    select 'filler-' || g, 'filler-' || g, 'Filler Song ' || g, 'track', 'spotify', true
    from generate_series(1, ${FILLER_TRACKS}) g`)
  await fixture.execute(sql`
    insert into library_track (media_item_id, spotify_track_id, isrc, duration_sec, date_added, scrobble_count)
    select 'filler-' || g, 'spF' || lpad(g::text, 19, '0'), 'QZFL1' || lpad(g::text, 7, '0'),
      200, now(), g % 40
    from generate_series(1, ${FILLER_TRACKS}) g`)
  await fixture.execute(sql`
    insert into media_credit (media_item_id, artist_id, role)
    select 'filler-' || g, 'filler-artist-' || (1 + g % 5000), 'artist'
    from generate_series(1, ${FILLER_TRACKS}) g`)
  await fixture.execute(sql`
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'ref-filler-tidal-' || g, 'filler-' || g, 'tidal', 'track', (6000000 + g)::text
    from generate_series(1, ${FILLER_TRACKS}) g
    union all
    select 'ref-filler-isrc-' || g, 'filler-' || g, 'spotify', 'isrc', 'QZFL1' || lpad(g::text, 7, '0')
    from generate_series(1, ${FILLER_TRACKS}) g`)

  // Library tracks the hop lists name: TIDAL by TIDAL ID (60) or ISRC (40),
  // Last.fm by artist and title.
  await insertLibraryTracks([
    ...range(TIDAL_IN_LIBRARY).map((i) => ({
      id: `lib-tidal-${pad(i)}`,
      title: tidalTitle(i),
      artist: tidalArtist(i),
      uid: 10000 + i,
      ...(i < 60
        ? { tidalId: String(5000000 + i) }
        : { isrc: tidalHopIsrc(i) }),
      ...(i % 2 === 0 ? { versionGroupId: `group-tidal-${i}` } : {}),
    })),
    ...range(LASTFM_IN_LIBRARY).map((j) => ({
      id: `lib-lastfm-${pad(j)}`,
      title: lastfmTitle(j),
      artist: lastfmArtist(j),
      uid: 20000 + j,
      ...(j % 3 === 0 ? { versionGroupId: `group-lastfm-${j}` } : {}),
    })),
    // The seed's own lists: 10 of 20 TIDAL and 25 of 100 Last.fm rows.
    ...range(10).map((n) => ({
      id: `lib-direct-tidal-${pad(n)}`,
      title: directTidalTitle(n),
      artist: directTidalArtist(n),
      uid: 30000 + n,
      tidalId: String(910000 + n),
      versionGroupId: `group-direct-tidal-${n}`,
    })),
    ...range(25).map((n) => ({
      id: `lib-direct-lastfm-${pad(n)}`,
      title: directLastfmTitle(n),
      artist: directLastfmArtist(n),
      uid: 40000 + n,
      versionGroupId: `group-direct-lastfm-${n}`,
    })),
  ])

  // Stored Spotify lookups: 80 hop TIDAL ISRCs, 60 Last.fm MusicBrainz
  // ISRCs, and the direct TIDAL rows outside the library.
  await fixture.insert(schema.spotifyCodeLookup).values([
    ...range(80).map((k) =>
      spotifyLookup(
        tidalHopIsrc(TIDAL_IN_LIBRARY + k),
        50000 + k,
        tidalTitle(TIDAL_IN_LIBRARY + k),
      ),
    ),
    ...range(LASTFM_POOL)
      .filter((j) => j >= LASTFM_IN_LIBRARY && j % 10 < 4)
      .slice(0, 60)
      .map((j) => spotifyLookup(isrc('LM1', j), 60000 + j, lastfmTitle(j))),
    ...range(TIDAL_ROWS)
      .slice(10)
      .map((n) =>
        spotifyLookup(isrc('TD1', n), 70000 + n, directTidalTitle(n)),
      ),
  ])

  // The seed's direct lists, then 20 branch lists per provider.
  await fixture.insert(schema.tidalSimilar).values([
    {
      mediaItemId: seed,
      provider: 'tidal',
      kind: 'track',
      items: directTidal,
      readAt,
    },
    {
      mediaItemId: seed,
      provider: 'lastfm',
      kind: 'track',
      items: directLastfm,
      readAt,
    },
  ])
  await fixture.insert(schema.similarBranchList).values([
    ...range(BRANCHES).map((n) => ({
      provider: 'tidal',
      branchKey: directTidal[n]?.tidalId ?? '',
      items: range(TIDAL_ROWS).map((k) =>
        tidalPoolItem((13 * n + k) % TIDAL_POOL, k + 1),
      ),
      readAt,
    })),
    ...range(BRANCHES).map((n) => ({
      provider: 'lastfm',
      branchKey: directLastfm[n]?.lastfmPath ?? '',
      items: range(LASTFM_ROWS).map((k) =>
        lastfmPoolItem((40 * n + k) % LASTFM_POOL, k + 1),
      ),
      readAt,
    })),
  ])
  await fixture.execute(sql`analyze`)
}

/** The route's body: `generateJsonResponse` wraps the data. */
const body = (data: unknown) =>
  Buffer.byteLength(
    JSON.stringify({ statusCode: 200, message: 'OK', data }),
    'utf8',
  )
/*
 * The body's bound on this seed. Measured before the items were compacted:
 * 1,230,583 B plain (78,057 B gzip) and 1,326,803 B with `browse`; after:
 * 1,139,247 B plain (71,795 B gzip) and 1,235,467 B with `browse`.
 */
const BODY_BOUND = { plain: 1_160_000, browse: 1_260_000 }

/** The full response without the fields the web does not read. */
const withoutUnread = (hops: SimilarHops): SimilarHops => ({
  ...hops,
  lastfmItems: hops.lastfmItems.map((item) => {
    const read = { ...item }
    delete read.playcount
    delete read.mbid
    return read
  }),
})

/** The Last.fm name lookup's statement (`lastfmNameCandidates`). */
const isNameLookup = (text: string) =>
  text.includes('with wanted as materialized')

const PlanNodeSchema = z.object({
  'Index Name': z.string().optional(),
  'Actual Loops': z.number(),
  Plans: z.array(z.unknown()).default([]),
})

function usesArtistIndex(plan: unknown): boolean {
  const node = PlanNodeSchema.parse(plan)
  return (
    (node['Index Name'] === 'artist_name_key_idx' &&
      node['Actual Loops'] > 0) ||
    node.Plans.some(usesArtistIndex)
  )
}

beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      throw new Error(`Unexpected request ${String(input)}`)
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await seedFixture()
}, 600_000)

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

it('sends the Two hops items compact, parsing back to what the web reads', async () => {
  for (const browse of [false, true]) {
    const full = await getSimilarHops({ id: seed, browse })
    expect(full.tidalItems.length).toBeGreaterThan(200)
    expect(full.lastfmItems.length).toBeGreaterThan(700)
    const compact = compactSimilarHops(full)
    expect(body(compact)).toBeLessThan(BODY_BOUND[browse ? 'browse' : 'plain'])
    expect(SimilarHopsSchema.parse(compact)).toStrictEqual(
      SimilarHopsSchema.parse(withoutUnread(full)),
    )
    for (const item of compact.lastfmItems) {
      expect(item).not.toHaveProperty('playcount')
      expect(item).not.toHaveProperty('mbid')
    }
  }
}, 120_000)

it("maps the hop rows and the seed's own Last.fm list in one indexed name lookup", async () => {
  logQuery.mockClear()
  const { versionGroups } = await getSimilarHops({ id: seed })
  expect(logQuery.mock.calls.length).toBeLessThanOrEqual(31)
  const lookups = logQuery.mock.calls.filter(([text]) => isNameLookup(text))
  expect(lookups).toHaveLength(1)
  const [lookup] = lookups
  if (!lookup) throw new Error('Expected the Last.fm name lookup')
  const [text, params] = lookup
  const { rows } = await pool.query(
    `explain (analyze, buffers, timing off, format json) ${text}`,
    params,
  )
  const plan = ExplainSchema.parse(rows)[0]['QUERY PLAN'][0].Plan
  // The full artist scan also fits the block budget, but normalizes every
  // artist name. Require the index as well as bounding the lookup's work.
  expect(usesArtistIndex(plan)).toBe(true)
  expect(
    plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
  ).toBeLessThanOrEqual(10_000)
  expect(plan['Temp Read Blocks'] + plan['Temp Written Blocks']).toBe(0)

  // One lookup of both lists maps each row as a lookup of its own list does.
  const hops = [...(await hopSuggestions(counted, seed)).lastfm.values()]
  expect(
    await mapLastfmSuggestions(counted, [...hops, ...directLastfm]),
  ).toStrictEqual([
    ...(await mapLastfmSuggestions(counted, hops)),
    ...(await mapLastfmSuggestions(counted, directLastfm)),
  ])
  // The seed's own Last.fm rows in the library still have their groups.
  for (const n of range(25))
    expect(versionGroups[`lib-direct-lastfm-${pad(n)}`]).toBe(
      `group-direct-lastfm-${n}`,
    )
}, 120_000)

it('keeps each title paired with its artist through a merged name and a shared credit', async () => {
  await fixture.insert(schema.artist).values({
    id: 'merged-name',
    name: 'The Fjørds',
    mergedIntoId: `artist-${slugifyParts(lastfmArtist(0))}`,
  })
  // Both titles belong to the first artist, but only one was suggested for it.
  const candidates = await lastfmNameCandidates(fixture, [
    lastfmSuggestion(
      'The The Fjords & Guest',
      `The ${lastfmTitle(0)} (Live)`,
      0,
      1,
    ),
    lastfmSuggestion(lastfmArtist(3), lastfmTitle(1), 1, 2),
  ])
  expect(candidates.map(({ id }) => id)).toEqual([`lib-lastfm-${pad(0)}`])

  const repeated = await lastfmNameCandidates(fixture, [
    lastfmSuggestion('The Fjørds', lastfmTitle(0), 0, 1),
    lastfmSuggestion(lastfmArtist(0), lastfmTitle(1), 1, 2),
    lastfmSuggestion(lastfmArtist(0), lastfmTitle(0), 0, 3),
  ])
  expect(repeated.map(({ id }) => id).sort()).toEqual([
    `lib-lastfm-${pad(0)}`,
    `lib-lastfm-${pad(1)}`,
  ])
})
