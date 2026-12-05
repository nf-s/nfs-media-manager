import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db as appDatabase } from '@/lib/db'

type Database = Pick<typeof appDatabase, 'execute'>

const TableRowsSchema = z.array(z.object({ tablename: z.string() }))
const AUTH_TABLES = new Set([
  'user',
  'session',
  'account',
  'verification',
  'apikey',
  'two_factor',
  'organization',
  'member',
  'invitation',
])

/**
 * Empties every table but the account's and the migrations', then puts back
 * the singleton state rows the migrations insert, so the device feed and the
 * search index build themselves from the seeded library.
 */
export async function wipePreviewTables(db: Database) {
  const tables = TableRowsSchema.parse(
    (
      await db.execute(
        sql`select tablename from pg_tables where schemaname = 'public'`,
      )
    ).rows,
  )
    .map((row) => row.tablename)
    .filter(
      (name) =>
        !AUTH_TABLES.has(name) &&
        !name.startsWith('__') &&
        !name.startsWith('drizzle'),
    )
  await db.execute(
    sql.raw(
      `truncate table ${tables.map((name) => `"${name.replaceAll('"', '""')}"`).join(', ')}`,
    ),
  )
  // The device feed's state row, as migration 0079 inserts it: the first
  // maintenance run starts the feed and builds it from the seeded library.
  await db.execute(sql`insert into device_feed_state (epoch, row_version)
    values (gen_random_uuid()::text, 0)`)
  // The search index's, as migration 0086 inserts it: not yet built.
  await db.execute(sql`insert into resource_search_state (id) values (true)`)
  await db.execute(sql`insert into film_facet_state (singleton, builder, maintenance_only)
    values (true, '', true)`)
  return tables.length
}
