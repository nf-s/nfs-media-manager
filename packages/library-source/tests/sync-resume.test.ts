import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SqliteDriver } from '../src/driver'
import { openBetterSqliteDriver } from '../src/drivers/better-sqlite3'
import { openWasmMemoryDriver } from '../src/drivers/sqlite-wasm'
import { openStore, readSavedFillRows, readStoreStatus } from '../src/store'
import { syncStore, type FeedTransport, type SyncProgress } from '../src/sync'
import { FakeFeed } from './fake-feed'
import {
  albumPayload,
  artistPayload,
  foldPayload,
  playlistPayload,
  sharedPayloads,
  trackPayload,
} from './fixtures'

/**
 * A fill interrupted at any point and carried on later ends with the rows
 * and state of a fill that was never interrupted (DEVICE-28).
 */

const PAGE_SIZE = 2
const NOW = () => 1000
const TableSchema = z.object({ name: z.string() })

function seedFeed(feed: FakeFeed) {
  feed.put('meta', 'fold', foldPayload)
  for (let index = 1; index <= 7; index += 1)
    feed.put('track', `track-${index}`, trackPayload(`track-${index}`))
  for (let index = 1; index <= 3; index += 1)
    feed.put('album', `album-${index}`, albumPayload(`album-${index}`))
  feed.put('artist', 'artist-1', artistPayload('artist-1'))
  feed.put('artist', 'artist-2', artistPayload('artist-2'))
  feed.put('playlist', 'playlist-1', playlistPayload('playlist-1'))
  feed.put('tag', 'tag-1', sharedPayloads.tag)
  feed.put('scrobble_name', 'name-track-1', sharedPayloads.scrobble_name)
  feed.put('meta', 'listening', sharedPayloads.meta)
  // A row removed before the fill: snapshots leave it out, the feed's
  // sequence still counts it.
  feed.put('track', 'track-gone', trackPayload('track-gone'))
  feed.remove('track', 'track-gone')
}

const LIVE_ROWS = 17

