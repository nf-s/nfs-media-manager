'use client'

import { useCallback, useState, type ReactNode } from 'react'
import {
  hashKey,
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import type {
  RatingsAgreementPage,
  RatingsComparePage,
  RatingsComparePoint,
} from '@repo/schemas/ratings-charts'
import { ratingsPointGroupPageSize } from '@repo/schemas/ratings-charts'
import type {
  RatingsSourcesRequest,
  RatingsSource,
} from '@repo/schemas/ratings-explorer'
import {
  RatingAgreementMatrix,
  RatingBiasBar,
  RatingScatter,
  type RatingAxis,
} from '@repo/ui/components/ds/rating-charts'
import { Section, Stats } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Pill, Pills } from '@repo/ui/components/ds/pill'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import {
  Table,
  TableRow,
  TableBody,
  TableCell,
  TableState,
  TableHead,
  TableHeader,
} from '@repo/ui/components/ui/table'
import { EMPTY_VALUE, formatCount } from '@repo/ui/lib/format'
import { clientQueryDefaults } from '@/utils/query-cache'
import { shortSource } from '@/utils/ratings-explorer-labels'
import {
  fetchAgreement,
  fetchCompare,
  fetchChartCalculation,
  ratingChartsKey,
  type ChartView,
  type ChartAxes,
} from '@/utils/ratings-explorer-charts-api'
import { useConfig } from './providers'
import { DetailLink } from './detail-link'
import { useDetailInspector } from './detail-inspector-context'
import { Info } from 'lucide-react'
import { RatingsCalculation, nativeScore } from './ratings-explorer-calculation'
import { normalizationLabels } from './ratings-explorer-scoring'
import { ReadButton } from './read-button'
import { ResultButton, useResultAction } from './result-feedback'
import { useTableWidths } from './secondary-table'

type Pair = { x: string; y: string }
type RankingSort = (
  sort: 'spread' | 'criticGap' | 'personalGap',
  direction: 'asc' | 'desc',
) => void
type OpenItem = (id: string) => void

function signed(value: number) {
  const rounded = Math.round(value)
  return (rounded > 0 ? '+' : rounded < 0 ? '−' : '') + Math.abs(rounded)
}
function heading(library: RatingsSourcesRequest['library']) {
  return library === 'film' ? 'Film' : 'Album'
}

function EvidenceTable({
  widthKey,
  title,
  note,
  aside,
  library,
  columns,
  rows,
  onOpen,
}: {
  /** Each table keeps its own column widths, as their columns differ. */
  widthKey: string
  title: string
  note?: string
  aside?: ReactNode
  library: RatingsSourcesRequest['library']
  columns: string[]
  rows: {
    id: string
    title: string
    values: ReactNode[]
    score: number | null
  }[]
  onOpen: OpenItem
}) {
  const tableColumns = [
    { key: 'title', label: heading(library), width: 220, fill: true },
    ...columns.map((label, i) => ({ key: `value-${i}`, label, width: 100 })),
    { key: 'score', label: 'Score', width: 80 },
  ]
  const widths = useTableWidths(`ratings-evidence-${widthKey}`, tableColumns)
  const layout = widths.layout(tableColumns.map((column) => column.key))
  return (
    <Section title={title} aside={aside}>
      {note && <p className="ds-help">{note}</p>}
      <Table aria-label={title} {...layout.table}>
        {layout.colgroup}
        <TableHeader>
          <TableRow>
            {tableColumns.map((column) => (
              <TableHead
                key={column.key}
                align={column.key === 'title' ? undefined : 'end'}
                resizer={widths.resizer(column.key)}
              >
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <DetailLink
                  kind={library}
                  id={row.id}
                  className="ds-cell-title"
                  title={row.title}
                >
                  {row.title}
                </DetailLink>
              </TableCell>
              {row.values.map((value, i) => (
                <TableCell key={i} align="end">
                  {value}
                </TableCell>
              ))}
              <TableCell align="end">
                <Button
                  variant="link"
                  size="xs"
                  onClick={() => onOpen(row.id)}
                  aria-label={'Rating calculation for ' + row.title}
                >
                  {row.score === null ? EMPTY_VALUE : Math.round(row.score)}
                  <Info className="ds-i" data-size="sm" aria-hidden />
                </Button>
              </TableCell>
            </TableRow>
          ))}
          {!rows.length && (
            <TableState colSpan={columns.length + 2}>
              No items have both.
            </TableState>
          )}
        </TableBody>
      </Table>
    </Section>
  )
}

