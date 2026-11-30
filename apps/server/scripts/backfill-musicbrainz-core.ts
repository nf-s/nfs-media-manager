import { parseArgs } from 'node:util'
import { db } from '@/lib/db'
import {
  backfillCorePage,
  CoreBackfillPageSchema,
} from '@/services/musicbrainz-core-backfill'
import {
  backfillCoreSeriesPage,
  CoreSeriesBackfillPageSchema,
} from '@/services/musicbrainz-core-series'

try {
  const { values } = parseArgs({
    options: {
      kind: { type: 'string' },
      after: { type: 'string' },
      limit: { type: 'string', default: '1' },
      apply: { type: 'boolean', default: false },
      series: { type: 'boolean', default: false },
    },
  })
  const { series, ...options } = values
  const page = { ...options, limit: Number(options.limit) }
  const result = series
    ? await backfillCoreSeriesPage(CoreSeriesBackfillPageSchema.parse(page))
    : await backfillCorePage(CoreBackfillPageSchema.parse(page))
  process.stdout.write(JSON.stringify(result) + '\n')
} catch {
  process.stderr.write(
    'Core backfill page failed. Check the catalogue and arguments; retry with the previous cursor.\n',
  )
  process.exitCode = 1
} finally {
  await db.$client.end()
}
