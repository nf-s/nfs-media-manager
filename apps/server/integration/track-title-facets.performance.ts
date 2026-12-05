import '@hono/zod-openapi'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { TrackFilterOptionSchema } from '@repo/schemas/tracks'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget, logQuery } =
  createTrackPerformanceFixture()

let afterFacetRead: (() => Promise<void>) | undefined

vi.mock('@/lib/request-log', async (importOriginal) => {
  const requestLog = await importOriginal<typeof import('@/lib/request-log')>()
  return {
    ...requestLog,
    async measureRequestPhase<T>(
      phase: Parameters<typeof requestLog.measureRequestPhase>[0],
      execute: () => Promise<T>,
    ) {
      const result = await requestLog.measureRequestPhase(phase, execute)
      if (phase === 'facetRead' && afterFacetRead) {
        const publish = afterFacetRead
        afterFacetRead = undefined
        await publish()
      }
      return result
    },
  }
})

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

const ResponseSchema = z.object({ data: z.array(TrackFilterOptionSchema) })
const JournalStateSchema = z.object({
  pending: z.number().int(),
  blockers: z.number().int(),
})

async function journalState() {
  const { rows } = await pool.query(`
    select (select count(*)::int from track_facet_title_delta) as pending,
      (select count(*)::int from track_facet_blocking_dirty) as blockers
  `)
  return JournalStateSchema.parse(rows[0])
}

function ranLiveAggregation() {
  return logQuery.mock.calls.some(([query]) =>
    query.includes('redundant_lastfm_tracks as materialized'),
  )
}

function readTitleDelta() {
  return logQuery.mock.calls.some(
    ([query]) =>
      /^\s*(select|with)\b/i.test(query) &&
      query.includes('track_facet_title_delta') &&
      query.includes('union all select * from unchanged'),
  )
}

