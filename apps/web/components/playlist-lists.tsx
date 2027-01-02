'use client'

import { useDeferredValue, useState } from 'react'
import type { PlaylistExploreParams } from '@repo/schemas/playlist-explore'
import {
  PlaylistListsPageSchema,
  type PlaylistList,
  type PlaylistListsQuery,
} from '@repo/schemas/playlist-lists'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableHeader,
  TableRow,
  TableBody,
  TableCell,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { DetailLink } from './detail-link'
import { PlaylistNameCell } from './playlist-table-cells'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  fixedTableLayout,
  SecondaryCell,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableWidths,
  type TableColumn,
} from './secondary-table'

const columns: TableColumn[] = [
  { key: 'name', label: 'List', width: 120, fill: true },
  { key: 'shared', label: 'Shared albums', width: 150 },
]
const albumLayout = fixedTableLayout(['album'], () => 260)

function SharedAlbums({
  path,
  queryKey,
  list,
  onClose,
}: {
  path: string
  queryKey: readonly string[]
  list: PlaylistList
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const query = useVirtualTable({
    queryKey: [...queryKey, 'albums', list.id],
    pageSize: 20,
    headerHeight: 0,
    loadPage: async (page, size, signal) => {
      const params = new URLSearchParams({
        listId: list.id,
        page: String(page),
        size: String(size),
      })
      const result = await fetchApiData(
        apiBaseUrl,
        `${path}/lists?${params}`,
        PlaylistListsPageSchema,
        { signal },
      )
      if (result.kind !== 'albums') throw new Error('Expected shared albums.')
      return result
    },
  })
  return (
    <BrowseSelectionDialog title={list.name} onClose={onClose}>
      <Section
        title="Shared albums"
        note={formatCount(query.hasTotal ? query.total : list.shared)}
      >
        {query.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={query.retry}>
                Retry
              </ReadButton>
            }
          >
            Could not load shared albums.
          </Notice>
        )}
        <SecondaryTableScroll
          ref={query.scroller}
          onScroll={query.onScroll}
          className="ds-selection-evidence-table"
          role="region"
          aria-label="Shared albums"
          aria-busy={query.isFetching}
        >
          <table
            className="ds-table"
            aria-label="Shared albums"
            aria-rowcount={query.hasTotal ? query.total : undefined}
            {...albumLayout.table}
          >
            {albumLayout.colgroup}
            <TableBody>
              {query.hasTotal && !query.total && (
                <TableState colSpan={1}>No shared albums found.</TableState>
              )}
              <SecondaryVirtualRows
                window={query}
                colSpan={1}
                renderRow={(album, index) => {
                  const label = [album.artists.join(', '), album.title]
                    .filter(Boolean)
                    .join(' – ')
                  return (
                    <TableRow key={album.id} aria-rowindex={index + 1}>
                      <TableCell>
                        <SecondaryCell text={label}>
                          <DetailLink
                            kind="album"
                            id={album.id}
                            className="ds-cell-title"
                            onClick={onClose}
                          >
                            {label}
                          </DetailLink>
                        </SecondaryCell>
                      </TableCell>
                    </TableRow>
                  )
                }}
              />
            </TableBody>
          </table>
        </SecondaryTableScroll>
      </Section>
    </BrowseSelectionDialog>
  )
}

export function PlaylistLists({
  path,
  id,
  kind,
}: PlaylistExploreParams & { path: string }) {
  const { apiBaseUrl } = useConfig()
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [sort, setSort] = useState<
    Pick<PlaylistListsQuery, 'sortBy' | 'direction'>
  >({ sortBy: 'shared', direction: 'desc' })
  const [evidence, setEvidence] = useState<PlaylistList | null>(null)
  const filters = { q, ...sort }
  const key = ['playlist', id, 'explore', kind, 'lists']
  const table = useTableWidths('playlist-lists', columns)
  const layout = table.layout(columns.map((column) => column.key))
  const query = useVirtualTable({
    queryKey: [...key, filters],
    pageSize: 50,
    fitDetail: true,
    loadPage: async (page, size, signal) => {
      const params = new URLSearchParams({
        ...filters,
        page: String(page),
        size: String(size),
      })
      const result = await fetchApiData(
        apiBaseUrl,
        `${path}/lists?${params}`,
        PlaylistListsPageSchema,
        { signal },
      )
      if (result.kind !== 'lists') throw new Error('Expected lists.')
      return result
    },
  })
  const sortHeader = {
    ...sort,
    onSort: (sortBy: PlaylistListsQuery['sortBy']) =>
      setSort({
        sortBy,
        direction:
          sort.sortBy === sortBy
            ? sort.direction === 'asc'
              ? 'desc'
              : 'asc'
            : sortBy === 'name'
              ? 'asc'
              : 'desc',
      }),
  }
  return (
    <>
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search lists"
            value={search}
            maxLength={200}
            onChange={setSearch}
          />
        }
        count={
          query.hasTotal
            ? formatItemCount(query.total, { one: 'list', other: 'lists' })
            : undefined
        }
      />
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={query.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load lists.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        className="dtl-entries"
        role="region"
        aria-label="Album lists"
        data-inspector-scroll=""
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label="Album lists"
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              <SecondaryTableHead
                sortKey="name"
                label="List"
                resizer={table.resizer('name')}
                {...sortHeader}
              />
              <SecondaryTableHead
                sortKey="shared"
                label="Shared albums"
                align="end"
                resizer={table.resizer('shared')}
                {...sortHeader}
              />
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && !query.total && (
              <TableState colSpan={2}>
                {q ? 'No lists match.' : 'No lists contain these albums.'}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={2}
              renderRow={(row: PlaylistList, index) => (
                <TableRow
                  key={row.id}
                  aria-rowindex={index + 2}
                  style={{ height: query.rowHeight }}
                >
                  <TableCell>
                    <PlaylistNameCell
                      library="albums"
                      playlist={{ ...row, artworkUrl: null }}
                      opens={{
                        kind: 'collection',
                        mediaType: 'album',
                        id: row.id,
                      }}
                      notes={
                        row.provider && (
                          <span className="ds-cell-note">
                            {providerLabel(row.provider)}
                          </span>
                        )
                      }
                    />
                  </TableCell>
                  <TableCell align="end">
                    <Button
                      size="xs"
                      variant="link"
                      aria-label={
                        formatItemCount(row.shared, {
                          one: 'shared album',
                          other: 'shared albums',
                        }) +
                        ' with ' +
                        row.name
                      }
                      onClick={() => setEvidence(row)}
                    >
                      {formatCount(row.shared)}
                    </Button>
                  </TableCell>
                </TableRow>
              )}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      {evidence && (
        <SharedAlbums
          path={path}
          queryKey={key}
          list={evidence}
          onClose={() => setEvidence(null)}
        />
      )}
    </>
  )
}
