'use client'

import { createContext, useContext, type ReactNode } from 'react'
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import type { CatalogMembershipResult } from '@repo/schemas/manual-add'
import type {
  PlaybackCatalogInput,
  PlaybackCatalogItem,
  PlaybackCatalogResult,
} from '@repo/schemas/playback'
import type { DetailMenuItem } from './action-menu'
import { ItemMore } from './item-more'
import { useCatalogMembership } from '@/hooks/use-catalog-membership'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
} from '@/hooks/use-library-addition'
import { addCatalogMedia } from '@/utils/catalog-api'
import { trackDetailOptions } from '@/utils/detail-queries'
import {
  isPlaybackCatalogBusy,
  recordPlaybackCatalog,
} from '@/utils/playback-catalog'
import {
  catalogLookups,
  playbackItemMembership,
  type PlaybackLibraryItem,
} from '@/utils/playback-library'
import {
  addManualMediaItem,
  invalidateManualMediaAddition,
  rememberManualMediaAddition,
} from '@/utils/manual-media-add'
import { useAnnounceLibraryAddition, useConfig } from './providers'

const mutationKey = ['player-library-add']
type PlayerAddition = {
  mediaType: PlaybackLibraryItem['kind']
  externalId: string
  catalogId?: string
  title: string
}

/** Adds a player item to the library and resolves with its library ID. */
const PlayerLibraryContext = createContext<
  (item: PlayerAddition) => Promise<string>
>(() => Promise.reject(new Error('The player cannot add to the library.')))

export function PlayerLibraryActions({ children }: { children: ReactNode }) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const announce = useAnnounceLibraryAddition()
  const save = useMutation({
    mutationKey,
    mutationFn: ({ mediaType, catalogId, externalId }: PlayerAddition) =>
      saveLibraryAddition(
        client,
        { kind: mediaType, catalogId, externalId },
        async () =>
          catalogId
            ? (await addCatalogMedia(apiBaseUrl, catalogId)).mediaItemId
            : addManualMediaItem(apiBaseUrl, mediaType, {
                externalId,
                mediaItemId: null,
              }),
      ),
    onSuccess: async (
      mediaItemId,
      { mediaType, externalId, catalogId, title },
    ) => {
      rememberManualMediaAddition(client, mediaType, externalId, mediaItemId)
      await Promise.all([
        client.cancelQueries({ queryKey: ['catalog-membership'] }),
        client.cancelQueries({ queryKey: ['playback-catalog'] }),
      ])
      client.setQueriesData<CatalogMembershipResult>(
        { queryKey: ['catalog-membership'] },
        (data) =>
          data && {
            items: data.items.map((row) =>
              row.mediaType === mediaType && row.externalId === externalId
                ? { ...row, mediaItemId, ambiguous: false }
                : row,
            ),
          },
      )
      if (catalogId) {
        const saved = { id: mediaItemId, inLibrary: true }
        client.setQueriesData<PlaybackCatalogResult>(
          { queryKey: ['playback-catalog'] },
          (data) =>
            data && {
              items: data.items.map((row) => ({
                ...row,
                item: row.item.id === catalogId ? saved : row.item,
                album: row.album?.id === catalogId ? saved : row.album,
                parent:
                  row.parent?.id === catalogId
                    ? { ...row.parent, ...saved }
                    : row.parent,
              })),
            },
        )
      }
      announce(mediaType, title)
      void invalidateManualMediaAddition(client, mediaType)
    },
  })
  return (
    <PlayerLibraryContext.Provider value={save.mutateAsync}>
      {children}
    </PlayerLibraryContext.Provider>
  )
}

