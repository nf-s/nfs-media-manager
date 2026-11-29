import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SqliteDriver } from '../src/driver'
import { STORE_SCHEMA_VERSION, STORE_UPGRADES } from '../src/schema'
import {
  FILL_ORDER,
  openStore,
  readSavedFillRows,
  readStoreStatus,
} from '../src/store'
import { syncStore, type FeedTransport } from '../src/sync'
import { FakeFeed } from './fake-feed'
import {
  albumPayload,
  artistPayload,
  drivers,
  foldPayload,
  sharedPayloads,
  trackPayload,
} from './fixtures'
import { libraryPlaylist } from './library-fixtures'

/**
 * A store of schema version 2, the version before library playlists, is
 * upgraded in place: its rows stay and only library playlists are filled
 * (DEVICE-21).
 */

const PAGE_SIZE = 2
const NOW = () => 1000
const TableSchema = z.object({ name: z.string() })
const CountSchema = z.object({ count: z.number().int() })
const VersionSchema = z.object({ user_version: z.number().int() })
const PageSchema = z.looseObject({
  rows: z.array(z.looseObject({ entity: z.string() })),
})

function seedFeed(feed: FakeFeed) {
  feed.put('meta', 'fold', foldPayload)
  for (let index = 1; index <= 5; index += 1)
    feed.put('track', `track-${index}`, trackPayload(`track-${index}`))
  feed.put('album', 'album-1', albumPayload('album-1'))
  feed.put('artist', 'artist-1', artistPayload('artist-1'))
  feed.put('tag', 'tag-1', sharedPayloads.tag)
  feed.put('scrobble_name', 'name-track-1', sharedPayloads.scrobble_name)
  feed.put('meta', 'listening', sharedPayloads.meta)
  for (const [id, name] of [
    ['lp-1', 'Morning'],
    ['lp-2', 'Evening'],
    ['lp-3', 'Night'],
  ] as const) {
    const row = libraryPlaylist(id, name, { entries: ['track-1', 'track-2'] })
    feed.put(row.entity, row.id, row.payload)
  }
}

/** The feed as a server before library playlists sent it: none of their rows. */
function withoutLibraryPlaylists(feed: FakeFeed): FeedTransport {
  return async (path) => {
    const answer = await feed.transport(path)
    const page = PageSchema.safeParse(answer)
    if (!page.success) return answer
    return {
      ...page.data,
      rows: page.data.rows.filter((row) => row.entity !== 'library_playlist'),
    }
  }
}

/** Removes what version 3 added and marks the store as version 2. */
async function asVersion2(driver: SqliteDriver) {
  expect(await count(driver, 'library_playlist')).toBe(0)
  await driver.run('DROP TABLE library_playlist_item')
  await driver.run('DROP TABLE library_playlist')
  await driver.run('PRAGMA user_version = 2')
}

async function count(driver: SqliteDriver, table: string) {
  const [row] = await driver.all(`SELECT count(*) AS count FROM ${table}`)
  return CountSchema.parse(row).count
}

async function schemaVersion(driver: SqliteDriver) {
  const [row] = await driver.all('PRAGMA user_version')
  return VersionSchema.parse(row).user_version
}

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
  for (const index of ['item_text_fts', 'item_search_fts'])
    await driver.run(
      `INSERT INTO ${index} (${index}) VALUES ('integrity-check')`,
    )
  return dump
}

/** The schema's objects with their SQL, to compare an upgraded store with a new one. */
async function schemaObjects(driver: SqliteDriver) {
  const rows = await driver.all(
    `SELECT type, name, tbl_name, sql FROM sqlite_schema
     WHERE name NOT LIKE '%\\_fts\\_%' ESCAPE '\\' ORDER BY type, name`,
  )
  return rows.map((row) => JSON.stringify(row))
}

