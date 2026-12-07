import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { ServerError } from '@/lib/error'
import { lockLibraryTrackWritesInTransaction } from './library-write-coordination'
import { lockTagWrites, type TagDatabase } from './tag-state'

const LockTimeoutSchema = z.object({ code: z.literal('55P03') })

/** Wait in the existing write queue, with the normal tags-before-library order. */
export async function lockInteractiveCatalogWrites(
  tx: TagDatabase,
  { tags = false } = {},
) {
  await tx.execute(sql`set local lock_timeout = '5s'`)
  try {
    if (tags) await lockTagWrites(tx)
    await lockLibraryTrackWritesInTransaction(tx)
  } catch (error) {
    if (
      !LockTimeoutSchema.safeParse(error).success &&
      !(
        error instanceof Error &&
        LockTimeoutSchema.safeParse(error.cause).success
      )
    )
      throw error
    throw new ServerError({
      statusCode: 503,
      message:
        'Another update is saving changes to the library. Try again shortly.',
      data: { reason: 'catalog-write-busy' },
      cause: error,
    })
  }
  await tx.execute(sql`set local lock_timeout = default`)
}
