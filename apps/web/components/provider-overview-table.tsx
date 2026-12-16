'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useColumnWidths } from '@/hooks/useColumnWidths'
import { defaultColumnWidth, tableWidthLimits } from '@/utils/column-widths'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import type {
  ProviderOverviewItem,
  ProviderSummary,
} from '@repo/schemas/provider'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { Meter } from '@repo/ui/components/ds/meter'
import { Count, EmptyValue, ProviderMark } from '@repo/ui/components/ds/pill'
import { Status } from '@repo/ui/components/ds/status'
import { Sparkline } from '@repo/ui/components/ds/trend-chart'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import {
  formatAge,
  formatCount,
  formatDateTime,
  formatUntil,
} from '@repo/ui/lib/format'
import {
  activeCooldownUntil,
  budgetShare,
  connectionStatus,
  providerHref,
  providerJobsHref,
  providerNeedsAttention,
  providerProblem,
  providerPurpose,
  queueBlocked,
  queueStatus,
  runsOnLabel,
} from '@/utils/provider-overview'
import { providerLogoUrl } from '@/utils/provider-logos'
import {
  ProviderCooldownConfirm,
  useProviderCooldown,
} from './provider-cooldown'
import {
  ProviderDispatchActions,
  ProviderDispatchReview,
  useProviderDispatch,
} from './provider-job-dispatch'
import { fixedTableLayout } from './secondary-table'

type Column = {
  key: string
  label: string
  width: number
  end?: boolean
  fill?: boolean
}

const columns: readonly Column[] = [
  { key: 'provider', label: 'Provider', width: 264, fill: true },
  { key: 'connection', label: 'Connection', width: 128 },
  { key: 'queue', label: 'Queue', width: 196 },
  { key: 'queued', label: 'Queued', width: 72, end: true },
  { key: 'running', label: 'Running', width: 72, end: true },
  { key: 'attention', label: 'Needs attention', width: 112, end: true },
  { key: 'last', label: 'Last success', width: 104 },
  { key: 'requests', label: 'Requests · 24h', width: 104 },
  { key: 'budget', label: 'Budget', width: 112 },
  { key: 'runsOn', label: 'Runs on', width: 148 },
  { key: 'actions', label: 'Actions', width: 184, end: true },
]

const groups: { key: ProviderOverviewItem['group']; label: string }[] = [
  { key: 'account', label: 'Accounts' },
  { key: 'metadata', label: 'Metadata' },
]

