'use client'

import { useDeferredValue } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Library } from 'lucide-react'
import {
  SeriesDetailSchema,
  SeriesMemberListQuerySchema,
  SeriesMembersPageSchema,
  type SeriesDetail,
  type SeriesMember,
  type SeriesMemberEntityType,
  type SeriesMemberSort,
  seriesCollectionId,
} from '@repo/schemas/musicbrainz-series-directory'
import { Thumb } from '@repo/ui/components/ds/artwork'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { collectionPlaceholders } from '@/utils/detail-placeholders/collection'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { providerLabel } from '@/utils/field-provenance'
import {
  seriesAlbumMemberDestination,
  seriesEntityLabel,
  seriesHref,
  seriesMemberHref,
  seriesRosterPage,
} from '@/utils/musicbrainz-series'
import { clientQueryDefaults } from '@/utils/query-cache'
import { seriesMembersKey, UndoSeriesMatch } from './collection-series-match'
import { CreatorDetailState } from './creator-detail-state'
import { DetailArt, useDetailTab } from './detail-frame'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { ListeningTrend } from './listening-trend'
import { PlaylistDetailTabs } from './playlist-detail-tabs'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { DetailMore } from './detail-more'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SecondaryCell,
  SecondaryColumnFilter,
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableColumns,
} from './secondary-table'
import { ServiceAnchor } from './service-icon-links'

const albumEntityTypes: readonly string[] = ['release', 'release_group']

