import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  albumBrowseFields,
  filmBrowseFields,
  LibraryPlaylistLibrarySchema,
} from '@repo/schemas/browse'
import {
  DeviceAlbumItemSchema,
  DeviceArtistItemSchema,
  DeviceFilmItemSchema,
  DeviceLibraryPlaylistSummarySchema,
  DevicePlaylistItemSchema,
  DeviceTrackItemSchema,
} from '@repo/schemas/device'
import { ArtistQuerySchema } from '@repo/schemas/creators'
import { LibraryPlaylistListQuerySchema } from '@repo/schemas/library-playlists'
import { PlaylistBrowseQuerySchema } from '@repo/schemas/tracks'
import { libraryResponseSchemas } from '../src/reads'
import {
  LIBRARY_ITEM_ENTITIES,
  type LibraryItemEntity,
  type LibraryItemQuery,
} from '../src/items'
import {
  openDeviceStore,
  reason,
  served,
  trackQuery,
  type DeviceStore,
  type StoreOptions,
  type StoreRow,
} from './device-store'
import { trackRow } from './fixtures'
import {
  artist,
  artistFields,
  libraryPlaylist,
  listeningStart,
  playlist,
  playlistJob,
} from './library-fixtures'
import {
  albumQuery,
  albumRow,
  fieldsRow,
  filmQuery,
  filmRow,
} from './media-fixtures'

/** Synthetic rows only: every name, ID and time below is invented. */

let store: DeviceStore | undefined

afterEach(async () => {
  await store?.close()
  store = undefined
})

const track = (id: string, archived = false): StoreRow => ({
  entity: 'track',
  id,
  payload: trackRow(id, { extra: { archived } }),
})

/** Items of every entity, archived ones included, and a playlist with a failed import. */
const rows: StoreRow[] = [
  fieldsRow('album', albumBrowseFields),
  fieldsRow('film', filmBrowseFields),
  artistFields(),
  listeningStart('2024-03-01'),
  track('track-a'),
  track('track-b'),
  track('track-archived', true),
  albumRow('album-a'),
  albumRow('album-edition', { extra: { isEdition: true } }),
  albumRow('album-archived', { extra: { archived: true } }),
  filmRow('film-a'),
  filmRow('film-archived', { extra: { archived: true } }),
  artist('artist-a', 'Example Artist'),
  artist('artist-b', 'Second Artist'),
  playlist('playlist-a', 'Example Mix', {
    extra: { syncGroupKey: 'spotify:a' },
  }),
  playlist('playlist-failed', 'Failed Mix', {
    extra: { syncGroupKey: 'spotify:failed' },
  }),
  playlistJob('spotify:a', 'succeeded'),
  playlistJob('spotify:failed', 'failed'),
  libraryPlaylist('library-playlist-a', 'Late Shift', {
    entries: ['track-a', 'track-b', 'track-a'],
  }),
  libraryPlaylist('library-playlist-albums', 'Shelf', {
    library: 'albums',
    view: { q: 'example' },
  }),
  libraryPlaylist('library-playlist-films', 'Films Kept', {
    library: 'films',
    entries: ['film-a'],
  }),
]

async function open(options: StoreOptions = {}) {
  store = await openDeviceStore(rows, options)
  return store
}

const ItemRowSchema = z.object({ item: z.unknown() })
const SummaryRowSchema = z.object({ summary: z.unknown() })

/** The row's stored list item: `summary` for a library playlist, else `item`. */
function storedItem(row: StoreRow): unknown {
  return row.entity === 'library_playlist'
    ? SummaryRowSchema.parse(row.payload).summary
    : ItemRowSchema.parse(row.payload).item
}

function itemRows(entity: LibraryItemEntity) {
  return rows.filter((row) => row.entity === entity)
}

async function readItem(device: DeviceStore, query: LibraryItemQuery) {
  return device.source.item(query)
}

/** The items of each unfiltered device list, parsed as stored items, by ID. */
async function listedItems(
  device: DeviceStore,
): Promise<Record<LibraryItemEntity, Map<string, unknown>>> {
  const byId = (items: { id: string }[]) =>
    new Map(items.map((item) => [item.id, item]))
  const tracks = served(
    await device.source.trackPage(trackQuery({ size: 100 })),
  ).items.map((item) => DeviceTrackItemSchema.parse(item))
  const albums = served(
    await device.source.albumPage(
      albumQuery({ size: 100, includeArchived: 'true', editions: 'true' }),
    ),
  ).items.map((item) => DeviceAlbumItemSchema.parse(item))
  const films = served(
    await device.source.filmPage(
      filmQuery({ size: 100, includeArchived: 'true' }),
    ),
  ).items.map((item) => DeviceFilmItemSchema.parse(item))
  const artists = served(
    await device.source.artistPage(ArtistQuerySchema.parse({ size: 100 })),
  ).items.map((item) => DeviceArtistItemSchema.parse(item))
  const playlists = served(
    await device.source.playlistPage(
      PlaylistBrowseQuerySchema.parse({ size: 100 }),
    ),
  ).items.map((item) => DevicePlaylistItemSchema.parse(item))
  const libraryPlaylists = []
  for (const library of LibraryPlaylistLibrarySchema.options)
    libraryPlaylists.push(
      ...served(
        await device.source.libraryPlaylistList(
          LibraryPlaylistListQuerySchema.parse({ library, size: 100 }),
        ),
      ).items.map((item) => DeviceLibraryPlaylistSummarySchema.parse(item)),
    )
  return {
    track: byId(tracks),
    album: byId(albums),
    film: byId(films),
    artist: byId(artists),
    playlist: byId(playlists),
    library_playlist: byId(libraryPlaylists),
  }
}

