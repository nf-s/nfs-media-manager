'use client'

import { invalidatePublicPlaylistRows } from '@/utils/library-playlists'
import { ReadButton } from '@/components/read-button'
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import { LibraryAction } from '@repo/ui/components/ds/library-action'
import type { CatalogNativeKind } from '@repo/schemas/catalog'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { MixIdSchema, MixShowIdSchema } from '@repo/schemas/subscriptions'
import { Section, KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { SourceRow } from '@repo/ui/components/ds/source'
import { formatDateTime } from '@repo/ui/lib/format'
import {
  libraryAdditionUnavailable,
  saveLibraryAddition,
  useLibraryAddition,
} from '@/hooks/use-library-addition'
import { addCatalogMedia, catalogDiscoveries } from '@/utils/catalog-api'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { providerLogoUrl } from '@/utils/provider-logos'
import { discoverySourceLabels } from '@/utils/library-scope'
import { providerLabel } from '@/utils/field-provenance'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'

function nativeQueryKeys(kind: CatalogNativeKind, id: string) {
  switch (kind) {
    case 'artist':
      return [['artist', id], ['artists'], ['artist-selection']]
    case 'person':
      return [['person', id], ['people']]
    case 'playlist':
      return [['playlist', id], ['playlists']]
    case 'collection':
      return [
        ['album-collection', id],
        ['film-collection', id],
        ['album-collections'],
        ['film-collections'],
      ]
    case 'subscription-source':
    case 'subscription-item':
      return [[MixIdSchema.safeParse(id).success ? 'mixes' : 'subscriptions']]
  }
}

export function CatalogLibraryAction({
  id,
  kind,
  title,
  inLibrary,
  inline = false,
}: {
  id: string
  kind: 'album' | 'track' | 'film' | CatalogNativeKind
  title: string
  inLibrary: boolean
  /** Inline actions report errors through the shared mutation toast. */
  inline?: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const announce = useAnnounceLibraryAddition()
  const labelKind =
    kind === 'subscription-source'
      ? 'show'
      : kind === 'subscription-item'
        ? 'item'
        : kind
  const client = useQueryClient()
  const target = { kind, catalogId: id }
  const receipt = useLibraryAddition(target, inLibrary)
  const action = useMutation({
    mutationFn: () =>
      saveLibraryAddition(
        client,
        target,
        async () =>
          (
            await addCatalogMedia(
              apiBaseUrl,
              id,
              kind === 'album' || kind === 'film' || kind === 'track'
                ? 'media'
                : kind,
            )
          ).mediaItemId,
      ),
    onSuccess: (committedId) => {
      announce(labelKind, title, committedId)
      if (kind === 'album' || kind === 'film' || kind === 'track') {
        void Promise.all([
          invalidateManualMediaAddition(client, kind),
          ...(kind === 'track'
            ? [
                invalidatePublicPlaylistRows(client),
                client.invalidateQueries({ queryKey: ['playlist-selection'] }),
              ]
            : []),
          client.invalidateQueries({ queryKey: [kind, id] }),
          client.invalidateQueries({
            queryKey: [kind === 'film' ? 'people' : 'artists'],
          }),
        ])
      } else {
        void Promise.all(
          nativeQueryKeys(kind, id).map((queryKey) =>
            client.invalidateQueries({ queryKey }),
          ),
        )
      }
    },
  })
  return (
    <>
      <LibraryAction
        kind={labelKind}
        name={title}
        short={inline}
        saved={inLibrary || Boolean(receipt?.committedId)}
        feedback={receipt?.feedback}
        receiptId={receipt?.committedId}
        onAdd={() => {
          if (!libraryAdditionUnavailable(client, target)) action.mutate()
        }}
      />
      {!inline && action.isError && (
        <Notice tone="danger">
          {errorMessage(action.error, 'Could not add to library.')}
        </Notice>
      )}
    </>
  )
}

const discoveryRelationshipLabels = new Map([
  ['appears_on', 'Appears on'],
  ['collection-member', 'Collection member'],
  ['series-member', 'Series member'],
  ['published-scan', 'Published scan'],
  ['cross-listed-album', 'Cross-listed album'],
])

function discoverySubject(
  kind: string | null,
  id: string | null,
  operation: string,
) {
  if (!id) return undefined
  if (kind === 'subscription-source')
    kind = MixShowIdSchema.safeParse(id).success ? 'show' : 'channel'
  if (kind === 'subscription-item')
    kind = MixIdSchema.safeParse(id).success ? 'mix' : 'subscription'
  if (
    kind !== 'artist' &&
    kind !== 'person' &&
    kind !== 'track' &&
    kind !== 'album' &&
    kind !== 'film' &&
    kind !== 'playlist' &&
    kind !== 'collection' &&
    kind !== 'show' &&
    kind !== 'channel' &&
    kind !== 'mix' &&
    kind !== 'subscription'
  )
    return undefined
  const label = kind === 'artist' ? 'Open artist' : `Open ${kind}`
  const mediaType =
    kind === 'collection' &&
    (operation === ALBUM_COLLECTION_SCAN_TASK ||
      operation === 'musicbrainz-core-series-import' ||
      operation === 'musicbrainz-core-series-credit-recovery')
      ? 'album'
      : undefined
  return (
    <DetailLink kind={kind} id={id} mediaType={mediaType}>
      {label}
    </DetailLink>
  )
}

export function CatalogDiscoveries({
  id,
  kind = 'media',
}: {
  id: string
  kind?: CatalogNativeKind | 'media'
}) {
  const { apiBaseUrl } = useConfig()
  const discoveries = useInfiniteQuery({
    queryKey: ['catalog-discoveries', kind, id],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      catalogDiscoveries(apiBaseUrl, id, pageParam, signal, kind),
    getNextPageParam: (last) =>
      last.page < last.pageCount ? last.page + 1 : undefined,
  })
  const rows = discoveries.data?.pages.flatMap((page) => page.items) ?? []
  if (!rows.length && !discoveries.isError) return null
  return (
    <Section title="Discoveries">
      {rows.map((item) => {
        const provider = [
          'lastfm',
          'spotify',
          'tidal',
          'musicbrainz-core',
        ].includes(item.provider)
          ? providerLabel(item.provider)
          : item.provider
        return (
          <SourceRow
            key={item.id}
            mark={
              <ProviderMark
                name={provider}
                src={providerLogoUrl(item.provider)}
              />
            }
            name={discoverySourceLabels.get(item.operation) ?? item.operation}
            match={provider}
            when={formatDateTime(item.observedAt)}
          >
            <KeyValues
              items={[
                {
                  label: 'Found from',
                  value: discoverySubject(
                    item.subjectKind,
                    item.subjectId,
                    item.operation,
                  ),
                },
                {
                  label: 'Relationship',
                  value: item.relationshipRole
                    ? (discoveryRelationshipLabels.get(item.relationshipRole) ??
                      item.relationshipRole)
                    : null,
                },
                ...item.details,
                { label: 'Page', value: item.page },
                { label: 'Position', value: item.position },
                {
                  label: 'Evidence',
                  value:
                    item.directResponse && item.snapshotId ? (
                      <DetailLink
                        kind={item.directResponse.mediaType}
                        id={item.directResponse.mediaItemId}
                        tab="sources"
                        view={{
                          sourceProvider: item.provider,
                          sourceMode: 'history',
                          sourceSnapshot: item.snapshotId,
                        }}
                      >
                        Open response
                      </DetailLink>
                    ) : item.jobId ? (
                      <DetailLink
                        kind="job"
                        id={item.jobId}
                        tab="data"
                        view={
                          item.responseId
                            ? { jobResponse: item.responseId }
                            : undefined
                        }
                      >
                        {item.responseId ? 'Open response' : 'Open job data'}
                      </DetailLink>
                    ) : item.provider === 'musicbrainz-core' &&
                      item.relationshipRole === 'collection-member' &&
                      kind === 'media' ? (
                      <DetailLink
                        kind="album"
                        id={id}
                        tab="sources"
                        view={{
                          sourceProvider: item.provider,
                          sourceMode: 'history',
                        }}
                      >
                        Open MusicBrainz Core
                      </DetailLink>
                    ) : (
                      'Catalogue summary'
                    ),
                },
              ]}
            />
          </SourceRow>
        )
      })}
      {discoveries.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton variant="link" read={() => discoveries.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load discoveries.
        </Notice>
      )}
      {discoveries.hasNextPage && (
        <ReadButton
          variant="link"
          disabled={discoveries.isFetchingNextPage}
          loadingLabel="Loading more…"
          loadedLabel="Loaded more"
          read={() => discoveries.fetchNextPage()}
        >
          Show more
        </ReadButton>
      )}
    </Section>
  )
}
