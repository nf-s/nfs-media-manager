import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'

type CollectionDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]

export function collectionDirectoryReader(sourceFiltered: boolean) {
  return <T>(read: (database: CollectionDatabase) => Promise<T>) =>
    sourceFiltered
      ? db.transaction(
          async (tx) => {
            // Provider predicates can be estimated as broad even for empty
            // results. Compiling these short reads can dominate execution.
            await tx.execute(sql`set local jit = off`)
            return read(tx)
          },
          { accessMode: 'read only' },
        )
      : read(db)
}
