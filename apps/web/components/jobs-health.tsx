'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'next/navigation'
import { Layers } from 'lucide-react'
import type { ProviderOverviewItem } from '@repo/schemas/provider'
import {
  JobActivitySchema,
  JobCountsSchema,
  JobListQuerySchema,
  type JobStatusFilter,
} from '@repo/schemas/job'
import { Count, ProviderMark } from '@repo/ui/components/ds/pill'
import { Status, type StatusState } from '@repo/ui/components/ds/status'
import { ToolbarCount, ToolbarToggle } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { jobActivityPollInterval } from '@/utils/job-cache'
import { parseLibraryView } from '@/utils/media-scope'
import { providerLogoUrl } from '@/utils/provider-logos'
import { providerCountScope } from '@/utils/system-section'
import {
  providerOverviewOptions,
  providerQueueStatus,
} from '@/utils/provider-health'
import {
  connectionNeedsAction,
  connectionStatus,
  providerNeedsAttention,
} from '@/utils/provider-overview'
import { useAnchoredPopover } from './action-menu'
import { replaceWorkspaceUrl } from './detail-inspector-context'
import { useConfig } from './providers'

/** The states the Jobs toolbar toggles filter to, one at a time. */
const toggles = [
  { status: 'running', label: 'Running' },
  { status: 'waiting', label: 'Waiting' },
  { status: 'attention', label: 'Needs attention' },
] as const satisfies readonly { status: JobStatusFilter; label: string }[]

/** The status filter in the address: `statuses`, else the older `status`. */
export function statusFilter(params: URLSearchParams): JobStatusFilter[] {
  const statuses = JobListQuerySchema.shape.statuses.safeParse(
    params.get('statuses') ?? undefined,
  )
  if (statuses.success && statuses.data.length) return statuses.data
  const status = JobListQuerySchema.shape.status.safeParse(
    params.get('status') ?? undefined,
  )
  return status.success && status.data ? [status.data] : []
}

/** The address after pressing or releasing one status toggle. */
export function toggledStatusHref(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  status: JobStatusFilter,
  pressed: boolean,
) {
  const params = new URLSearchParams(location.search)
  params.delete('status')
  params.delete('page')
  if (pressed) params.set('statuses', JSON.stringify([status]))
  else params.delete('statuses')
  const query = params.toString()
  return `${location.pathname}${query ? `?${query}` : ''}${location.hash}`
}

/** The overview's providers within a Providers count's scope. */
export function scopedProviders(
  providers: readonly ProviderOverviewItem[],
  scope: { spotifyOnly: boolean },
) {
  return providers.filter(
    (provider) => !scope.spotifyOnly || provider.id === 'spotify',
  )
}

type ProviderQueue = {
  provider: ProviderOverviewItem
  status: { state: StatusState; label: string; title?: string }
  needsLook: boolean
}

/**
 * The Providers button's list: each busy or blocked queue, and each idle one
 * whose connection needs the owner. `needsLook` is the Providers page's rule,
 * which the System section's Providers tab counts too.
 */
export function providerQueues(
  providers: readonly ProviderOverviewItem[],
  now: Date = new Date(),
): ProviderQueue[] {
  return providers.flatMap((provider): ProviderQueue[] => {
    const queue = providerQueueStatus(provider, now)
    const needsLook = providerNeedsAttention(provider)
    if (queue.state !== 'done') return [{ provider, status: queue, needsLook }]
    return needsLook && connectionNeedsAction(provider.connection)
      ? [{ provider, status: connectionStatus(provider.connection), needsLook }]
      : []
  })
}

/**
 * Queue totals for the current library and each busy or blocked provider's
 * queue. The Waiting toggle reads the count of jobs with an actual hold.
 */
export function useJobsSummary() {
  const { apiBaseUrl } = useConfig()
  const params = useSearchParams()
  const library = parseLibraryView(params.get('mediaType'))
  const scope = providerCountScope('/jobs', params.get('mediaType'))
  const activity = useQuery({
    queryKey: ['job-activity'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/scrape/jobs/activity',
        JobActivitySchema,
        { signal },
      ),
    refetchInterval: (query) => jobActivityPollInterval(query.state.data),
    staleTime: 0,
  })
  const overview = useQuery(
    providerOverviewOptions(apiBaseUrl, scope.mediaType),
  )
  const counts = library
    ? activity.data?.libraries.find((entry) => entry.mediaType === library)
    : activity.data
  const providers = scopedProviders(overview.data?.providers ?? [], scope)
  return {
    queued: counts?.queued,
    running: counts?.running,
    attention: counts?.failed,
    queues: providerQueues(providers),
  }
}

