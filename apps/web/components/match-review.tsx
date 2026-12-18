'use client'

import { useDeferredValue, useState, useRef, useEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'next/navigation'
import {
  NeedsMatchPageSchema,
  type NeedsMatchPage,
  type NeedsMatchQuery,
} from '@repo/schemas/find-match'
import {
  MatchDecisionActionSchema,
  MatchDecisionPageSchema,
  type MatchDecision,
  type MatchDecisionPage,
  type MatchDecisionIdentity,
} from '@repo/schemas/match-decisions'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Segmented } from '@repo/ui/components/ds/segmented'
import { PageHead, Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import {
  formatCount,
  formatDateTime,
  formatItemCount,
  EMPTY_VALUE,
} from '@repo/ui/lib/format'
import { useDialogDrafts } from '@/hooks/use-background-dialog'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { queueArtistRefresh } from '@/utils/artist-providers'
import { matchReviewParams } from '@/utils/match-diagnostics'
import { libraryMatchesHref, type LibraryView } from '@/utils/media-scope'
import { FilterDialog } from './browse-filter-panel'
import {
  replaceWorkspaceUrl,
  useDetailInspector,
} from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { ConfirmAction } from './confirm-action'
import {
  RowSelectAll,
  RowSelectRow,
  rowSelectionWidth,
  useRowSelection,
} from './merge-bar'
import {
  SecondaryTableFrame,
  SecondaryTableSelectionBar,
} from './secondary-table'
import { MatchAvailabilityAction } from './find-match'
import { JobMatchReview } from './job-match-review'
import { TaskMatchReview } from './task-match-review'
import { useConfig } from './providers'
import { useSourceCatalog } from './provider-sources'
import { ReadButton } from './read-button'
import { ResultSection } from './result-feedback'
import {
  SecondaryCell,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
  type TableColumn,
} from './secondary-table'
import { SystemLibrarySelect } from './system-workspace'

type ReviewView = 'needs' | 'decisions'
type View = 'diagnostics' | 'spotify-releases' | ReviewView
type Kind = NeedsMatchQuery['kind']
type Row = NeedsMatchPage['items'][number] | MatchDecision
function identityText(identity: MatchDecisionIdentity | null | undefined) {
  return [identity?.title, identity?.credits.join(', '), identity?.year]
    .filter(Boolean)
    .join(' · ')
}

export function MatchViews({
  library,
  view,
}: {
  library: LibraryView
  view: View
}) {
  const params = useSearchParams()
  const inspector = useDetailInspector()
  if (library === 'subscription') return null
  const options: { value: View; label: string }[] = [
    { value: 'diagnostics', label: 'Matches' },
    { value: 'needs', label: 'Needs match' },
    { value: 'decisions', label: 'Decisions' },
  ]
  if (library === 'track')
    options.push({ value: 'spotify-releases', label: 'Spotify releases' })
  return (
    <Segmented<View>
      label="Matches view"
      value={view}
      wrap
      options={options}
      onChange={(next) => {
        const current = new URLSearchParams(params)
        if (next === 'diagnostics') current.delete('matchView')
        else current.set('matchView', next)
        replaceWorkspaceUrl(
          libraryMatchesHref(library) + (current.size ? '?' + current : ''),
          Boolean(inspector?.active),
        )
      }}
    />
  )
}

export function DecisionEvidence({
  decision,
  onSaved,
  onPendingChange,
}: {
  decision: MatchDecision
  onSaved?: () => void
  onPendingChange?: (pending: boolean) => void
}) {
  const { matcher, chosen } = decision
  return (
    <div className="data-stack">
      <p>
        {decision.action} · {decision.origin} ·{' '}
        {formatDateTime(decision.decidedAt)}
      </p>
      {chosen && (
        <p>
          {[
            identityText(chosen.identity),
            chosen.referenceType,
            chosen.externalId,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {decision.note && <p>{decision.note}</p>}
      {Array.isArray(decision.details?.recordingTitles) && (
        <p>Recording credits · {decision.details.recordingTitles.join(', ')}</p>
      )}
      {matcher.classification && (
        <p>
          {[matcher.classification, matcher.reasonCode]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {matcher.candidates?.length ? (
        <ol>
          {matcher.candidates.map((candidate) => (
            <li key={candidate.rank}>
              {candidate.url && /^https?:\/\//i.test(candidate.url) ? (
                <a
                  href={candidate.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {candidate.title ?? candidate.externalId}
                </a>
              ) : (
                candidate.title
              )}
              <div className="ds-muted">
                {[
                  candidate.credits.join(', '),
                  candidate.year,
                  candidate.type,
                  candidate.referenceType,
                  candidate.externalId,
                  candidate.reason,
                  candidate.plausible === null
                    ? null
                    : candidate.plausible
                      ? 'Plausible'
                      : 'Not plausible',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="ds-muted">No candidates recorded.</p>
      )}
      {decision.supersededById && (
        <p className="ds-muted">Replaced by a later decision.</p>
      )}
      {decision.action === 'no-match' && !decision.supersededById && (
        <MatchAvailabilityAction
          input={{ action: 'restore-automatic', decisionId: decision.id }}
          onSaved={onSaved}
          onPendingChange={onPendingChange}
        />
      )}
    </div>
  )
}

function reviewColumns(decisions: boolean): TableColumn[] {
  return [
    { key: 'item', label: 'Item', width: 260, fill: true, required: true },
    { key: 'provider', label: 'Provider', width: 140 },
    { key: 'step', label: 'Step', width: 144 },
    { key: 'reason', label: 'Reason', width: 156 },
    { key: 'candidates', label: 'Candidates', width: 112 },
    ...(decisions ? [{ key: 'action', label: 'Action', width: 150 }] : []),
    { key: 'when', label: decisions ? 'Decided' : 'Last attempt', width: 164 },
  ]
}

function cell(row: Row, key: string, open: () => void) {
  const decision = 'subject' in row
  switch (key) {
    case 'item': {
      const identity = decision ? row.subject.identity : row.identity
      return (
        <SecondaryCell text={identityText(identity)}>
          <Button variant="link" size="xs" onClick={open}>
            {identity.title ?? 'View item'}
          </Button>
        </SecondaryCell>
      )
    }
    case 'provider':
      return row.provider
    case 'step':
      return row.step
    case 'reason':
      return decision
        ? (row.matcher.reasonCode ?? row.matcher.classification ?? EMPTY_VALUE)
        : (row.reason ?? row.outcome)
    case 'candidates':
      return formatCount(
        decision ? (row.matcher.candidates?.length ?? 0) : row.candidateCount,
      )
    case 'action':
      return decision ? row.action : EMPTY_VALUE
    case 'when':
      return decision
        ? formatDateTime(row.decidedAt)
        : row.attemptedAt
          ? formatDateTime(row.attemptedAt)
          : EMPTY_VALUE
  }
}

export function MatchReview({
  kind,
  view,
}: {
  kind: Kind | 'track'
  view: ReviewView
}) {
  const { apiBaseUrl } = useConfig()
  const decisions = view === 'decisions'
  const title = decisions ? 'Decisions' : 'Needs match'
  const [search, setSearch] = useState('')
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [sort, setSort] = useState<{ key: string; direction: 'asc' | 'desc' }>({
    key: 'when',
    direction: 'desc',
  })
  const reviews = useDialogDrafts<{ row: Row; index: number }>()
  const catalog = useSourceCatalog()
  const q = useDeferredValue(search.trim())
  const applied = Object.entries(filters).filter(([, value]) => value.trim())
  const params = matchReviewParams(applied)
  params.set(decisions ? 'library' : 'kind', kind)
  params.set('sortBy', sort.key)
  params.set('direction', sort.direction)
  if (q) params.set('q', q)
  const queryKey = ['jobs', 'match-review', view, params.toString()]
  const query = useVirtualTable<NeedsMatchPage | MatchDecisionPage>({
    queryKey,
    pageSize: 30,
    loadPage: (page, size, signal) => {
      const options = new URLSearchParams(params)
      options.set('page', String(page))
      options.set('size', String(size))
      return decisions
        ? fetchApiData(
            apiBaseUrl,
            `/api/v1/match-decisions?${options}`,
            MatchDecisionPageSchema,
            { signal },
          )
        : fetchApiData(
            apiBaseUrl,
            `/api/v1/find-match/needs-match?${options}`,
            NeedsMatchPageSchema,
            { signal },
          )
    },
  })
  const columns = reviewColumns(decisions)
  const artists = kind === 'artist' && !decisions
  const client = useQueryClient()
  const eligible = query.slots.flatMap(({ item }) =>
    item && 'recordingMatch' in item && item.recordingMatch && item.jobId
      ? [{ ...item, jobId: item.jobId, recordingMatch: item.recordingMatch }]
      : [],
  )
  const selection = useRowSelection(
    eligible.map((row) => row.jobId),
    { identity: JSON.stringify(queryKey) },
  )
  const retained = useRef(new Map<string, (typeof eligible)[number]>())
  const choices = new Map(retained.current)
  for (const row of eligible) choices.set(row.jobId, row)
  const picked = selection.ids.flatMap((id) => choices.get(id) ?? [])
  useEffect(() => {
    retained.current = new Map(picked.map((row) => [row.jobId, row]))
  }, [picked])
  const bulk = useMutation({
    retry: false,
    mutationFn: async (rows: typeof eligible) => {
      const completed: string[] = []
      for (const row of rows) {
        try {
          await queueArtistRefresh(
            apiBaseUrl,
            row.id,
            row.provider,
            row.recordingMatch.externalId,
            {
              origin: 'bulk-review',
              jobId: row.jobId,
              candidate: {
                title: row.recordingMatch.title,
                credits: [],
                releaseDate: null,
              },
            },
          )
          completed.push(row.jobId)
        } catch {
          break
        }
      }
      return completed
    },
    onSuccess: (completed, rows) => {
      selection.replace(
        rows
          .filter((row) => !completed.includes(row.jobId))
          .map((row) => row.jobId),
      )
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
    },
  })
  const table = useTableColumns('match-' + view, columns)
  const shown = columns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    ...(artists ? [rowSelectionWidth] : []),
    ...shown.map((column) => column.key),
  ])
  const colSpan = shown.length + Number(artists)
  function field(name: string) {
    return {
      value: filters[name] ?? '',
      onChange: (event: { target: { value: string } }) =>
        setFilters({ ...filters, [name]: event.target.value }),
    }
  }
  return (
    <ResultSection
      className="browse-workspace"
      aria-label={title}
      identity={JSON.stringify(queryKey)}
      result={query}
    >
      <PageHead title={title} actions={<SystemLibrarySelect tab="matches" />} />
      <MatchViews library={kind} view={view} />
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label={`Search ${title.toLowerCase()}`}
            value={search}
            onChange={setSearch}
            maxLength={200}
          />
        }
        count={
          query.hasTotal
            ? formatItemCount(query.total, { one: 'item', other: 'items' })
            : undefined
        }
        columns={table.controls}
        filterPanel={{
          count: applied.length,
          controls: (
            <div className="data-stack">
              <label>
                Provider{' '}
                <Select {...field('provider')}>
                  <option value="">All</option>
                  {[
                    ...new Set([
                      'nfo',
                      'imdb-ratings',
                      'imdb-watchlist',
                      'rinse',
                      'nts',
                      'lotradio',
                      ...query.slots.flatMap(({ item }) =>
                        item ? [item.provider] : [],
                      ),
                      ...(field('provider').value
                        ? [String(field('provider').value)]
                        : []),
                    ]),
                  ]
                    .filter((id) => !catalog.data?.some((p) => p.id === id))
                    .map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  {catalog.data?.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.displayName}
                    </option>
                  ))}
                </Select>
              </label>
              <label>
                Reason <Input {...field('reason')} maxLength={200} />
              </label>
              {decisions && (
                <>
                  <label>
                    Step <Input {...field('step')} maxLength={200} />
                  </label>
                  <label>
                    Action{' '}
                    <Select {...field('action')}>
                      <option value="">All</option>
                      {MatchDecisionActionSchema.options.map((action) => (
                        <option key={action} value={action}>
                          {action.replaceAll('-', ' ')}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label>
                    From <Input type="date" {...field('from')} />
                  </label>
                  <label>
                    To <Input type="date" {...field('to')} />
                  </label>
                </>
              )}
              <Button onClick={() => setFilters({})}>Clear filters</Button>
            </div>
          ),
        }}
      />
      {query.isError && (
        <Notice
          tone="danger"
          action={<ReadButton read={query.retry}>Retry</ReadButton>}
        >
          Could not load {title.toLowerCase()}.
        </Notice>
      )}
      {bulk.data && (
        <Notice
          tone={
            bulk.data.length !== bulk.variables.length ? 'attention' : undefined
          }
        >
          {formatCount(bulk.data.length)} of{' '}
          {formatCount(bulk.variables.length)} artist matches requested.
          {bulk.data.length !== bulk.variables.length &&
            ' Stopped at the first unconfirmed request. Check Jobs before retrying.'}
        </Notice>
      )}
      <SecondaryTableFrame>
        <SecondaryTableScroll
          ref={query.scroller}
          onScroll={query.onScroll}
          role="region"
          aria-label={title}
          aria-busy={query.isFetching}
        >
          <table
            className="ds-table"
            aria-label={title}
            aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
            {...layout.table}
          >
            {layout.colgroup}
            <TableHeader>
              <TableRow>
                {artists && (
                  <TableHead>
                    <RowSelectAll
                      selection={selection}
                      label="Select loaded artists with a single recording match"
                      disabled={bulk.isPending || !eligible.length}
                    />
                  </TableHead>
                )}
                {shown.map((column) => (
                  <SecondaryTableHead
                    key={column.key}
                    sortKey={column.key}
                    label={column.label}
                    sortBy={sort.key}
                    direction={sort.direction}
                    disabled={!decisions && column.key === 'step'}
                    onSort={(key) =>
                      setSort({
                        key,
                        direction:
                          key === sort.key && sort.direction === 'asc'
                            ? 'desc'
                            : 'asc',
                      })
                    }
                    resizer={table.resizer(column.key)}
                  />
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {query.hasTotal && !query.total && (
                <TableState colSpan={colSpan}>No matching items.</TableState>
              )}
              <SecondaryVirtualRows<Row>
                window={query}
                colSpan={colSpan}
                renderRow={(entry, index) => (
                  <TableRow key={index} aria-rowindex={index + 2}>
                    {artists && 'jobId' in entry && (
                      <TableCell>
                        <RowSelectRow
                          selection={selection}
                          id={entry.jobId ?? entry.id}
                          title={entry.identity.title ?? entry.provider}
                          disabled={!entry.recordingMatch || bulk.isPending}
                        />
                      </TableCell>
                    )}
                    {shown.map((column) => (
                      <TableCell
                        key={column.key}
                        align={column.key === 'candidates' ? 'end' : undefined}
                      >
                        {cell(entry, column.key, () =>
                          reviews.open({ row: entry, index }),
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                )}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
        {artists && picked.length > 0 && (
          <SecondaryTableSelectionBar selectedCount={picked.length}>
            <ConfirmAction
              question="Choose the artists credited on these recordings?"
              disabled={bulk.isPending}
              details={`${formatCount(picked.length)} selected. Each has one candidate supported by library recording credits. Choosing these identifiers skips automatic verification.`}
              confirmLabel="Choose"
              onConfirm={() => bulk.mutate(picked)}
            >
              Choose recording matches
            </ConfirmAction>
            <Button disabled={bulk.isPending} onClick={() => selection.clear()}>
              Clear selection
            </Button>
          </SecondaryTableSelectionBar>
        )}
      </SecondaryTableFrame>
      {reviews.drafts.map(({ key, value: { row, index } }) => (
        <ReviewDialog
          key={key}
          row={row}
          kind={kind}
          title={title}
          close={() => reviews.close(key)}
          onDone={() => {
            reviews.close(key)
            if (!reviews.latest(key)) return
            const next = query.slots.find(
              (slot) => slot.index === index + 1,
            )?.item
            if (next) reviews.open({ row: next, index })
          }}
        />
      ))}
    </ResultSection>
  )
}

function ReviewDialog({
  row,
  kind,
  title,
  close,
  onDone,
}: {
  row: Row
  kind: Kind | 'track'
  title: string
  close: () => void
  onDone: () => void
}) {
  const [taskPending, setTaskPending] = useState(false)
  const [nestedPending, setNestedPending] = useState(false)
  const subject = 'subject' in row ? row.subject : row
  const jobId = 'subject' in row ? row.matcher.jobId : row.jobId
  const itemId =
    'subject' in row
      ? row.subject.kind === kind
        ? row.subject.id
        : row.chosen?.referenceType === 'library-' + kind
          ? row.chosen.externalId
          : null
      : row.review?.target
        ? null
        : (row.review?.sourceId ?? row.id)
  return (
    <FilterDialog
      inspector
      open
      title={title}
      closeLabel="Close review"
      onClose={close}
      pending={taskPending || nestedPending}
      pendingLabel={nestedPending ? '' : 'Saving match…'}
      bodyClassName="ds-inspector-body sec-stack"
    >
      <div className="data-stack">
        <strong>
          {itemId ? (
            <DetailLink
              kind={kind}
              id={itemId}
              tab="sources"
              view={{ sourceProvider: row.provider }}
              onClick={close}
            >
              {identityText(subject.identity) || 'Open item'}
            </DetailLink>
          ) : (
            identityText(subject.identity)
          )}
        </strong>
        <span className="ds-actions">
          {row.provider} · {row.step}{' '}
          {jobId && (
            <DetailLink kind="job" id={jobId} onClick={close}>
              Open job
            </DetailLink>
          )}
        </span>
        {'recordingMatch' in row && row.recordingMatch && (
          <div>
            <strong>
              Recording credits · {row.recordingMatch.title} ·{' '}
              {row.recordingMatch.externalId}
            </strong>
            <ul>
              {row.recordingMatch.tracks.map((track) => (
                <li key={track.id}>
                  <DetailLink kind="track" id={track.id} onClick={close}>
                    {track.title}
                  </DetailLink>
                </li>
              ))}
            </ul>
          </div>
        )}
        {'subject' in row ? (
          <DecisionEvidence
            decision={row}
            onSaved={close}
            onPendingChange={setTaskPending}
          />
        ) : row.review ? (
          <TaskMatchReview
            key={row.id + row.step + row.review.revision}
            row={row}
            review={row.review}
            onClose={close}
            onPendingChange={setTaskPending}
            onNestedPendingChange={setNestedPending}
          />
        ) : (
          kind !== 'track' &&
          row.jobId && (
            <JobMatchReview
              key={JSON.stringify([row.id, row.jobId])}
              scope={{ kind, id: row.id }}
              provider={row.provider}
              jobId={row.jobId}
              onClose={close}
              onPendingChange={setTaskPending}
              onDone={onDone}
            />
          )
        )}
      </div>
    </FilterDialog>
  )
}
