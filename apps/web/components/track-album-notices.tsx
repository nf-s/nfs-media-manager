'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { LibraryChange } from '@repo/schemas/library-changes'
import type { CatalogMembershipInput } from '@repo/schemas/manual-add'
import type { TrackDetail } from '@repo/schemas/tracks'
import { SpotifyAlbumReferenceResultSchema } from '@repo/schemas/spotify-album-reference'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { formatCount } from '@repo/ui/lib/format'
import { useCatalogMembership } from '@/hooks/use-catalog-membership'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
} from '@/hooks/use-library-addition'
import { fetchApiData } from '@/utils/api'
import { libraryChangesKey, loadLibraryChanges } from '@/utils/library-changes'
import {
  invalidateManualMediaAddition,
  rememberManualMediaAddition,
} from '@/utils/manual-media-add'
import {
  conflictingSpotifyRelease,
  spotifyReleaseChangeQuery,
  spotifyReleaseConflict,
} from '@/utils/spotify-release-review'
import {
  describeScrobbledAlbum,
  describeUnlistedAlbum,
  trackAlbumName,
  trackAlbumReference,
} from '@/utils/track-album-notices'
import { DetailLink } from './detail-link'
import { ItemMore } from './item-more'
import { errorMessage } from './lastfm-sync'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import ServiceIconLinks from './service-icon-links'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'
import {
  SpotifyReleaseChangeNotice,
  SpotifyReleaseReviewAction,
} from './spotify-release-review'

/** Overview and Sources share the add result while the track detail stays open. */
export function useTrackAlbumAddition(item: TrackDetail) {
  const { apiBaseUrl } = useConfig()
  const announceAddition = useAnnounceLibraryAddition()
  const client = useQueryClient()
  const reference = trackAlbumReference(item)
  const { exactId, album, openBySpotify } = reference
  const identities: CatalogMembershipInput['items'] = exactId
    ? [{ mediaType: 'album', externalId: exactId }]
    : []
  const membership = useCatalogMembership(identities)
  const matched = membership.data?.items.find(
    (entry) => entry.mediaType === 'album' && entry.externalId === exactId,
  )
  const exact = matched?.mediaType === 'album' ? matched : undefined
  const releaseDecision = exact?.releaseDecision
  const target = {
    kind: 'album',
    catalogId: releaseDecision?.targetId ?? album?.id,
    externalId: releaseDecision ? null : exactId,
  }
  const receipt = useLibraryAddition(
    target,
    releaseDecision ? Boolean(exact?.mediaItemId) : album?.inLibrary,
  )
  const feedback = receipt?.feedback
  const name = releaseDecision?.targetTitle ?? trackAlbumName(item, reference)
  const add = useMutation({
    retry: false,
    mutationFn: (spotifyAlbumId: string) =>
      saveLibraryAddition(
        client,
        target,
        async () =>
          (
            await fetchApiData(
              apiBaseUrl,
              '/api/v1/catalog/spotify-album-reference',
              SpotifyAlbumReferenceResultSchema,
              {
                method: 'POST',
                errorData: spotifyReleaseConflict,
                body: JSON.stringify({
                  trackId: item.id,
                  spotifyAlbumId,
                  add: true,
                }),
              },
            )
          ).mediaItemId,
      ),
    onSuccess: (id, externalId) => {
      rememberManualMediaAddition(client, 'album', externalId, id)
      if (name) announceAddition('album', name)
      void invalidateManualMediaAddition(client, 'album')
    },
  })
  const addedId =
    add.isSuccess &&
    add.variables === exactId &&
    (!releaseDecision || releaseDecision.targetId === add.data)
      ? add.data
      : null
  const savedId =
    addedId ??
    receipt?.committedId ??
    exact?.mediaItemId ??
    (releaseDecision || album?.inLibrary === false ? null : (album?.id ?? null))
  const unlisted = releaseDecision || album?.id === savedId ? null : savedId
  const catalogId = releaseDecision?.targetId ?? savedId ?? album?.id ?? null
  const saved = Boolean(savedId)
  const failure = add.isError && add.variables === exactId ? add.error : null
  const needsReview =
    failure && exactId && conflictingSpotifyRelease(failure) === exactId
  const error =
    failure && !needsReview
      ? errorMessage(failure, 'Could not add album.')
      : null
  const canAdd =
    membership.isSuccess &&
    !membership.isFetching &&
    !saved &&
    exact?.mediaItemId === null &&
    !exact.ambiguous
  // Once added here, the album keeps its More menu, now the library album's.
  const libraryAction =
    name && (canAdd || add.isPending || addedId || receipt?.committedId) ? (
      <ItemMore
        library="albums"
        item={{ id: savedId ?? undefined, title: name }}
        variant="ghost"
        addition={
          saved || !exactId
            ? undefined
            : {
                add: () =>
                  existingLibraryAddition(client, target) ??
                  add.mutateAsync(exactId),
                feedback,
                disabled: !canAdd,
              }
        }
      />
    ) : undefined
  const action =
    exactId &&
    name &&
    (!album || album.inLibrary === false || releaseDecision) ? (
      <span className="ds-actions">
        <ServiceIconLinks
          itemTitle={name}
          links={[
            {
              provider: 'spotify',
              label: 'Spotify',
              url: `https://open.spotify.com/album/${exactId}`,
            },
          ]}
        />
        {libraryAction}
      </span>
    ) : (
      libraryAction
    )
  return {
    album,
    name,
    unlisted,
    catalogId,
    savedId,
    exactId,
    openBySpotify,
    action,
    showingReceipt: feedback?.phase === 'done',
    error,
    clearAddConflict: needsReview ? add.reset : undefined,
    releaseConflict:
      needsReview || exact?.ambiguous
        ? {
            candidateCount: exact?.releaseConflict?.candidateCount,
            hidden: exact?.releaseConflict?.hidden ?? false,
          }
        : null,
    releaseDecision,
    membershipUpdatedAt: membership.dataUpdatedAt,
  }
}

