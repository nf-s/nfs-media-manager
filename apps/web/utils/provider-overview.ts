import type { JobStatusFilter } from '@repo/schemas/job'
import { queryOptions } from '@tanstack/react-query'
import {
  ProviderLibrarySchema,
  ProviderOverviewSchema,
  type ProviderOverviewItem,
  type ProviderWaitReason,
} from '@repo/schemas/provider'
import type { StatusState } from '@repo/ui/components/ds/status'
import { formatCount, formatItemCount, formatUntil } from '@repo/ui/lib/format'
import { fetchApiData } from './api'
import { detailLocation } from './detail-inspector'

export type ProviderLibrary = ProviderOverviewItem['roles'][number]
export type ProviderLibraryFilter = Exclude<ProviderLibrary, 'account'>
export type ProviderTab = 'overview' | 'jobs' | 'settings'

/** The overview is bounded and safe to poll. */
export const PROVIDER_OVERVIEW_POLL_MS = 30_000

export const providerLibraryOptions: readonly {
  value: ProviderLibraryFilter | ''
  label: string
}[] = [
  { value: '', label: 'All libraries' },
  { value: 'album', label: 'Albums' },
  { value: 'film', label: 'Films' },
  { value: 'artist', label: 'Artists' },
  { value: 'subscription', label: 'Subscriptions' },
  { value: 'mix', label: 'Mixes' },
]

const roleLabels: Record<ProviderLibrary, string> = {
  album: 'Albums',
  film: 'Films',
  artist: 'Artists',
  subscription: 'Subscriptions',
  mix: 'Mixes',
  account: 'Account',
}