/** Every provider in one table, grouped into accounts and metadata. */
export function ProviderOverviewTable({
  items,
  filtered,
  summaries,
  loading = false,
  now = new Date(),
}: {
  items: readonly ProviderOverviewItem[]
  filtered: boolean
  summaries: readonly ProviderSummary[]
  loading?: boolean
  now?: Date
}) {
  // Keep the stored width, but leave room for the mark, name and Clear cooldown.
  const widths = useColumnWidths(
    'table:provider-overview',
    (column: Column) => column.width,
    items.some(providerNeedsAttention) ? { provider: 200 } : {},
    tableWidthLimits,
  )
  // A successful fix can remove its own provider from the filter before
  // the mutation finishes. Keep the reviewed action's result in its place.
  const [reviewed, setReviewed] = useState<string>()
  const layout = fixedTableLayout(
    columns.map((column) =>
      column.key === 'actions' ? column.width : column.key,
    ),
    (key) => {
      const column = columns.find((item) => item.key === key)
      return column ? widths.widthFor(column) : defaultColumnWidth
    },
    columns.find((item) => item.fill)?.key,
  )
  return (
    <Table aria-label="Providers" rows="two" {...layout.table}>
      {layout.colgroup}
      <TableHeader>
        <TableRow>
          {columns.map((column, index) => (
            <TableHead
              key={column.key}
              align={column.end ? 'end' : undefined}
              sticky={index === 0 ? 0 : undefined}
              stickyEdge={index === 0}
              resizer={
                column.key === 'actions' ? undefined : widths.resizer(column)
              }
            >
              {column.key === 'actions' ? (
                <span className="sr-only">{column.label}</span>
              ) : (
                column.label
              )}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {loading
          ? Array.from({ length: 6 }, (_, index) => (
              <TableRow key={index} aria-hidden="true">
                <TableCell colSpan={columns.length}>
                  <Skeleton className="providers-row-skeleton" />
                </TableCell>
              </TableRow>
            ))
          : groups.map((group) => {
              const rows = items.filter(
                (item) =>
                  item.group === group.key &&
                  (!filtered ||
                    providerNeedsAttention(item) ||
                    reviewed === item.id),
              )
              if (!rows.length) return null
              return [
                (!filtered || rows.some(providerNeedsAttention)) && (
                  <TableRow key={group.key} group>
                    <TableCell colSpan={columns.length}>
                      {group.label}
                    </TableCell>
                  </TableRow>
                ),
                ...rows.map((item) => (
                  <ProviderOverviewRow
                    key={item.id}
                    item={item}
                    resultOnly={filtered && !providerNeedsAttention(item)}
                    onReview={setReviewed}
                    summary={summaries.find(
                      (summary) => summary.id === item.id,
                    )}
                    now={now}
                  />
                )),
              ]
            })}
      </TableBody>
    </Table>
  )
}

function JobCount({
  id,
  count,
  status,
  label,
}: {
  id: string
  count: number
  status: 'queued' | 'running' | 'attention'
  label: string
}) {
  if (count === 0) return <span className="ds-muted">0</span>
  return (
    <Link
      href={providerJobsHref(id, status)}
      aria-label={`${formatCount(count)} ${label}`}
    >
      {status === 'attention' ? (
        <Count tone="danger">{formatCount(count)}</Count>
      ) : (
        formatCount(count)
      )}
    </Link>
  )
}

function ProviderOverviewRow({
  item,
  resultOnly,
  onReview,
  summary,
  now,
}: {
  item: ProviderOverviewItem
  resultOnly: boolean
  onReview: (id: string) => void
  summary: ProviderSummary | undefined
  now: Date
}) {
  const cooldown = useProviderCooldown(item.id)
  const dispatch = useProviderDispatch(
    summary ?? {
      id: item.id,
      displayName: item.name,
      supportsJobDispatchControl: false,
    },
  )
  if (resultOnly) {
    const result = cooldown.clear.isSuccess
      ? 'Cooldown cleared'
      : dispatch.update.isSuccess && dispatch.update.variables === 'resume'
        ? 'Restart requested'
        : null
    return (
      result && (
        <TableRow child>
          <TableCell colSpan={columns.length} className="providers-row-notes">
            <div role="status">
              {item.name} · {result}
            </div>
          </TableCell>
        </TableRow>
      )
    )
  }
  const connection = connectionStatus(item.connection)
  const queue = queueStatus(item.queue, now)
  const cooldownUntil = activeCooldownUntil(item.queue, now)
  const requests = item.requests24h.reduce((sum, count) => sum + count, 0)
  const problem = providerProblem(
    item,
    cooldownUntil,
    Boolean(summary?.supportsJobDispatchControl && dispatch.data),
  )
  const description = problem?.reason ?? providerPurpose(item)
  const fix = problem?.fix
  const clear = cooldownUntil && !cooldown.confirming && (
    <Button
      size="xs"
      variant={fix === 'Clear cooldown' ? 'default' : 'ghost'}
      onClick={() => {
        onReview(item.id)
        cooldown.start(cooldownUntil)
      }}
    >
      Clear cooldown
    </Button>
  )
  const action =
    fix === 'Clear cooldown' ? (
      clear
    ) : fix === 'Resume' ? (
      !dispatch.reviewing && (
        <Button
          size="xs"
          title={dispatch.resumeLabel}
          disabled={dispatch.waitingToResume || dispatch.update.isPending}
          onClick={() => {
            onReview(item.id)
            dispatch.startReview('resume')
          }}
        >
          Resume
        </Button>
      )
    ) : fix ? (
      <Button size="xs" asChild>
        <Link
          href={
            fix === 'Show jobs'
              ? providerJobsHref(
                  item.id,
                  queueBlocked(item.queue) ? 'queued' : 'attention',
                )
              : providerHref(item.id, 'settings')
          }
        >
          {fix}
        </Link>
      </Button>
    ) : null
  const confirming =
    cooldown.confirming !== null ||
    cooldown.clear.isError ||
    cooldown.clear.isSuccess ||
    dispatch.reviewing !== null ||
    dispatch.update.isError ||
    (dispatch.update.isSuccess && !dispatch.update.data.paused) ||
    dispatch.status.isError
  return (
    <>
      <TableRow>
        <TableCell sticky={0} stickyEdge>
          <span className="ds-cell-id">
            <ProviderMark
              name={item.name}
              src={providerLogoUrl(item.id, item.iconUrl)}
              hidden
            />
            <span className="ds-cell-two">
              <Link className="ds-cell-title" href={providerHref(item.id)}>
                {item.name}
              </Link>
              <span
                className="ds-cell-sub"
                data-tone={problem?.tone}
                title={description}
              >
                {description}
              </span>
            </span>
            {action && (
              <span className="ds-cell-actions ds-cell-fix">{action}</span>
            )}
          </span>
        </TableCell>
        <TableCell>
          <Status
            state={connection.state}
            title={connection.title}
            tabIndex={0}
            {...workspaceTabLinkProps(
              providerHref(item.id, 'settings'),
              item.name,
            )}
          >
            {connection.label}
          </Status>
        </TableCell>
        <TableCell>
          <span className="ds-cell-two">
            <Status
              state={queue.state}
              title={queue.title}
              tabIndex={0}
              {...workspaceTabLinkProps(providerJobsHref(item.id), item.name)}
            >
              {queue.label}
            </Status>
            {item.queue.detail && (
              <span className="ds-cell-sub" title={item.queue.detail}>
                {item.queue.detail}
              </span>
            )}
          </span>
        </TableCell>
        <TableCell align="end">
          <JobCount
            id={item.id}
            count={item.jobs.queued}
            status="queued"
            label="queued jobs"
          />
        </TableCell>
        <TableCell align="end">
          <JobCount
            id={item.id}
            count={item.jobs.running}
            status="running"
            label="running jobs"
          />
        </TableCell>
        <TableCell align="end">
          <JobCount
            id={item.id}
            count={item.jobs.attention}
            status="attention"
            label="jobs need attention"
          />
        </TableCell>
        <TableCell>
          {item.lastSuccessAt ? (
            <span title={formatDateTime(item.lastSuccessAt)}>
              {formatAge(item.lastSuccessAt, now)}
            </span>
          ) : (
            <Status state="never" />
          )}
        </TableCell>
        <TableCell>
          {requests > 0 ? (
            <Sparkline
              values={item.requests24h}
              label={`${formatCount(requests)} requests in the last 24 hours`}
            />
          ) : (
            <EmptyValue />
          )}
        </TableCell>
        <TableCell>
          {item.budget ? (
            <div
              className="ds-progress"
              title={`${formatCount(item.budget.used)} of ${formatCount(item.budget.limit)} requests ${item.budget.period === 'month' ? 'this month' : item.budget.period === 'day' ? 'today' : 'this hour'} · resets ${formatUntil(item.budget.resetsAt, now)}`}
            >
              <Meter
                value={budgetShare(item.budget)}
                tone={budgetShare(item.budget) > 80 ? 'attention' : undefined}
              />
              <span>{budgetShare(item.budget)}%</span>
            </div>
          ) : (
            <span className="ds-muted">No limit</span>
          )}
        </TableCell>
        <TableCell>{runsOnLabel(item)}</TableCell>
        <TableCell align="end">
          <span className="ds-cell-actions">
            {fix !== 'Clear cooldown' && clear}
            {fix !== 'Resume' ? (
              <ProviderDispatchActions dispatch={dispatch} compact />
            ) : (
              dispatch.data &&
              (!dispatch.data.paused ||
                dispatch.update.variables === 'pause') &&
              !dispatch.reviewing && (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={dispatch.update.isPending || dispatch.data.paused}
                  feedback={
                    dispatch.update.variables === 'pause'
                      ? mutationFeedback(dispatch.update, {
                          pending: 'Pausing…',
                          success: 'Queue paused',
                          error: 'Pause unconfirmed',
                        })
                      : undefined
                  }
                  onClick={() => dispatch.startReview('pause')}
                >
                  Pause queue
                </Button>
              )
            )}
          </span>
        </TableCell>
      </TableRow>
      {confirming && (
        <TableRow child>
          <TableCell colSpan={columns.length} className="providers-row-notes">
            <ProviderCooldownConfirm cooldown={cooldown} />
            <ProviderDispatchReview dispatch={dispatch} />
          </TableCell>
        </TableRow>
      )}
    </>
  )
}
