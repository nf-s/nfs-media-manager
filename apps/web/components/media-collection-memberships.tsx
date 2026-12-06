'use client'

import Link from 'next/link'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { AlbumDetail, FilmDetail } from '@repo/schemas/media'
import { sameBrowseFilter, type BrowseFilter } from '@repo/schemas/browse'
import {
  AlbumCollectionMembershipPageSchema,
  type AlbumCollectionMembership,
} from '@repo/schemas/musicbrainz-series-directory'
import { Section, KeyValues } from '@repo/ui/components/ds/facts'
import { Pill, Pills, PillLabel } from '@repo/ui/components/ds/pill'
import { Button } from '@repo/ui/components/ui/button'
import { ReadButton } from './read-button'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import { seriesCollectionId } from '@/utils/musicbrainz-series'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { useConfig } from './providers'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { SourcePopover } from './metadata-source-control'

function MembershipEvidence({ item }: { item: AlbumCollectionMembership }) {
  return (
    <div className="data-stack">
      {item.evidence.map((e, index) => (
        <div className="data-stack" key={e.sourceId ?? index}>
          <KeyValues
            items={[
              {
                label: 'Source',
                value: providerLabel(e.provider),
              },
              { label: 'Evidence', value: e.source },
              ...(e.rank !== null
                ? [{ label: 'Source number', value: e.rank }]
                : []),
              ...(e.entityId
                ? [
                    {
                      label:
                        e.entityType === 'release'
                          ? 'Release ID'
                          : 'Release group ID',
                      value: e.entityId,
                    },
                  ]
                : []),
              ...(e.relationId
                ? [{ label: 'Relationship ID', value: String(e.relationId) }]
                : []),
              ...(e.sourceOrder !== undefined
                ? [
                    {
                      label: `${providerLabel('musicbrainz')} link order`,
                      value: formatCount(e.sourceOrder),
                    },
                  ]
                : []),
              ...(e.sourcePosition !== undefined
                ? [
                    {
                      label: 'Series position',
                      value: formatCount(e.sourcePosition),
                    },
                  ]
                : []),
              ...(e.storedPosition !== undefined
                ? [
                    {
                      label: 'Stored collection position',
                      value: formatCount(e.storedPosition),
                    },
                  ]
                : []),
              ...(e.ended ? [{ label: 'Relationship', value: 'Ended' }] : []),
              ...(e.snapshotDate
                ? [{ label: 'Snapshot', value: e.snapshotDate }]
                : []),
              ...(e.revision ? [{ label: 'Revision', value: e.revision }] : []),
              ...(e.sourceId
                ? [{ label: 'Saved record', value: e.sourceId }]
                : []),
              ...(e.explanation
                ? [{ label: 'Album match', value: e.explanation }]
                : []),
            ]}
          />
          {e.seriesId && e.relationId && e.rosterPage && (
            <DetailLink
              kind="musicbrainz-series-album"
              id={e.seriesId + ':' + e.relationId}
              view={{ page: String(e.rosterPage) }}
            >
              View source album
            </DetailLink>
          )}
        </div>
      ))}
    </div>
  )
}

export function CoreAlbumSeriesMemberships({
  id,
  series,
}: {
  id: string
  series: readonly { id: string; name: string; position: number }[]
}) {
  return (
    <MediaCollectionMemberships
      item={{ id, mediaType: 'album', playlists: [] }}
      activeFilters={[]}
      filterHref={() => '/collections?mediaType=album'}
      coreOnly
      initialMemberships={series.map((s) => ({
        name: s.name,
        seriesId: s.id,
        collectionId: null,
        evidence: [
          {
            provider: 'musicbrainz-core',
            source: 'Saved release group relationship',
            rank: s.position > 0 ? String(s.position) : null,
          },
        ],
      }))}
    />
  )
}

