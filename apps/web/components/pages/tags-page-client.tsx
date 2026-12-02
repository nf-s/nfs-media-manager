'use client'

import { ReadButton } from '@/components/read-button'
import { Fragment, useDeferredValue, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { ListFilter } from 'lucide-react'
import { useVirtualTable } from '@/hooks/useVirtualTable'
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
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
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
import { updateJobSelection } from '@/utils/job-selection'
import MetadataSourceControl from '@/components/metadata-source-control'
import { DetailLink } from '@/components/detail-link'
import {
  replaceWorkspaceUrl,
  useDetailInspector,
} from '@/components/detail-inspector-context'
import { detailPageHref, tagDetailId } from '@/utils/detail-inspector'
import { browseFilterHref } from '@/utils/browse-items'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import TagActions from '@/components/tag-actions'
import TagParentActions from '@/components/tag-parent-actions'
import { useMediaScope } from '@/components/media-scope'
import {
  SecondaryCell,
  SecondaryVirtualRows,
  SecondaryTableFrame,
  SecondaryTableScroll,
  SecondaryTableHead,
  SecondaryTableSearch,
  SecondaryTableSelectionBar,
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
  const [selected, setSelected] = useState<string[]>([])
  const [anchor, setAnchor] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [parentsOpen, setParentsOpen] = useState(false)
  const [outcome, setOutcome] = useState<{
    message: string
    feedback: ButtonFeedback
  } | null>(null)
  const selectAll = useRef<HTMLInputElement>(null)
  const shift = useRef(false)
  const tags = useVirtualTable({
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
        `/api/v1/tags?${new URLSearchParams({ mediaType, q: query, sortBy, direction, visibility: hidden ? 'hidden' : 'visible', placement, ...(withItems ? { withItems: 'true' } : {}), page: String(page), size: String(size) })}`,
        TagPageSchema,
        { signal },
      ),
  })
  const items = tags.loadedSlots.map(({ item }) => item)
  const selectedTags = items.filter((tag) => selected.includes(tag.id))
  const orderedIds = items.map((tag) => tag.id)
  const allSelected =
    items.length > 0 && items.every((tag) => selected.includes(tag.id))
  useEffect(() => {
    setSelected([])
    setAnchor(null)
    setOutcome(null)
  }, [mediaType, hidden, placement, withItems, query, sortBy, direction])
  useEffect(() => {
    if (selectAll.current)
      selectAll.current.indeterminate = selectedTags.length > 0 && !allSelected
  }, [selectedTags.length, allSelected])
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
  function completeSelection(
    ids: string[],
    message: string,
    feedback: ButtonFeedback,
  ) {
    setSelected((current) => current.filter((id) => !ids.includes(id)))
    setOutcome({ message, feedback })
  }
  function openTag(id: string) {
    inspector?.open({ kind: 'tag', id: tagDetailId(tagScope, id) })
  }
  useTagDetailParam(tagScope)
  return (
    <section className="sec-page">
      <PageHead title={hidden ? 'Hidden tags' : 'Tags'} />
      <Toolbar>
        <ToolbarToggle
          pressed={withItems}
          disabled={pending}
          onPressedChange={(pressed) => {
            setSelected([])
            setAnchor(null)
            setOutcome(null)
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
          disabled={pending}
          onChange={(value) => {
            setSelected([])
            setAnchor(null)
            setOutcome(null)
            updateParams('q', value)
          }}
        />
        {!hidden && (
          <Select
            aria-label="Hierarchy placement"
            value={placement}
            disabled={pending}
            onChange={(event) => {
              setSelected([])
              setAnchor(null)
              setOutcome(null)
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
        {columns.controls && <ToolbarEnd>{columns.controls}</ToolbarEnd>}
      </Toolbar>
      {parentsOpen && selectedTags.length > 0 && (
        <div className="ds-panelpad sec-form">
          <TagParentActions
            key={selectedTags.map((tag) => tag.id).join(',')}
            tags={selectedTags}
            onPendingChange={setPending}
            onComplete={completeSelection}
          />
        </div>
      )}
      <SecondaryTableFrame>
        <SecondaryTableScroll
          ref={tags.scroller}
          onScroll={tags.onScroll}
          aria-busy={tags.isFetching}
          role="region"
          aria-label="Tags table"
        >
          <table className="ds-table" aria-label="Tags" {...layout.table}>
            {layout.colgroup}
            <thead>
              <tr>
                <TableHead sticky={0}>
                  <input
                    ref={selectAll}
                    type="checkbox"
                    className="ds-check"
                    aria-label={`Select all ${items.length} loaded tags`}
                    title="Select all loaded tags"
                    checked={allSelected}
                    disabled={pending || !items.length}
                    onChange={(event) => {
                      setSelected(event.target.checked ? orderedIds : [])
                      setAnchor(null)
                    }}
                  />
                </TableHead>
                {columns.visible('name') && (
                  <SecondaryTableHead
                    sortKey="name"
                    label="Tag"
                    sortBy={sortBy}
                    direction={direction}
                    onSort={sort}
                    disabled={pending}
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
                    disabled={pending}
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
                    disabled={pending}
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
                    disabled={pending}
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
                    disabled={pending}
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
                renderRow={(tag) => (
                  <TableRow key={tag.id} selected={selected.includes(tag.id)}>
                    <TableCell sticky={0}>
                      <input
                        type="checkbox"
                        className="ds-check"
                        aria-label={`Select ${formatTagName(tag.name)}`}
                        checked={selected.includes(tag.id)}
                        disabled={pending}
                        onClick={(event) => {
                          shift.current = event.shiftKey
                        }}
                        onKeyDown={(event) => {
                          shift.current = event.shiftKey
                        }}
                        onChange={(event) => {
                          setSelected(
                            updateJobSelection(
                              selected,
                              orderedIds,
                              tag.id,
                              anchor,
                              shift.current,
                              event.target.checked,
                            ),
                          )
                          setAnchor(tag.id)
                          shift.current = false
                        }}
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
        {(selectedTags.length > 0 || outcome) && (
          <SecondaryTableSelectionBar
            selectedCount={selectedTags.length}
            total={items.length}
          >
            {selectedTags.length > 0 && (
              <TagActions
                key={selectedTags.map((tag) => tag.id).join(',')}
                tags={selectedTags}
                parentsOpen={parentsOpen}
                onParentsToggle={() => setParentsOpen(!parentsOpen)}
                onPendingChange={setPending}
                onComplete={completeSelection}
              />
            )}
            {outcome && (
              <>
                <Button disabled feedback={outcome.feedback}>
                  {outcome.feedback.label}
                </Button>
                {outcome.message && (
                  <span
                    role={
                      outcome.feedback.phase === 'done' ? undefined : 'alert'
                    }
                  >
                    {outcome.message}
                  </span>
                )}
              </>
            )}
          </SecondaryTableSelectionBar>
        )}
      </SecondaryTableFrame>
    </section>
  )
}
