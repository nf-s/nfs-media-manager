'use client'

import { useQuery } from '@tanstack/react-query'
import {
  SeriesAlbumMemberDetailSchema,
  SeriesMembersQuerySchema,
  seriesCollectionId,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { formatCount, formatDate, formatPartialDate } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { detailPageHref } from '@/utils/detail-inspector'
import {
  seriesMemberHref,
  type SeriesAlbumReference,
} from '@/utils/musicbrainz-series'
import { clientQueryDefaults } from '@/utils/query-cache'
import { CreatorDetailState } from './creator-detail-state'
import { DetailPage, DetailTabs, useDetailTab } from './detail-frame'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { DetailMore } from './detail-more'
import { MediaArt } from './media-artwork'
import { MusicBrainzCoreAlbumData } from './musicbrainz-core-album-data'
import { useConfig } from './providers'
import { ServiceAnchor } from './service-icon-links'

export function MusicBrainzSeriesAlbumDetail({
  reference: { seriesId, relationId },
  standalone = false,
}: {
  reference: SeriesAlbumReference
  standalone?: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const view = useDetailView()
  const page =
    SeriesMembersQuerySchema.safeParse({
      page: view.params.get('page') ?? undefined,
    }).data?.page ?? 1
  const query = useQuery({
    queryKey: ['musicbrainz-series-album', seriesId, relationId, page],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/musicbrainz-core/series/${seriesId}/members/${relationId}?page=${page}`,
        SeriesAlbumMemberDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...clientQueryDefaults,
    ...detailNetwork,
    retry: false,
  })
  const entry = query.data
  const seriesCollection = seriesCollectionId(
    entry?.series ?? { id: seriesId, collectionId: null },
  )
  const { tab, setTab } = useDetailTab(['overview', 'sources'])
  const content = entry ? (
    <article className="dtl-detail">
      <DetailHeader
        kind="Album"
        title={entry.member.title}
        by={entry.member.artist && <>by {entry.member.artist}</>}
        art={<MediaArt kind="album" src={entry.artworkUrl} />}
        facts={[
          entry.member.savedAlbumId ? 'Linked album' : 'Outside library',
          entry.member.releaseDate &&
            formatPartialDate(entry.member.releaseDate),
        ]}
        links={
          <ServiceAnchor
            itemTitle={entry.member.title}
            link={{
              provider: 'musicbrainz',
              label: providerLabel('musicbrainz'),
              url: seriesMemberHref(entry.member),
            }}
          />
        }
        actions={
          <>
            {entry.member.savedAlbumId && (
              <DetailLink kind="album" id={entry.member.savedAlbumId}>
                Open linked album
              </DetailLink>
            )}
            <DetailActionsSpacer />
            <DetailMore crumb={{ title: entry.member.title }} />
          </>
        }
      />
      <DetailTabs
        label="Album details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          <div className="dtl-overview">
            <div className="dtl-main">
              <Section title="Tracks">
                <EmptyValue />
              </Section>
            </div>
            <div className="dtl-side">
              <Section title="Details">
                <KeyValues
                  items={[
                    {
                      label: 'Series',
                      value: (
                        <DetailLink
                          kind="collection"
                          id={seriesCollection}
                          mediaType="album"
                        >
                          {entry.series.name}
                        </DetailLink>
                      ),
                    },
                    {
                      label: 'Source number',
                      value: entry.member.number ?? <EmptyValue />,
                    },
                    ...(entry.member.sourcePosition
                      ? [
                          {
                            label: 'Series position',
                            value: formatCount(entry.member.sourcePosition),
                          },
                        ]
                      : []),
                    {
                      label: `${providerLabel('musicbrainz')} link order`,
                      value: formatCount(entry.member.sourceOrder),
                    },
                    ...(entry.member.releaseDate
                      ? [
                          {
                            label: 'Release date',
                            value: formatPartialDate(entry.member.releaseDate),
                          },
                        ]
                      : []),
                    {
                      label: 'Cover art',
                      value: entry.artworkUrl ? (
                        <a
                          href={entry.artworkUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Cover Art Archive thumbnail
                        </a>
                      ) : (
                        <EmptyValue />
                      ),
                    },
                  ]}
                />
              </Section>
            </div>
          </div>
        </TabsContent>
        <TabsContent value="sources">
          <Section title="Series entry">
            <KeyValues
              items={[
                {
                  label: 'Source',
                  value: (
                    <a
                      href={seriesMemberHref(entry.member)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {providerLabel('musicbrainz')}
                    </a>
                  ),
                },
                {
                  label: 'Snapshot date',
                  value: formatDate(entry.snapshotDate, 'UTC'),
                },
                {
                  label: 'Revision',
                  value: <span className="data-wrap">{entry.revision}</span>,
                },
              ]}
            />
          </Section>
          <Section title={providerLabel('musicbrainz-core')}>
            {entry.albumPin ? (
              <MusicBrainzCoreAlbumData
                key={`${entry.albumPin.groupId}:${entry.albumPin.releaseId ?? ''}`}
                pin={entry.albumPin}
              />
            ) : (
              <EmptyValue />
            )}
          </Section>
        </TabsContent>
      </DetailTabs>
    </article>
  ) : (
    <CreatorDetailState
      pending={query.isPending}
      retry={() => query.refetch()}
      subject="series album"
    />
  )
  return standalone ? (
    <DetailPage
      back={{
        href: detailPageHref({
          kind: 'collection',
          mediaType: 'album',
          id: seriesCollection,
        }),
        label: 'Back to series',
      }}
    >
      {content}
    </DetailPage>
  ) : (
    content
  )
}
