'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BrowseField } from '@repo/schemas/browse'
import { CardGrid } from '@repo/ui/components/ds/card'
import { List, ListHead, RowValue } from '@repo/ui/components/ds/list-row'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import {
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
  TableScroll,
  columnWidth,
} from '@repo/ui/components/ui/table'
import { formatCount, formatPartialDate } from '@repo/ui/lib/format'
import { useBrowseViewport } from '@/hooks/useBrowseViewport'
import { useColumnWidths } from '@/hooks/useColumnWidths'
import { useNestedGridDensity } from '@/hooks/useGridDensity'
import { useEvidenceTableRows } from '@/hooks/useVirtualTable'
import {
  columnOrderParam,
  hasCustomColumnOrder,
  orderColumns,
} from '@/utils/browse-items'
import { fitDetailList } from '@/utils/detail-list-space'
import { embeddedScrollClass } from '@/utils/embedded-browse'
import { mediaGridGeometry, type BrowseView } from '@/utils/media-grid'
import { BrowseItemsHead, ColumnChoices } from './browse-items'
import { GridSizePicker } from './browse-filter-panel'
import BrowseToolbar, { BrowseColumnsSection } from './browse-toolbar'
import { DetailListFrame } from './detail-list-frame'
import { MediaCard, MediaListRow, MediaTableTitle } from './media-browse-views'
import { useNestedMediaView } from './nested-media-view'
import { SecondaryTableSearch, useStoredKeys } from './secondary-table'

/** One album a Similar source suggests, as the Albums Browse views show it. */
export type SimilarAlbumEntry = {
  key: string
  /** The album's detail, in or outside the library. */
  id?: string
  title: string
  artworkUrl: string | null
  artists: readonly string[]
  releaseDate: string | null | undefined
  /** Where the suggestion is: in the library, on Spotify, … */
  status: string
  /** The status with its evidence, where it has some. */
  statusNode?: ReactNode
  /** The album's genres as pills with `+N`, or null without any. */
  tags: (max: number) => ReactNode
  /** Lists source: how many lists the album shares with this one. */
  sharedLists?: number
  /** Lists source: the shared lists pill, which opens their evidence. */
  shared?: ReactNode
  /** The play group: Play, Add to queue and More, or More alone. */
  play: (place: 'row' | 'tile', whyInMenu?: boolean) => ReactNode
}

type SortKey =
  | 'similarity'
  | 'title'
  | 'artist'
  | 'releaseDate'
  | 'status'
  | 'sharedLists'
type Column = BrowseField & { key: string }

const field = (
  key: string,
  label: string,
  type: BrowseField['type'] = 'text',
): Column => ({ key, label, type, filterable: false })

const albumFields = [
  field('title', 'Title'),
  field('artist', 'Artist'),
  field('releaseDate', 'Release date', 'date'),
  field('status', 'Library'),
]
const genreField = field('genre', 'Genres')
const sharedListsField = field('sharedLists', 'Shared lists', 'number')

/** Albums Browse widths: title 280, names 180, pills 220, values 110. */
function albumColumnWidth(column: Column) {
  if (column.key === 'title') return 280
  if (column.key === 'genre') return 220
  if (column.key === 'artist') return 180
  if (column.key === 'status' || column.key === 'sharedLists') return 130
  return 110
}

const sortOptions: readonly { key: SortKey; label: string }[] = [
  { key: 'similarity', label: 'Similarity' },
  { key: 'title', label: 'Title' },
  { key: 'artist', label: 'Artist' },
  { key: 'releaseDate', label: 'Release date' },
  { key: 'status', label: 'Library' },
]
const sharedListsSort: { key: SortKey; label: string } = {
  key: 'sharedLists',
  label: 'Shared lists',
}

function compareText(a: string, b: string) {
  return a.localeCompare(b, undefined, { sensitivity: 'base' })
}

function year(entry: SimilarAlbumEntry) {
  return entry.releaseDate?.slice(0, 4)
}

/** Where each source keeps its table's column choice and order. */
export function similarAlbumColumnKeys(
  storage: 'similar-album' | 'similar-album-lists',
) {
  return { columns: `${storage}:columns`, order: `${storage}:column-order` }
}

/**
 * A Similar list of albums: the Albums Browse toolbar, grid, list and table
 * over the bounded set a source returned (SIMILAR-03). Search, sort, view,
 * grid size and columns work on that set.
 */
