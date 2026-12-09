import { ReadButton } from '@/components/read-button'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'

/**
 * Loading, failed and stale states of a detail drawer or page. `partial` is
 * a detail that shows a placeholder row's fields (`useDetailPlaceholder`)
 * under its header: while pending, skeleton lines for the rest, without the
 * artwork square; after a failure, a notice with Retry, placed where the
 * stale notice sits.
 */
export function CreatorDetailState({
  pending,
  pendingLabel,
  retry,
  subject,
  stale,
  partial,
}: {
  pending?: boolean
  pendingLabel?: string
  retry: () => Promise<unknown>
  subject: string
  stale?: boolean
  partial?: boolean
}) {
  if (partial)
    return pending ? (
      <div
        className="dtl-loading-lines"
        role="status"
        aria-label={`Loading the rest of this ${subject}`}
      >
        <Skeleton width="30%" height={12} />
        <Skeleton width="60%" height={20} />
        <Skeleton width="45%" height={12} />
      </div>
    ) : (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={retry}>
            Retry
          </ReadButton>
        }
      >
        Could not load the rest of this {subject}.
      </Notice>
    )
  if (pending)
    return (
      <div
        className="dtl-loading"
        role="status"
        aria-label={`Loading ${subject}`}
      >
        <Skeleton className="dtl-loading-art" />
        <div className="dtl-loading-lines">
          {pendingLabel ? (
            <Status state="running">{pendingLabel}</Status>
          ) : (
            <Skeleton width="30%" height={12} />
          )}
          <Skeleton width="60%" height={20} />
          <Skeleton width="45%" height={12} />
        </div>
      </div>
    )
  if (stale)
    return (
      <Notice
        tone="attention"
        action={
          <ReadButton size="xs" read={retry}>
            Retry
          </ReadButton>
        }
      >
        Could not refresh this {subject}.
      </Notice>
    )
  return (
    <State
      title={`Could not load this ${subject}`}
      error
      action={<ReadButton read={retry}>Retry</ReadButton>}
    />
  )
}
