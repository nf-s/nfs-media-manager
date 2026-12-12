'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import type { SeriesMember } from '@repo/schemas/musicbrainz-series-directory'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { fetchApiData } from '@/utils/api'
import { seriesMemberHref } from '@/utils/musicbrainz-series'
import { useConfig } from './providers'
import { SecondaryCellDetails } from './secondary-table'

const undoResponse = z.object({ undone: z.boolean() })

/** The query key prefix of a series' members table. */
export const seriesMembersKey = (seriesId: string) => [
  'musicbrainz-series-members',
  seriesId,
]

/** A series album member's link state, with its evidence and Undo. */
export function CollectionSeriesMatch({
  seriesId,
  member,
}: {
  seriesId: string
  member: SeriesMember
}) {
  const state = member.savedAlbumId ? 'Linked album' : 'Match open'
  return (
    <SecondaryCellDetails buttonText={state} label={state}>
      {() => (
        <>
          <p>{member.title}</p>
          {member.artist && <p>{member.artist}</p>}
          <a href={seriesMemberHref(member)}>MusicBrainz source</a>
          {member.savedAlbumId && member.matchReason && (
            <p>{member.matchReason}</p>
          )}
          {member.matchId && (
            <UndoSeriesMatch
              seriesId={seriesId}
              matchId={member.matchId}
              albumId={member.savedAlbumId}
            />
          )}
        </>
      )}
    </SecondaryCellDetails>
  )
}

/** Undo one album link of a series member; the series pass then never relinks it. */
export function UndoSeriesMatch({
  seriesId,
  matchId,
  albumId,
}: {
  seriesId: string
  matchId: string
  albumId: string | null
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const undo = useMutation({
    mutationFn: async () => {
      const result = await fetchApiData(
        apiBaseUrl,
        `/api/v1/musicbrainz-series-matches/${encodeURIComponent(matchId)}/undo`,
        undoResponse,
        { method: 'POST' },
      )
      if (!result.undone) throw new Error('Undo was not confirmed')
    },
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: seriesMembersKey(seriesId) }),
        client.invalidateQueries({ queryKey: ['playlists', 'collection'] }),
        client.invalidateQueries({
          queryKey: ['musicbrainz-series-album', seriesId],
        }),
        ...(albumId
          ? [
              client.invalidateQueries({
                queryKey: ['album-collection-memberships', albumId],
              }),
            ]
          : []),
        client.invalidateQueries({
          queryKey: ['album-collection'],
          predicate: ({ queryKey: key }) =>
            key[2] === 'series-roster' && key[3] === seriesId,
        }),
      ]),
  })
  return (
    <Button
      size="xs"
      onClick={() => undo.mutate()}
      disabled={undo.isPending}
      feedback={mutationFeedback(undo, {
        pending: 'Undoing…',
        success: 'Match undone',
        error: 'Could not undo match',
      })}
    >
      Undo match
    </Button>
  )
}
