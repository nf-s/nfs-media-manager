import { z } from 'zod'
import { DeviceLibraryPlaylistSummarySchema } from '@repo/schemas/device'
import type { QueryKeys } from '../compile/query-keys'
import { readRows, sql, type Sql } from '../compile/sql'
import { unsupported } from '../compile/unsupported'
import {
  LibraryItemSchema,
  type LibraryItem,
  type LibraryItemEntity,
  type LibraryItemQuery,
} from '../items'
import { readItems, type DeviceRead } from './read'

/**
 * The item read (DEVICE-35): the stored list item of one item, found by its
 * ID through the unique index on `id` of the entity's table. It is the row
 * as stored and nothing else: no field that depends on a request.
 */

/** DEVICE-34: the keys of the item read. Both are read. */
export const itemQueryKeys: QueryKeys<LibraryItemQuery> = {
  entity: 'served',
  id: 'served',
}

/** The table of each entity, written in this package. */
const itemTables: Record<LibraryItemEntity, Sql> = {
  track: sql`track`,
  album: sql`album`,
  film: sql`film`,
  artist: sql`artist`,
  playlist: sql`playlist`,
  library_playlist: sql`library_playlist`,
}

const RidRowSchema = z.object({ rid: z.number().int() })
const SummaryRowSchema = z.object({ summary: z.string() })

export async function item(
  read: DeviceRead,
  query: LibraryItemQuery,
): Promise<LibraryItem> {
  const table = itemTables[query.entity]
  if (query.entity === 'library_playlist') {
    const [row] = await readRows(
      read.tx,
      sql`SELECT summary FROM ${table} WHERE id = ${query.id}`,
    )
    if (row === undefined) return unsupported('item-missing')
    const { summary } = SummaryRowSchema.parse(row)
    return {
      entity: query.entity,
      item: DeviceLibraryPlaylistSummarySchema.parse(JSON.parse(summary)),
    }
  }
  const [row] = await readRows(
    read.tx,
    sql`SELECT rid FROM ${table} WHERE id = ${query.id}`,
  )
  if (row === undefined) return unsupported('item-missing')
  const { rid } = RidRowSchema.parse(row)
  const items = await readItems(read.tx, query.entity, [rid])
  return LibraryItemSchema.parse({ entity: query.entity, item: items.get(rid) })
}
