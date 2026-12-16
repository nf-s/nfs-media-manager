'use client'

import { useTableBrowseSelection } from '@/hooks/useTableBrowseSelection'
import {
  BrowseSelectAllMatching,
  BrowseSelectRow,
  BrowseSelectVisible,
  BrowseSelectionFooter,
  browseSelectableRow,
} from '@/components/browse-selection'
import { BrowseTagActions } from '@/components/browse-tag-actions'

import { ReadButton } from '@/components/read-button'
import { Fragment, useDeferredValue, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { ListFilter } from 'lucide-react'
import { useEvidenceTableRows, useVirtualTable } from '@/hooks/useVirtualTable'
import { useTagDetailParam } from '@/hooks/useTagDetailParam'
import {
  formatTagName,
  TagPageSchema,
  type TagSortKey,
} from '@repo/schemas/tags'
import {
  TableCell,
  TableHead,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import {
  PageHead,
  Select,
  Toolbar,
  ToolbarCount,
  ToolbarEnd,
  ToolbarToggle,
} from '@repo/ui/components/ds/toolbar'
import { EMPTY_VALUE, formatCount, formatItemCount } from '@repo/ui/lib/format'
import { useConfig } from '@/components/providers'
import { fetchApiData } from '@/utils/api'
import MetadataSourceControl from '@/components/metadata-source-control'
import { DetailLink } from '@/components/detail-link'
import {
  replaceWorkspaceUrl,
  useDetailInspector,
} from '@/components/detail-inspector-context'
import { detailPageHref, tagDetailId } from '@/utils/detail-inspector'
import { browseFilterHref } from '@/utils/browse-items'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { useMediaScope } from '@/components/media-scope'
import { SystemLibrarySelect } from '@/components/system-workspace'
import {
  SecondaryCell,
  SecondaryVirtualRows,
  SecondaryTableFrame,
  SecondaryTableScroll,
  SecondaryTableHead,
  SecondaryTableSearch,
  useTableColumns,
} from '@/components/secondary-table'

const TAGS = { one: 'tag', other: 'tags' }
/** Width of the selection column; the tag name is pinned after it. */
const CHECK_WIDTH = 36

const filmTagColumns = [
  { key: 'name', label: 'Tag', width: 280 },
  { key: 'mediaCount', label: 'Items', width: 90 },
  { key: 'sourceCount', label: 'Sources', width: 110 },
  { key: 'parents', label: 'Parents', width: 240 },
  { key: 'childCount', label: 'Subtags', width: 90, defaultVisible: false },
  {
    key: 'mergedNames',
    label: 'Merged names',
    width: 240,
    defaultVisible: false,
  },
]
/** Album tags also count the tracks that carry them themselves (TTAG-15). */
const albumTagColumns = filmTagColumns.flatMap((column) =>
  column.key === 'mediaCount'
    ? [
        { ...column, label: 'Albums' },
        { key: 'trackCount', label: 'Tracks', width: 90 },
      ]
    : [column],
)

export default function TagsPageClient({
  hidden = false,
}: {
  hidden?: boolean
}) {
  const mediaType = useMediaScope()
  const tagColumns = mediaType === 'film' ? filmTagColumns : albumTagColumns
  const columns = useTableColumns('tags', tagColumns)
  const layout = columns.layout([
    CHECK_WIDTH,
    ...tagColumns
      .filter((column) => columns.visible(column.key))
      .map((column) => column.key),
  ])
  const [sortBy, setSortBy] = useState<TagSortKey>('name')
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc')
  function sort(key: TagSortKey) {
    setSortBy(key)
    setDirection(sortBy === key && direction === 'asc' ? 'desc' : 'asc')
  }
  const { apiBaseUrl } = useConfig()
  const params = useSearchParams()
  const inspector = useDetailInspector()
  const search = params.get('q') ?? ''
  const query = useDeferredValue(search.trim())
  const placement =
    !hidden && params.get('placement') === 'unplaced' ? 'unplaced' : 'any'
  const withItems = params.get('withItems') === 'true'
  const browseParams = new URLSearchParams({
    mediaType,
    q: query,
    sortBy,
    direction,
    visibility: hidden ? 'hidden' : 'visible',
    placement,
    ...(withItems ? { withItems: 'true' } : {}),
  })
  const rows = useEvidenceTableRows(columns.visible('sourceCount'))
  const tags = useVirtualTable({
    rowHeight: rows.rowHeight,
    queryKey: [
      'tags',
      'virtual',
      mediaType,
      hidden,
      placement,
      withItems,
      query,
      sortBy,
      direction,
    ],
    loadPage: (page, size, signal) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/tags?${new URLSearchParams({ ...Object.fromEntries(browseParams), page: String(page), size: String(size) })}`,
        TagPageSchema,
        { signal },
      ),
  })
  const selection = useTableBrowseSelection(
    mediaType === 'album' ? 'albums/tags' : 'films/tags',
    browseParams,
    tags,
  )
  function updateParams(key: string, value: string) {
    const next = new URLSearchParams(window.location.search)
    next.set('mediaType', mediaType)
    if (value) next.set(key, value)
    else next.delete(key)
    replaceWorkspaceUrl(
      `${window.location.pathname}${next.size ? `?${next}` : ''}${window.location.hash}`,
      true,
    )
  }
  const tagScope = mediaType === 'film' ? 'film' : 'album'
  function openTag(id: string) {
    inspector?.open({ kind: 'tag', id: tagDetailId(tagScope, id) })
  }
  useTagDetailParam(tagScope)
  return (
    <section className="sec-page">
      <PageHead
        title={hidden ? 'Hidden tags' : 'Tags'}
        actions={<SystemLibrarySelect tab="tags" />}
      />
      <Toolbar>
        <ToolbarToggle
          pressed={withItems}
          onPressedChange={(pressed) => {
            updateParams('withItems', pressed ? 'true' : '')
          }}
          icon={<ListFilter className="ds-i" data-size="sm" aria-hidden />}
          title={
            tagScope === 'album'
              ? 'Leave out tags that no album or track carries'
              : 'Leave out tags that no film carries'
          }
        >
          Hide empty tags
        </ToolbarToggle>
        <SecondaryTableSearch
          label="Search tags"
          placeholder="Search tags or original names..."
          maxLength={200}
          value={search}
          onChange={(value) => {
            updateParams('q', value)
          }}
        />
        {!hidden && (
          <Select
            aria-label="Hierarchy placement"
            value={placement}
            onChange={(event) => {
              updateParams(
                'placement',
                event.target.value === 'unplaced' ? 'unplaced' : '',
              )
            }}
          >
            <option value="any">All tags</option>
            <option value="unplaced">Outside the hierarchy</option>
          </Select>
        )}
        <ToolbarCount>
          {tags.hasTotal ? (
            formatItemCount(tags.total, TAGS)
          ) : (
            <Skeleton width={56} height={12} />
          )}
        </ToolbarCount>
        <BrowseSelectAllMatching selection={selection} noun={TAGS} />
        {columns.controls && <ToolbarEnd>{columns.controls}</ToolbarEnd>}
      </Toolbar>
      <SecondaryTableFrame>
        <SecondaryTableScroll
          ref={tags.scroller}
          onScroll={tags.onScroll}
          aria-busy={tags.isFetching}
          role="region"
          aria-label="Tags table"
        >
          <table
            className="ds-table"
            data-touch={rows.dataTouch}
            aria-label="Tags"
            {...layout.table}
          >
            {layout.colgroup}
            <thead>
              <tr>
                <TableHead sticky={0}>
                  <BrowseSelectVisible selection={selection} />
                </TableHead>
                {columns.visible('name') && (
                  <SecondaryTableHead
                    sortKey="name"
                    label="Tag"
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    sticky={CHECK_WIDTH}
                    stickyEdge
                    resizer={columns.resizer('name')}
                  />
                )}
                {columns.visible('mediaCount') && (
                  <SecondaryTableHead
                    sortKey="mediaCount"
                    label={tagScope === 'album' ? 'Albums' : 'Items'}
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    align="end"
                    resizer={columns.resizer('mediaCount')}
                  />
                )}
                {columns.visible('trackCount') && (
                  <SecondaryTableHead
                    sortKey="trackCount"
                    label="Tracks"
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    align="end"
                    resizer={columns.resizer('trackCount')}
                  />
                )}
                {columns.visible('sourceCount') && (
                  <SecondaryTableHead
                    sortKey="sourceCount"
                    label="Sources"
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    align="end"
                    resizer={columns.resizer('sourceCount')}
                  />
                )}
                {columns.visible('parents') && (
                  <TableHead resizer={columns.resizer('parents')}>
                    Parents
                  </TableHead>
                )}
                {columns.visible('childCount') && (
                  <TableHead
                    align="end"
                    resizer={columns.resizer('childCount')}
                  >
                    Subtags
                  </TableHead>
                )}
                {columns.visible('mergedNames') && (
                  <SecondaryTableHead
                    sortKey="mergedNames"
                    label="Merged names"
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    resizer={columns.resizer('mergedNames')}
                  />
                )}
              </tr>
            </thead>
            <tbody>
              {tags.isError && (
                <TableState colSpan={1 + columns.count} error>
                  Could not load tags.{' '}
                  <ReadButton size="xs" read={tags.retry}>
                    Retry
                  </ReadButton>
                </TableState>
              )}
              {tags.hasTotal && tags.total === 0 && (
                <TableState colSpan={1 + columns.count}>
                  {query || placement === 'unplaced' || withItems
                    ? hidden
                      ? 'No hidden tags match this search.'
                      : 'No tags match.'
                    : hidden
                      ? 'No hidden tags.'
                      : 'No tags yet.'}
                </TableState>
              )}
              <SecondaryVirtualRows
                window={tags}
                colSpan={1 + columns.count}
                renderRow={(tag, index) => (
                  <TableRow
                    key={tag.id}
                    aria-rowindex={index + 2}
                    {...browseSelectableRow(selection, index, tag.id)}
                    selected={selection.has(index, tag.id)}
                  >
                    <TableCell sticky={0}>
                      <BrowseSelectRow
                        selection={selection}
                        index={index}
                        id={tag.id}
                        title={formatTagName(tag.name)}
                      />
                    </TableCell>
                    {columns.visible('name') && (
                      <TableCell sticky={CHECK_WIDTH} stickyEdge>
                        <SecondaryCell text={formatTagName(tag.name)}>
                          <DetailLink
                            className="ds-cell-title"
                            kind="tag"
                            id={tagDetailId(tagScope, tag.id)}
                          >
                            {formatTagName(tag.name)}
                          </DetailLink>
                        </SecondaryCell>
                      </TableCell>
                    )}
                    {columns.visible('mediaCount') && (
                      <TableCell align="end">
                        <span
                          {...workspaceTabLinkProps(
                            browseFilterHref(
                              tagScope === 'album' ? '/albums' : '/films',
                              [{ field: 'genre', value: tag.name }],
                            ),
                            formatTagName(tag.name),
                          )}
                          tabIndex={0}
                        >
                          {formatCount(tag.mediaCount)}
                        </span>
                      </TableCell>
                    )}
                    {columns.visible('trackCount') && (
                      <TableCell align="end">
                        <span
                          {...workspaceTabLinkProps(
                            browseFilterHref('/tracks', [
                              { field: 'trackTag', value: tag.name },
                            ]),
                            formatTagName(tag.name),
                          )}
                          tabIndex={0}
                        >
                          {formatCount(tag.trackCount)}
                        </span>
                      </TableCell>
                    )}
                    {columns.visible('sourceCount') && (
                      <TableCell align="end">
                        <span className="ds-actions">
                          <span
                            {...workspaceTabLinkProps(
                              detailPageHref(
                                {
                                  kind: 'tag',
                                  id: tagDetailId(tagScope, tag.id),
                                },
                                new URLSearchParams({ tab: 'sources' }),
                              ),
                              `Sources for ${formatTagName(tag.name)}`,
                            )}
                            tabIndex={0}
                          >
                            {formatCount(tag.sourceCount)}
                          </span>
                          <MetadataSourceControl
                            field="genre"
                            name={tag.name}
                            tagId={tag.id}
                            mediaType={mediaType}
                            onManage={() => openTag(tag.id)}
                          />
                        </span>
                      </TableCell>
                    )}
                    {columns.visible('parents') && (
                      <TableCell>
                        <SecondaryCell
                          text={
                            tag.parents.length
                              ? tag.parents
                                  .map((parent) => formatTagName(parent.name))
                                  .join(', ')
                              : undefined
                          }
                        >
                          {tag.parents.length
                            ? tag.parents.map((parent, index) => (
                                <Fragment key={parent.id}>
                                  {index > 0 && ', '}
                                  <DetailLink
                                    kind="tag"
                                    id={tagDetailId(tagScope, parent.id)}
                                  >
                                    {formatTagName(parent.name)}
                                  </DetailLink>
                                </Fragment>
                              ))
                            : EMPTY_VALUE}
                        </SecondaryCell>
                      </TableCell>
                    )}
                    {columns.visible('childCount') && (
                      <TableCell align="end">
                        {tag.childCount > 0 ? (
                          <span
                            {...workspaceTabLinkProps(
                              detailPageHref({
                                kind: 'tag',
                                id: tagDetailId(tagScope, tag.id),
                              }),
                              formatTagName(tag.name),
                            )}
                            tabIndex={0}
                          >
                            {formatCount(tag.childCount)}
                          </span>
                        ) : (
                          formatCount(tag.childCount)
                        )}
                      </TableCell>
                    )}
                    {columns.visible('mergedNames') && (
                      <TableCell>
                        <SecondaryCell
                          text={tag.mergedNames.join(', ')}
                          details={
                            tag.mergedNames.length
                              ? tag.mergedNames.join(', ')
                              : undefined
                          }
                          label={`Merged names for ${formatTagName(tag.name)}`}
                        >
                          {tag.mergedNames.join(', ') || EMPTY_VALUE}
                        </SecondaryCell>
                      </TableCell>
                    )}
                  </TableRow>
                )}
              />
            </tbody>
          </table>
        </SecondaryTableScroll>
        <BrowseSelectionFooter
          selection={selection}
          identityLabel="Tag"
          actions={
            <BrowseTagActions
              selection={selection}
              mediaType={mediaType}
              hidden={hidden}
            />
          }
        />
      </SecondaryTableFrame>
    </section>
  )
}