describe.each(drivers)('a store of an earlier version on $name', ({ open }) => {
  let opened: SqliteDriver[]

  beforeEach(() => {
    opened = []
  })

  afterEach(async () => {
    for (const driver of opened) await driver.close()
  })

  async function openEmpty() {
    const driver = await open()
    opened.push(driver)
    await openStore(driver)
    return driver
  }

  /** A fresh store of this version filled from the whole feed. */
  async function filledNow(feed: FakeFeed) {
    const driver = await openEmpty()
    await syncStore(driver, feed.transport, { pageSize: PAGE_SIZE, now: NOW })
    return driver
  }

  it('keeps its rows and fills only what the new version added', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const driver = await openEmpty()
    await syncStore(driver, withoutLibraryPlaylists(feed), {
      pageSize: PAGE_SIZE,
      now: NOW,
    })
    await asVersion2(driver)
    const tracks = await driver.all('SELECT rid, id, seq FROM track')

    await openStore(driver)
    expect(await schemaVersion(driver)).toBe(STORE_SCHEMA_VERSION)
    expect(await driver.all('SELECT rid, id, seq FROM track')).toEqual(tracks)
    // Not ready until the added entity is in: reads go to the API meanwhile.
    expect(await readStoreStatus(driver)).toMatchObject({
      ready: false,
      phase: 'filling',
      fill: { entity: 'library_playlist', after: 0 },
      cursor: feed.seq,
    })
    expect(await readSavedFillRows(driver)).toBe(11)

    feed.requests.length = 0
    const result = await syncStore(driver, feed.transport, {
      pageSize: PAGE_SIZE,
      now: NOW,
    })
    expect(result).toMatchObject({ status: 'synced', refilled: false })
    expect(
      feed.requests
        .filter((path) => path.includes('/snapshot'))
        .every((path) => path.includes('entity=library_playlist')),
    ).toBe(true)
    expect(await count(driver, 'library_playlist')).toBe(3)

    const fresh = await filledNow(feed)
    expect(await schemaObjects(driver)).toEqual(await schemaObjects(fresh))
    expect(await dumpStore(driver)).toEqual(await dumpStore(fresh))
  })

  it('applies the changes made since its cursor after the upgrade', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const driver = await openEmpty()
    await syncStore(driver, withoutLibraryPlaylists(feed), {
      pageSize: PAGE_SIZE,
    })
    await asVersion2(driver)

    feed.remove('track', 'track-2')
    feed.put('track', 'track-6', trackPayload('track-6'))
    feed.remove('library_playlist', 'lp-1')
    const added = libraryPlaylist('lp-4', 'Dawn', { entries: ['track-6'] })
    feed.put(added.entity, added.id, added.payload)

    await openStore(driver)
    await syncStore(driver, feed.transport, { pageSize: PAGE_SIZE })
    expect((await readStoreStatus(driver)).ready).toBe(true)
    expect(
      (await driver.all('SELECT id FROM track ORDER BY id')).map(
        (row) => row.id,
      ),
    ).toEqual(['track-1', 'track-3', 'track-4', 'track-5', 'track-6'])
    expect(
      (await driver.all('SELECT id FROM library_playlist ORDER BY id')).map(
        (row) => row.id,
      ),
    ).toEqual(['lp-2', 'lp-3', 'lp-4'])
    expect(
      await driver.all(
        `SELECT p.id, i.item_id FROM library_playlist_item i
         JOIN library_playlist p ON p.rid = i.rid ORDER BY p.id, i.item_id`,
      ),
    ).toEqual([
      { id: 'lp-2', item_id: 'track-1' },
      { id: 'lp-2', item_id: 'track-2' },
      { id: 'lp-3', item_id: 'track-1' },
      { id: 'lp-3', item_id: 'track-2' },
      { id: 'lp-4', item_id: 'track-6' },
    ])
  })

  it('carries on a fill that the earlier version left unfinished', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const driver = await openEmpty()
    let requests = 0
    const interrupted: FeedTransport = (path) => {
      requests += 1
      return requests === 5
        ? Promise.reject(new Error('Simulated interruption'))
        : withoutLibraryPlaylists(feed)(path)
    }
    await expect(
      syncStore(driver, interrupted, { pageSize: PAGE_SIZE, now: NOW }),
    ).rejects.toThrow('Simulated interruption')
    await asVersion2(driver)
    const saved = await count(driver, 'track')
    expect(saved).toBeGreaterThan(0)

    await openStore(driver)
    expect(await count(driver, 'track')).toBe(saved)
    expect(await readStoreStatus(driver)).toMatchObject({
      phase: 'filling',
      fill: { entity: 'track' },
    })
    await syncStore(driver, feed.transport, { pageSize: PAGE_SIZE, now: NOW })
    const fresh = await filledNow(feed)
    expect(await dumpStore(driver)).toEqual(await dumpStore(fresh))
  })

  it('pages an added entity from its start when the earlier fill stood on it', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const driver = await openEmpty()
    // An earlier build paged library playlists without saving them; its
    // fill stopped between two of their pages.
    let pages = 0
    const interrupted: FeedTransport = (path) => {
      if (path.includes('entity=library_playlist')) pages += 1
      return pages === 2
        ? Promise.reject(new Error('Simulated interruption'))
        : withoutLibraryPlaylists(feed)(path)
    }
    await expect(
      syncStore(driver, interrupted, { pageSize: PAGE_SIZE, now: NOW }),
    ).rejects.toThrow('Simulated interruption')
    const stopped = await readStoreStatus(driver)
    expect(stopped.fill?.entity).toBe('library_playlist')
    expect(stopped.fill?.after).toBeGreaterThan(0)
    await asVersion2(driver)

    await openStore(driver)
    expect(await readStoreStatus(driver)).toMatchObject({
      phase: 'filling',
      fill: { entity: 'library_playlist', after: 0 },
    })
    await syncStore(driver, feed.transport, { pageSize: PAGE_SIZE, now: NOW })
    expect(await count(driver, 'library_playlist')).toBe(3)
    const fresh = await filledNow(feed)
    expect(await dumpStore(driver)).toEqual(await dumpStore(fresh))
  })

  it('drops a store of a version no upgrade leads from', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    for (const version of [1, STORE_SCHEMA_VERSION + 1]) {
      const driver = await filledNow(feed)
      await driver.run(`PRAGMA user_version = ${version}`)
      await openStore(driver)
      expect(await schemaVersion(driver)).toBe(STORE_SCHEMA_VERSION)
      expect(await count(driver, 'track')).toBe(0)
      expect((await readStoreStatus(driver)).phase).toBe('empty')
    }
  })

  it('drops a store whose upgrade fails', async () => {
    const feed = new FakeFeed()
    seedFeed(feed)
    const driver = await filledNow(feed)
    // Marked as version 2 while it already holds what the upgrade creates.
    await driver.run('PRAGMA user_version = 2')
    await openStore(driver)
    expect(await schemaVersion(driver)).toBe(STORE_SCHEMA_VERSION)
    expect(await count(driver, 'track')).toBe(0)
    expect((await readStoreStatus(driver)).phase).toBe('empty')
    await syncStore(driver, feed.transport, { pageSize: PAGE_SIZE, now: NOW })
    const fresh = await filledNow(feed)
    expect(await dumpStore(driver)).toEqual(await dumpStore(fresh))
  })
})

describe('store upgrades', () => {
  it('fill only entities at the end of the fill order', () => {
    const added = new Set(
      [...STORE_UPGRADES.values()].flatMap((step) => step.fill),
    )
    const first = FILL_ORDER.findIndex((entity) => added.has(entity))
    if (first === -1) return
    expect(FILL_ORDER.slice(first).every((entity) => added.has(entity))).toBe(
      true,
    )
  })

  it('start from versions before the current one', () => {
    for (const version of STORE_UPGRADES.keys())
      expect(version).toBeLessThan(STORE_SCHEMA_VERSION)
  })
})