describe('item', () => {
  it('answers the stored list item of every row of every entity', async () => {
    const device = await open()
    for (const entity of LIBRARY_ITEM_ENTITIES) {
      const entityRows = itemRows(entity)
      expect(entityRows.length, entity).toBeGreaterThan(0)
      for (const row of entityRows) {
        const result = await readItem(device, { entity, id: row.id })
        expect(served(result), row.id).toStrictEqual({
          entity,
          item: storedItem(row),
        })
        expect(libraryResponseSchemas.item.parse(served(result))).toEqual(
          served(result),
        )
      }
    }
  })

  it('equals the item of the unfiltered list read once the request-dependent fields are stripped', async () => {
    const device = await open()
    const listed = await listedItems(device)
    for (const entity of LIBRARY_ITEM_ENTITIES)
      for (const row of itemRows(entity)) {
        // Tracks lists never show an archived track; the Failed Mix's
        // next sync is null on a page, since its import failed.
        if (row.id === 'track-archived' || row.id === 'playlist-failed')
          continue
        const listedItem = listed[entity].get(row.id)
        expect(listedItem, row.id).toBeDefined()
        expect(
          served(await readItem(device, { entity, id: row.id })).item,
          row.id,
        ).toStrictEqual(listedItem)
      }
  })

  it('answers archived items', async () => {
    const device = await open()
    for (const [entity, id] of [
      ['track', 'track-archived'],
      ['album', 'album-archived'],
      ['film', 'film-archived'],
    ] as const)
      expect(served(await readItem(device, { entity, id })).item, id).toEqual(
        expect.objectContaining({ id }),
      )
  })

  it('answers a playlist without its job: the next sync as it is with no job', async () => {
    const device = await open()
    const result = served(
      await readItem(device, { entity: 'playlist', id: 'playlist-failed' }),
    )
    expect(result.item).not.toHaveProperty('sync.job')
    expect(result.item).toHaveProperty(
      'sync.nextScheduledAt',
      '2024-05-07T07:08:09.000Z',
    )
    const page = served(
      await device.source.playlistPage(
        PlaylistBrowseQuerySchema.parse({ ids: '["playlist-failed"]' }),
      ),
    )
    expect(page.items[0]?.sync.nextScheduledAt).toBeNull()
  })

  it('answers item-missing for an unknown ID and for an ID of another entity', async () => {
    const device = await open()
    expect(
      reason(await readItem(device, { entity: 'track', id: 'track-none' })),
    ).toBe('item-missing')
    expect(
      reason(await readItem(device, { entity: 'album', id: 'track-a' })),
    ).toBe('item-missing')
    expect(
      reason(
        await readItem(device, {
          entity: 'playlist',
          id: 'library-playlist-a',
        }),
      ),
    ).toBe('item-missing')
    expect(
      reason(
        await readItem(device, {
          entity: 'library_playlist',
          id: 'playlist-a',
        }),
      ),
    ).toBe('item-missing')
  })

  it('answers not-ready before a fill has completed', async () => {
    const device = await open({ ready: false })
    expect(
      reason(await readItem(device, { entity: 'track', id: 'track-a' })),
    ).toBe('not-ready')
  })

  it('answers nul-text for an ID holding U+0000, before reading the store', async () => {
    const device = await open({ ready: false })
    expect(
      reason(await readItem(device, { entity: 'track', id: 'track-a\u0000' })),
    ).toBe('nul-text')
  })

  it('finds the row through the unique index on its ID', async () => {
    const device = await open()
    const PlanRowSchema = z.object({ detail: z.string() })
    for (const entity of LIBRARY_ITEM_ENTITIES) {
      device.statements.length = 0
      served(
        await readItem(device, { entity, id: itemRows(entity)[0]?.id ?? '' }),
      )
      const lookup = device.statements.find((statement) =>
        statement.sql.includes(`FROM ${entity} WHERE id = ?`),
      )
      expect(lookup, entity).toBeDefined()
      if (lookup === undefined) continue
      const plan = await device.driver.all(`EXPLAIN QUERY PLAN ${lookup.sql}`, [
        ...lookup.params,
      ])
      expect(
        plan.map((row) => PlanRowSchema.parse(row).detail),
        entity,
      ).toEqual([
        expect.stringMatching(
          new RegExp(
            `^SEARCH ${entity} USING (COVERING )?INDEX sqlite_autoindex_${entity}_1 \\(id=\\?\\)$`,
            'u',
          ),
        ),
      ])
    }
  })
})
