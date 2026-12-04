'use client'

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { MusicBrainzCoreAlbumPin } from '@repo/schemas/musicbrainz-core'
import {
  MusicBrainzCoreAlbumDataSchema,
  type MusicBrainzCoreAlbumData as CoreAlbumData,
} from '@repo/schemas/musicbrainz-core-album-data'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import AlbumProviderDetails from './album-provider-details'
import JsonTree from './json-tree'
import {
  CoreReferenceFacts,
  CoreSectionFacts,
  CoreSectionPageSchema,
  coreSectionLabel,
} from './musicbrainz-core-section'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

const coreLabel = providerLabel('musicbrainz-core')

export function MusicBrainzCoreAlbumData({
  pin,
}: {
  pin: MusicBrainzCoreAlbumPin
}) {
  const { apiBaseUrl } = useConfig()
  const [groupPage, setGroupPage] = useState(1)
  const [edition, setEdition] = useState(pin.releaseId)
  const [editionPage, setEditionPage] = useState(1)
  const [rawOpen, setRawOpen] = useState(false)
  const page = edition ? editionPage : groupPage
  const setPage = edition ? setEditionPage : setGroupPage
  const query = useQuery<CoreAlbumData>({
    queryKey: [
      'musicbrainz-core-album-data',
      pin.groupId,
      pin.revision,
      pin.snapshotDate,
      edition,
      page,
    ],
    staleTime: 5 * 60 * 1000,
    retry: false,
    placeholderData: (previous) =>
      previous?.groupId === pin.groupId && previous.releaseId === edition
        ? previous
        : undefined,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        revision: pin.revision,
        snapshotDate: pin.snapshotDate,
        page: String(page),
      })
      if (edition) params.set('releaseId', edition)
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/musicbrainz-core/albums/${pin.groupId}/data?${params}`,
        MusicBrainzCoreAlbumDataSchema,
        { signal },
      )
    },
  })
  const record = query.data
  const sectionPage =
    record?.detailCoverage === 'expanded'
      ? CoreSectionPageSchema.safeParse(record.record).data
      : undefined
  let firstPage = 1
  const sections = Object.entries(sectionPage?.index.sections ?? {}).flatMap(
    ([name, count]) => {
      if (!count) return []
      const first = firstPage
      firstPage += count
      return [{ name, first, last: firstPage - 1 }]
    },
  )
  const section = sections.find(
    ({ first, last }) => page >= first && page <= last,
  )

  return (
    <div className="data-stack">
      {edition && (
        <div>
          <Button
            size="xs"
            variant="link"
            onClick={() => setEdition(undefined)}
          >
            Back to release group
          </Button>
        </div>
      )}
      {query.isPending && (
        <div role="status" aria-busy="true">
          <span className="sr-only">Loading {coreLabel} data</span>
          <Skeleton height={56} />
        </div>
      )}
      {query.isError && !record && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => query.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load the {coreLabel} snapshot.
        </Notice>
      )}
      {record && (
        <>
          {record.details && (
            <AlbumProviderDetails details={[record.details]} initiallyOpen />
          )}
          {record.detailCoverage === 'reference-record' && (
            <>
              <p className="ds-muted">
                Expanded source data is unavailable for this snapshot.
              </p>
              <CoreReferenceFacts record={record.record} />
            </>
          )}
          {sections.length > 1 && section && (
            <label className="ds-actions">
              Source section
              <Select
                value={section.name}
                onChange={(event) => {
                  const next = sections.find(
                    ({ name }) => name === event.target.value,
                  )
                  if (next) setPage(next.first)
                }}
              >
                {sections.map(({ name }) => (
                  <option key={name} value={name}>
                    {coreSectionLabel(name)}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {query.isPlaceholderData && (
            <div role="status" aria-busy="true">
              <span className="sr-only">Loading source section</span>
              <Skeleton height={56} />
            </div>
          )}
          {sectionPage && !query.isPlaceholderData && (
            <CoreSectionFacts
              section={sectionPage.section}
              items={sectionPage.items}
            />
          )}
          <details
            className="data-disclosure"
            open={rawOpen}
            onToggle={(event) => setRawOpen(event.currentTarget.open)}
          >
            <summary>Open source data</summary>
            {rawOpen && !query.isPlaceholderData && (
              <JsonTree value={record.record} />
            )}
          </details>
          {(rawOpen ||
            (sectionPage &&
              ['annotations', 'tags', 'metadata'].includes(
                sectionPage.section,
              )) ||
            record.details?.notes.some(({ label }) =>
              /annotation/i.test(label),
            )) && (
            <p className="ds-muted">
              {providerLabel('musicbrainz')} annotations, tags and ratings are
              licensed under{' '}
              <a
                href="https://creativecommons.org/licenses/by-nc-sa/3.0/"
                target="_blank"
                rel="noopener noreferrer"
              >
                CC BY-NC-SA 3.0
              </a>
              .
            </p>
          )}
          {!edition && record.editions.length > 0 && (
            <details className="data-disclosure">
              <summary>Editions</summary>
              <ul className="data-picker">
                {record.editions.map(({ id, title, disambiguation }) => (
                  <li key={id}>
                    <Button
                      size="xs"
                      variant="link"
                      onClick={() => {
                        setEditionPage(1)
                        setEdition(id)
                      }}
                      title={id}
                    >
                      <span className="data-wrap">
                        {disambiguation
                          ? `${title} · ${disambiguation}`
                          : title}
                      </span>
                    </Button>
                    {record.editions.some(
                      (other) =>
                        other.id !== id &&
                        other.title === title &&
                        other.disambiguation === disambiguation,
                    ) && <span className="ds-muted data-wrap">{id}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {(page > 1 || record.nextPage !== null) && (
            <div className="data-picker" aria-label="Source data pages">
              <Button
                size="xs"
                disabled={page <= 1 || query.isPlaceholderData}
                onClick={() => setPage(page - 1)}
              >
                Previous page
              </Button>
              <span className="ds-muted">Page {formatCount(page)}</span>
              <Button
                size="xs"
                disabled={record.nextPage === null || query.isPlaceholderData}
                onClick={() => {
                  if (record.nextPage !== null) setPage(record.nextPage)
                }}
              >
                Next page
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
