'use client'

import { useCallback, useEffect, useId, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SlidersHorizontal } from 'lucide-react'
import { z } from 'zod'
import {
  albumBrowseFields,
  filmBrowseFields,
  BrowseFieldSchema,
  type BrowseField,
} from '@repo/schemas/browse'
import { libraryBrowseParams } from '@repo/schemas/library-playlists'
import { ratingSourcesForFields } from '@repo/schemas/ratings-sources'
import {
  RatingsSettingsSchema,
  RatingsBrowseConfigSchema,
  RatingsSourcesRequestSchema,
  type RatingsRankingRow,
  type RatingsSource,
  type RatingsSourcesRequest,
} from '@repo/schemas/ratings-explorer'
import { AlbumBrowseFiltersParamSchema } from '@repo/schemas/media'
import { readJsonQuery } from '@repo/schemas/common'
import { Segmented } from '@repo/ui/components/ds/segmented'
import { Select } from '@repo/ui/components/ds/toolbar'
import { formatCount } from '@repo/ui/lib/format'
import { usePageBrowse } from '@/hooks/useBrowseHost'
import { fetchApiData } from '@/utils/api'
import {
  fetchRatingsSources,
  ratingSourcesKey,
} from '@/utils/ratings-explorer-api'
import { useConfig } from './providers'
import { useQueriesFetching } from '@/hooks/useQueryFetching'
import { ratingChartsKey } from '@/utils/ratings-explorer-charts-api'
import {
  ratingsRequestConfig,
  readRatingsConfig,
  setRatingRange,
  type RatingsBrowseConfig,
} from '@/utils/ratings-browse'
import { ResultButton, ResultSegmented } from './result-feedback'
import { FilterDialog } from './browse-filter-panel'
import { RatingsMediaBrowser } from './media-browser'
import { RatingsScoring } from './ratings-explorer-scoring'
import {
  RatingsSources,
  type RatingSelection,
} from './ratings-explorer-sources'
import { RatingsCharts } from './ratings-explorer-charts'
import {
  RatingCell,
  rankingSourceColumns,
  ratingsBrowseFields,
} from './ratings-explorer-ranking'
import { RatingsCalculation } from './ratings-explorer-calculation'

type Library = 'film' | 'album'
const reportSchema = z.enum(['ranking', 'sources', 'agreement', 'compare'])
type Report = z.infer<typeof reportSchema>
const views = reportSchema.options.map((value) => ({
  value,
  label: value.charAt(0).toUpperCase() + value.slice(1),
}))
type Config = RatingsBrowseConfig
type Counts = { unscored?: number; libraryTotal?: number }
export type RatingsBrowseControls = {
  report: Report
  config: string
  queryConfig: (sortBy: string) => string
  fields: BrowseField[]
  defaultColumns: string[]
  renderCell: (key: string, row: RatingsRankingRow) => ReactNode
  renderReports: (params: URLSearchParams, browseIdentity: string) => ReactNode
  toolbar: (params: URLSearchParams, counts?: Counts) => ReactNode
  reportState: (params: URLSearchParams) => {
    isFetching: boolean
    isError: boolean
    count?: string
    total?: number
  }
}

function RatingKey() {
  return (
    <span className="ratings-legend">
      <span className="ds-rating-key" data-direction="high">
        20+ above score
      </span>
      <span className="ds-rating-key" data-direction="low">
        20+ below
      </span>
      <span>
        <s>Struck</s> = left out
      </span>
    </span>
  )
}

function ScoringDrawer({
  request,
  sources,
  onChange,
  onClose,
  id,
}: {
  request: RatingsSourcesRequest
  sources: RatingsSource[]
  onChange: (settings: Config['settings']) => void
  onClose: () => void
  id: string
}) {
  const { apiBaseUrl } = useConfig()
  const reference = Object.fromEntries(
    Object.entries(request.browse ?? {}).filter(([key]) =>
      ['libraryScope', 'includeArchived', 'editions'].includes(key),
    ),
  )
  const filters = AlbumBrowseFiltersParamSchema.safeParse(
    request.browse?.filters,
  )
  if (
    request.library === 'album' &&
    filters.data?.some((filter) => filter.field === 'edition')
  )
    reference.editions = 'true'
  const summary = RatingsSourcesRequestSchema.parse({
    library: request.library,
    browse: reference,
    scoredOnly: false,
  })
  const coverage = useQuery({
    queryKey: ratingSourcesKey(summary),
    queryFn: ({ signal }) => fetchRatingsSources(apiBaseUrl, summary, signal),
  })
  const page = coverage.data
  const withCoverage = sources.map((source) => ({
    ...source,
    recorded: page?.coverage.find((item) => item.key === source.key)?.recorded,
  }))
  return (
    <FilterDialog
      id={id}
      open
      title="Scoring"
      wide
      closeLabel="Close scoring"
      onClose={onClose}
    >
      <RatingsScoring
        settings={request.settings}
        sources={withCoverage}
        libraryTotal={page?.libraryTotal ?? 0}
        onChange={onChange}
      />
    </FilterDialog>
  )
}