const agreementLists: {
  key: keyof RatingsAgreementPage['lists']
  title: string
  note: string
  sort: Parameters<RankingSort>[0]
  direction: 'asc' | 'desc'
}[] = [
  {
    key: 'divided',
    title: 'Largest disagreements',
    note: 'Largest spread among items with three or more counted ratings.',
    sort: 'spread',
    direction: 'desc',
  },
  {
    key: 'criticsHigher',
    title: 'Critics rate higher',
    note: 'Critics’ average minus audiences’ average.',
    sort: 'criticGap',
    direction: 'desc',
  },
  {
    key: 'audiencesHigher',
    title: 'Audiences rate higher',
    note: 'The same gap, from the other end.',
    sort: 'criticGap',
    direction: 'asc',
  },
  {
    key: 'personalHigher',
    title: 'I rate above the score',
    note: 'My rating minus the combined score.',
    sort: 'personalGap',
    direction: 'desc',
  },
  {
    key: 'personalLower',
    title: 'I rate below the score',
    note: 'The same gap, from the other end.',
    sort: 'personalGap',
    direction: 'asc',
  },
]

/** Runs and Strays draw bars, so they take the wider columns. */
const biasColumns = [
  { key: 'source', label: 'Source', width: 140, fill: true },
  { key: 'runs', label: 'Runs', width: 160 },
  { key: 'strays', label: 'Strays', width: 160 },
  { key: 'furthest', label: 'Furthest', width: 90, end: true },
  { key: 'items', label: 'Items', width: 80, end: true },
]

