'use client'

import { invalidatePublicPlaylistRows } from '@/utils/library-playlists'
import type { ComponentProps, ReactNode } from 'react'
import Link from 'next/link'
import { ReadButton } from '@/components/read-button'
import {
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query'
import type { CatalogNativeKind } from '@repo/schemas/catalog'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { MixIdSchema, MixShowIdSchema } from '@repo/schemas/subscriptions'
import { Section, KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { SourceRow } from '@repo/ui/components/ds/source'
import { formatDateTime } from '@repo/ui/lib/format'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
  type LibraryAddition,
} from '@/hooks/use-library-addition'
import { addCatalogMedia, catalogDiscoveries } from '@/utils/catalog-api'
import { invalidateManualMediaAddition } from '@/utils/manual-media-add'
import { spotifyConflictAction } from '@/utils/spotify-release-review'
import { providerLogoUrl } from '@/utils/provider-logos'
import { discoverySourceLabels } from '@/utils/library-scope'
import { providerLabel } from '@/utils/field-provenance'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import { DetailLink } from './detail-link'
import { libraryChangesPaths } from './library-changes'
import { ItemMore } from './item-more'
import { errorMessage } from './lastfm-sync'
import {
  SpotifyReleaseAdditionNotice,
  SpotifyReleaseChangeNotice,
} from './spotify-release-review'

function nativeQueryKeys(kind: CatalogNativeKind, id: string) {
  switch (kind) {
    case 'artist':
      return [['artist', id], ['artists'], ['artist-selection']]
    case 'person':
      return [['person', id], ['people']]
    case 'playlist':
      return [['playlist', id], ['playlists'], ['tracks'], ['albums']]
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

/**
 * Why the latest Add to Library of each item under `mutationKey` failed, for
 * a list to show above its rows; rows show the failure on their More button
 * only.
 */
export function LibraryAdditionFailures({
  mutationKey,
}: {
  mutationKey: readonly unknown[]
}) {
  const additions = useMutationState({
    filters: { mutationKey },
    select: (mutation) => ({
      key: JSON.stringify(mutation.options.mutationKey),
      title: mutation.options.meta?.title,
      status: mutation.state.status,
      error: mutation.state.error,
    }),
  })
  // A retry is a new mutation: only each item's latest one counts.
  const latest = new Map(additions.map((addition) => [addition.key, addition]))
  const failed = [...latest.values()].filter(
    (addition) => addition.status === 'error',
  )
  return failed.map(({ key, title, error }) => (
    <Notice key={key} tone="danger">
      {errorMessage(
        error,
        typeof title === 'string'
          ? `Could not add ${title} to the library.`
          : 'Could not add to the library.',
      )}
    </Notice>
  ))
}

/**
 * Add to Library for a catalog item, offered in its More menu while it is
 * outside the library: `addition` is undefined once it is saved. `error` is
 * the failed addition's message, for the detail header to show. A list
 * passes `listKey` so `LibraryAdditionFailures` can show its rows' failures
 * above it.
 */
export function useCatalogLibraryAddition({
  id,
  kind,
  title,
  inLibrary,
  listKey,
}: {
  id: string
  kind: 'album' | 'track' | 'film' | CatalogNativeKind
  title: string
  inLibrary: boolean
  listKey?: readonly unknown[]
}): { addition?: LibraryAddition; error: ReactNode; savedId: string } {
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
    mutationKey: listKey && [...listKey, id],
    meta: { title },
    // The catalog ID, so a failure is shown only on the item it belongs to.
    mutationFn: (catalogId: string) =>
      saveLibraryAddition(
        client,
        target,
        async () =>
          (
            await addCatalogMedia(
              apiBaseUrl,
              catalogId,
              kind === 'album' || kind === 'film' || kind === 'track'
                ? 'media'
                : kind,
            )
          ).mediaItemId,
      ),
    onSuccess: () => {
      announce(labelKind, title)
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
  const saved = inLibrary || Boolean(receipt?.committedId)
  const failure =
    action.isError && action.variables === id ? action.error : null
  const conflict =
    failure && kind === 'album' ? spotifyConflictAction(failure) : undefined
  const error =
    failure &&
    (conflict?.action === 'open-chosen-album' ? (
      <SpotifyReleaseChangeNotice
        changeId={conflict.changeId}
        target={{ id: conflict.targetId, title: conflict.targetTitle }}
        nextStep="Open the chosen album or undo the choice in History."
      />
    ) : conflict ? (
      <SpotifyReleaseAdditionNotice
        key={id}
        albumId={id}
        spotifyAlbumId={conflict.spotifyAlbumId}
        message={errorMessage(
          failure,
          'Multiple albums match this Spotify release.',
        )}
      />
    ) : (
      <Notice tone="danger">
        {errorMessage(failure, 'Could not add to library.')}
      </Notice>
    ))
  const savedId = receipt?.committedId ?? id
  if (saved) return { error, savedId }
  return {
    savedId,
    addition: {
      add: () =>
        existingLibraryAddition(client, target) ?? action.mutateAsync(id),
      feedback: receipt?.feedback,
    },
    error,
  }
}

/**
 * More for a catalog item in a row or card: the library item's menu, or
 * while it is outside the library Add to Library and Add to playlist…
 * (SEARCH-22). It stays the same button when the addition saves it.
 */
export function CatalogItemMore({
  kind,
  item,
  ...more
}: {
  kind: 'album' | 'track' | 'film' | 'subscription-item'
  /** `inLibrary` left out counts as in the library. */
  item: { id: string; title: string; inLibrary?: boolean }
} & Omit<ComponentProps<typeof ItemMore>, 'item' | 'addition'>) {
  const { addition, savedId } = useCatalogLibraryAddition({
    id: item.id,
    kind,
    title: item.title,
    inLibrary: item.inLibrary ?? true,
  })
  return (
    <ItemMore
      {...more}
      item={{ id: savedId, title: item.title }}
      addition={addition}
    />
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
                ...(item.libraryChangeId
                  ? [
                      {
                        label: 'Merge',
                        value: (
                          <Link
                            href={`${libraryChangesPaths.artist}?${new URLSearchParams({ changeId: item.libraryChangeId })}`}
                          >
                            Open merge
                          </Link>
                        ),
                      },
                    ]
                  : []),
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