export function RatingsExplorer({ library }: { library: Library }) {
  return <Explorer key={library} library={library} />
}

function Explorer({ library }: { library: Library }) {
  const collection = library === 'film' ? 'films' : 'albums'
  const host = usePageBrowse(collection + '/ratings')
  const { apiBaseUrl } = useConfig()
  const storageKey = 'ratings-explorer:' + library + ':settings'
  const [settings, setSettings] = useState(() =>
    RatingsSettingsSchema.parse({}),
  )
  useEffect(() => {
    try {
      const saved = RatingsSettingsSchema.safeParse(
        readJsonQuery(localStorage.getItem(storageKey)),
      )
      if (saved.success) setSettings(saved.data)
    } catch {
      /* URL settings still work when storage is unavailable. */
    }
  }, [storageKey])
  const config: Config =
    readRatingsConfig(host.params.get('ratings')) ??
    RatingsBrowseConfigSchema.parse({ settings })
  const report = reportSchema.catch('ranking').parse(host.params.get('report'))
  const axes = {
    x: host.params.get('ratingX') ?? undefined,
    y: host.params.get('ratingY') ?? undefined,
  }
  const [scoringOpen, setScoringOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const id = useId()
  const [selected, setSelected] = useState<{
    row: RatingsRankingRow
    identity: string
  } | null>(null)
  const close = useCallback(() => setSelected(null), [])
  const identity = JSON.stringify([
    config,
    Array.from(host.params).filter(([key]) =>
      libraryBrowseParams[collection].includes(key),
    ),
    report,
  ])
  const fields = useQuery({
    queryKey: [collection, 'fields'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/' + collection + '/fields',
        z.array(BrowseFieldSchema),
        { signal },
      ),
  })
  const sources = ratingSourcesForFields(
    library,
    fields.data ?? (library === 'film' ? filmBrowseFields : albumBrowseFields),
  )
  const client = useQueryClient()
  useQueriesFetching([collection, 'ratings-explorer', report])
  function change(patch: Partial<Config>) {
    const next = { ...config, ...patch }
    host.update((params) => params.set('ratings', JSON.stringify(next)))
    if (patch.settings) {
      setSettings(patch.settings)
      try {
        localStorage.setItem(storageKey, JSON.stringify(patch.settings))
      } catch {
        /* The URL retains the settings. */
      }
    }
  }
  function selectRange(dimension: string, selection?: RatingSelection) {
    host.update((params) =>
      setRatingRange(
        params,
        config,
        dimension,
        selection && {
          range: selection.range,
          label: selection.label + ' ' + selection.interval,
        },
      ),
    )
  }
  function sharedRequest(params: URLSearchParams): RatingsSourcesRequest {
    const browse = Object.fromEntries(
      Array.from(params).filter(
        ([key]) =>
          key !== 'ratings' && libraryBrowseParams[collection].includes(key),
      ),
    )
    return {
      ...RatingsSourcesRequestSchema.parse({ library }),
      browse,
      settings: config.settings,
      ranges: config.ranges,
      scoredOnly: false,
      adjustedSort:
        config.adjustedSort &&
        sources.some((source) => source.key === browse.sortBy),
    }
  }
  function changeReport(next: Report) {
    host.update((params) => params.set('report', next))
  }
  const derivedFields = ratingsBrowseFields(library)
  const ratingKeys = new Set(
    [...derivedFields, ...sources].map((field) => field.key),
  )
  const controls: RatingsBrowseControls = {
    report,
    config: JSON.stringify(config),
    queryConfig: (sortBy) =>
      ratingsRequestConfig(
        config,
        sources.some((source) => source.key === sortBy),
      ),
    fields: derivedFields,
    defaultColumns: [
      'title',
      'score',
      'spread',
      'counted',
      ...rankingSourceColumns(sources, library).map((s) => s.key),
      library === 'film' ? 'director' : 'artist',
      'releaseDate',
      'genre',
    ],
    reportState(params) {
      const request = sharedRequest(params)
      const key =
        report === 'sources'
          ? ratingSourcesKey(request)
          : ratingChartsKey(
              report === 'agreement' ? 'agreement' : 'compare',
              request,
              axes,
            )
      const state = client.getQueryState<{
        total: number
        libraryTotal: number
      }>(key)
      return {
        isFetching: !state || state.fetchStatus === 'fetching',
        isError: state?.status === 'error',
        total: state?.data?.total,
        count:
          state?.data &&
          formatCount(state.data.total) +
            ' of ' +
            formatCount(state.data.libraryTotal),
      }
    },
    renderCell: (column, row) =>
      ratingKeys.has(column) ? (
        <RatingCell
          column={column}
          row={row}
          library={library}
          sources={sources}
          sourceCount={sources.length}
          display={config.adjustedSort ? 'adjusted' : 'native'}
          onOpen={() => setSelected({ row, identity })}
        />
      ) : undefined,
    toolbar: (params, counts) => (
      <div className="ratings-controls">
        <ResultSegmented
          label="Ratings view"
          className="ratings-views"
          wrap
          options={views}
          value={report}
          onChange={changeReport}
        />
        <Select
          className="ratings-views-select"
          aria-label="Ratings view"
          value={report}
          onChange={(event) => {
            const next = reportSchema.safeParse(event.target.value)
            if (next.success) changeReport(next.data)
          }}
        >
          {views.map((view) => (
            <option key={view.value} value={view.value}>
              {view.label}
            </option>
          ))}
        </Select>
        <details
          className="browse-popover"
          open={optionsOpen}
          onToggle={(event) => setOptionsOpen(event.currentTarget.open)}
        >
          <summary
            className="ds-btn ratings-options-button"
            aria-label="Scoring and display"
            title="Scoring and display"
            aria-haspopup="dialog"
            aria-controls={optionsOpen ? id + '-options' : undefined}
          >
            <SlidersHorizontal className="ds-i" data-size="sm" aria-hidden />
            <span>Options</span>
          </summary>
          <div
            id={id + '-options'}
            className="browse-form ds-pop browse-popover-panel"
            role="dialog"
            aria-label="Scoring and display"
          >
            {report === 'ranking' && (
              <>
                <Segmented
                  label="Rating columns show"
                  wrap
                  options={[
                    { value: 'native', label: 'Source values' },
                    { value: 'adjusted', label: 'Adjusted 0–100' },
                  ]}
                  value={config.adjustedSort ? 'adjusted' : 'native'}
                  onChange={(value) =>
                    change({ adjustedSort: value === 'adjusted' })
                  }
                />
                <label className="ds-checkrow">
                  <input
                    type="checkbox"
                    className="ds-check"
                    checked={config.scoredOnly}
                    onChange={(e) => change({ scoredOnly: e.target.checked })}
                  />
                  Hide{' '}
                  {counts?.unscored === undefined
                    ? ''
                    : formatCount(counts.unscored) + ' '}
                  without a score
                </label>
                <RatingKey />
              </>
            )}
            <ResultButton
              control="scoring"
              track={false}
              aria-haspopup="dialog"
              aria-controls={scoringOpen ? id : undefined}
              aria-expanded={scoringOpen}
              onClick={() => {
                setOptionsOpen(false)
                setScoringOpen(true)
              }}
            >
              <SlidersHorizontal className="ds-i" data-size="sm" aria-hidden />
              Scoring settings
            </ResultButton>
          </div>
        </details>
        {scoringOpen && (
          <ScoringDrawer
            id={id}
            request={sharedRequest(params)}
            sources={sources}
            onChange={(settings) => change({ settings })}
            onClose={() => setScoringOpen(false)}
          />
        )}
      </div>
    ),
    renderReports: (params, browseIdentity) => {
      const request = sharedRequest(params)
      if (report === 'sources')
        return <RatingsSources request={request} ready onSelect={selectRange} />
      if (report === 'ranking') return null
      return (
        <RatingsCharts
          browseIdentity={browseIdentity}
          view={report}
          request={request}
          ready
          axes={axes}
          onAxes={(next) =>
            host.update((params) => {
              params.set('ratingX', next.x)
              params.set('ratingY', next.y)
            })
          }
          onCompare={(next) =>
            host.update((params) => {
              params.set('ratingX', next.x)
              params.set('ratingY', next.y)
              params.set('report', 'compare')
            })
          }
          onRanking={(sort, direction) =>
            host.update((params) => {
              params.set('sortBy', sort)
              params.set('direction', direction)
              params.set('report', 'ranking')
            })
          }
        />
      )
    },
  }
  return (
    <>
      <RatingsMediaBrowser library={library} ratings={controls} />
      {selected?.identity === identity && (
        <RatingsCalculation
          row={selected.row}
          settings={config.settings}
          library={library}
          sources={sources}
          onClose={close}
        />
      )}
    </>
  )
}
