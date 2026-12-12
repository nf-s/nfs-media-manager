'use client'

import { JobsTable } from '../jobs-table'
import { JobsStatusControls, useJobsSummary } from '../jobs-health'

export { JobsTable } from '../jobs-table'

/** Jobs: one toolbar with the status toggles and provider queues, then the table. */
export default function JobsPageClient() {
  const summary = useJobsSummary()
  return (
    <JobsTable
      queued={summary.queued}
      controls={(disabled, total) => (
        <JobsStatusControls
          summary={summary}
          disabled={disabled}
          total={total}
        />
      )}
    />
  )
}
