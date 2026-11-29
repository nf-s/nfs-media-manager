import type { z } from 'zod'
import { JobSchema } from '@repo/schemas/job'
import {
  pageItems,
  property,
  type PlaceholderKind,
} from '../detail-placeholder'

/**
 * The fields of a Jobs row that the detail's header reads. The summary is
 * the detail's own, and nothing that acts is drawn from a row.
 */
const JobPlaceholderSchema = JobSchema.pick({
  id: true,
  provider: true,
  status: true,
  startedAt: true,
  finishedAt: true,
  options: true,
  items: true,
  waiting: true,
  subject: true,
})
export type JobPlaceholder = z.infer<typeof JobPlaceholderSchema>

/**
 * Where a job's row is cached: the Jobs table's pages, its grouped entries
 * (a job entry; a batch is not a job) and an expanded batch's jobs.
 */
export const jobPlaceholder: PlaceholderKind<JobPlaceholder> = {
  resource: 'job',
  schema: JobPlaceholderSchema,
  sources: [
    { queryKey: ['jobs', 'table'], rows: pageItems },
    {
      queryKey: ['jobs', 'entries'],
      rows: (data) =>
        pageItems(data).flatMap((entry) =>
          property(entry, 'kind') === 'job' ? [property(entry, 'job')] : [],
        ),
    },
    { queryKey: ['jobs', 'batch-children'], rows: pageItems },
  ],
}