export function SimilarAlbumBrowser({
  storage,
  label,
  entries,
  count,
  end,
  defaultView = 'grid',
}: {
  /** Each source remembers its own column choice, order and widths. */
  storage: 'similar-album' | 'similar-album-lists'
  label: string
  entries: readonly SimilarAlbumEntry[]
  count: (visible: number) => ReactNode
  end: ReactNode
  /** The view until one is chosen: Grid, as in Albums Browse. */
  defaultView?: BrowseView
}) {
  const [view, changeView] = useNestedMediaView('similar-album', defaultView)
  const [density, changeDensity] = useNestedGridDensity('album')
  const [q, setQ] = useState('')
  const [sortBy, setSortBy] = useState<SortKey>('similarity')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  const lists = entries.some((entry) => entry.sharedLists !== undefined)
  const fields = useMemo(
    () => [...albumFields, lists ? sharedListsField : genreField],
    [lists],
  )
  const options = lists ? [...sortOptions, sharedListsSort] : sortOptions
  const saved = similarAlbumColumnKeys(storage)
  const { keys: columnKeys, save: setColumnKeys } = useStoredKeys(saved.columns)
  const { keys: order, save: setOrder } = useStoredKeys(saved.order)
  const orderedFields = orderColumns(fields, order, 'title')
  const shownKeys = columnKeys ?? fields.map((column) => column.key)
  const rows = useEvidenceTableRows(lists && shownKeys.includes('sharedLists'))
  const columns = orderedFields.filter((column) =>
    shownKeys.includes(column.key),
  )
  const widths = useColumnWidths<Column>(storage, albumColumnWidth)
  const { scroller, viewport } = useBrowseViewport()
  const frame = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The frame holds the list as in the other lists inside a detail.
    const list = frame.current ?? scroller.current
    if (list) return fitDetailList(list)
  }, [scroller])
  const compactCards = density === 'compact'
  const grid = mediaGridGeometry({
    width: viewport.width,
    mediaType: 'album',
    density,
    tagsBelowArtwork: !compactCards,
  })
  const mobile = viewport.width <= 700

  const shown = useMemo(() => {
    const text = q.trim().toLocaleLowerCase()
    const matching = text
      ? entries.filter((entry) =>
          [entry.title, ...entry.artists].some((value) =>
            value.toLocaleLowerCase().includes(text),
          ),
        )
      : [...entries]
    const ranked = new Map(entries.map((entry, index) => [entry.key, index]))
    const value = (entry: SimilarAlbumEntry) => {
      switch (sortBy) {
        case 'title':
          return entry.title
        case 'artist':
          return entry.artists.join(', ')
        case 'releaseDate':
          return entry.releaseDate ?? null
        case 'status':
          return entry.status
        case 'sharedLists':
          return entry.sharedLists ?? null
        default:
          return ranked.get(entry.key) ?? 0
      }
    }
    return matching.sort((a, b) => {
      const left = value(a)
      const right = value(b)
      // Missing values sort last in either direction.
      if (left === null || left === '') return right === null ? 0 : 1
      if (right === null || right === '') return -1
      const result =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : compareText(String(left), String(right))
      return (
        (direction === 'asc' ? result : -result) ||
        (ranked.get(a.key) ?? 0) - (ranked.get(b.key) ?? 0)
      )
    })
  }, [entries, q, sortBy, direction])

  function sort(key: string) {
    const next = options.find((option) => option.key === key)?.key
    if (!next) return
    if (next === sortBy) setDirection(direction === 'asc' ? 'desc' : 'asc')
    else {
      setSortBy(next)
      setDirection(next === 'sharedLists' ? 'desc' : 'asc')
    }
  }

  function status(entry: SimilarAlbumEntry) {
    return entry.statusNode ?? entry.status
  }

  function value(entry: SimilarAlbumEntry, column: Column) {
    switch (column.key) {
      case 'title':
        return (
          <MediaTableTitle
            item={{ kind: 'album', ...entry }}
            play={entry.play('row', !shownKeys.includes('sharedLists'))}
          />
        )
      case 'artist':
        return entry.artists.length ? (
          <span className="ds-truncate">{entry.artists.join(', ')}</span>
        ) : (
          <EmptyValue />
        )
      case 'releaseDate':
        return entry.releaseDate ? (
          formatPartialDate(entry.releaseDate)
        ) : (
          <EmptyValue />
        )
      case 'status':
        return status(entry)
      case 'genre':
        return entry.tags(2) ?? <EmptyValue />
      case 'sharedLists':
        return entry.shared ?? <EmptyValue />
    }
  }

  const tableWidths = columns.map((column) =>
    columnWidth(widths.widthFor(column)),
  )

  return (
    <section aria-label={label}>
      <BrowseToolbar
        compact
        search={
          <SecondaryTableSearch
            label={`Search ${label.toLocaleLowerCase()}`}
            placeholder="Search"
            value={q}
            onChange={setQ}
          />
        }
        sort={{
          key: sortBy,
          direction,
          options,
          onChange: sort,
          onDirectionChange: setDirection,
        }}
        view={view}
        onViewChange={changeView}
        countAction={
          view === 'grid' && (
            <GridSizePicker value={density} onChange={changeDensity} />
          )
        }
        filters={
          view === 'table' && (
            <BrowseColumnsSection>
              <ColumnChoices
                fields={orderedFields}
                selected={shownKeys}
                required="title"
                onChange={setColumnKeys}
                onOrderChange={(keys) =>
                  setOrder(
                    columnOrderParam(keys, fields) === null ? null : keys,
                  )
                }
                onResetOrder={
                  hasCustomColumnOrder(orderedFields, fields, 'title')
                    ? () => setOrder(null)
                    : undefined
                }
              />
            </BrowseColumnsSection>
          )
        }
        count={count(shown.length)}
        end={end}
      />
      <DetailListFrame framed frame={frame}>
        <TableScroll
          className={`browse-scroll bi-scroll ${embeddedScrollClass}`}
          data-view={view}
          data-inspector-scroll=""
          ref={scroller}
          role="region"
          aria-label={`${label} ${view}`}
        >
          {view === 'grid' ? (
            <CardGrid
              data-density={density}
              style={{
                gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`,
                gridAutoRows: grid.cardHeight,
              }}
            >
              {shown.map((entry, index) => (
                <MediaCard
                  key={entry.key}
                  index={index}
                  item={{ kind: 'album', ...entry }}
                  play={entry.play('tile', compactCards)}
                  by={entry.artists.join(', ') || <EmptyValue />}
                  meta={
                    <>
                      <span>{year(entry) ?? <EmptyValue />}</span>
                      {!compactCards && (
                        <span className="ds-truncate">
                          {sortBy === 'sharedLists' &&
                          entry.sharedLists !== undefined
                            ? `${formatCount(entry.sharedLists)} lists`
                            : status(entry)}
                        </span>
                      )}
                    </>
                  }
                  tags={
                    compactCards ? undefined : (entry.shared ?? entry.tags(2))
                  }
                />
              ))}
            </CardGrid>
          ) : view === 'list' ? (
            <List compact={mobile}>
              {!mobile && (
                <ListHead
                  title="Album"
                  tags={lists ? 'Shared lists' : 'Genres'}
                  meta={<RowValue kind="date">Release date</RowValue>}
                />
              )}
              {shown.map((entry, index) => (
                <MediaListRow
                  key={entry.key}
                  index={index}
                  item={{ kind: 'album', ...entry }}
                  play={entry.play('row', mobile)}
                  by={
                    <>
                      {[entry.artists.join(', '), year(entry)]
                        .filter(Boolean)
                        .join(' · ')}
                      {' · '}
                      {status(entry)}
                    </>
                  }
                  tags={entry.shared ?? entry.tags(3)}
                  meta={
                    <RowValue kind="date">
                      {formatPartialDate(entry.releaseDate)}
                    </RowValue>
                  }
                />
              ))}
            </List>
          ) : (
            <table
              className="ds-table"
              data-touch={rows.dataTouch}
              data-layout="fixed"
              aria-label={label}
              style={{ width: `calc(${tableWidths.join(' + ')})` }}
            >
              <colgroup>
                {columns.map((column, index) => (
                  <col key={column.key} style={{ width: tableWidths[index] }} />
                ))}
              </colgroup>
              <TableHeader>
                <TableRow>
                  {columns.map((column) => (
                    <BrowseItemsHead
                      key={column.key}
                      field={column}
                      identity={column.key === 'title'}
                      sortable={column.key !== 'genre'}
                      sortBy={sortBy}
                      direction={direction}
                      onSort={sort}
                      resizer={widths.resizer(column)}
                    />
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((entry, index) => (
                  <TableRow key={entry.key} data-item-index={index}>
                    {columns.map((column) => (
                      <TableCell
                        key={column.key}
                        align={column.type === 'number' ? 'end' : undefined}
                        sticky={column.key === 'title' ? 0 : undefined}
                        stickyEdge={column.key === 'title'}
                      >
                        {value(entry, column)}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </table>
          )}
        </TableScroll>
      </DetailListFrame>
    </section>
  )
}
