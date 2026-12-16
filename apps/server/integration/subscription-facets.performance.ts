import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { BrowseCountSchema, BrowsePageSliceSchema } from '@repo/schemas/browse'
import {
  SubscriptionFilterOptionSchema,
  SubscriptionItemSchema,
} from '@repo/schemas/subscriptions'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const owner = vi.hoisted(() => ({
  id: 'subscription-performance-owner',
  email: 'subscription-performance@example.test',
  origin: 'https://subscription-performance.example.test',
  password: 'fixture-subscription-performance-password',
}))

vi.mock('@/env', async (importOriginal) => {
  const { env } = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...env,
      APP_URL: owner.origin,
      AUTH_BASE_URL: owner.origin,
      TRUSTED_ORIGINS: [owner.origin],
      OWNER_USER_ID: owner.id,
      OWNER_EMAIL: owner.email,
    },
  }
})

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

const name = `subscription_perf_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
  connectionTimeoutMillis: 5000,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({
  ...connection,
  database: name,
  statement_timeout: 30_000,
})
const logQuery = vi.fn<(statement: string, params: unknown[]) => void>()
const database = drizzle(pool, { schema, logger: { logQuery } })
let cookie: string
let created = false

function id(n: number) {
  const spotify = Math.ceil(n / 500) % 5 === 0
  return `V${String(n).padStart(spotify ? 21 : 10, '0')}`
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(connection.host))
    throw new Error('Subscription performance tests require local PostgreSQL')
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network requests are forbidden in performance tests')
    }),
  )
  await admin.connect()
  await admin.query(`create database "${name}"`)
  created = true
  await migrate(database, { migrationsFolder: './drizzle' })
  await pool.query(`
    insert into subscription_source (id, title, type, subscribed)
    select case when n % 5 = 0 then 'S' else 'UC' end || lpad(n::text, 21, '0')
      || case when n % 5 = 0 then '' else '0' end,
      case when n = 1 then 'Fixture Orbit' when n = 2 then 'fixture orbit'
        else 'Fixture Channel ' || n end,
      case when n % 5 = 0 then 'spotify' else 'youtube' end, n <= 160
    from generate_series(1, 200) n;
    insert into subscription_item (id, source_id, type, title, description,
      tags, added_to_library, published_at, watched_at, search)
    select 'V' || lpad(n::text, case when b.source_number % 5 = 0 then 21 else 10 end, '0'),
      s.id, s.type, t.title,
      repeat(md5(n::text) || md5((n * 3)::text), 9),
      case when n % 20 = 0 then '["Shared", "shared", "Rare Sky"]'::jsonb
        when n % 20 = 1 then '[]'::jsonb
        else jsonb_build_array('Shared', 'Fixture Topic ' || n % 400) end,
      n > 80000 and n % 100 = 0,
      timestamp '2026-01-01' + n * interval '1 minute',
      case when n % 8 = 0 then timestamp '2026-12-01' end,
      to_tsvector('simple', t.title)
    from generate_series(1, 100000) n
    cross join lateral (values (1 + (n - 1) / 500)) b(source_number)
    join subscription_source s on s.id =
      case when b.source_number % 5 = 0 then 'S' else 'UC' end
      || lpad(b.source_number::text, 21, '0')
      || case when b.source_number % 5 = 0 then '' else '0' end
    cross join lateral (values (
      case when n in (1, 2) then 'Rare Comet'
        when n = 3 then 'Rare Comet Followup'
        when n > 80000 then 'Archive item ' || n
        else 'Fixture episode ' || n end)) t(title);
    insert into catalog_observation (id, target_kind, target_id, provider, operation)
    values ('fixture-selected', 'subscription-item', 'V0000080001', 'youtube', 'fixture-search');
  `)
  await pool.query('vacuum analyze subscription_item')
  await pool.query('vacuum analyze subscription_source')

  await database.insert(schema.user).values({
    id: owner.id,
    name: 'Fixture owner',
    email: owner.email,
    role: 'admin',
  })
  await database.insert(schema.account).values({
    id: owner.id,
    userId: owner.id,
    providerId: 'credential',
    accountId: owner.id,
    password: await hashPassword(owner.password),
    updatedAt: new Date(),
  })
  const { default: app } = await import('@/app')
  const login = await app.request(`${owner.origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin: owner.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: owner.email, password: owner.password }),
  })
  expect(login.status).toBe(200)
  cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database "${name}"`)
  await admin.end()
  vi.unstubAllGlobals()
})

const planNode = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Index Name': z.string().optional(),
  'Subplan Name': z.string().optional(),
  'Actual Rows': z.number().default(0),
  'Actual Loops': z.number().default(0),
  'Rows Removed by Join Filter': z.number().default(0),
  'Shared Hit Blocks': z.number(),
  'Shared Read Blocks': z.number(),
  'Temp Read Blocks': z.number(),
  'Temp Written Blocks': z.number(),
  Plans: z.array(z.unknown()).default([]),
})
const explain = z.tuple([
  z.object({
    'QUERY PLAN': z.tuple([
      z.object({
        Plan: planNode,
        JIT: z.object({ Functions: z.number() }).optional(),
        'Execution Time': z.number(),
      }),
    ]),
  }),
])

function planNodes(input: unknown): z.infer<typeof planNode>[] {
  const node = planNode.parse(input)
  return [node, ...node.Plans.flatMap(planNodes)]
}

const facetBudgets: Record<string, { blocks: number; temp: number }> = {
  broad: { blocks: 40_000, temp: 1_600 },
  'stress videos broad': { blocks: 75_000, temp: 2_000 },
  'stress videos typed': { blocks: 52_000, temp: 0 },
  'stress mixes broad': { blocks: 130_000, temp: 5_000 },
  'stress mixes typed': { blocks: 110_000, temp: 5_000 },
  'stress mixes miss': { blocks: 110_000, temp: 5_000 },
  'stress mixes outside': { blocks: 110_000, temp: 2_000 },
}

async function explainReads(calls: [string, unknown[]][]) {
  const settings = calls.find(([statement]) =>
    statement.startsWith("select set_config('jit', 'off', true)"),
  )
  const client = await pool.connect()
  try {
    if (settings) {
      await client.query('begin read only')
      await client.query(...settings)
    }
    const plans = []
    for (const [statement, args] of calls) {
      if (!/subscription_item\b/.test(statement)) continue
      const { rows } = await client.query(
        `explain (analyze, buffers, verbose, timing off, format json) ${statement}`,
        args,
      )
      const {
        Plan,
        JIT,
        'Execution Time': executionMs,
      } = explain.parse(rows)[0]['QUERY PLAN'][0]
      const nodes = planNodes(Plan)
      plans.push({
        executionMs,
        blocks: Plan['Shared Hit Blocks'] + Plan['Shared Read Blocks'],
        tempBlocks: Plan['Temp Read Blocks'] + Plan['Temp Written Blocks'],
        jitFunctions: JIT?.Functions ?? 0,
        rejectedPairs: nodes.reduce(
          (total, node) =>
            total + node['Rows Removed by Join Filter'] * node['Actual Loops'],
          0,
        ),
        billedKeys: nodes
          .filter((node) => node['Subplan Name'] === 'CTE billed_keys')
          .map((node) => node['Actual Rows'] * node['Actual Loops']),
        scans: nodes.flatMap((node) => {
          const name = node['Index Name'] ?? node['Relation Name']
          return name ? [name] : []
        }),
      })
    }
    return plans
  } finally {
    try {
      if (settings) await client.query('rollback')
    } finally {
      client.release()
    }
  }
}

async function request<T>(
  path: string,
  query: Record<string, string>,
  payload: z.ZodType<T>,
  label?: string,
) {
  const { default: app } = await import('@/app')
  logQuery.mockClear()
  const start = performance.now()
  const response = await app.request(
    `${owner.origin}/api/v1/subscriptions/${path}?${new URLSearchParams(query)}`,
    { headers: { cookie } },
  )
  const ms = Math.round(performance.now() - start)
  expect(response.status).toBe(200)
  const { data } = z.object({ data: payload }).parse(await response.json())
  if (label) {
    const calls = logQuery.mock.calls.slice()
    const plans = await explainReads(calls)
    process.stdout.write(
      `${label}: ${ms} ms API, ${calls.length} statements, ${JSON.stringify(plans)}\n`,
    )
    if (path === 'facets') {
      const mixes = query.library === 'mixes'
      const { blocks, temp } = facetBudgets[label] ?? {
        blocks: 28_000,
        temp: 0,
      }
      expect(calls.length).toBeLessThanOrEqual(mixes ? 8 : 5)
      expect(plans).toHaveLength(1)
      expect(plans[0]?.blocks).toBeLessThanOrEqual(blocks)
      expect(plans[0]?.tempBlocks).toBeLessThanOrEqual(temp)
      if (mixes) {
        expect(plans[0]?.jitFunctions).toBe(0)
        expect(plans[0]?.billedKeys).toEqual([2_001])
        expect(plans[0]?.rejectedPairs).toBeLessThan(100_000)
      }
    }
  }
  return data
}

const options = z.array(SubscriptionFilterOptionSchema)

it('counts exact facet options over the visible library and serves authenticated Browse rows and totals', async () => {
  const broad = await request(
    'facets',
    { limitPerField: '5' },
    options,
    'broad',
  )
  expect(broad.slice(0, 3)).toMatchObject([
    { field: 'live', value: 'Not live', count: 80200 },
    { field: 'genre', value: expect.stringMatching(/^shared$/i), count: 76200 },
    { field: 'watched', value: 'No', count: 70100 },
  ])

  const typed = await request(
    'facets',
    { q: 'rare comet' },
    options,
    'typed title',
  )
  expect(typed).toEqual([
    {
      field: 'title',
      value: 'Rare Comet',
      count: 2,
      label: 'Title: Rare Comet',
    },
    {
      field: 'title',
      value: 'Rare Comet Followup',
      count: 1,
      label: 'Title: Rare Comet Followup',
    },
  ])
  expect(
    await request('facets', { q: 'channel orbit' }, options, 'typed channel'),
  ).toMatchObject([
    {
      field: 'source',
      value: expect.stringMatching(/^fixture orbit$/i),
      count: 1000,
    },
  ])
  expect(
    await request('facets', { q: 'rare sky' }, options, 'typed tags'),
  ).toMatchObject([{ field: 'genre', value: 'Rare Sky', count: 4200 }])
  expect(
    await request('facets', { q: 'missing-value' }, options, 'miss'),
  ).toEqual([])
  const page = await request(
    'browse-page',
    { size: '40' },
    BrowsePageSliceSchema(SubscriptionItemSchema),
    'first page',
  )
  expect(page.items.map((item) => item.id)).toEqual(
    Array.from({ length: 40 }, (_, offset) => id(100000 - offset * 100)),
  )
  expect(page.hasMore).toBe(true)
  const searched = { q: 'rare comet', size: '2' }
  const first = await request(
    'browse-page',
    searched,
    BrowsePageSliceSchema(SubscriptionItemSchema),
    'filtered page',
  )
  const second = await request(
    'browse-page',
    { ...searched, page: '2' },
    BrowsePageSliceSchema(SubscriptionItemSchema),
  )
  expect(first.items).toHaveLength(2)
  expect(first.hasMore).toBe(true)
  expect(second.hasMore).toBe(false)
  expect(
    [...first.items, ...second.items].map((item) => item.id).sort(),
  ).toEqual([id(1), id(2), id(3)])
  expect(
    await request(
      'browse-count',
      searched,
      BrowseCountSchema,
      'filtered exact total',
    ),
  ).toEqual({
    totalCount: 3,
    unfilteredCount: 80200,
  })
  expect(
    await request('browse-count', {}, BrowseCountSchema, 'exact total'),
  ).toEqual({
    totalCount: 80200,
    unfilteredCount: 80200,
  })
})

it('reads suggestions with individually tagged videos and Mixes with inherited tags', async () => {
  await pool.query(`
    update subscription_item i set tags = i.tags || (
      select jsonb_agg('Archive tag ' || ((right(i.id, 6)::int * 11 + n) % 24000))
      from generate_series(1, 8) n
    ) where i.type = 'youtube';
    insert into subscription_source (id, title, type, subscribed)
      values ('lotradio.stress-member', 'Fixture broadcast', 'lotradio', true),
        ('lotradio.stress-archive', 'Fixture archive broadcast', 'lotradio', false);
    insert into artist (id, name)
      select 'stress-artist-' || n, 'Fixture DJ ' || n from generate_series(1, 2000) n;
    insert into media_item (id, slug, title, media_type, in_library)
      select 'stress-track-' || n, 'stress-track-' || n, 'Fixture recording ' || n, 'track', true
      from generate_series(1, 2000) n;
    insert into library_track (media_item_id)
      select 'stress-track-' || n from generate_series(1, 2000) n;
    insert into media_credit (media_item_id, artist_id, role)
      select 'stress-track-' || n, 'stress-artist-' || n, 'artist' from generate_series(1, 2000) n;
    insert into artist_provider_snapshot (id, artist_id, provider, normalized_data, payload)
      select 'stress-profile-' || n, 'stress-artist-' || n, 'lastfm',
        jsonb_build_object('tags', jsonb_build_array('Inherited synth', 'Fixture style ' || (n % 600))), '{}'
      from generate_series(1, 2000) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
      select 'stress-artist-' || n, 'lastfm', 'stress-profile-' || n from generate_series(1, 2000) n;
    -- Canonical tags and identities exercise the artist label lookup at library scale.
    insert into tag (id, media_type, name)
      select 'style-' || n, 'album', 'Fixture style ' || n from generate_series(0, 3999) n;
    insert into tag_identity (media_type, normalized_name, kind, tag_id)
      select 'album', 'fixture style ' || n, 'general', 'style-' || n from generate_series(0, 3999) n;
    insert into tag (id, media_type, name) values ('stress-tag-track', 'album', 'Track synth');
    insert into track_tag (media_item_id, tag_id, owner)
      select 'stress-track-' || n, 'stress-tag-track', 'added' from generate_series(1, 2000) n;
    insert into subscription_item (id, source_id, type, title, tags, published_at, artists, search)
      select 'lotradio.stress-' || n,
        case when n <= 30000 then 'lotradio.stress-member' else 'lotradio.stress-archive' end,
        'lotradio', 'Broadcast ' || n,
        case when n % 5 = 0 then '["Station synth"]'::jsonb else '[]'::jsonb end,
        timestamp '2026-01-01' + n * interval '1 minute',
        jsonb_build_array('Fixture DJ ' || (n % 2000 + 1), 'Fixture DJ ' || ((n + 17) % 2000 + 1)),
        ''::tsvector from generate_series(1, 45000) n;
    insert into catalog_observation(id, target_kind, target_id, media_item_id, provider, operation,
        relationship_role, subject_kind, subject_id, position)
      select 'stress-slot-' || n, 'track', 'stress-track-' || (n % 2000 + 1),
        'stress-track-' || (n % 2000 + 1), 'lotradio', 'station-feed', 'mix-track',
        'subscription-item', 'lotradio.stress-' || n, 1
      from generate_series(1, 45000) n where n % 3 = 0;
    insert into catalog_observation (id, target_kind, target_id, provider, operation)
      values ('stress-discovered', 'subscription-item', 'lotradio.stress-30001', 'lotradio', 'fixture-mix-search');
  `)
  for (const table of [
    'subscription_item',
    'subscription_source',
    'artist',
    'media_item',
    'library_track',
    'media_credit',
    'artist_provider_snapshot',
    'artist_provider_current_state',
    'tag',
    'tag_identity',
    'track_tag',
    'catalog_observation',
  ])
    await pool.query(`vacuum analyze ${table}`)

  const size = { limitPerField: '10' }
  const videos = await request('facets', size, options, 'stress videos broad')
  expect(videos.some(({ field }) => field === 'genre')).toBe(true)
  const typedVideos = await request(
    'facets',
    { ...size, q: 'archive tag 7' },
    options,
    'stress videos typed',
  )
  expect(typedVideos).not.toEqual([])
  expect(
    typedVideos.every(
      ({ field, value }) =>
        field === 'genre' && /^Archive tag \d*7/.test(value),
    ),
  ).toBe(true)

  const mixes = { ...size, library: 'mixes' }
  const typed = { ...mixes, q: 'synth' }
  const outside = { ...typed, libraryScope: 'outside' }
  const tag = (value: string, count: number) => ({
    field: 'genre',
    value,
    count,
    label: `Tags: ${value}`,
  })
  const members = [
    tag('Inherited synth', 16_000),
    tag('Track synth', 8_000),
    tag('Station synth', 6_000),
  ]
  const archive = [
    tag('Inherited synth', 8_000),
    tag('Track synth', 4_000),
    tag('Station synth', 3_000),
  ]
  const broad = await request('facets', mixes, options, 'stress mixes broad')
  expect(broad.filter(({ field }) => field === 'genre').slice(0, 3)).toEqual(
    members,
  )
  expect(await request('facets', typed, options, 'stress mixes typed')).toEqual(
    members,
  )
  expect(
    await request('facets', outside, options, 'stress mixes outside'),
  ).toEqual(archive)
  expect(
    await request('facets', { ...typed, libraryScope: 'all' }, options),
  ).toEqual([
    tag('Inherited synth', 24_000),
    tag('Track synth', 12_000),
    tag('Station synth', 9_000),
  ])
  expect(
    await request(
      'facets',
      {
        ...outside,
        discoverySourceScope: 'selection',
        discoverySources: 'fixture-mix-search',
      },
      options,
    ),
  ).toEqual([tag('Inherited synth', 1)])

  expect(
    await request(
      'facets',
      { ...mixes, q: 'absent-style' },
      options,
      'stress mixes miss',
    ),
  ).toEqual([])

  const writer = await pool.connect()
  try {
    await writer.query('begin')
    await writer.query(`update subscription_item set tags = '["Fresh synth"]'::jsonb
      where id = 'lotradio.stress-5'`)
    expect(
      await Promise.all([
        request('facets', typed, options),
        request('facets', outside, options),
      ]),
    ).toEqual([members, archive])
    await writer.query('commit')
  } finally {
    try {
      await writer.query('rollback')
    } finally {
      writer.release()
    }
  }
  const started = performance.now()
  const reads = await Promise.all([
    request('facets', mixes, options),
    request('facets', typed, options),
    request('facets', outside, options),
  ])
  process.stdout.write(
    `Three concurrent Mixes reads after commit: ${Math.round(performance.now() - started)} ms\n`,
  )
  const [first, matching, archived] = reads
  expect(first.filter(({ field }) => field === 'genre').slice(0, 3)).toEqual([
    ...members.slice(0, 2),
    tag('Station synth', 5_999),
  ])
  expect(matching).toEqual([
    ...members.slice(0, 2),
    tag('Station synth', 5_999),
    tag('Fresh synth', 1),
  ])
  expect(archived).toEqual(archive)
})

it('keeps facet limits, discovery scope and committed changes consistent', async () => {
  const { default: app } = await import('@/app')
  expect(
    (await app.request(`${owner.origin}/api/v1/subscriptions/facets`)).status,
  ).toBe(401)

  const archive = { q: 'archive item 80001' }
  expect(await request('facets', archive, options)).toEqual([])
  expect(
    await request(
      'facets',
      {
        ...archive,
        libraryScope: 'outside',
        discoverySourceScope: 'selection',
        discoverySources: 'fixture-search',
      },
      options,
    ),
  ).toEqual([
    {
      field: 'title',
      value: 'Archive item 80001',
      label: 'Title: Archive item 80001',
      count: 1,
    },
  ])
  expect(
    await request(
      'facets',
      {
        ...archive,
        libraryScope: 'outside',
        discoverySourceScope: 'selection',
        discoverySources: 'fixture-search',
        discoverySourceMode: 'exclude',
      },
      options,
    ),
  ).toEqual([])

  const writer = await pool.connect()
  try {
    await writer.query('begin')
    await writer.query(
      'update subscription_item set added_to_library = true where id = $1',
      [id(80001)],
    )
    expect(await request('facets', archive, options)).toEqual([])
    await writer.query('commit')
  } finally {
    await writer.query('rollback')
    writer.release()
  }
  expect(await request('facets', archive, options)).toEqual([
    {
      field: 'title',
      value: 'Archive item 80001',
      label: 'Title: Archive item 80001',
      count: 1,
    },
  ])

  await pool.query(
    `update subscription_item set title = 'Rare Comet Followup'
    where id in ($1, $2, $3)`,
    [id(4), id(5), id(6)],
  )
  expect(
    await request('facets', { q: 'rare comet', limitPerField: '1' }, options),
  ).toEqual([
    {
      field: 'title',
      value: 'Rare Comet',
      label: 'Title: Rare Comet',
      count: 2,
    },
  ])
})
