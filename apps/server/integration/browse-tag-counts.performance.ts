import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AlbumQuerySchema } from '@repo/schemas/media'
import {
  AlbumTagCountsQuerySchema,
  TrackTagCountsQuerySchema,
} from '@repo/schemas/tag-counts'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

type PlanNode = {
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Loops': number
  Plans: PlanNode[]
}
const PlanNodeSchema: z.ZodType<PlanNode> = z.lazy(() =>
  z.object({
    'Relation Name': z.string().optional(),
    'Index Name': z.string().optional(),
    'Actual Loops': z.number(),
    Plans: z.array(PlanNodeSchema).default([]),
  }),
)

/**
 * The tag location fixture of the Track query budgets: about two own tags on
 * each of 18,000 tracks (Sonovault rows, a tenth unverified, a few removed, a
 * few added by the owner); a broad tag with 300 subtags on half of them and
 * on 400 albums; a narrow tag on every 25th track, 20 albums and a tenth of
 * the artists; a rare tag on one track; a hidden tag; sixty filler tags.
 */
async function seedTagFixture() {
  const { rebuildTagAncestors } = await import('@/services/tag-hierarchy')
  await pool.query(`
    insert into tag (id, media_type, name, kind) values
      ('loc-broad', 'album', 'Location Tide', 'genre'),
      ('loc-narrow', 'album', 'Location Narrow', 'genre'),
      ('loc-rare', 'album', 'Location Rare', 'genre'),
      ('loc-micro', 'album', 'Location Micro', 'genre'),
      ('loc-owner', 'album', 'Location Owner', 'genre'),
      ('loc-hidden', 'album', 'Location Hidden', 'genre');
    update tag set hidden = true where id = 'loc-hidden';
    insert into tag (id, media_type, name, kind)
    select 'loc-sub-' || n, 'album'::media_type, 'Location Tide ' || n, 'genre' from generate_series(1, 300) n
    union all
    select 'loc-filler-' || n, 'album'::media_type, 'Location Filler ' || n, 'genre' from generate_series(1, 60) n;
    insert into tag_identity (media_type, normalized_name, kind, tag_id)
    select media_type, lower(name), kind, id from tag where id like 'loc-%';
    insert into tag_parent (media_type, child_key, parent_key)
    select 'album'::media_type, 'location tide ' || n, 'location tide' from generate_series(1, 300) n;
    insert into track_tag (media_item_id, tag_id, sonovault, verified)
    select 'track-' || n, 'loc-sub-' || (1 + n % 300), true, n % 10 <> 0
    from generate_series(2, 18000, 2) n
    union all
    select 'track-' || n, 'loc-filler-' || (1 + n % 60), true, n % 10 <> 1
    from generate_series(1, 18000) n
    union all
    select 'track-' || n, 'loc-narrow', true, true from generate_series(25, 18000, 25) n
    union all
    select 'track-' || n, 'loc-hidden', true, true from generate_series(7, 18000, 70) n
    union all
    select 'track-19995', 'loc-rare', true, true;
    insert into track_tag (media_item_id, tag_id, sonovault, verified, owner, owner_changed_at)
    select 'track-' || n, 'loc-owner', false, false, 'added', timestamp '2026-11-01'
    from generate_series(30, 18000, 600) n;
    update track_tag set owner = 'removed', owner_changed_at = timestamp '2026-11-01'
    where tag_id like 'loc-%' and owner is null
      and media_item_id in (select 'track-' || n from generate_series(997, 18000, 997) n);
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || n, 'loc-sub-' || (1 + n % 300) from generate_series(1, 400) n
    union all
    select 'album-' || n, 'loc-narrow' from generate_series(50, 1000, 50) n
    union all
    select 'album-' || n, 'loc-micro' from generate_series(1, 300, 3) n
    union all
    select 'album-' || n, 'loc-owner' from generate_series(1, 5) n;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'location-profile-' || n, 'artist-' || n, 'location-fixture', '{}',
      jsonb_build_object('tags', jsonb_build_array('Location Tide 7', 'Location Micro', 'Location Narrow'))
    from generate_series(10, 1000, 10) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select 'artist-' || n, 'location-fixture', 'location-profile-' || n from generate_series(10, 1000, 10) n;
    insert into media_credit (media_item_id, artist_id, role)
    select 'album-' || n, 'artist-' || n, 'artist' from generate_series(1, 1000) n
    on conflict do nothing;
  `)
  await rebuildTagAncestors(database, 'album')
  for (const table of [
    'tag',
    'tag_identity',
    'tag_parent',
    'tag_ancestor',
    'track_tag',
    'library_track',
    'media_item_tag',
    'artist_provider_snapshot',
    'artist_provider_current_state',
    'media_credit',
  ])
    await pool.query(`vacuum analyze ${table}`)
}

