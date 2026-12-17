import '@hono/zod-openapi'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { BrowseFacetQuery } from '@repo/schemas/browse'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const FacetPlanSchema = z.object({
  Plans: z
    .array(
      z.object({
        'Subplan Name': z.string().optional(),
        'Actual Rows': z.number(),
      }),
    )
    .default([]),
})

const { pool, database, checkBudget, logQuery } =
  createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
}))

it('bounds cold Tracks autocomplete with redundant listening rows and overlapping tags', async () => {
  const { listBrowseFacets, refreshTrackFacetVocabularyForMaintenance } =
    await import('@/services/browse')
  await pool.query(`
    update library_track set spotify_track_id = 'FIXTURE' || lpad(substring(media_item_id from 7), 15, '0');
    insert into media_item (id, slug, media_type, title, source_label)
    select 'facet-placeholder-' || n, 'facet-placeholder-' || n, 'track', 'Hidden fixture ' || n, 'lastfm'
    from generate_series(1, 16000) n;
    insert into library_track (media_item_id)
    select id from media_item where source_label = 'lastfm';
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    select 'fixture-listener', 'fixture-artist', 'hidden-fixture-' || n, 'facet-placeholder-' || n
    from generate_series(1, 16000) n;
    insert into lastfm_track_link (username, artist_key, track_key, track_media_item_id, strategy)
    select 'fixture-listener', 'fixture-artist', 'hidden-fixture-' || n, 'track-' || n, 'exact'
    from generate_series(1, 16000) n;
    insert into tag (id, media_type, name, kind)
    select 'cold-genre-' || n, 'album', 'Fixture Genre ' || case when n < 100 then lpad(n::text, 2, '0') else n::text end, 'genre'
    from generate_series(1, 160) n;
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || n, 'cold-genre-' || label
    from generate_series(1, 1000) n
    cross join lateral generate_series(1, case when n % 2 = 0 then 20 else 1 end) label;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'cold-profile-' || n, 'artist-' || n, 'lastfm', '{}',
      jsonb_build_object('tags', (
        select jsonb_agg('Fixture Genre ' || case when label < 100 then lpad(label::text, 2, '0') else label::text end)
        from generate_series(1, 160) label
        where label <= 24 or (n * n + n * label + label * label) % 177 < 40
      ))
    from generate_series(1, 1000) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select 'artist-' || n, 'lastfm', 'cold-profile-' || n from generate_series(1, 1000) n;
    insert into media_credit (media_item_id, artist_id, role, billing_order)
    select 'track-' || n, 'artist-' || (1 + (n + n / 40) % 1000), 'artist', 1
    from generate_series(1, 20000, 2) n where (n - 1) % 1000 <> (n + n / 40) % 1000;
    insert into track_tag (media_item_id, tag_id, sonovault, verified)
    select 'track-' || n, 'cold-genre-' || label, true, true
    from generate_series(2, 20000, 2) n cross join generate_series(17, 22) label;
    insert into artist (id, name) values ('facet-uncategorized', 'Unlabelled Collaborator');
    insert into media_credit (media_item_id, artist_id, role, billing_order)
    values ('track-1', 'facet-uncategorized', 'artist', 2);
    insert into track_tag (media_item_id, tag_id, owner)
    values ('track-1', 'cold-genre-1', 'added');
    insert into track_facet_state (singleton, builder, maintenance_only)
    values (true, current_user, true)
    on conflict (singleton) do update set maintenance_only = true;
  `)
  for (const table of [
    'media_item',
    'library_track',
    'media_credit',
    'media_item_tag',
    'lastfm_track_source',
    'lastfm_track_link',
    'tag',
    'track_tag',
    'artist_provider_snapshot',
    'artist_provider_current_state',
  ])
    await pool.query(`vacuum analyze ${table}`)

  const cases = [
    { q: '', blocks: 42_000, maxCreditSets: 9_000 },
    { q: 'f', blocks: 42_000, maxCreditSets: 9_000 },
    { q: 'fixture genre 17', blocks: 42_000, maxCreditSets: 3 },
  ]
  const measure = async (
    { q, blocks, maxCreditSets }: (typeof cases)[number],
    libraryScope?: 'all',
  ) => {
    const scope = libraryScope ? 'All known' : 'cold'
    const label = q ? `${scope} facets for ${q}` : `${scope} facets on focus`
    let creditSets: number | undefined
    const suggestions = await checkBudget(
      label,
      blocks,
      libraryScope ? 7 : 13,
      () => listBrowseFacets('track', { q, limitPerField: 50, libraryScope }),
      undefined,
      (plan) => {
        const sets = FacetPlanSchema.parse(plan).Plans.find(
          (node) =>
            node['Subplan Name'] === 'CTE browse_track_facet_artist_sets',
        )
        if (sets) creditSets = sets['Actual Rows']
      },
    )
    if (creditSets === undefined)
      throw new Error('Expected the artist-tag plan')
    process.stdout.write(
      `${label}: ${creditSets}/${maxCreditSets} credited tag sets\n`,
    )
    expect(creditSets, label + ' credited tag sets').toBeLessThanOrEqual(
      maxCreditSets,
    )
    const statements = logQuery.mock.calls.map(([sql]) => sql)
    const setting = statements.findIndex(
      (statement) =>
        statement.includes("set_config('jit', 'off', true)") &&
        statement.includes("set_config('statement_timeout'"),
    )
    expect(setting).toBeGreaterThan(0)
    expect(statements[setting - 1]).toBe('begin read only')
    expect(statements[setting + 1]).toContain('browse_track_facet_counts')
    expect(statements[setting + 2]).toBe('commit')
    expect(suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'artistTag',
          value: 'fixture genre 17',
          count: 20000,
        }),
        expect.objectContaining({
          field: 'trackTag',
          value: 'fixture genre 17',
          count: 10000,
        }),
      ]),
    )
    return suggestions
  }

  // Every visible fixture track is still a member. A scoped live lookup
  // must return the same ordered suggestions without expanding each credit.
  const cold = []
  for (const workload of cases) {
    const suggestions = await measure(workload)
    expect(await measure(workload, 'all')).toEqual(suggestions)
    cold.push(suggestions)
  }
  expect(
    await checkBudget('All known Tracks missing suggestion', 42_000, 7, () =>
      listBrowseFacets('track', {
        q: 'absent fixture term',
        libraryScope: 'all',
      }),
    ),
  ).toEqual([])

  const inherited = { q: 'fixture genre 01' }
  const combined = {
    ...inherited,
    tagLevels: ['track', 'artist'],
  } satisfies Partial<BrowseFacetQuery>
  const beforePublish = []
  for (const query of [inherited, combined]) {
    const suggestions = await listBrowseFacets('track', query)
    expect(suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'genre',
          value: 'fixture genre 01',
          count: 20_000,
        }),
        expect.objectContaining({
          field: 'trackTag',
          value: 'fixture genre 01',
          count: 1,
        }),
      ]),
    )
    beforePublish.push(suggestions)
    expect(
      await listBrowseFacets('track', { ...query, libraryScope: 'all' }),
    ).toEqual(suggestions)
  }
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
  for (const [index, { q }] of cases.entries())
    expect(await listBrowseFacets('track', { q, limitPerField: 50 })).toEqual(
      cold[index],
    )
  for (const [index, query] of [inherited, combined].entries())
    expect(await listBrowseFacets('track', query)).toEqual(beforePublish[index])

  const { default: app } = await import('@/app')
  const request = (
    q: string,
    libraryScope?: 'all' | 'outside',
    fresh = false,
  ) =>
    app.request(
      '/api/v1/tracks/facets?' +
        new URLSearchParams({
          q,
          limitPerField: '25',
          ...(libraryScope ? { libraryScope } : {}),
          ...(fresh ? { fresh: 'true' } : {}),
        }),
      { headers: { cookie: 'session=fixture' } },
    )
  const payload = z.object({ data: z.array(z.unknown()) })
  const read = async (q: string) => {
    const response = await request(q, undefined, true)
    expect(response.status).toBe(200)
    return payload.parse(await response.json()).data
  }
  const writer = await pool.connect()
  try {
    await writer.query('begin')
    await writer.query(`update lastfm_track_source set manually_matched = true
      where track_media_item_id = 'facet-placeholder-1'`)
    expect(await read('hidden fixture')).toEqual([])
    await writer.query('commit')
  } finally {
    await writer.query('rollback')
    writer.release()
  }
  expect(await read('hidden fixture')).toMatchObject([
    { field: 'title', value: 'Hidden fixture 1', count: 1 },
  ])

  // Hold a live facet source beyond the statement deadline. Both focusing
  // and typing can still use the published default-library vocabulary.
  const blocker = await pool.connect()
  const reader = await pool.connect()
  try {
    try {
      await blocker.query('begin')
      await blocker.query('lock table track_tag in access exclusive mode')
      await reader.query("set statement_timeout = '250ms'")
    } finally {
      reader.release()
    }
    for (const q of ['', 'f', 'fixture genre 18', 'hidden fixture']) {
      const saved = await request(q)
      expect(saved.status).toBe(200)
      expect(saved.headers.get('X-Media-Suggestion-Freshness')).toBe(
        'published',
      )
      expect(saved.headers.get('Access-Control-Expose-Headers')).toContain(
        'X-Media-Suggestion-Freshness',
      )
      const { data } = payload.parse(await saved.json())
      if (q === 'hidden fixture') expect(data).toEqual([])
      else expect(data.length).toBeGreaterThan(0)
    }
    const scopes: (undefined | 'all' | 'outside')[] = [
      undefined,
      'all',
      'outside',
    ]
    for (const scope of scopes) {
      const response = await request('fixture genre 18', scope, !scope)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({
        message: 'Track suggestions took too long',
      })
    }
  } finally {
    try {
      await blocker.query('rollback')
      await pool.query('reset statement_timeout')
    } finally {
      blocker.release()
    }
  }
  expect(await read('fixture genre 18')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: 'trackTag',
        value: 'fixture genre 18',
        count: 10_000,
      }),
    ]),
  )
  await pool.query('update track_facet_state set retry_after = now()')
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
  const current = await request('hidden fixture')
  expect(current.headers.has('X-Media-Suggestion-Freshness')).toBe(false)
  expect(payload.parse(await current.json()).data).toMatchObject([
    { field: 'title', value: 'Hidden fixture 1', count: 1 },
  ])

  // Two tracks are outside, and one shares an origin with a member.
  await pool.query(`
    update media_item set in_library = false where id in ('track-2', 'track-4');
    insert into catalog_observation (id, media_item_id, target_kind, target_id, provider, operation)
    select 'origin-' || id, id, 'track', id, 'fixture', 'fixture-source'
    from media_item where id in ('track-2', 'track-6');
  `)
  const selected = {
    discoverySourceScope: 'selection',
    discoverySources: 'fixture-source',
  } satisfies Partial<BrowseFacetQuery>
  const scopes = [
    { query: { libraryScope: 'outside' }, count: 2 },
    { query: { libraryScope: 'outside', ...selected }, count: 1 },
    { query: { libraryScope: 'all', ...selected }, count: 2 },
    { query: selected, count: 1 },
  ] satisfies { query: Partial<BrowseFacetQuery>; count: number }[]
  try {
    for (const { query, count } of scopes) {
      const value = 'fixture genre 17'
      const options = await listBrowseFacets('track', { q: value, ...query })
      for (const field of ['trackTag', 'artistTag', 'genre'])
        expect(options).toContainEqual(
          expect.objectContaining({ field, value, count }),
        )
    }
  } finally {
    await pool.query(`
      delete from catalog_observation where id in ('origin-track-2', 'origin-track-6');
      update media_item set in_library = true where id in ('track-2', 'track-4');
    `)
  }
})

