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
  if (created) await admin.query(`drop database "${name}" with (force)`)
  await admin.end()
  vi.unstubAllGlobals()
})

const planNode = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Index Name': z.string().optional(),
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

function scans(input: unknown): string[] {
  const node = planNode.parse(input)
  return [
    ...(node['Relation Name']
      ? [node['Index Name'] ?? node['Relation Name']]
      : []),
    ...node.Plans.flatMap(scans),
  ]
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
    const plans = []
    for (const [statement, args] of logQuery.mock.calls) {
      if (!/subscription_item\b/.test(statement)) continue
      const { rows } = await pool.query(
        `explain (analyze, buffers, timing off, format json) ${statement}`,
        args,
      )
      const {
        Plan,
        JIT,
        'Execution Time': executionMs,
      } = explain.parse(rows)[0]['QUERY PLAN'][0]
      plans.push({
        executionMs,
        blocks: Plan['Shared Hit Blocks'] + Plan['Shared Read Blocks'],
        tempBlocks: Plan['Temp Read Blocks'] + Plan['Temp Written Blocks'],
        jitFunctions: JIT?.Functions ?? 0,
        scans: scans(Plan),
      })
    }
    process.stdout.write(
      `${label}: ${ms} ms API, ${logQuery.mock.calls.length} statements, ${JSON.stringify(plans)}\n`,
    )
    if (path === 'facets') {
      // The API budget includes the two auth reads and the cache-version
      // checks. The broad case may spill its many distinct title groups.
      expect(logQuery.mock.calls.length).toBeLessThanOrEqual(5)
      expect(plans).toHaveLength(1)
      expect(plans[0]?.blocks).toBeLessThanOrEqual(
        label === 'broad' ? 40_000 : 28_000,
      )
      expect(plans[0]?.tempBlocks).toBeLessThanOrEqual(
        label === 'broad' ? 1_600 : 0,
      )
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