it('keeps authenticated Track suggestions exact across title edits and publication', async () => {
  const { default: app } = await import('@/app')
  const { refreshTrackFacetVocabularyForMaintenance } =
    await import('@/services/browse')

  async function read(q: string, options: Record<string, string> = {}) {
    const response = await app.request(
      '/api/v1/tracks/facets?' + new URLSearchParams({ q, ...options }),
      { headers: { cookie: 'session=fixture' } },
    )
    expect(response.status).toBe(200)
    return ResponseSchema.parse(await response.json()).data
  }

  function titles(options: z.infer<typeof ResponseSchema>['data']) {
    return options
      .filter(({ field }) => field === 'title')
      .map(({ value, count }) => ({ value, count }))
  }

  async function readLive(q: string, options?: Record<string, string>) {
    logQuery.mockClear()
    const result = await read(q, { ...options, fresh: 'true' })
    expect(ranLiveAggregation()).toBe(true)
    return result
  }

  async function withForcedLive(check: () => Promise<void>) {
    // A manual marker must block the overlay just as an unsupported write does.
    const { rows } = await pool.query(`
      insert into track_facet_dirty (transaction_id) values (txid_current())
      returning transaction_id::text
    `)
    const marker = z.object({ transaction_id: z.string() }).parse(rows[0])
    try {
      await check()
    } finally {
      await pool.query(
        `with removed as (
          delete from track_facet_blocking_dirty where transaction_id = $1
        )
        delete from track_facet_dirty where transaction_id = $1`,
        [marker.transaction_id],
      )
    }
  }

  async function writeTitle(id: string, title: string) {
    await pool.query('update media_item set title = $2 where id = $1', [
      id,
      title,
    ])
  }

  async function expireLease() {
    // The scheduler spaces successful leases by five seconds. Move the clock
    // boundary on this isolated state row so the test can run the real claim.
    await pool.query(`
      update track_facet_state set retry_after = clock_timestamp()
      where singleton
    `)
  }

  async function publish() {
    await expireLease()
    expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(true)
    expect(await journalState()).toEqual({ pending: 0, blockers: 0 })
  }

  await pool.query(`
    update media_item set title = case
      when id in ('track-1', 'track-2') then 'Journal A'
      when id in ('track-3', 'track-4') then 'Journal A side'
      else 'Journal B'
    end where id in ('track-1', 'track-2', 'track-3', 'track-4', 'track-5');
    insert into media_item (id, slug, media_type, title, in_library)
    values ('journal-outside', 'journal-outside', 'track', 'Journal B', false);
    insert into library_track (media_item_id) values ('journal-outside');
    insert into track_facet_state (singleton, builder, maintenance_only)
    values (true, current_user, true)
    on conflict (singleton) do update set maintenance_only = true;
  `)

  const cold = await readLive('journal')
  await publish()
  expect(await read('journal')).toEqual(cold)

  // Move two tracks into an existing label and discard an intermediate title.
  await writeTitle('track-1', 'Journal transient')
  await pool.query(`
    update media_item set title = 'Journal B' where id in ('track-1', 'track-2')
  `)
  await writeTitle('track-6', 'Journal 100%_')
  expect(await journalState()).toMatchObject({ blockers: 0 })

  const cases = [
    { q: '', options: { limitPerField: '25' }, blocks: 1_500 },
    { q: 'f', options: { limitPerField: '25' }, blocks: 2_000 },
    { q: 'journal', options: { limitPerField: '2' } },
    { q: 'journal a side', options: { limitPerField: '25' } },
    { q: 'journal 100%_', options: { limitPerField: '25' } },
  ]
  const edited = []
  for (const { q, options, blocks } of cases) {
    logQuery.mockClear()
    const result = blocks
      ? await checkBudget(
          q
            ? 'stale Tracks prefix suggestions'
            : 'stale Tracks focus suggestions',
          blocks,
          8,
          () => read(q, options),
        )
      : await read(q, options)
    expect(readTitleDelta()).toBe(true)
    expect(ranLiveAggregation()).toBe(false)
    edited.push(result)
  }

  expect(titles(edited[2] ?? [])).toEqual([
    { value: 'Journal B', count: 3 },
    { value: 'Journal A side', count: 2 },
  ])
  expect(titles(edited[4] ?? [])).toEqual([
    { value: 'Journal 100%_', count: 1 },
  ])

  await withForcedLive(async () => {
    for (const [index, { q, options }] of cases.entries())
      expect(await readLive(q, options)).toEqual(edited[index])
  })

  for (const { libraryScope, count } of [
    { libraryScope: 'outside', count: 1 },
    { libraryScope: 'all', count: 4 },
  ]) {
    const result = await readLive('Journal B', { libraryScope })
    expect(titles(result)).toEqual([{ value: 'Journal B', count }])
    expect(readTitleDelta()).toBe(false)
  }

  await publish()
  for (const [index, { q, options }] of cases.entries())
    expect(await read(q, options)).toEqual(edited[index])

  // Publish after the eligibility read returns but before the overlay starts.
  // The request should pick up the newly saved results instead of aggregating.
  await writeTitle('track-6', 'Journal reread during lookup')
  afterFacetRead = publish
  logQuery.mockClear()
  const publishedDuringLookup = await read('Journal reread during lookup')
  expect(ranLiveAggregation()).toBe(false)
  expect(titles(publishedDuringLookup)).toEqual([
    { value: 'Journal reread during lookup', count: 1 },
  ])
  expect(await journalState()).toEqual({ pending: 0, blockers: 0 })

  await writeTitle('track-7', 'Journal publication first')
  const writer = await pool.connect()
  try {
    await writer.query('begin')
    await writer.query(`
      update media_item set title = 'Journal publication rollback' where id = 'track-7'
    `)
    const beforeRollback = await read('Journal publication')
    expect(titles(beforeRollback)).toEqual([
      { value: 'Journal publication first', count: 1 },
    ])
    await writer.query('rollback')
    expect(await read('Journal publication')).toEqual(beforeRollback)

    await expireLease()
    await writer.query('begin')
    await writer.query(`
      update media_item set title = 'Journal publication late' where id = 'track-7'
    `)
    await writer.query('lock table track_facet_value in share mode')
    logQuery.mockClear()
    const publication = refreshTrackFacetVocabularyForMaintenance().then(
      (published) => ({ published }),
      (error: unknown) => ({ error }),
    )
    let waiting = false
    try {
      // The publisher has established its repeatable-read snapshot by the
      // time it waits to write the value table. Commit while the wait is live.
      const stop = performance.now() + 2_000
      while (!waiting && performance.now() < stop) {
        const { rows } = await writer.query(`
          select exists (
            select 1 from pg_locks
            where relation = 'track_facet_value'::regclass and not granted
              and mode = 'RowExclusiveLock'
          ) as waiting
        `)
        waiting = z.object({ waiting: z.boolean() }).parse(rows[0]).waiting
        if (!waiting) await delay(2)
      }
      expect(waiting).toBe(true)
      await writer.query('commit')
    } finally {
      if (!waiting) await writer.query('rollback')
      const outcome = await publication
      if ('error' in outcome) throw outcome.error
      expect(outcome.published).toBe(true)
    }
    expect(
      logQuery.mock.calls.some(([query]) =>
        query.includes('create temporary table pg_temp.track_facet_visibility'),
      ),
    ).toBe(false)
    expect(await journalState()).toEqual({ pending: 2, blockers: 0 })
  } finally {
    await writer.query('rollback')
    writer.release()
  }
  logQuery.mockClear()
  const late = await read('Journal publication')
  expect(readTitleDelta()).toBe(true)
  expect(ranLiveAggregation()).toBe(false)
  expect(titles(late)).toEqual([
    { value: 'Journal publication late', count: 1 },
  ])
  await withForcedLive(async () => {
    expect(await readLive('Journal publication')).toEqual(late)
  })
  await publish()
  expect(await read('Journal publication')).toEqual(late)
  await expireLease()
  expect(await refreshTrackFacetVocabularyForMaintenance()).toBe(false)

  for (let index = 100; index <= 164; index++) {
    await writeTitle('track-' + index, 'Journal overflow ' + index)
  }
  expect(await journalState()).toEqual({ pending: 130, blockers: 0 })
  const overflow = await readLive('journal overflow')
  expect(titles(overflow)).toHaveLength(25)
  await publish()
  expect(await read('journal overflow')).toEqual(overflow)

  const mixed = await pool.connect()
  try {
    await mixed.query('begin')
    await mixed.query(`
      update media_item set title = 'Journal mixed title' where id = 'track-7'
    `)
    const { rows } = await mixed.query(`
      select title_only from track_facet_dirty where transaction_id = txid_current()
    `)
    expect(rows).toEqual([{ title_only: true }])
    await mixed.query(
      `update artist set name = 'Journal mixed artist' where id = 'artist-7'`,
    )
    await mixed.query('commit')
  } finally {
    await mixed.query('rollback')
    mixed.release()
  }
  // A later supported write can supersede the compatibility marker, but it
  // cannot erase the artist edit's durable blocker.
  await writeTitle('track-8', 'Journal mixed following write')
  expect(await journalState()).toEqual({ pending: 4, blockers: 1 })
  const mixedOptions = await readLive('journal mixed')
  expect(mixedOptions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: 'artist',
        value: 'Journal mixed artist',
      }),
      expect.objectContaining({ field: 'title', value: 'Journal mixed title' }),
    ]),
  )
  await publish()
  expect(await read('journal mixed')).toEqual(mixedOptions)

  // Another transaction can attach an album extension while the title is
  // still uncommitted. A publication can consume its blocker before it sees
  // the title journal. The journal must then force a full lookup.
  const titleWriter = await pool.connect()
  try {
    await titleWriter.query('begin')
    await titleWriter.query(
      "update media_item set title = 'Journal shared after edit' where id = 'track-7'",
    )
    await pool.query(`
      insert into album (media_item_id) values ('track-7');
      update library_track set album_media_item_id = 'track-7', album_name = null
      where media_item_id = 'track-9';
    `)
    await publish()
    await titleWriter.query('commit')
  } finally {
    await titleWriter.query('rollback')
    titleWriter.release()
  }
  expect(await journalState()).toEqual({ pending: 2, blockers: 0 })
  const sharedAlbum = await readLive('Journal shared after edit')
  expect(readTitleDelta()).toBe(false)
  expect(sharedAlbum).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: 'album',
        value: 'Journal shared after edit',
        count: 1,
      }),
      expect.objectContaining({
        field: 'title',
        value: 'Journal shared after edit',
        count: 1,
      }),
    ]),
  )
  await publish()
  expect(await read('Journal shared after edit')).toEqual(sharedAlbum)
})
