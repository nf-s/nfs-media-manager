import { beforeAll, expect, it, vi } from 'vitest'
import {
  ResourceSearchQuerySchema,
  ResourceSearchScopeSchema,
  type ResourceSearchScope,
} from '@repo/schemas/resource-search'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

// SEARCH-10 on the shared fixture of 20,000 synthetic tracks, 1,000 albums
// and 1,000 artists, with 5,000 films, 5,000 videos in 20 channels and
// 5,000 tracks outside the library added below, all in `resource_search`.
// Every name is invented.
const { pool, database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

beforeAll(async () => {
  // Marks committed between a read and its explained repeat would change
  // what the repeat reads; nothing may vacuum or analyze them meanwhile.
  await pool.query(`
    alter table resource_search_dirty set (autovacuum_enabled = false);
    alter table resource_search set (autovacuum_enabled = false);
    insert into media_item (id, slug, media_type, title, release_date)
    select 'film-' || n, 'film-' || n, 'film', 'Synthetic film ' || n,
      timestamp '1950-01-01' + n * interval '5 days'
    from generate_series(1, 5000) n;
    insert into film (media_item_id) select id from media_item where media_type = 'film';
    insert into subscription_source (id, type, title)
    select 'UCsynthetic' || lpad(n::text, 13, '0'), 'youtube', 'Synthetic channel ' || n
    from generate_series(1, 20) n;
    insert into subscription_item (id, source_id, type, title, artists, published_at, search)
    select 'video-' || n, 'UCsynthetic' || lpad((1 + n % 20)::text, 13, '0'), 'youtube',
      'Synthetic video ' || n, '[]', timestamp '2020-01-01' + n * interval '1 hour',
      to_tsvector('simple', 'Synthetic video ' || n)
    from generate_series(1, 5000) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'shadow-' || n, 'shadow-' || n, 'track',
      case when n > 4990 then 'Quicksilver shadow ' else 'Shadow track ' end || n, false
    from generate_series(1, 5000) n;
    insert into library_track (media_item_id, scrobble_count)
    select 'shadow-' || n, 0 from generate_series(1, 5000) n;
  `)
  const { drainResourceSearchMarks, rebuildResourceSearchIndex } =
    await import('@/services/resource-search-index')
  await rebuildResourceSearchIndex(database)
  let pending = true
  while (pending)
    ({ pending } = await drainResourceSearchMarks(database, {
      limit: 1_000,
      budgetMs: 10_000,
    }))
  for (const table of [
    'media_item',
    'film',
    'library_track',
    'subscription_source',
    'subscription_item',
    'resource_search',
    'resource_search_dirty',
  ])
    await pool.query(`vacuum analyze ${table}`)
  expect(
    (await pool.query('select count(*)::int as count from resource_search'))
      .rows,
  ).toEqual([{ count: 37_020 }])
}, 300_000)

async function read(q: string, libraryScope: ResourceSearchScope) {
  const { searchResources } = await import('@/services/resource-search')
  return searchResources(
    database,
    ResourceSearchQuerySchema.parse({ q, libraryScope }),
  )
}

it('checks a full start-page history in one read and keeps the surviving order', async () => {
  const { RecentSourceListSchema, resolveRecentSources } =
    await import('@/services/recent-sources')
  const sources = RecentSourceListSchema.parse([
    { kind: 'explore', itemId: 'track-20000' },
    { kind: 'artist', itemId: 'artist-999' },
    { kind: 'album', itemId: 'album-1000' },
    { kind: 'playlist', itemId: 'missing' },
    { kind: 'similar', itemId: 'track-1' },
    { kind: 'album', itemId: 'album-1' },
    { kind: 'mix', itemId: 'nts.missing' },
    { kind: 'library-playlist', itemId: 'missing' },
  ])
  const expected = sources.filter(({ itemId }) => !itemId.endsWith('missing'))
  // Measured 28 shared blocks for the entire batch on both visits.
  for (const visit of ['first', 'repeat']) {
    const answer = await checkBudget(
      `Recent sources, ${visit} visit`,
      64,
      1,
      () => resolveRecentSources(sources),
    )
    expect(answer.sources).toEqual(expected)
  }
})

// Measured 119, 133, 55, 788, 117 and 1,801 blocks in the library scope on
// PostgreSQL 17, and at most one block more across everything known.
const budgets: [label: string, q: string, sharedBlocks: number][] = [
  ['two-letter prefix', 'qu', 250],
  ['single word', 'quicksilver', 250],
  ['multi-word', 'quicksilver 19995', 120],
  ['typo', 'quicksilvr', 1_200],
  ['one letter', 'q', 250],
  // Every fixture track, album and artist and every film starts a word with it.
  ['one letter on every row', 'f', 2_700],
]

for (const [label, q, sharedBlocks] of budgets)
  it(`bounds a ${label} search in both scopes`, async () => {
    for (const scope of ['library', 'all'] as const) {
      const answer = await checkBudget(
        `${label} search, scope ${scope}`,
        sharedBlocks,
        1,
        () => read(q, scope),
      )
      expect(answer.indexing).toBe(false)
      expect(answer.groups.length).toBeGreaterThan(0)
    }
  })

it('checks only the matching shelf among ranked album collections', async () => {
  // The first album also appears as the ranked album 41. The displayed
  // count excludes that unranked occurrence, even on a single search hit.
  await pool.query(`
    insert into playlist (id, name, kind, added_to_library)
    select 'shelf-' || n, 'Shelf ' || n, 'collection', true from generate_series(1, 80) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'shelf-' || n, 'album-' || i, case when i <= 40 then 0 else i end
    from generate_series(1, 80) n, generate_series(1, 100) i;
    insert into catalog_observation (id, media_item_id, provider, operation, subject_kind,
      subject_id, target_kind, target_id, relationship_role, position, details)
    select playlist_id || media_item_id, media_item_id, 'synthetic', 'album-collection-scan',
      'collection', playlist_id, 'album', media_item_id, 'collection-member', position,
      jsonb_build_object('source', jsonb_build_object('referenceType', 'group', 'groupId', media_item_id))
    from playlist_item where position > 0;
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    values ('alternate', 'album-1', 'synthetic', 'group', 'album-41');
  `)
  for (const table of [
    'playlist',
    'playlist_item',
    'catalog_observation',
    'provider_reference',
  ])
    await pool.query(`vacuum analyze ${table}`)
  const { drainResourceSearchMarks } =
    await import('@/services/resource-search-index')
  const drained = await drainResourceSearchMarks(database, {
    limit: 1_000,
    budgetMs: 10_000,
  })
  expect(drained.pending).toBe(false)
  await pool.query('vacuum analyze resource_search')
  await pool.query('vacuum analyze resource_search_dirty')
  for (const scope of ResourceSearchScopeSchema.options) {
    const answer = await checkBudget(
      `One album collection, scope ${scope}`,
      2_000,
      1,
      () => read('shelf 33', scope),
    )
    expect(answer.groups).toMatchObject([
      {
        kind: 'collection',
        total: 1,
        results: [{ id: 'shelf-33', itemCount: 99 }],
      },
    ])
  }
})