export function TrackAlbumReferenceLink({
  item,
  addition,
  children,
}: {
  item: TrackDetail
  addition: ReturnType<typeof useTrackAlbumAddition>
  children: ReactNode
}) {
  if (addition.openBySpotify && !addition.releaseDecision)
    return (
      <SpotifyAlbumReferenceLink
        trackId={item.id}
        spotifyAlbumId={addition.exactId}
        catalogId={addition.savedId}
      >
        {children}
      </SpotifyAlbumReferenceLink>
    )
  return addition.catalogId ? (
    <DetailLink kind="album" id={addition.catalogId}>
      {children}
    </DetailLink>
  ) : (
    children
  )
}

/** The exact Spotify release warning, decision and Undo shared by Overview and Sources. */
export function TrackSpotifyReleaseNotice({
  item,
  addition,
}: {
  item: TrackDetail
  addition: ReturnType<typeof useTrackAlbumAddition>
}) {
  const { apiBaseUrl } = useConfig()
  const [saved, setSaved] = useState<{
    change: LibraryChange
    membershipAt: number
  }>()
  const justSaved =
    saved?.membershipAt === addition.membershipUpdatedAt
      ? saved.change
      : undefined
  const { releaseConflict, releaseDecision, exactId } = addition
  const localReceipt =
    justSaved ?? (saved?.change.undoneAt ? saved.change : undefined)
  const changeId = releaseDecision?.changeId ?? localReceipt?.id
  const changeQuery = spotifyReleaseChangeQuery(changeId ?? '')
  const history = useQuery({
    queryKey: libraryChangesKey(changeQuery),
    enabled: Boolean(changeId),
    queryFn: ({ signal }) =>
      loadLibraryChanges(apiBaseUrl, changeQuery, signal),
  })
  const change =
    (justSaved?.id === changeId ? justSaved : undefined) ??
    history.data?.items.find(({ id }) => id === changeId) ??
    (localReceipt?.id === changeId ? localReceipt : undefined)
  const target = releaseDecision
    ? { id: releaseDecision.targetId, title: releaseDecision.targetTitle }
    : localReceipt?.target
  const result = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (justSaved) result.current?.focus({ preventScroll: true })
  }, [justSaved])
  function remember(change: LibraryChange) {
    setSaved({ change, membershipAt: addition.membershipUpdatedAt })
  }
  const count = releaseConflict?.candidateCount
  const hidden = releaseConflict?.hidden && count === 1
  return (
    <>
      {target && (
        <div ref={result} tabIndex={-1}>
          <SpotifyReleaseChangeNotice
            change={change}
            changeId={changeId}
            target={target}
            onChanged={remember}
          />
          {history.isError && (
            <Notice tone="attention">Could not load Undo.</Notice>
          )}
        </div>
      )}
      {releaseConflict &&
        exactId &&
        (addition.clearAddConflict || !target || change?.undoneAt) && (
          <Notice
            tone="attention"
            action={
              <SpotifyReleaseReviewAction
                key={exactId}
                spotifyAlbumId={exactId}
                trackId={addition.clearAddConflict ? undefined : item.id}
                label={hidden ? 'Review hidden album' : undefined}
                onSaved={(change) => {
                  addition.clearAddConflict?.()
                  remember(change)
                }}
              />
            }
          >
            {hidden
              ? 'The matching album is hidden.'
              : count !== undefined && count > 1
                ? `${formatCount(count)} albums match this Spotify release.`
                : 'More than one catalog record matches this Spotify release.'}
          </Notice>
        )}
    </>
  )
}

/** Shows the release and any library albums counting scrobbles from this track. */
export function TrackAlbumNotices({
  item,
  addition,
}: {
  item: TrackDetail
  addition: ReturnType<typeof useTrackAlbumAddition>
}) {
  const {
    album,
    name,
    unlisted,
    action,
    error,
    openBySpotify,
    catalogId,
    savedId,
    showingReceipt,
  } = addition
  const unlistedText = describeUnlistedAlbum(name)
  const showRelease =
    Boolean(name) && (showingReceipt || !album || album.id !== savedId)
  if (
    !showRelease &&
    !error &&
    !addition.releaseConflict &&
    !addition.releaseDecision &&
    item.scrobbledAlbums.length === 0
  )
    return null
  return (
    <Section title="Album">
      {showRelease && (
        <Notice tone={unlisted ? 'attention' : undefined} action={action}>
          {unlisted ? (
            <>
              {unlistedText.before}
              <TrackAlbumReferenceLink item={item} addition={addition}>
                {unlistedText.title}
              </TrackAlbumReferenceLink>
              {unlistedText.after}
            </>
          ) : openBySpotify || catalogId ? (
            <TrackAlbumReferenceLink item={item} addition={addition}>
              {name}
            </TrackAlbumReferenceLink>
          ) : (
            `“${name}” has no linked library album.`
          )}
        </Notice>
      )}
      <TrackSpotifyReleaseNotice
        key={addition.exactId}
        item={item}
        addition={addition}
      />
      {error && <Notice tone="danger">{error}</Notice>}
      {item.scrobbledAlbums.map((album) => {
        const text = describeScrobbledAlbum(album.scrobbles)
        return (
          <Notice key={album.id} tone="attention">
            {text.before}
            <DetailLink kind="album" id={album.id}>
              {album.title}
            </DetailLink>
            {text.after}
          </Notice>
        )
      })}
    </Section>
  )
}