/** Every stored row of every table, without the store's random generation. */
async function dumpStore(driver: SqliteDriver) {
  const tables = (
    await driver.all(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name NOT LIKE '%\\_fts%' ESCAPE '\\'
       ORDER BY name`,
    )
  ).map((row) => TableSchema.parse(row).name)
  const dump: Record<string, string[]> = {}
  for (const table of tables) {
    const rows = await driver.all(`SELECT * FROM "${table}"`)
    dump[table] = rows
      .map((row) =>
        JSON.stringify(
          Object.entries(row).filter(
            ([column]) => !(table === 'sync_state' && column === 'generation'),
          ),
        ),
      )
      .sort()
  }
  // The full-text indexes follow their content tables; this fails when one does not.
  for (const index of ['item_text_fts', 'item_search_fts'])
    await driver.run(
      `INSERT INTO ${index} (${index}) VALUES ('integrity-check')`,
    )
  return dump
}

/** Rejects the `failAt`-th request, as a lost connection or a closed page does. */
function interrupted(feed: FakeFeed, failAt: number): FeedTransport {
  let requests = 0
  return (path) => {
    requests += 1
    return requests === failAt
      ? Promise.reject(new Error('Simulated interruption'))
      : feed.transport(path)
  }
}

/** Throws from the `failAt`-th statement starting with `prefix`, inside a page's transaction. */
function failingDriver(
  base: SqliteDriver,
  prefix: string,
  failAt: number,
): SqliteDriver {
  let runs = 0
  return {
    ...base,
    transaction: (work) =>
      base.transaction((tx) =>
        work({
          all: (sql, params) => tx.all(sql, params),
          run: (sql, params) => {
            if (sql.trimStart().startsWith(prefix)) runs += 1
            return runs === failAt
              ? Promise.reject(new Error('Simulated storage failure'))
              : tx.run(sql, params)
          },
        }),
      ),
  }
}

type Store = {
  driver: SqliteDriver
  /** The store as a later page load finds it: a new connection where the driver has a file. */
  reopen(): Promise<SqliteDriver>
  close(): Promise<void>
}

const stores: { name: string; open: (directory: string) => Promise<Store> }[] =
  [
    {
      name: 'better-sqlite3, a new connection on the same file',
      open: (directory) => {
        const filename = join(directory, 'store.sqlite3')
        let current = openBetterSqliteDriver({ filename })
        return Promise.resolve({
          driver: current,
          async reopen() {
            await current.close()
            current = openBetterSqliteDriver({ filename })
            return current
          },
          close: () => current.close(),
        })
      },
    },
    {
      name: 'sqlite-wasm, the same connection',
      open: async () => {
        const driver = await openWasmMemoryDriver()
        return {
          driver,
          reopen: () => Promise.resolve(driver),
          close: () => driver.close(),
        }
      },
    },
  ]

describe.each(stores)('a fill interrupted and resumed on $name', ({ open }) => {
  let directory: string
  let opened: Store[]

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'library-source-resume-'))
    opened = []
  })

  afterEach(async () => {
    for (const store of opened) await store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  async function openEmpty(name: string): Promise<Store> {
    const store = await open(mkdtempSync(join(directory, `${name}-`)))
    opened.push(store)
    await openStore(store.driver)
    return store
  }

  async function uninterrupted() {
    const feed = new FakeFeed()
    seedFeed(feed)
    const store = await openEmpty('whole')
    await syncStore(store.driver, feed.transport, {
      pageSize: PAGE_SIZE,
      now: NOW,
    })
    return { dump: await dumpStore(store.driver), requests: feed.requests }
  }

  it('ends as an uninterrupted fill does, whichever request is lost', async () => {
    const whole = await uninterrupted()
    expect(whole.requests.length).toBeGreaterThan(15)

    for (let failAt = 1; failAt <= whole.requests.length; failAt += 1) {
      const feed = new FakeFeed()
      seedFeed(feed)
      const store = await openEmpty(`lost-${failAt}`)
      await expect(
        syncStore(store.driver, interrupted(feed, failAt), {
          pageSize: PAGE_SIZE,
          now: NOW,
        }),
      ).rejects.toThrow('Simulated interruption')
      const answered = [...feed.requests]
      const savedBefore = await readSavedFillRows(store.driver)

      const later = await store.reopen()
      await openStore(later)
      expect(await readSavedFillRows(later)).toBe(savedBefore)
      feed.requests.length = 0
      const result = await syncStore(later, feed.transport, {
        pageSize: PAGE_SIZE,
        now: NOW,
      })

      // Only a fill that had not started starts now; any other carries on.
      expect(result).toMatchObject({ status: 'synced', refilled: failAt === 1 })
      expect(await dumpStore(later), `request ${failAt} lost`).toEqual(
        whole.dump,
      )
      // No snapshot page that was saved is asked for again.
      const snapshots = [...answered, ...feed.requests].filter((path) =>
        path.includes('/snapshot'),
      )
      expect(snapshots, `request ${failAt} lost`).toEqual(
        whole.requests.filter((path) => path.includes('/snapshot')),
      )
    }
  })

  it('ends as an uninterrupted fill does when a page fails while it is written', async () => {
    const whole = await uninterrupted()
    for (const failAt of [1, 3, 6, 9]) {
      const feed = new FakeFeed()
      seedFeed(feed)
      const store = await openEmpty(`page-${failAt}`)
      await expect(
        syncStore(
          failingDriver(store.driver, 'INSERT INTO item_text', failAt),
          feed.transport,
          { pageSize: PAGE_SIZE, now: NOW },
        ),
      ).rejects.toThrow('Simulated storage failure')
      expect((await readStoreStatus(store.driver)).phase).toBe('filling')

      const later = await store.reopen()
      await openStore(later)
      await syncStore(later, feed.transport, { pageSize: PAGE_SIZE, now: NOW })
      expect(await dumpStore(later), `statement ${failAt} failed`).toEqual(
        whole.dump,
      )
    }
  })

  it('counts the rows saved from the store, so progress carries on where it stopped', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const store = await openEmpty('progress')
    const progress: SyncProgress[] = []
    const onProgress = (update: SyncProgress) => progress.push(update)

    // Lost after the state, the meta page and three track pages.
    await expect(
      syncStore(store.driver, interrupted(feed, 6), {
        pageSize: PAGE_SIZE,
        onProgress,
      }),
    ).rejects.toThrow('Simulated interruption')
    const before = progress.at(-1)?.fill
    expect(before).toEqual({ rowsSaved: 8, rowsTotal: LIVE_ROWS })
    expect(await readSavedFillRows(store.driver)).toBe(8)

    const later = await store.reopen()
    await openStore(later)
    const resumedFrom = progress.length
    feed.requests.length = 0
    await syncStore(later, feed.transport, { pageSize: PAGE_SIZE, onProgress })

    // The first report of the later call already holds the rows saved before it.
    expect(progress[resumedFrom]).toEqual({
      phase: 'snapshot',
      entity: 'track',
      rowsApplied: 0,
      fill: { rowsSaved: 8, rowsTotal: LIVE_ROWS },
      done: false,
    })
    expect(feed.requests.slice(0, 2)).toEqual([
      '/api/v1/device/state?rows=true',
      expect.stringMatching(/\/snapshot\?.*entity=track&after=7&/),
    ])
    const saved = progress.flatMap((update) =>
      update.fill === null ? [] : [update.fill.rowsSaved],
    )
    expect(saved).toEqual([...saved].sort((a, b) => a - b))
    expect(saved.at(-1)).toBe(LIVE_ROWS)
    expect(progress.at(-1)).toMatchObject({ fill: null, done: true })
    expect(await readSavedFillRows(later)).toBeNull()

    // A sync of a filled store reports no fill and does not ask for the count.
    progress.length = 0
    feed.requests.length = 0
    feed.put('track', 'track-8', trackPayload('track-8'))
    await syncStore(later, feed.transport, { pageSize: PAGE_SIZE, onProgress })
    expect(feed.requests[0]).toBe('/api/v1/device/state')
    expect(progress.every((update) => update.fill === null)).toBe(true)
  })

  it('reports no rows saved once the store is rebuilt empty', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const store = await openEmpty('emptied')
    const progress: SyncProgress[] = []
    const onProgress = (update: SyncProgress) => progress.push(update)
    await expect(
      syncStore(store.driver, interrupted(feed, 6), {
        pageSize: PAGE_SIZE,
        onProgress,
      }),
    ).rejects.toThrow('Simulated interruption')
    expect(progress.at(-1)?.fill?.rowsSaved).toBe(8)

    // Another row version empties the store and fails the call.
    feed.rowVersion += 1
    progress.length = 0
    await expect(
      syncStore(store.driver, feed.transport, {
        pageSize: PAGE_SIZE,
        onProgress,
      }),
    ).rejects.toThrow('row version')
    expect(await readSavedFillRows(store.driver)).toBeNull()
    expect(progress.at(-1)?.fill).toEqual({ rowsSaved: 0, rowsTotal: null })
  })

  it('reports no rows saved when a reset empties the store and the next request is lost', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const store = await openEmpty('reset')
    const progress: SyncProgress[] = []
    let snapshots = 0
    let rebuilt = false
    const transport: FeedTransport = (path) => {
      if (path.includes('/snapshot')) snapshots += 1
      // The feed is rebuilt during the fill: the next page answers reset.
      if (snapshots === 4 && !rebuilt) {
        rebuilt = true
        feed.rebuild('epoch-2')
      }
      return rebuilt && path.includes('/state')
        ? Promise.reject(new Error('Simulated interruption'))
        : feed.transport(path)
    }
    await expect(
      syncStore(store.driver, transport, {
        pageSize: PAGE_SIZE,
        onProgress: (update) => progress.push(update),
      }),
    ).rejects.toThrow('Simulated interruption')
    expect(
      Math.max(...progress.map((update) => update.fill?.rowsSaved ?? 0)),
    ).toBeGreaterThan(0)
    expect(progress.at(-1)?.fill).toEqual({ rowsSaved: 0, rowsTotal: null })
    expect((await readStoreStatus(store.driver)).phase).toBe('empty')
  })

  it('reports the rows saved without a total when the server does not count them', async () => {
    const feed = new FakeFeed()
    feed.countsRows = false
    seedFeed(feed)
    const store = await openEmpty('uncounted')
    const progress: SyncProgress[] = []
    await syncStore(store.driver, feed.transport, {
      pageSize: PAGE_SIZE,
      onProgress: (update) => progress.push(update),
    })
    const fills = progress.flatMap((update) =>
      update.fill === null ? [] : [update.fill],
    )
    expect(fills.length).toBeGreaterThan(0)
    expect(fills.every((fill) => fill.rowsTotal === null)).toBe(true)
    expect(fills.at(-1)?.rowsSaved).toBe(LIVE_ROWS)
  })

  it('counts a row sent again in a later page once', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    let edited = false
    feed.beforeRequest = (path) => {
      // Re-rendered after its page was saved: the snapshot sends it again later.
      if (
        !edited &&
        path.includes('entity=track') &&
        path.includes('after=5')
      ) {
        edited = true
        feed.put('track', 'track-1', trackPayload('track-1'))
      }
    }
    const store = await openEmpty('again')
    const progress: SyncProgress[] = []
    await syncStore(store.driver, feed.transport, {
      pageSize: PAGE_SIZE,
      onProgress: (update) => progress.push(update),
    })
    const saved = progress.flatMap((update) =>
      update.fill === null ? [] : [update.fill.rowsSaved],
    )
    expect(Math.max(...saved)).toBe(LIVE_ROWS)
  })
})