// Track coverage reuses the tag memberships already read for the counts.
// Shared blocks fell from 78,348 to 64,725 for Auto, 30,285 to 16,542 for the
// Tags filter, and 73,046 to 62,485 for Track and Album levels.
const budgets: Record<string, number> = {
  'track tag counts, no filters': 76_000,
  'track tag counts, Tags filter': 24_000,
  'track tag counts, track and album': 72_000,
  'album tag counts, no filters': 5_300,
}
const budget = (label: string) => budgets[label] ?? 0

let seeding: Promise<void> | undefined
const seeded = () => (seeding ??= seedTagFixture())

it('bounds the tag counts of the results shown (TAGP-20)', async () => {
  await seeded()
  const { queryAlbumTagCounts, queryTrackTagCounts } =
    await import('@/services/browse-tag-counts')
  const tide = JSON.stringify([{ field: 'genre', value: 'Location Tide' }])
  const workloads = [
    {
      label: 'track tag counts, no filters',
      read: () => queryTrackTagCounts(TrackTagCountsQuerySchema.parse({})),
      total: 20_000,
    },
    {
      label: 'track tag counts, Tags filter',
      read: () =>
        queryTrackTagCounts(TrackTagCountsQuerySchema.parse({ filters: tide })),
      total: 8_832,
    },
    {
      label: 'track tag counts, track and album',
      read: () =>
        queryTrackTagCounts(
          TrackTagCountsQuerySchema.parse({ tagLevels: 'track,album' }),
        ),
      total: 20_000,
    },
    {
      label: 'album tag counts, no filters',
      read: () => queryAlbumTagCounts(AlbumTagCountsQuerySchema.parse({})),
      total: 1_000,
    },
  ]
  for (const { label, read, total } of workloads) {
    // Every track_tag read is one pass over Browse rows or a probe per tag.
    const scans: PlanNode[] = []
    const inspect = (plan: unknown) => {
      const visit = (node: PlanNode) => {
        if (node['Relation Name'] === 'track_tag') scans.push(node)
        node.Plans.forEach(visit)
      }
      visit(PlanNodeSchema.parse(plan))
    }
    const started = performance.now()
    const result = await checkBudget(
      label,
      budget(label),
      // The statement in a transaction without JIT, and the read cache's
      // two snapshot checks.
      6,
      async () => {
        const started = performance.now()
        const counts = await read()
        process.stdout.write(
          `${label}: ${(performance.now() - started).toFixed(0)} ms through the service\n`,
        )
        return counts
      },
      undefined,
      inspect,
    )
    process.stdout.write(
      `${label}: ${(performance.now() - started).toFixed(0)} ms with the replays\n`,
    )
    if (total !== undefined) expect(result.total, label).toBe(total)
    expect(result.tags.length, label).toBeGreaterThan(0)
    // A tag's Sonovault rows may be probed once per tag, never per track.
    for (const scan of scans) {
      expect(
        scan['Actual Loops'],
        `${label} track_tag loops`,
      ).toBeLessThanOrEqual(400)
      if (scan['Index Name'])
        expect(scan['Index Name'], label).toMatch(
          /^track_tag_(tag_media_browse_idx|media_browse_idx|pkey)$/,
        )
    }
  }
})