// TAGP-16 on the tag-rich profiles above: shared blocks first measured on
// PostgreSQL 17 in 2026-12, plus half. An unfiltered Tracks count reads
// 370,168 blocks here, most of them testing the Last.fm placeholders.
const tagPresenceBudgets: Record<string, number> = {
  'Tracks hasTags Yes, Title page': 9_369,
  'Tracks hasTags Yes, count': 562_611,
  'Tracks hasTags No, Title page': 568_238,
  'Tracks hasTags No, count': 562_611,
  'Tracks hasArtistTags Yes, Title page': 4_286,
  'Tracks hasArtistTags Yes, count': 557_528,
  'Tracks hasArtistTags No, Title page': 563_154,
  'Tracks hasArtistTags No, count': 557_528,
}

it('bounds the Has tags fields across tag-rich profiles', async () => {
  const { queryBrowseCount, queryBrowsePageIds } =
    await import('@/services/browse')
  const filter = (field: string, value: string) =>
    JSON.stringify([{ field, value, mode: 'required' }])
  for (const field of ['hasTags', 'hasArtistTags'])
    for (const value of ['Yes', 'No']) {
      const filters = filter(field, value)
      const workloads = [
        {
          label: `Tracks ${field} ${value}, Title page`,
          read: () =>
            queryBrowsePageIds(
              'track',
              TrackQuerySchema.parse({
                size: 100,
                sortBy: 'title',
                direction: 'asc',
                filters,
              }),
            ),
          statements: 1,
        },
        {
          label: `Tracks ${field} ${value}, count`,
          read: () =>
            queryBrowseCount('track', TrackQuerySchema.parse({ filters })),
          statements: 3,
        },
      ]
      for (const { label, read, statements } of workloads)
        await checkBudget(
          label,
          tagPresenceBudgets[label] ?? 0,
          statements,
          async () => {
            const started = performance.now()
            const result = await read()
            process.stdout.write(
              `${label}: ${(performance.now() - started).toFixed(0)} ms through the service\n`,
            )
            return result
          },
        )
    }
})