/** The player can save a cover on a different catalog entry from the track it opens. */
export async function refreshPlaybackArtwork(
  client: QueryClient,
  apiBaseUrl: string,
  observation: PlaybackCatalogItem,
) {
  if (
    observation.kind !== 'track' ||
    !observation.originatingTrackId ||
    !observation.artworkUrl
  )
    return
  const { queryKey } = trackDetailOptions(
    apiBaseUrl,
    observation.originatingTrackId,
  )
  // Opening Now Playing can start the detail read just before the save.
  // Let that read finish before checking whether its cover is missing.
  const detail = client.getQueryCache().find({ queryKey, exact: true })
  if (detail?.state.fetchStatus === 'fetching')
    await detail.promise?.catch(() => undefined)
  const track = client.getQueryData(queryKey)
  if (
    track &&
    !track.artworkUrl &&
    !track.spotifyTrackId &&
    track.playbackSpotifyTrackId === observation.spotifyId
  )
    return client.invalidateQueries({ queryKey, exact: true })
}

export function usePlayerLibraryMembership(
  items: readonly (PlaybackLibraryItem | null)[],
  operation: PlaybackCatalogInput['operation'],
  observed: readonly (PlaybackCatalogItem | null)[],
) {
  const { apiBaseUrl } = useConfig()
  const lookup = useCatalogMembership(catalogLookups(items))
  const client = useQueryClient()
  const identified = new Map(
    observed.flatMap((item) =>
      item ? [[`${item.kind}:${item.spotifyId}`, item]] : [],
    ),
  )
  // Locally linked queue rows do not need new catalog identities. A track
  // with Spotify album evidence can still supply its native release.
  const saved = new Set(
    operation === 'playback-queue'
      ? items.flatMap((item) => {
          const exact = item?.catalog[0]
          if (!item?.mediaItemId || !exact) return []
          const match = playbackItemMembership(item, lookup.data)
          return match.status === 'saved' &&
            match.mediaItemId === item.mediaItemId
            ? [`${item.kind}:${exact.externalId}`]
            : []
        })
      : [],
  )
  const catalog = [...identified]
    .filter(([key, item]) => item.album?.spotifyId || !saved.has(key))
    .sort(([a], [b]) => a.localeCompare(b))
  const queries = useQueries({
    queries: Array.from(
      { length: Math.ceil(catalog.length / 50) },
      (_, chunk) => {
        const batch = catalog.slice(chunk * 50, (chunk + 1) * 50)
        return {
          queryKey: ['playback-catalog', operation, batch],
          enabled: operation !== 'playback-queue' || !lookup.isPending,
          queryFn: async ({ signal }: { signal: AbortSignal }) => {
            const result = await recordPlaybackCatalog(
              apiBaseUrl,
              operation,
              batch.map(([, item]) => item),
              signal,
            )
            for (const [, observation] of batch)
              void refreshPlaybackArtwork(client, apiBaseUrl, observation)
            for (const { kind, item, album } of result.items) {
              if (!item.inLibrary)
                void client.invalidateQueries({
                  queryKey: [kind, item.id],
                  exact: true,
                })
              if (album && !album.inLibrary)
                void client.invalidateQueries({
                  queryKey: ['album', album.id],
                  exact: true,
                })
            }
            return result
          },
          retry: (count: number, error: unknown) =>
            typeof window !== 'undefined' &&
            count < 3 &&
            !isPlaybackCatalogBusy(error),
          staleTime: Infinity,
        }
      },
    ),
  })
  return {
    data: lookup.data,
    observed: [...identified.values()],
    references: queries.flatMap(({ data }) => data?.items ?? []),
    unresolved: lookup.isError || (lookup.isFetching && lookup.isStale),
  }
}

export type PlayerLibraryMembership = ReturnType<
  typeof usePlayerLibraryMembership
>

export function observedPlaybackItem(
  item: PlaybackLibraryItem,
  references: PlaybackCatalogResult['items'],
) {
  const [exact] = item.catalog
  return references.find(
    ({ kind, spotifyId }) =>
      kind === item.kind && spotifyId === exact?.externalId,
  )
}