// TAGP-16: shared blocks first measured on the fixture, plus half, on
// PostgreSQL 17 in 2026-12. Has tags and Has artist tags on Tracks were
// measured again when the artist set stopped projecting every profile label
// (media-facets.performance.ts: 2.1 to 2.6 seconds on 52,000 synthetic
// profiles, now under 250 ms): it reads every current profile and the credits
// of every library track, so on this fixture's 100 profiles it reads more
// than the projection did (Has tags 2,307 to 3,820 blocks before, 6,702 to
// 8,668 after; Has artist tags 1,096 to 2,691 before, 5,350 to 6,945 after)
// in a similar time (12 to 34 ms). Tracks suggestions read those sets at
// every Tag location: "has tags" 12,545 blocks (170 ms) before, 48,953
// (about 260 ms) after; "has artist tags no" 2,304 (62 ms) before, 23,574
// (83 ms) after.
const presenceBudgets: Record<string, number> = {
  'Tracks hasTags Yes, Title page': 11_709,
  'Tracks hasTags Yes, Added page': 12_455,
  'Tracks hasTags Yes, count': 10_053,
  'Tracks hasTags No, Title page': 13_002,
  'Tracks hasTags No, Added page': 12_437,
  'Tracks hasTags No, count': 10_053,
  'Tracks hasAlbumTags Yes, Title page': 3_230,
  'Tracks hasAlbumTags Yes, Added page': 3_978,
  'Tracks hasAlbumTags Yes, count': 2_253,
  'Tracks hasAlbumTags No, Title page': 4_388,
  'Tracks hasAlbumTags No, Added page': 3_957,
  'Tracks hasAlbumTags No, count': 2_253,
  'Tracks hasArtistTags Yes, Title page': 10_418,
  'Tracks hasArtistTags Yes, Added page': 9_762,
  'Tracks hasArtistTags Yes, count': 8_025,
  'Tracks hasArtistTags No, Title page': 9_017,
  'Tracks hasArtistTags No, Added page': 9_728,
  'Tracks hasArtistTags No, count': 8_025,
  'Tracks hasTags Yes at Track and Album, count': 3_144,
  'Albums hasTags Yes, page': 1_068,
  'Albums hasTags Yes, count': 365,
  'Albums hasArtistTags Yes, page': 494,
  'Albums hasArtistTags Yes, count': 330,
  'Tracks hasTags No at Track and Album, count': 3_144,
  'Albums hasTags No, page': 1_188,
  'Albums hasTags No, count': 365,
  'Albums hasArtistTags No, page': 1_694,
  'Albums hasArtistTags No, count': 330,
  'Tracks live suggestions for "has tags"': 73_430,
  'Tracks live suggestions for "has artist tags no"': 35_361,
  'Albums live suggestions for "has"': 3_167,
}
const presenceBudget = (label: string) => presenceBudgets[label] ?? 0
// Tables of tags, tag memberships and artist profiles.
const tagTables = new Set([
  'tag',
  'tag_ancestor',
  'tag_alias',
  'tag_identity',
  'track_tag',
  'media_item_tag',
  'media_credit',
  'artist_provider_current_state',
  'artist_provider_snapshot',
])