/** The library filter in the URL; anything else lists every provider. */
export function parseProviderLibrary(
  value: string | null,
): ProviderLibraryFilter | null {
  const parsed = ProviderLibrarySchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function providerOverviewQuery(
  apiBaseUrl: string,
  library: ProviderLibraryFilter | null,
) {
  return queryOptions({
    queryKey: ['providers', 'overview', library ?? 'all'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/providers/overview${library ? `?${new URLSearchParams({ mediaType: library })}` : ''}`,
        ProviderOverviewSchema,
        { signal },
      ),
    refetchInterval: PROVIDER_OVERVIEW_POLL_MS,
  })
}

export function providerHref(
  id: string,
  tab: ProviderTab = 'overview',
  search = '',
) {
  const path = `/providers/${encodeURIComponent(id)}`
  const params = new URLSearchParams(search)
  if (tab === 'overview') params.delete('tab')
  else params.set('tab', tab)
  return detailLocation(path, params)
}

export function parseProviderTab(value: string | null): ProviderTab {
  return value === 'jobs' || value === 'settings' ? value : 'overview'
}

/** The Jobs page filtered to one provider and, optionally, one status. */
export function providerJobsHref(id: string, status?: JobStatusFilter) {
  const params = new URLSearchParams({ provider: id })
  if (status) params.set('status', status)
  return `/jobs?${params}`
}

/**
 * Old links named the provider and tab in the query
 * (`/providers?provider=x&section=credentials`). They open the provider page.
 */
export function legacyProviderHref(params: URLSearchParams) {
  const id = params.get('provider')
  if (!id) return null
  const section = params.get('section')
  return providerHref(
    id,
    section === 'jobs'
      ? 'jobs'
      : section === 'credentials' || section === 'settings'
        ? 'settings'
        : 'overview',
  )
}

/** What the provider is for: its description, or the libraries it supplies. */
export function providerPurpose(item: ProviderOverviewItem) {
  return (
    item.description.trim() ||
    item.roles.map((role) => roleLabels[role]).join(', ')
  )
}

export function providerRoleLabel(role: ProviderLibrary) {
  return roleLabels[role]
}

type StatusView = { state: StatusState; label: string; title?: string }

export function connectionStatus(
  connection: ProviderOverviewItem['connection'],
): StatusView {
  const title = connection.detail ?? undefined
  switch (connection.state) {
    case 'connected':
      return {
        state: 'done',
        label: connection.method === 'key' ? 'Key set' : 'Connected',
        title,
      }
    case 'needs-sign-in':
      return { state: 'attention', label: 'Needs sign-in', title }
    case 'needs-key':
      return { state: 'attention', label: 'Needs key', title }
    case 'not-required':
      return { state: 'never', label: 'Not required', title }
    case 'unavailable':
      return { state: 'never', label: 'Unavailable', title }
  }
}

const reasonLabels: Record<ProviderWaitReason, string> = {
  'access-denied': 'access denied',
  stopped: 'stopped',
  paused: 'paused',
  'not-configured': 'not configured',
  'worker-offline': 'worker offline',
  cooldown: 'cooldown',
  budget: 'budget used',
  'rate-limit': 'rate limit',
  concurrency: 'all slots busy',
  queued: 'next in line',
}

/** Queue state with its reason or time in the label, and the detail as the tooltip. */
export function queueStatus(
  queue: ProviderOverviewItem['queue'],
  now: Date = new Date(),
): StatusView {
  const title = queue.detail ?? undefined
  switch (queue.state) {
    case 'running':
      return { state: 'running', label: 'Running', title }
    case 'idle':
      return { state: 'done', label: 'Idle', title }
    case 'paused':
      return { state: 'paused', label: 'Paused', title }
    case 'stopped':
      return {
        state: 'attention',
        label:
          queue.reason === 'access-denied'
            ? 'Stopped · access denied'
            : 'Stopped',
        title,
      }
    case 'waiting':
      return {
        state: 'waiting',
        label: queue.until
          ? `Waiting until ${formatUntil(queue.until, now)}`
          : queue.reason
            ? `Waiting · ${reasonLabels[queue.reason]}`
            : 'Waiting',
        title,
      }
  }
}

/** A queue that is held back by something other than its own turn. */
export function queueBlocked(queue: ProviderOverviewItem['queue']) {
  return (
    queue.state === 'paused' ||
    queue.state === 'stopped' ||
    (queue.state === 'waiting' &&
      queue.reason !== null &&
      queue.reason !== 'queued' &&
      queue.reason !== 'concurrency')
  )
}

export function connectionNeedsAction(
  connection: ProviderOverviewItem['connection'],
) {
  return (
    connection.state === 'needs-sign-in' || connection.state === 'needs-key'
  )
}

export function providerNeedsAttention(item: ProviderOverviewItem) {
  return (
    connectionNeedsAction(item.connection) ||
    queueBlocked(item.queue) ||
    item.jobs.attention > 0
  )
}

/** Count a provider once, giving access problems priority over a held queue. */
function attentionKind(item: ProviderOverviewItem) {
  if (!providerNeedsAttention(item)) return null
  if (connectionNeedsAction(item.connection)) return 'access'
  return queueBlocked(item.queue) ? 'queue' : 'jobs'
}

/** Jobs also counts unresolved cancellations, which are not failures. */
function hasNonFailedJobs({ jobs }: ProviderOverviewItem) {
  return jobs.unresolvedCancellations === undefined
    ? jobs.attention > jobs.failed
    : jobs.unresolvedCancellations > 0
}

export function providerAttentionSummary(
  items: readonly ProviderOverviewItem[],
) {
  const counts = { access: 0, queue: 0, jobs: 0 }
  let includesCancellations = false
  for (const item of items) {
    const kind = attentionKind(item)
    if (kind) counts[kind]++
    if (kind === 'jobs' && hasNonFailedJobs(item)) includesCancellations = true
  }
  return [
    counts.access &&
      formatItemCount(counts.access, {
        one: 'needs a key or sign-in',
        other: 'need a key or sign-in',
      }),
    counts.queue &&
      formatItemCount(counts.queue, {
        one: 'has a held queue',
        other: 'have a held queue',
      }),
    counts.jobs &&
      formatItemCount(
        counts.jobs,
        includesCancellations
          ? {
              one: 'has jobs needing attention',
              other: 'have jobs needing attention',
            }
          : {
              one: 'has only failed jobs',
              other: 'have only failed jobs',
            },
      ),
  ]
    .filter(Boolean)
    .join(' · ')
}

type ProviderProblem = {
  reason: string
  tone: 'attention' | 'danger'
  fix:
    | 'Sign in'
    | 'Add key'
    | 'Settings'
    | 'Clear cooldown'
    | 'Resume'
    | 'Show jobs'
}

export function providerProblem(
  item: ProviderOverviewItem,
  cooldownUntil: string | null,
  canResume: boolean,
): ProviderProblem | null {
  const kind = attentionKind(item)
  if (!kind) return null
  if (kind === 'jobs')
    return {
      reason: formatItemCount(
        item.jobs.attention,
        hasNonFailedJobs(item)
          ? {
              one: 'job needs attention',
              other: 'jobs need attention',
            }
          : {
              one: 'failed job',
              other: 'failed jobs',
            },
      ),
      tone: 'danger',
      fix: 'Show jobs',
    }
  const { queue, connection, jobs } = item
  const label = queue.reason
    ? reasonLabels[queue.reason]
    : queueStatus(queue).label
  const reason = queueBlocked(queue)
    ? `${label.charAt(0).toUpperCase()}${label.slice(1)} · ${formatCount(jobs.queued)} held`
    : (connection.detail ?? connectionStatus(connection).label)
  if (kind === 'access')
    return {
      reason,
      tone: 'danger',
      fix: connection.state === 'needs-key' ? 'Add key' : 'Sign in',
    }
  const tone = queue.state === 'stopped' ? 'danger' : 'attention'
  if (cooldownUntil) return { reason, tone, fix: 'Clear cooldown' }
  if (canResume && (queue.reason === 'paused' || queue.reason === 'stopped'))
    return { reason, tone, fix: 'Resume' }
  if (
    queue.reason === 'worker-offline' ||
    queue.reason === 'not-configured' ||
    queue.reason === 'access-denied'
  )
    return { reason, tone, fix: 'Settings' }
  return { reason, tone, fix: 'Show jobs' }
}

/** The cooldown end the clear request must name, while one is active. */
export function activeCooldownUntil(
  queue: ProviderOverviewItem['queue'],
  now: Date = new Date(),
) {
  return queue.reason === 'cooldown' &&
    queue.until &&
    Date.parse(queue.until) > now.getTime()
    ? queue.until
    : null
}

export function runsOnLabel(
  item: Pick<ProviderOverviewItem, 'runsOn' | 'worker'>,
) {
  if (item.runsOn === 'server') return 'Server'
  if (!item.worker) return 'Local worker'
  return `Local worker · ${
    item.worker.blocked
      ? 'needs review'
      : !item.worker.paired
        ? 'not paired'
        : item.worker.online
          ? 'online'
          : 'offline'
  }`
}

export function budgetShare(
  budget: NonNullable<ProviderOverviewItem['budget']>,
) {
  return Math.max(
    0,
    Math.min(100, Math.round((budget.used / budget.limit) * 100)),
  )
}
