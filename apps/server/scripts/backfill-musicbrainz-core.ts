import { parseArgs } from 'node:util'
import { db } from '@/lib/db'
import {
  backfillCorePage,
  CoreBackfillPageSchema,
} from '@/services/musicbrainz-core-backfill'

try {
  const { values } = parseArgs({
    options: {
      kind: { type: 'string' },
      after: { type: 'string' },
      limit: { type: 'string', default: '1' },
      apply: { type: 'boolean', default: false },
    },
  })
  const page = CoreBackfillPageSchema.parse({
    ...values,
    limit: Number(values.limit),
  })
  const result = await backfillCorePage(page)
  process.stdout.write(JSON.stringify(result) + '\n')
} catch {
  process.stderr.write(
    'Core backfill page failed. Check the catalogue and arguments; retry with the previous cursor.\n',
  )
  process.exitCode = 1
} finally {
  await db.$client.end()
}