it('bounds the Has tags fields (TAGP-16)', async () => {
  await seeded()
  const { queryBrowseCount, queryBrowsePageIds } =
    await import('@/services/browse')
  const filter = (field: string, value: string) =>
    JSON.stringify([{ field, value, mode: 'required' }])
  const workloads: {
    label: string
    read: () => Promise<unknown>
    statements: number
  }[] = []
  for (const field of ['hasTags', 'hasAlbumTags', 'hasArtistTags'])
    for (const value of ['Yes', 'No']) {
      for (const [sort, sortBy, direction] of [
        ['Title', 'title', 'asc'],
        ['Added', 'dateAdded', 'desc'],
      ] as const)
        workloads.push({
          label: `Tracks ${field} ${value}, ${sort} page`,
          read: () =>
            queryBrowsePageIds(
              'track',
              TrackQuerySchema.parse({
                size: 100,
                sortBy,
                direction,
                filters: filter(field, value),
              }),
            ),
          statements: 1,
        })
      workloads.push({
        label: `Tracks ${field} ${value}, count`,
        read: () =>
          queryBrowseCount(
            'track',
            TrackQuerySchema.parse({ filters: filter(field, value) }),
          ),
        statements: 3,
      })
    }
  for (const value of ['Yes', 'No']) {
    workloads.push({
      label: `Tracks hasTags ${value} at Track and Album, count`,
      read: () =>
        queryBrowseCount(
          'track',
          TrackQuerySchema.parse({
            tagLevels: 'track,album',
            filters: filter('hasTags', value),
          }),
        ),
      statements: 3,
    })
    for (const field of ['hasTags', 'hasArtistTags']) {
      workloads.push({
        label: `Albums ${field} ${value}, page`,
        read: () =>
          queryBrowsePageIds(
            'album',
            AlbumQuerySchema.parse({
              size: 100,
              filters: filter(field, value),
            }),
          ),
        statements: 1,
      })
      workloads.push({
        label: `Albums ${field} ${value}, count`,
        read: () =>
          queryBrowseCount(
            'album',
            AlbumQuerySchema.parse({ filters: filter(field, value) }),
          ),
        statements: 3,
      })
    }
  }
  const { listBrowseFacets } = await import('@/services/browse')
  // Suggestions build the sets only when the text names a field.
  for (const [library, q] of [
    ['track', 'has tags'],
    ['track', 'has artist tags no'],
    ['album', 'has'],
  ] as const)
    workloads.push({
      label: `${library === 'track' ? 'Tracks' : 'Albums'} live suggestions for "${q}"`,
      read: async () => {
        const facets = await listBrowseFacets(library, { q })
        expect(
          facets.filter((row) => row.field.startsWith('has')).length,
        ).toBeGreaterThan(0)
        return facets
      },
      // The read and the facet cache's snapshot checks.
      statements: 7,
    })
  for (const { label, read, statements } of workloads) {
    const loops: string[] = []
    const inspect = (plan: unknown) => {
      const visit = (node: PlanNode) => {
        // Sets are built once: no tag or profile table is read per item.
        const relation = node['Relation Name']
        if (relation && tagTables.has(relation) && node['Actual Loops'] > 400)
          loops.push(`${relation} × ${node['Actual Loops']}`)
        node.Plans.forEach(visit)
      }
      visit(PlanNodeSchema.parse(plan))
    }
    await checkBudget(
      label,
      presenceBudget(label),
      statements,
      async () => {
        const started = performance.now()
        const result = await read()
        process.stdout.write(
          `${label}: ${(performance.now() - started).toFixed(0)} ms through the service\n`,
        )
        return result
      },
      undefined,
      inspect,
    )
    expect(loops, `${label} loops`).toEqual([])
  }
})

it('bounds Tracks tag counts with overlapping artist profiles (TAGP-20)', async () => {
  await seeded()
  // As in the cold autocomplete fixture, half the tracks have a second
  // credit. Shared labels must count once even when both profiles hold them.
  await pool.query(`
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'dense-profile-' || n, 'artist-' || n, 'dense-fixture', '{}',
      jsonb_build_object('tags', (
        select jsonb_build_array('Location Narrow') || jsonb_agg('Dense genre ' || label order by label)
        from generate_series(1, 160) label
        where label <= 24 or (n * n + n * label + label * label) % 177 < 40
      ))
    from generate_series(1, 1000) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select 'artist-' || n, 'dense-fixture', 'dense-profile-' || n from generate_series(1, 1000) n;
    insert into media_credit (media_item_id, artist_id, role, billing_order)
    select 'track-' || n, 'artist-' || (1 + (n + n / 40) % 1000), 'artist', 1
    from generate_series(1, 20000, 2) n where (n - 1) % 1000 <> (n + n / 40) % 1000;
  `)
  for (const table of [
    'artist_provider_snapshot',
    'artist_provider_current_state',
    'media_credit',
  ])
    await pool.query(`vacuum analyze ${table}`)

  const { queryTrackTagCounts } = await import('@/services/browse-tag-counts')
  // Materializing every set's keys spilled to disk. The per-set union
  // used no temporary blocks and about 66k shared blocks.
  const result = await checkBudget(
    'track tag counts, overlapping artist profiles',
    80_000,
    6,
    () => queryTrackTagCounts(TrackTagCountsQuerySchema.parse({})),
  )
  expect(result.total).toBe(20_000)
  // Auto omits the 2,179 tracks with two or more visible album tags.
  expect(result.tags.find((tag) => tag.key === 'dense genre 1')).toMatchObject({
    count: 17_821,
    artist: 20_000,
    track: 0,
    album: 0,
  })
  // Some tracks have this tag directly and through both credits.
  const explicit = await queryTrackTagCounts(
    TrackTagCountsQuerySchema.parse({ tagLevels: 'track,artist' }),
  )
  expect(
    explicit.tags.find((tag) => tag.key === 'location narrow'),
  ).toMatchObject({
    count: 20_000,
    artist: 20_000,
  })
})