export function useSeries(seriesId: string) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: ['musicbrainz-series', seriesId],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/musicbrainz-core/series/${encodeURIComponent(seriesId)}`,
        SeriesDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...clientQueryDefaults,
    ...detailNetwork,
    retry: false,
  })
}

function SeriesFacts({ series }: { series: SeriesDetail }) {
  return (
    <Section title="Series">
      <KeyValues
        items={[
          { label: 'Type', value: series.type },
          {
            label: 'Entity type',
            value: seriesEntityLabel(series.entityType),
          },
          { label: 'Ordering', value: series.ordering },
          {
            label: 'Aliases',
            value: series.aliases.length ? (
              series.aliases.join(', ')
            ) : (
              <EmptyValue />
            ),
          },
          {
            label: 'Disambiguation',
            value: series.disambiguation || <EmptyValue />,
          },
          {
            label: 'Snapshot date',
            value: (
              <time dateTime={series.snapshotDate}>
                {formatDate(series.snapshotDate, 'UTC')}
              </time>
            ),
          },
          {
            label: 'Source',
            value: (
              <a
                href={seriesHref(series.id)}
                target="_blank"
                rel="noopener noreferrer"
              >
                {providerLabel('musicbrainz')}
              </a>
            ),
          },
        ]}
      />
    </Section>
  )
}

type Relationship = SeriesDetail['relationships'][number]

const roleOrder = { parent: 0, child: 1 }

function relationshipLine(relationship: Relationship) {
  const role =
    relationship.relativeRole === 'parent'
      ? 'Parent series'
      : relationship.relativeRole === 'child'
        ? 'Child series'
        : relationship.label.charAt(0).toUpperCase() +
          relationship.label.slice(1)
  return [
    role,
    relationship.relatedType,
    relationship.number && `No. ${relationship.number}`,
    relationship.ended && 'Ended',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Parent series first, then child series, then other related series. */
function RelatedSeries({ series }: { series: SeriesDetail }) {
  if (!series.relationships.length) return null
  const related = [...series.relationships].sort(
    (a, b) =>
      (a.relativeRole ? roleOrder[a.relativeRole] : 2) -
      (b.relativeRole ? roleOrder[b.relativeRole] : 2),
  )
  return (
    <Section
      title="Related series"
      note={formatCount(series.relationships.length)}
    >
      <List compact role="list" aria-label="Related series">
        {related.map((relationship) => (
          <ListRow
            key={relationship.id}
            role="listitem"
            thumb={
              <Thumb size={40}>
                <Library className="ds-i" aria-hidden="true" />
              </Thumb>
            }
            title={
              <RowTitle>
                <DetailLink
                  kind="collection"
                  mediaType="album"
                  id={seriesCollectionId({
                    id: relationship.relatedId,
                    collectionId: relationship.relatedCollectionId,
                  })}
                  workspaceLabel={relationship.relatedName}
                >
                  {relationship.relatedName}
                </DetailLink>
              </RowTitle>
            }
            by={relationshipLine(relationship)}
          />
        ))}
      </List>
    </Section>
  )
}

type MemberColumn = {
  key: SeriesMemberSort | 'number' | 'entityType' | 'library'
  label: string
  width: number
  align?: 'end'
  required?: boolean
  defaultVisible?: boolean
  fill?: boolean
}

/**
 * Inside the detail drawer the default columns stay within about 560px:
 * Number and Type are optional, through Columns. A hidden Type keeps its
 * filter.
 */
const memberColumns: readonly MemberColumn[] = [
  { key: 'position', label: 'Position', width: 56, align: 'end' },
  { key: 'number', label: 'Number', width: 64, defaultVisible: false },
  { key: 'title', label: 'Title', width: 180, required: true, fill: true },
  { key: 'artist', label: 'Artist', width: 120 },
  { key: 'entityType', label: 'Type', width: 130, defaultVisible: false },
  { key: 'library', label: 'Library', width: 90 },
]

const UNDO_WIDTH = 110

function sortKey(key: MemberColumn['key']): SeriesMemberSort | undefined {
  return key === 'position' || key === 'title' || key === 'artist'
    ? key
    : undefined
}

/** The member's library item, linking to its normal detail, with the link's evidence. */
function LibraryLink({ member }: { member: SeriesMember }) {
  const target:
    | { kind: 'album' | 'track' | 'artist'; id: string; label: string }
    | undefined = member.savedAlbumId
    ? { kind: 'album', id: member.savedAlbumId, label: 'Album' }
    : member.localTrackId
      ? { kind: 'track', id: member.localTrackId, label: 'Track' }
      : member.localArtistId
        ? { kind: 'artist', id: member.localArtistId, label: 'Artist' }
        : undefined
  if (!target) return <EmptyValue />
  return (
    <SecondaryCell
      text={target.label}
      details={member.matchReason}
      label="Show link evidence"
    >
      <DetailLink
        kind={target.kind}
        id={target.id}
        workspaceLabel={member.title}
      >
        {target.label}
      </DetailLink>
    </SecondaryCell>
  )
}

/** An ended member relationship, in the title's cell details. */
const ended = (member: SeriesMember) => (member.ended ? 'Ended' : undefined)

function MemberTitle({
  seriesId,
  member,
  index,
}: {
  seriesId: string
  member: SeriesMember
  index: number
}) {
  if (member.entityType === 'series')
    return (
      <SecondaryCell text={member.title} details={ended(member)}>
        <DetailLink
          className="ds-cell-title"
          kind="collection"
          mediaType="album"
          id={seriesCollectionId({ id: member.id, collectionId: null })}
          workspaceLabel={member.title}
        >
          {member.title}
        </DetailLink>
      </SecondaryCell>
    )
  if (!albumEntityTypes.includes(member.entityType))
    return (
      <SecondaryCell text={member.title} details={ended(member)}>
        <a
          href={seriesMemberHref(member)}
          target="_blank"
          rel="noopener noreferrer"
          title={`Open on ${providerLabel('musicbrainz')}: ${member.title} (new tab)`}
        >
          {member.title}
        </a>
      </SecondaryCell>
    )
  const destination = seriesAlbumMemberDestination(
    seriesId,
    member,
    seriesRosterPage(member.sourcePosition ?? index + 1),
  )
  return (
    <SecondaryCell text={member.title} details={ended(member)}>
      <DetailLink
        className="ds-cell-title"
        kind={destination.kind}
        id={destination.id}
        view={destination.detailView}
        workspaceLabel={member.title}
      >
        {member.title}
      </DetailLink>
    </SecondaryCell>
  )
}

/**
 * Every member of a series, of any type, searched, sorted and filtered on the
 * server. Its settings are kept in the detail's view under `members*`.
 */
function SeriesMembers({ series }: { series: SeriesDetail }) {
  const { apiBaseUrl } = useConfig()
  const detail = useDetailView()
  const view =
    SeriesMemberListQuerySchema.safeParse({
      q: detail.params.get('membersQ') ?? undefined,
      sortBy: detail.params.get('membersSort') ?? undefined,
      direction: detail.params.get('membersDirection') ?? undefined,
      entityTypes: detail.params.get('membersType') ?? undefined,
    }).data ?? SeriesMemberListQuerySchema.parse({})
  const search = detail.params.get('membersQ') ?? ''
  const q = useDeferredValue(search.trim())
  const { sortBy, direction } = view
  const entityTypes = view.entityTypes ?? []
  const album = albumEntityTypes.includes(series.entityType)
  function changeView(changes: Record<string, string>) {
    const params = new URLSearchParams(detail.params)
    for (const [key, value] of Object.entries(changes))
      if (value) params.set(key, value)
      else params.delete(key)
    detail.replace(params)
  }
  const table = useTableColumns('musicbrainz-series-members', memberColumns)
  const shown = memberColumns.filter((column) => table.visible(column.key))
  const layout = table.layout([
    ...shown.map((column) => column.key),
    ...(album ? [UNDO_WIDTH] : []),
  ])
  const query = useVirtualTable({
    queryKey: [
      ...seriesMembersKey(series.id),
      sortBy,
      direction,
      q,
      entityTypes,
    ],
    pageSize: SeriesMembersPageSchema.shape.pageSize.value,
    fitDetail: true,
    network: detailNetwork,
    loadPage: async (page, _size, signal) => {
      const params = new URLSearchParams({
        page: String(page),
        sortBy,
        direction,
        ...(q ? { q } : {}),
        ...(entityTypes.length ? { entityTypes: entityTypes.join(',') } : {}),
      })
      const result = await fetchApiData(
        apiBaseUrl,
        `/api/v1/musicbrainz-core/series/${encodeURIComponent(series.id)}/members?${params}`,
        SeriesMembersPageSchema,
        { signal: detailRequestSignal(signal) },
      )
      return {
        items: result.members,
        totalCount: result.total,
        entityTypes: result.entityTypes,
      }
    },
  })
  const typeFilter = {
    label: 'Type',
    options: (query.firstPage?.entityTypes ?? entityTypes).map((value) => ({
      value,
      label: seriesEntityLabel(value),
    })),
    value: entityTypes,
    onChange: (next: SeriesMemberEntityType[]) =>
      changeView({ membersType: next.sort().join(',') }),
  }
  function onSort(key: SeriesMemberSort) {
    changeView({
      membersSort: key === 'position' ? '' : key,
      membersDirection: sortBy === key && direction === 'asc' ? 'desc' : '',
    })
  }
  const filtered = Boolean(q || entityTypes.length)
  const colSpan = table.count + Number(album)
  return (
    <Section title="Members" flush>
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search members"
            value={search}
            maxLength={200}
            onChange={(value) => changeView({ membersQ: value })}
          />
        }
        count={
          query.hasTotal ? (
            formatItemCount(query.total, { one: 'member', other: 'members' })
          ) : (
            <Skeleton width={80} height={12} />
          )
        }
        columns={table.controls}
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
          Could not load series members.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        className="dtl-entries"
        role="region"
        aria-label="Series members"
        data-inspector-scroll=""
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label="Series members"
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              {shown.map((column) => {
                const key = sortKey(column.key)
                return key ? (
                  <SecondaryTableHead
                    key={column.key}
                    sortKey={key}
                    label={column.label}
                    sortBy={sortBy}
                    direction={direction}
                    onSort={onSort}
                    align={column.align}
                    resizer={table.resizer(column.key)}
                  />
                ) : (
                  <TableHead
                    key={column.key}
                    align={column.align}
                    resizer={table.resizer(column.key)}
                  >
                    <div className="secondary-table-heading">
                      {column.label}
                      {column.key === 'entityType' && (
                        <SecondaryColumnFilter {...typeFilter} />
                      )}
                    </div>
                  </TableHead>
                )
              })}
              {album && (
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && query.total === 0 && (
              <TableState colSpan={colSpan}>
                {filtered
                  ? 'No matching members.'
                  : 'No members in this series.'}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={colSpan}
              renderRow={(member, index) => (
                <TableRow
                  key={member.relationId}
                  aria-rowindex={index + 2}
                  style={{ height: query.rowHeight }}
                >
                  {table.visible('position') && (
                    <TableCell align="end" className="ds-muted">
                      {formatCount(member.sourcePosition ?? index + 1)}
                    </TableCell>
                  )}
                  {table.visible('number') && (
                    <TableCell>{member.number ?? <EmptyValue />}</TableCell>
                  )}
                  {table.visible('title') && (
                    <TableCell>
                      <MemberTitle
                        seriesId={series.id}
                        member={member}
                        index={index}
                      />
                    </TableCell>
                  )}
                  {table.visible('artist') && (
                    <TableCell>
                      {member.artist ? (
                        <SecondaryCell text={member.artist}>
                          {member.artist}
                        </SecondaryCell>
                      ) : (
                        <EmptyValue />
                      )}
                    </TableCell>
                  )}
                  {table.visible('entityType') && (
                    <TableCell>
                      {[
                        seriesEntityLabel(member.entityType),
                        member.ended && 'Ended',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </TableCell>
                  )}
                  {table.visible('library') && (
                    <TableCell>
                      <LibraryLink member={member} />
                    </TableCell>
                  )}
                  {album && (
                    <TableCell>
                      {member.matchId && (
                        <UndoSeriesMatch
                          seriesId={series.id}
                          matchId={member.matchId}
                          albumId={member.savedAlbumId}
                        />
                      )}
                    </TableCell>
                  )}
                </TableRow>
              )}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
    </Section>
  )
}

/** A series' facts, related series and members, in a collection's detail. */
export function CollectionSeriesSections({ seriesId }: { seriesId: string }) {
  const series = useSeries(seriesId)
  if (!series.data)
    return series.isError ? (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={() => series.refetch()}>
            Retry
          </ReadButton>
        }
      >
        Could not load the series.
      </Notice>
    ) : (
      <Section title="Series" busy>
        <Skeleton height={56} />
      </Section>
    )
  return (
    <>
      <SeriesFacts series={series.data} />
      <RelatedSeries series={series.data} />
      <SeriesMembers key={series.data.id} series={series.data} />
    </>
  )
}

/**
 * The detail of a series that has no collection, addressed as
 * `musicbrainz-series:<MBID>`: the same header and sections as a collection.
 */
export function SeriesCollectionDetail({
  id,
  seriesId,
}: {
  id: string
  seriesId: string
}) {
  const series = useSeries(seriesId)
  const placeholder = useDetailPlaceholder(
    collectionPlaceholders.album,
    id,
    series.data === undefined,
  )
  usePlaceholderCrumb({ title: series.data ? '' : (placeholder?.name ?? '') })
  const art = (
    <DetailArt
      src={null}
      fallback={<Library className="ds-i" aria-hidden="true" />}
    />
  )
  const name = series.data?.name ?? placeholder?.name
  const entityType = series.data?.entityType ?? placeholder?.series?.entityType
  const music =
    entityType === 'recording' || albumEntityTypes.includes(entityType ?? '')
  const { tab, setTab } = useDetailTab(
    music
      ? ['overview', 'series', 'listening', 'coverage', 'sources']
      : ['overview', 'series', 'coverage', 'sources'],
  )
  if (!name)
    return (
      <CreatorDetailState
        pending={!series.isError}
        retry={() => series.refetch()}
        subject="collection"
      />
    )
  return (
    <article className="dtl-detail">
      <DetailHeader
        art={art}
        kind="Series"
        title={name}
        facts={[
          'Outside library',
          series.data?.type ?? placeholder?.series?.type,
          series.data && seriesEntityLabel(series.data.entityType),
        ]}
        links={
          <span className="service-links">
            <ServiceAnchor
              link={{
                provider: 'musicbrainz',
                label: providerLabel('musicbrainz'),
                url: seriesHref(seriesId),
              }}
              itemTitle={name}
            />
          </span>
        }
        actions={
          series.data && (
            <>
              <DetailActionsSpacer />
              <DetailMore crumb={{ title: name }} />
            </>
          )
        }
      />
      {series.data ? (
        <PlaylistDetailTabs
          label="Series details"
          value={tab}
          onChange={setTab}
          music={music}
          series
        >
          <TabsContent value="overview">
            <CollectionSeriesSections seriesId={seriesId} />
          </TabsContent>
          <TabsContent value="series">
            <SeriesFacts series={series.data} />
            <RelatedSeries series={series.data} />
          </TabsContent>
          {music && (
            <TabsContent value="listening">
              <ListeningTrend kind="collection" id={id} />
            </TabsContent>
          )}
          <TabsContent value="coverage">
            <SeriesMembers series={series.data} />
          </TabsContent>
          <TabsContent value="sources">
            <SeriesFacts series={series.data} />
          </TabsContent>
        </PlaylistDetailTabs>
      ) : (
        <CreatorDetailState
          partial
          pending={!series.isError}
          retry={() => series.refetch()}
          subject="collection"
        />
      )}
    </article>
  )
}