/**
 * The queued track to read when playback stored the playing recording as
 * another track: whether the queued track is in the library decides what Add
 * to Library and Add to playlist… add.
 */
export function playerQueuedTrackToRead(
  item: PlaybackLibraryItem,
  membership: PlayerLibraryMembership,
) {
  const queuedId = item.kind === 'track' ? item.mediaItemId : null
  if (!queuedId || item.parent !== undefined) return undefined
  const observed = observedPlaybackItem(item, membership.references)
  if (
    !observed ||
    observed.item.id === queuedId ||
    observed.libraryTrackId === queuedId
  )
    return undefined
  const match = playbackItemMembership(item, membership.data)
  return match.status === 'saved' && match.mediaItemId === queuedId
    ? undefined
    : queuedId
}

/**
 * The library identity of a player item, the addition that saves it, and for
 * a track the stored track playback recorded its recording as, which Spotify
 * playlists receive with that recording. `queued` is the queued track
 * `playerQueuedTrackToRead` names, once read: outside the library it is the
 * track Add to Library adds, though playback stored the recording as another.
 */
export function playerItemIdentity(
  item: PlaybackLibraryItem,
  membership: PlayerLibraryMembership,
  queued?: { id: string; inLibrary: boolean },
) {
  if (item.parent !== undefined) {
    const parent = item.parent
    return {
      spotify: undefined,
      mediaItemId: parent?.id ?? null,
      add:
        parent && !parent.inLibrary && parent.spotifyAlbumId
          ? {
              mediaType: item.kind,
              externalId: parent.spotifyAlbumId,
              catalogId: parent.id,
              title: parent.title,
            }
          : null,
    }
  }
  const [exact] = item.catalog
  const observation =
    exact &&
    membership.observed.find(
      ({ kind, spotifyId }) =>
        kind === item.kind && spotifyId === exact.externalId,
    )
  const albumTrack =
    exact &&
    item.kind === 'album' &&
    membership.observed.find(
      (entry) =>
        entry.kind === 'track' && entry.album?.spotifyId === exact.externalId,
    )
  const trackAlbum = albumTrack
    ? membership.references.find(
        ({ kind, spotifyId }) =>
          kind === 'track' && spotifyId === albumTrack.spotifyId,
      )?.album
    : null
  const observedItem = observedPlaybackItem(item, membership.references)
  const stored = observedItem?.item ?? trackAlbum
  const libraryTrackId = observedItem?.libraryTrackId
  const match = playbackItemMembership(item, membership.data)
  const originatingTrackId = item.kind === 'track' ? item.mediaItemId : null
  const catalogId = stored?.inLibrary
    ? stored.id
    : (libraryTrackId ?? item.mediaItemId ?? stored?.id ?? null)
  const mediaItemId =
    observation?.originatingTrackId ??
    (match.status === 'saved'
      ? match.mediaItemId
      : (originatingTrackId ?? catalogId))
  const awaitingObservation = (observation || albumTrack) && !stored
  const consistent = !item.mediaItemId || item.mediaItemId === stored?.id
  const spotify =
    item.kind === 'track' && exact && observedItem
      ? {
          spotifyItemId: observedItem.item.id,
          spotifyTrackId: exact.externalId,
        }
      : undefined
  const queuedTrack =
    queued &&
    queued.id === originatingTrackId &&
    observedItem &&
    observedItem.item.id !== queued.id
      ? queued
      : undefined
  if (exact && queuedTrack)
    return {
      spotify,
      mediaItemId: queuedTrack.id,
      add: queuedTrack.inLibrary
        ? null
        : {
            mediaType: item.kind,
            externalId: exact.externalId,
            catalogId: queuedTrack.id,
            title: item.title,
          },
    }
  const add: PlayerAddition | null =
    match.status === 'missing' &&
    !membership.unresolved &&
    !awaitingObservation &&
    !stored?.inLibrary &&
    !libraryTrackId &&
    consistent
      ? {
          mediaType: item.kind,
          externalId: match.catalogItem.externalId,
          catalogId: stored?.id,
          title: item.title,
        }
      : null
  return { spotify, mediaItemId, add }
}