/**
 * Running, Waiting and Needs attention as toolbar toggles with their counts,
 * then the Providers button that opens each busy or blocked provider's queue.
 */
export function JobsStatusControls({
  summary,
  scope,
  disabled,
  total,
  countLabel,
  children,
}: {
  summary: ReturnType<typeof useJobsSummary>
  scope: Record<string, string>
  disabled?: boolean
  total: number | undefined
  countLabel: string
  children: ReactNode
}) {
  const { apiBaseUrl } = useConfig()
  const params = useSearchParams()
  const statuses = statusFilter(params)
  const active = statuses.length === 1 ? statuses[0] : undefined
  // The provider overview spans libraries and cannot see individual holds.
  // Reuse the active table's count. Only holds can change with time alone.
  const { queued, running, attention } = summary
  const filtered = Boolean(scope.providers || scope.q || scope.batchId)
  const readCounts = useQuery({
    queryKey: ['jobs', 'counts', scope],
    queryFn: ({ signal }) => {
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/scrape/jobs/counts?${new URLSearchParams(scope)}`,
        JobCountsSchema,
        { signal },
      )
    },
    enabled:
      ((filtered || active !== 'waiting') && Boolean(queued)) ||
      (filtered &&
        ((active !== 'running' && Boolean(running)) ||
          (active !== 'attention' && Boolean(attention)))),
    refetchInterval: (query) =>
      queued && active !== 'waiting' && query.state.data?.queued !== 0
        ? 60_000
        : false,
  })
  const scopedQueued = filtered && queued ? readCounts.data?.queued : queued
  const counts = {
    running: filtered && running ? readCounts.data?.running : running,
    waiting: queued ? readCounts.data?.waiting : queued,
    attention: filtered && attention ? readCounts.data?.attention : attention,
  }
  return (
    <>
      {toggles.map((toggle) => (
        <ToolbarToggle
          key={toggle.status}
          icon={null}
          pressed={active === toggle.status}
          count={active === toggle.status ? total : counts[toggle.status]}
          disabled={disabled}
          onPressedChange={(pressed) =>
            replaceWorkspaceUrl(
              toggledStatusHref(window.location, toggle.status, pressed),
              true,
            )
          }
        >
          {toggle.label}
        </ToolbarToggle>
      ))}
      <ProviderQueues queues={summary.queues} />
      {children}
      <ToolbarCount>
        {scopedQueued
          ? `${countLabel} · ${formatCount(scopedQueued)} queued`
          : countLabel}
      </ToolbarCount>
    </>
  )
}

function ProviderQueues({
  queues,
}: {
  queues: ReturnType<typeof useJobsSummary>['queues']
}) {
  const id = useId()
  const headingId = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => setHost(document.body), [])
  useAnchoredPopover(anchor, panel, open, true)
  // The rule of the Providers page and the System section's Providers tab.
  const flagged = queues.filter((queue) => queue.needsLook)
  return (
    <>
      <Button
        ref={anchor}
        type="button"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        aria-label={
          flagged.length
            ? `Providers, ${formatCount(flagged.length)} need a look`
            : 'Providers'
        }
      >
        <Layers className="ds-i" data-size="sm" aria-hidden />
        Providers
        {flagged.length > 0 && (
          <Count tone="attention">{formatCount(flagged.length)}</Count>
        )}
      </Button>
      {host &&
        createPortal(
          <div
            id={id}
            ref={panel}
            popover="auto"
            role="dialog"
            aria-labelledby={headingId}
            className="ds-pop ds-pop-dialog"
            data-sheet=""
            onToggle={(event) => setOpen(event.newState === 'open')}
          >
            <div className="ds-pop-head" id={headingId}>
              Provider queues
            </div>
            {queues.length === 0 && (
              <p className="ops-queues ds-muted">
                Every provider queue is idle.
              </p>
            )}
            <div className="ops-queues" role="list">
              {queues.map(({ provider, status }) => (
                <Link
                  key={provider.id}
                  role="listitem"
                  href={`/providers/${encodeURIComponent(provider.id)}`}
                  className="ds-health"
                  onClick={() => panel.current?.hidePopover()}
                >
                  <ProviderMark
                    name={provider.name}
                    src={providerLogoUrl(provider.id, provider.iconUrl)}
                    hidden
                  />
                  {provider.name}
                  <Status state={status.state} title={status.title}>
                    {status.label}
                  </Status>
                </Link>
              ))}
            </div>
            <Link
              href="/providers"
              className="ds-menu-item"
              onClick={() => panel.current?.hidePopover()}
            >
              All providers
            </Link>
          </div>,
          host,
        )}
    </>
  )
}
