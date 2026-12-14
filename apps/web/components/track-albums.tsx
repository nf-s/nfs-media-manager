'use client'

import { ReadButton } from '@/components/read-button'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { TrackAppearancesSchema } from '@repo/schemas/catalog'
import type { TrackDetail } from '@repo/schemas/tracks'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { List } from '@repo/ui/components/ds/list-row'
import { fetchApiData } from '@/utils/api'
import { MediaListRow } from './media-browse-views'
import { AlbumReferencePlayButton } from './play-controls'
import { useConfig } from './providers'
import {
  TrackAlbumReferenceLink,
  TrackSpotifyReleaseNotice,
  type useTrackAlbumAddition,
} from './track-album-notices'

/**
 * The albums that hold the track, in the Albums Browse list row. The
 * album it was recorded for comes first, with its Add to Library action.
 */
export default function TrackAlbums({
  item,
  albumAddition,
  more,
}: {
  item: TrackDetail
  albumAddition: ReturnType<typeof useTrackAlbumAddition>
  more?: ReactNode
}) {
  const { apiBaseUrl } = useConfig()
  const query = useQuery({
    queryKey: ['track', item.id, 'appearances'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/catalog/${encodeURIComponent(item.id)}/appearances`,
        TrackAppearancesSchema,
        { signal },
      ),
  })
  const albums = (query.data?.items ?? []).flatMap((row) =>
    row.kind === 'album' ? [row] : [],
  )
  const primary = albums.find(
    (row) =>
      row.id === albumAddition.catalogId ||
      (!albumAddition.releaseDecision &&
        albumAddition.exactId &&
        row.spotifyAlbumId === albumAddition.exactId),
  )
  const ordered = primary
    ? [primary, ...albums.filter((row) => row !== primary)]
    : albums
  // The recorded album outside the catalogue, opened through Spotify.
  const recordedRelease =
    !primary && (albumAddition.openBySpotify || albumAddition.releaseDecision)
      ? albumAddition.name
      : null
  if (
    query.isSuccess &&
    !ordered.length &&
    !recordedRelease &&
    !albumAddition.error &&
    !albumAddition.releaseConflict &&
    !albumAddition.releaseDecision
  )
    return null
  return (
    <Section title="Albums" aside={more}>
      {(ordered.length > 0 || recordedRelease) && (
        <List compact>
          {recordedRelease && (
            <MediaListRow
              item={{
                kind: 'album',
                title: recordedRelease,
                artworkUrl: item.artworkUrl,
              }}
              play={null}
              by={
                <TrackAlbumReferenceLink item={item} addition={albumAddition}>
                  Recorded album
                </TrackAlbumReferenceLink>
              }
              action={albumAddition.action}
            />
          )}
          {ordered.map((row) => (
            <MediaListRow
              key={row.id}
              item={{
                kind: 'album',
                id: row.id,
                title: row.title,
                artworkUrl: row === primary ? item.artworkUrl : null,
              }}
              play={<AlbumReferencePlayButton id={row.id} title={row.title} />}
              by={row === primary ? 'Recorded album' : 'Album'}
              action={row === primary ? albumAddition.action : undefined}
            />
          ))}
        </List>
      )}
      {query.isPending && <Skeleton />}
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton variant="link" size="xs" read={() => query.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load the track&apos;s albums.
        </Notice>
      )}
      <TrackSpotifyReleaseNotice
        key={albumAddition.exactId}
        item={item}
        addition={albumAddition}
      />
      {albumAddition.error && (
        <Notice tone="danger">{albumAddition.error}</Notice>
      )}
    </Section>
  )
}