const playlistLibraries = { track: 'tracks', album: 'albums' } as const

/**
 * The library item a player More acts on. None while the item is being added
 * or its stored parent is outside the library, and none while the queued
 * track `playerQueuedTrackToRead` names is still being read: until then the
 * player cannot tell whether that track is in the library, so Add to
 * playlist… is not offered rather than refused.
 */
export function playerMenuLibraryId({
  committedId,
  identity,
  parentInLibrary,
  queuedPending,
}: {
  committedId?: string
  identity: Pick<ReturnType<typeof playerItemIdentity>, 'mediaItemId' | 'add'>
  parentInLibrary?: boolean
  queuedPending: boolean
}) {
  if (committedId) return committedId
  if (identity.add || parentInLibrary === false || queuedPending)
    return undefined
  return identity.mediaItemId ?? undefined
}

/**
 * The More menu of a player item. For an item the player can add, it holds Add
 * to Library and Add to playlist…, and the button shows the addition's phase.
 * Once added it keeps the library item's menu. A saved item has a More only
 * with `showSaved` or `extraItems`.
 */
export function PlayerItemMore({
  item,
  onNavigate,
  membership,
  showSaved = false,
  showFeedback = true,
  extraItems = [],
}: {
  item: PlaybackLibraryItem
  onNavigate?: () => void
  membership: PlayerLibraryMembership
  showSaved?: boolean
  /** False for a second copy of a More shown elsewhere with the feedback. */
  showFeedback?: boolean
  extraItems?: readonly DetailMenuItem[]
}) {
  const save = useContext(PlayerLibraryContext)
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const queuedId = playerQueuedTrackToRead(item, membership)
  const queuedDetail = useQuery({
    ...trackDetailOptions(apiBaseUrl, queuedId ?? ''),
    enabled: queuedId !== undefined,
  })
  const queued =
    queuedId && queuedDetail.data
      ? { id: queuedId, inLibrary: queuedDetail.data.inLibrary ?? true }
      : undefined
  const identity = playerItemIdentity(item, membership, queued)
  const { add: missing, mediaItemId, spotify } = identity
  const target = {
    kind: item.kind,
    catalogId: missing?.catalogId ?? mediaItemId,
    externalId: missing?.externalId ?? item.catalog[0]?.externalId,
  }
  const match = playbackItemMembership(item, membership.data)
  const confirmed =
    membership.unresolved ||
    (match.status !== 'saved' && match.status !== 'missing')
      ? undefined
      : match.status === 'saved'
  const receipt = useLibraryAddition(
    target,
    item.parent?.inLibrary ?? queued?.inLibrary ?? confirmed,
  )
  const committedId = receipt?.committedId
  const libraryId = playerMenuLibraryId({
    committedId,
    identity,
    parentInLibrary: item.parent?.inLibrary,
    queuedPending: queuedId !== undefined && !queued,
  })
  if (
    !missing &&
    !committedId &&
    !extraItems.length &&
    !(showSaved && libraryId)
  )
    return null
  const addition =
    missing && !committedId
      ? {
          add: () => existingLibraryAddition(client, target) ?? save(missing),
          feedback: showFeedback ? receipt?.feedback : undefined,
          disabled: !showFeedback && receipt?.feedback?.phase === 'pending',
        }
      : undefined
  return (
    <ItemMore
      library={playlistLibraries[item.kind]}
      onNavigate={onNavigate}
      item={{
        id:
          libraryId ?? (item.kind === 'album' ? missing?.catalogId : undefined),
        title: item.title,
      }}
      addition={addition}
      spotifyItemId={spotify?.spotifyItemId}
      spotifyTrackId={spotify?.spotifyTrackId}
      extraItems={extraItems}
      variant="ghost"
    />
  )
}