export function MediaCollectionMemberships({
  item,
  activeFilters,
  filterHref,
  coreOnly = false,
  initialMemberships = [],
}: {
  item: Pick<AlbumDetail | FilmDetail, 'id' | 'mediaType' | 'playlists'>
  activeFilters: BrowseFilter[]
  filterHref: (filter: BrowseFilter) => string
  coreOnly?: boolean
  initialMemberships?: AlbumCollectionMembership[]
}) {
  const { apiBaseUrl } = useConfig()
  const detail = useDetailView()
  const origin = new URLSearchParams()
  if (item.mediaType === 'album')
    for (const key of ['seriesId', 'seriesRelation', 'seriesPage']) {
      const value = detail.params.get(key)
      if (value) origin.set(key, value)
    }
  const query = useInfiniteQuery({
    queryKey: [
      item.mediaType + '-collection-memberships',
      item.id,
      origin.toString(),
    ],
    initialPageParam: 1,
    retry: false,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams(origin)
      params.set('page', String(pageParam))
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/${item.mediaType}s/${encodeURIComponent(item.id)}/collection-memberships?${params}`,
        AlbumCollectionMembershipPageSchema,
        { signal },
      )
    },
    getNextPageParam: (page) => page.nextPage ?? undefined,
  })
  const rows = new Map<string, AlbumCollectionMembership>()
  if (!query.data)
    for (const membership of initialMemberships)
      if (membership.seriesId) rows.set(membership.seriesId, membership)
  for (const collection of item.playlists.filter(
    (p) => p.kind === 'collection',
  ))
    rows.set(collection.id ?? collection.name, {
      name: collection.name,
      collectionId: collection.id ?? null,
      seriesId: null,
      evidence: [
        {
          provider: 'library',
          source: 'Saved collection membership',
          rank: null,
          storedPosition: collection.position ?? undefined,
          sourceId: collection.id,
        },
      ],
    })
  const serverRows = new Map<string, AlbumCollectionMembership>()
  for (const page of query.data?.pages ?? [])
    for (const row of page.items) {
      if (
        coreOnly &&
        (!row.seriesId ||
          !row.evidence.some((e) => e.provider === 'musicbrainz-core'))
      )
        continue
      const key = row.collectionId ?? row.seriesId ?? row.name
      const previous = serverRows.get(key)
      serverRows.set(
        key,
        previous
          ? { ...row, evidence: [...previous.evidence, ...row.evidence] }
          : row,
      )
    }
  for (const [key, row] of rows)
    if (query.data && row.collectionId && !serverRows.has(key)) rows.delete(key)
  for (const [key, row] of serverRows) rows.set(key, row)
  if (!rows.size && !query.isError && !query.hasNextPage) return null
  return (
    <Section title={coreOnly ? 'Series memberships' : 'Collections'}>
      <Pills wrap label={coreOnly ? 'Series memberships' : 'Collections'}>
        {[...rows.values()].map((row) => {
          const key = row.collectionId ?? row.seriesId ?? row.name
          const browseHref = filterHref({
            field: 'collection',
            value: row.name,
          })
          const collectionId =
            row.collectionId ??
            (row.seriesId
              ? seriesCollectionId({ id: row.seriesId, collectionId: null })
              : null)
          const active = activeFilters.find((filter) =>
            sameBrowseFilter(filter, { field: 'collection', value: row.name }),
          )
          const openSource = new URLSearchParams(detail.params)
          openSource.set('collectionSources', key)
          return (
            <Pill
              asChild
              size="md"
              mode={active ? (active.mode ?? 'any') : undefined}
              key={key}
            >
              <span className="browse-filter-pill">
                {collectionId ? (
                  <DetailLink
                    className="browse-pill-action"
                    kind="collection"
                    mediaType={item.mediaType}
                    id={collectionId}
                    title={'Open ' + row.name}
                  >
                    <PillLabel>{row.name}</PillLabel>
                  </DetailLink>
                ) : (
                  <Link
                    {...workspaceTabLinkProps(browseHref, row.name)}
                    prefetch={false}
                    className="browse-pill-action"
                    href={browseHref}
                  >
                    <PillLabel>{row.name}</PillLabel>
                  </Link>
                )}
                <SourcePopover
                  name={row.name}
                  inPill
                  workspaceHref={detail.workspaceHref(openSource)}
                  initiallyOpen={detail.params.get('collectionSources') === key}
                  onClose={() => {
                    if (detail.params.has('collectionSources')) {
                      detail.params.delete('collectionSources')
                      detail.replace(detail.params)
                    }
                  }}
                >
                  {query.isPending && row.collectionId ? (
                    <div role="status" aria-busy="true">
                      <span className="sr-only">
                        Loading membership evidence
                      </span>
                      <Skeleton height={56} />
                    </div>
                  ) : (
                    <MembershipEvidence item={row} />
                  )}
                </SourcePopover>
              </span>
            </Pill>
          )
        })}
      </Pills>
      {query.hasNextPage && (
        <ReadButton size="xs" read={() => query.fetchNextPage()}>
          More collections
        </ReadButton>
      )}
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <Button size="xs" onClick={() => void query.refetch()}>
              Retry
            </Button>
          }
        >
          Could not load collection sources.
        </Notice>
      )}
    </Section>
  )
}