function Agreement({
  page,
  library,
  onCompare,
  onRanking,
  onOpen,
}: {
  page: RatingsAgreementPage
  library: RatingsSourcesRequest['library']
  onCompare: (axes: Pair) => void
  onRanking: RankingSort
  onOpen: OpenItem
}) {
  const rankingAction = useResultAction('Ratings view-ranking')
  const compareAction = useResultAction('Ratings view-compare')
  const maxRun = Math.max(
    5,
    ...page.bias.map((source) => Math.abs(source.runs ?? 0)),
  )
  const maxStray = Math.max(5, ...page.bias.map((source) => source.strays ?? 0))
  const personal = page.sources.some((source) => source.group === 'personal')
  const biasWidths = useTableWidths('ratings-source-bias', biasColumns)
  const biasLayout = biasWidths.layout(biasColumns.map((column) => column.key))
  return (
    <>
      <div className="ds-rating-chart-grid">
        <Section title="How closely each pair of sources agrees">
          <p className="ds-help">
            Correlation across the items both have rated: 1 is full agreement, 0
            is none. Pick a cell to compare that pair.
          </p>
          <RatingAgreementMatrix
            sources={page.sources.map((source) => ({
              ...source,
              shortLabel: shortSource(source, library),
            }))}
            pairs={page.pairs}
            onCompare={(pair) => {
              compareAction.begin()
              onCompare(pair)
            }}
          />
        </Section>
        <Section title="How each source sits against the others">
          <p className="ds-help">
            Runs: its average distance above or below the other public sources
            on a plain 0–100 scale. Strays: its typical distance from them after
            adjustment. Furthest: how often it is the rating furthest from the
            rest.
          </p>
          <Table aria-label="Source bias" {...biasLayout.table}>
            {biasLayout.colgroup}
            <TableHeader>
              <TableRow>
                {biasColumns.map((column) => (
                  <TableHead
                    key={column.key}
                    align={column.end ? 'end' : undefined}
                    resizer={biasWidths.resizer(column.key)}
                  >
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.sources.map((source) => {
                const bias = page.bias.find((row) => row.key === source.key)
                return (
                  <TableRow key={source.key}>
                    <TableCell title={source.label}>
                      {shortSource(source, library)}
                    </TableCell>
                    <TableCell>
                      {bias?.runs == null ? (
                        EMPTY_VALUE
                      ) : (
                        <RatingBiasBar
                          value={bias.runs}
                          maximum={maxRun}
                          label={signed(bias.runs)}
                          diverging
                        />
                      )}
                    </TableCell>
                    <TableCell>
                      {bias?.strays == null ? (
                        EMPTY_VALUE
                      ) : (
                        <RatingBiasBar
                          value={bias.strays}
                          maximum={maxStray}
                          label={String(Math.round(bias.strays))}
                        />
                      )}
                    </TableCell>
                    <TableCell align="end">
                      {bias?.furthest == null
                        ? EMPTY_VALUE
                        : Math.round(bias.furthest * 100) + '%'}
                    </TableCell>
                    <TableCell align="end">
                      {formatCount(bias?.items ?? 0)}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Section>
      </div>
      <div className="ds-rating-chart-grid">
        {agreementLists
          .filter((list) => list.sort !== 'personalGap' || personal)
          .map((list) => (
            <EvidenceTable
              key={list.key}
              widthKey={list.key}
              title={list.title}
              note={list.note}
              library={library}
              columns={
                list.sort === 'spread' ? ['Spread', 'Furthest'] : ['Gap']
              }
              rows={page.lists[list.key].map((row) => {
                const furthest = page.sources.find(
                  (source) => source.key === row.furthest,
                )
                return {
                  ...row,
                  values: [
                    list.sort === 'spread'
                      ? Math.round(row.value)
                      : signed(row.value),
                    ...(list.sort === 'spread'
                      ? [
                          furthest
                            ? shortSource(furthest, library)
                            : EMPTY_VALUE,
                        ]
                      : []),
                  ],
                }
              })}
              aside={
                <Button
                  size="xs"
                  aria-label={'See all: ' + list.title}
                  onClick={() => {
                    rankingAction.begin()
                    onRanking(list.sort, list.direction)
                  }}
                >
                  See all
                </Button>
              }
              onOpen={onOpen}
            />
          ))}
      </div>
    </>
  )
}

function valueFor(
  point: RatingsComparePoint,
  key: 'x' | 'y',
  axis: RatingAxis,
  sources: RatingsSource[],
) {
  const source = sources.find((source) => source.key === axis.key)
  const value = Math.round(point[key])
  return source ? (
    <>
      {nativeScore(key === 'x' ? point.xRaw : point.yRaw, source.scale)}{' '}
      <span className="ds-muted">({value})</span>
    </>
  ) : (
    value
  )
}
function Compare({
  page,
  request,
  axes,
  pending,
  onAxes,
  onOpen,
}: {
  page: RatingsComparePage
  request: RatingsSourcesRequest
  axes: ChartAxes
  pending: boolean
  onAxes: (pair: Pair) => void
  onOpen: OpenItem
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const [pointOffset, setPointOffset] = useState(0)
  const inspector = useDetailInspector()
  const { apiBaseUrl } = useConfig()
  const groupRequest = {
    ...request,
    x: page.x,
    y: page.y,
    pointId: selected ?? undefined,
    pointOffset,
  }
  const sampled = page.count > page.points.length
  const groupQuery = useQuery({
    queryKey: [
      request.library + 's',
      'ratings-explorer',
      'compare-point',
      groupRequest,
    ],
    queryFn: ({ signal }) => fetchCompare(apiBaseUrl, groupRequest, signal),
    enabled: sampled && selected !== null && !pending,
    ...clientQueryDefaults,
  })
  const compareAction = useResultAction('Ratings view-compare')
  const options: RatingAxis[] = [
    { key: 'score', label: 'Score' },
    { key: 'spread', label: 'Spread' },
    { key: 'critics', label: 'Critics, average' },
    { key: 'audience', label: 'Audiences, average' },
    ...page.sources.map((source) => ({
      ...source,
      shortLabel: shortSource(source, request.library),
    })),
    { key: 'year', label: 'Year' },
  ]
  const x = options.find(
    (axis) => axis.key === (pending ? (axes.x ?? page.x) : page.x),
  )
  const y = options.find(
    (axis) => axis.key === (pending ? (axes.y ?? page.y) : page.y),
  )
  if (!x || !y) return null
  const acrossName = x.shortLabel ?? x.label
  const upName = y.shortLabel ?? y.label
  const bothRated = [x, y].every(
    (axis) => axis.key !== 'year' && axis.key !== 'spread',
  )
  const picked = page.points.find((point) => point.id === selected)
  const overlapping = sampled
    ? (groupQuery.data?.pointGroup?.rows ?? [])
    : picked
      ? page.points.filter(
          (point) => point.x === picked.x && point.y === picked.y,
        )
      : []
  const overlapCount = sampled
    ? (groupQuery.data?.pointGroup?.total ?? 0)
    : overlapping.length
  function pick(id: string | null) {
    setPointOffset(0)
    setSelected(id)
  }
  const evidenceTable = (
    widthKey: string,
    title: string,
    points: RatingsComparePoint[],
  ) => (
    <EvidenceTable
      key={title}
      widthKey={widthKey}
      title={title}
      library={request.library}
      columns={[acrossName, upName, ...(bothRated ? ['Gap'] : [])]}
      rows={points.map((point) => ({
        ...point,
        score: point.score ?? null,
        values: [
          valueFor(point, 'x', x, page.sources),
          valueFor(point, 'y', y, page.sources),
          ...(bothRated ? [signed(point.y - point.x)] : []),
        ],
      }))}
      onOpen={onOpen}
    />
  )
  const axisControl = (label: string, key: 'x' | 'y', current: RatingAxis) => (
    <label className="ds-actions">
      <span className="ds-label">{label}</span>
      <Select
        aria-label={label}
        value={current.key}
        onChange={(event) => {
          compareAction.begin()
          setSelected(null)
          onAxes({ x: x.key, y: y.key, [key]: event.target.value })
        }}
      >
        {options.map((axis) => (
          <option key={axis.key} value={axis.key}>
            {axis.label}
          </option>
        ))}
      </Select>
    </label>
  )
  return (
    <>
      <div className="ds-rating-chart-controls">
        {axisControl('Across', 'x', x)}
        {axisControl('Up', 'y', y)}
        <ResultButton
          control="swap"
          size="sm"
          track={x.key !== y.key}
          onClick={() => onAxes({ x: y.key, y: x.key })}
        >
          Swap
        </ResultButton>
      </div>
      {!pending && (
        <>
          <Stats
            items={[
              {
                label: 'of ' + formatCount(page.total) + ' have both',
                value: formatCount(page.count),
              },
              ...(page.correlation === null
                ? []
                : [
                    {
                      label: 'Correlation',
                      value: page.correlation.toFixed(2),
                    },
                  ]),
              ...(bothRated && page.meanGap !== null
                ? [
                    {
                      label: upName + ' − ' + acrossName + ', average',
                      value: signed(page.meanGap),
                    },
                  ]
                : []),
            ]}
          />
          <div className="ds-rating-chart-grid">
            <div className="ds-rating-chart-stack">
              <RatingScatter
                x={{ ...x, min: page.xMin, max: page.xMax }}
                y={{ ...y, min: page.yMin, max: page.yMax }}
                points={page.points}
                selected={picked?.id ?? null}
                bothRated={bothRated}
                onSelect={pick}
                onOpen={(id) => inspector?.open({ kind: request.library, id })}
              />
              {page.count > page.points.length && (
                <p className="ds-help">
                  Plot shows {formatCount(page.points.length)} of{' '}
                  {formatCount(page.count)} matching items. Statistics and lists
                  include every match.
                </p>
              )}
              {bothRated && (
                <>
                  <Pills wrap>
                    <Pill mode="any">{upName} 20+ higher</Pill>
                    <Pill tone="attention">{acrossName} 20+ higher</Pill>
                  </Pills>
                  <p className="ds-help">
                    Rated axes are adjusted to 0–100 (
                    {normalizationLabels[
                      request.settings.normalization
                    ].toLowerCase()}
                    ). On the dashed line both agree.
                  </p>
                </>
              )}
              <div className="ds-rating-picked" role="status">
                {picked ? (
                  <>
                    <DetailLink
                      kind={request.library}
                      id={picked.id}
                      className="ds-cell-title"
                    >
                      {picked.title}
                    </DetailLink>
                    <span className="ds-muted">{picked.year}</span>
                    <span>
                      {x.label} {valueFor(picked, 'x', x, page.sources)}
                    </span>
                    <span>
                      {y.label} {valueFor(picked, 'y', y, page.sources)}
                    </span>
                    <Button size="xs" onClick={() => onOpen(picked.id)}>
                      Calculation
                    </Button>
                  </>
                ) : (
                  <span className="ds-muted">
                    Pick a point to see the item.
                  </span>
                )}
              </div>
              {picked && overlapCount > 1 && (
                <>
                  {evidenceTable(
                    'point',
                    formatCount(overlapCount) + ' items at this point',
                    overlapping,
                  )}
                  {sampled && overlapCount > ratingsPointGroupPageSize && (
                    <div className="ds-actions">
                      <Button
                        size="xs"
                        disabled={pointOffset === 0}
                        onClick={() =>
                          setPointOffset((n) =>
                            Math.max(0, n - ratingsPointGroupPageSize),
                          )
                        }
                      >
                        Previous
                      </Button>
                      <span>
                        {formatCount(pointOffset + 1)}–
                        {formatCount(pointOffset + overlapping.length)} of{' '}
                        {formatCount(overlapCount)}
                      </span>
                      <Button
                        size="xs"
                        disabled={
                          pointOffset + overlapping.length >= overlapCount
                        }
                        onClick={() =>
                          setPointOffset((n) => n + ratingsPointGroupPageSize)
                        }
                      >
                        Next
                      </Button>
                    </div>
                  )}
                </>
              )}
              {picked && sampled && groupQuery.isError && (
                <Notice
                  tone="danger"
                  action={
                    <ReadButton read={() => groupQuery.refetch()}>
                      Retry
                    </ReadButton>
                  }
                >
                  Could not load items at this point.
                </Notice>
              )}
            </div>
            <div className="ds-rating-chart-stack">
              {bothRated ? (
                <>
                  {evidenceTable(
                    'y-higher',
                    y.label + ' higher',
                    page.yHigher
                      .filter((point) => point.y > point.x)
                      .slice(0, 5),
                  )}
                  {evidenceTable(
                    'x-higher',
                    x.label + ' higher',
                    page.xHigher
                      .filter((point) => point.x > point.y)
                      .slice(0, 5),
                  )}
                </>
              ) : (
                evidenceTable(
                  'matching',
                  'Matching items',
                  page.points.slice(0, 10),
                )
              )}
            </div>
          </div>
        </>
      )}
    </>
  )
}

export function RatingsCharts({
  browseIdentity,
  view,
  request,
  ready,
  axes,
  onAxes,
  onCompare,
  onRanking,
}: {
  browseIdentity: string
  view: ChartView
  request: RatingsSourcesRequest
  ready: boolean
  axes: ChartAxes
  onAxes: (axes: Pair) => void
  onCompare: (axes: Pair) => void
  onRanking: RankingSort
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const agreement = useQuery({
    queryKey: ratingChartsKey('agreement', request, axes),
    queryFn: ({ signal }) => fetchAgreement(apiBaseUrl, request, signal),
    ...clientQueryDefaults,
    enabled: ready && view === 'agreement',
    retry: false,
  })
  const compare = useQuery({
    queryKey: ratingChartsKey('compare', request, axes),
    queryFn: ({ signal }) =>
      fetchCompare(apiBaseUrl, { ...request, ...axes }, signal),
    ...clientQueryDefaults,
    placeholderData: keepPreviousData,
    enabled: ready && view === 'compare',
    retry: false,
  })
  const active = view === 'agreement' ? agreement : compare
  const sources = active.data?.sources
  const identity = hashKey(ratingChartsKey(view, request, axes))
  const [selection, setSelection] = useState<{
    id: string
    identity: string
  } | null>(null)
  if (selection && selection.identity !== identity) setSelection(null)
  const id = selection?.identity === identity ? selection.id : null
  const evidence = useQuery({
    queryKey: [
      request.library + 's',
      'ratings-explorer',
      'calculation',
      request,
      id,
    ],
    queryFn: ({ signal }) =>
      id === null
        ? null
        : fetchChartCalculation(
            client,
            browseIdentity,
            apiBaseUrl,
            request,
            id,
            signal,
          ),
    ...clientQueryDefaults,
    enabled: id !== null,
    retry: false,
  })
  const close = useCallback(() => setSelection(null), [])
  const open = (id: string) => setSelection({ id, identity })
  return (
    <div
      className="sec-scroll ratings-sources ds-rating-chart-stack"
      role="region"
      aria-label={
        view === 'agreement' ? 'Rating agreement' : 'Rating comparison'
      }
      aria-busy={active.isFetching}
    >
      {active.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => active.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load rating {view}.
        </Notice>
      )}
      {active.isPending && (
        <p role="status" className="ds-muted">
          Loading ratings…
        </p>
      )}
      {view === 'agreement' && agreement.data && (
        <Agreement
          page={agreement.data}
          library={request.library}
          onCompare={onCompare}
          onRanking={onRanking}
          onOpen={open}
        />
      )}
      {view === 'compare' && compare.data && (
        <Compare
          request={request}
          page={compare.data}
          axes={axes}
          pending={compare.isPlaceholderData}
          onAxes={onAxes}
          onOpen={open}
        />
      )}
      {id &&
        (evidence.data && sources ? (
          <RatingsCalculation
            library={request.library}
            row={evidence.data}
            sources={sources}
            settings={request.settings}
            onClose={close}
          />
        ) : (
          <Notice
            tone={evidence.isError ? 'danger' : undefined}
            action={
              <Button size="xs" onClick={close}>
                Close
              </Button>
            }
          >
            {evidence.isError ? (
              <>
                <span>Could not load the calculation. </span>
                <ReadButton size="xs" read={() => evidence.refetch()}>
                  Retry
                </ReadButton>
              </>
            ) : evidence.data === null ? (
              'This item is no longer in the results.'
            ) : (
              'Loading calculation…'
            )}
          </Notice>
        ))}
    </div>
  )
}
