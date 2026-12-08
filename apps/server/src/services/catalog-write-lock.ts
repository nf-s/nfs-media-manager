import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { ServerError } from '@/lib/error'
import { recordCatalogLockBlocker } from '@/lib/request-log'
import {
  watchCatalogLockBlocker,
  type CatalogLockWriter,
} from './catalog-write-diagnostics'
import { lockLibraryTrackWritesInTransaction } from './library-write-coordination'
import { lockTagWrites, type TagDatabase } from './tag-state'

const LockTimeoutSchema = z.object({ code: z.literal('55P03') })

/** Wait in the existing write queue, with the normal tags-before-library order. */
export async function lockInteractiveCatalogWrites(
  tx: TagDatabase,
  {
    tags = false,
    writer = 'album-reference',
  }: { tags?: boolean; writer?: CatalogLockWriter } = {},
) {
  const { rows } = await tx.execute(sql`
    select pg_backend_pid() as pid, set_config('lock_timeout', '5s', true)
  `)
  let monitor: ReturnType<typeof watchCatalogLockBlocker>
  try {
    if (tags) await lockTagWrites(tx)
    monitor = watchCatalogLockBlocker(rows[0])
    await lockLibraryTrackWritesInTransaction(tx, writer)
  } catch (error) {
    if (
      !LockTimeoutSchema.safeParse(error).success &&
      !(
        error instanceof Error &&
        LockTimeoutSchema.safeParse(error.cause).success
      )
    )
      throw error
    if (monitor?.blocker) recordCatalogLockBlocker(error, monitor.blocker)
    throw new ServerError({
      statusCode: 503,
      message:
        'Another update is saving changes to the library. Try again shortly.',
      data: { reason: 'catalog-write-busy' },
      cause: error,
    })
  } finally {
    monitor?.stop()
  }
  await tx.execute(sql`set local lock_timeout = default`)
}
