'use client'

import { useSearchParams } from 'next/navigation'
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { z } from 'zod'
import {
  SeriesMembersPageSchema,
  SeriesMembersQuerySchema,
  type SeriesMember,
} from '@repo/schemas/musicbrainz-series-directory'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import { EMPTY_VALUE, formatItemCount, formatCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import {
  seriesAlbumMemberDestination,
  seriesMemberHref,
} from '@/utils/musicbrainz-series'
import { DetailLink } from './detail-link'
import { useConfig } from './providers'
import { SecondaryCellDetails, SecondaryTableToolbar } from './secondary-table'

const entityLabels: Record<SeriesMember['entityType'], string> = {
  release_group: 'Release group',
  release: 'Release',
  recording: 'Recording',
  artist: 'Artist',
  work: 'Work',
  event: 'Event',
  series: 'Series',
}
const undoResponse = z.object({ undone: z.boolean() })
const membersEndpoint = (id: string) =>
  `/api/v1/musicbrainz-core/series/${encodeURIComponent(id)}/members`
const queryKey = (id: string) => ['musicbrainz-series-members', id]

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
          {member.savedAlbumId && (
            <p>
              {member.matchReason ??
                (member.entityType === 'release'
                  ? 'The saved MusicBrainz release ID matches.'
                  : 'The saved MusicBrainz release-group ID matches.')}
            </p>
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

function UndoSeriesMatch({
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
        client.invalidateQueries({ queryKey: queryKey(seriesId) }),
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

function AlbumMatch({
  seriesId,
  member,
}: {
  seriesId: string
  member: SeriesMember
}) {
  const { matchId, matchReason, savedAlbumId } = member
  if (member.entityType !== 'release_group' && member.entityType !== 'release')
    return member.localArtistId
      ? 'Linked artist'
      : member.localTrackId
        ? 'Linked track'
        : EMPTY_VALUE
  return (
    <>
      <span>{savedAlbumId ? 'Linked album' : 'Match open'}</span>
      {matchReason && <div>{matchReason}</div>}
      {matchId && (
        <UndoSeriesMatch
          seriesId={seriesId}
          matchId={matchId}
          albumId={savedAlbumId}
        />
      )}
      <div>
        <a href={seriesMemberHref(member)}>MusicBrainz source</a>
      </div>
    </>
  )
}

export function MusicBrainzSeriesMembers({ id }: { id: string }) {
  const { apiBaseUrl } = useConfig()
  const params = useSearchParams()
  const page =
    SeriesMembersQuerySchema.safeParse({
      page: params.get('page') ?? undefined,
    }).data?.page ?? 1
  const query = useQuery({
    queryKey: [...queryKey(id), page],
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        membersEndpoint(id) + '?page=' + page,
        SeriesMembersPageSchema,
        { signal },
      ),
  })
  const list = query.data
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1
  function change(nextPage: number) {
    const url = new URL(window.location.href)
    if (nextPage === 1) url.searchParams.delete('page')
    else url.searchParams.set('page', String(nextPage))
    window.history.pushState(null, '', url)
  }
  return (
    <Section
      title="Complete source list"
      note={
        list
          ? formatItemCount(list.total, { one: 'entry', other: 'entries' })
          : undefined
      }
      busy={query.isFetching}
    >
      {query.isError ? (
        <Notice
          tone="danger"
          action={
            <Button size="sm" onClick={() => void query.refetch()}>
              Retry
            </Button>
          }
        >
          Could not load the complete source list.
        </Notice>
      ) : !list ? (
        <Notice>Loading source list…</Notice>
      ) : list.total === 0 ? (
        <Notice>No entries in this snapshot.</Notice>
      ) : (
        <>
          {pages > 1 && (
            <SecondaryTableToolbar
              filters={
                <>
                  <Button
                    size="sm"
                    disabled={page <= 1 || query.isPlaceholderData}
                    onClick={() => change(page - 1)}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    disabled={page >= pages || query.isPlaceholderData}
                    onClick={() => change(page + 1)}
                  >
                    Next
                  </Button>
                </>
              }
              count={`Page ${formatCount(list.page)} of ${formatCount(pages)}`}
            />
          )}
          <Table aria-label="MusicBrainz source entries" rows="two">
            <TableHeader>
              <TableRow>
                <TableHead>Title and artist</TableHead>
                <TableHead>Series position</TableHead>
                <TableHead>Source number</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Local match</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.members.map((member, index) => {
                const album =
                  member.entityType === 'release_group' ||
                  member.entityType === 'release'
                const destination = album
                  ? seriesAlbumMemberDestination(id, member, list.page)
                  : undefined
                return (
                  <TableRow key={`${member.entityType}:${member.relationId}`}>
                    <TableCell>
                      {destination ? (
                        <DetailLink
                          kind={destination.kind}
                          id={destination.id}
                          view={destination.detailView}
                          workspaceLabel={member.title}
                        >
                          {member.title}
                        </DetailLink>
                      ) : member.localTrackId || member.localArtistId ? (
                        <DetailLink
                          kind={member.localTrackId ? 'track' : 'artist'}
                          id={member.localTrackId ?? member.localArtistId ?? ''}
                        >
                          {member.title}
                        </DetailLink>
                      ) : member.entityType === 'series' ? (
                        <a
                          href={'/collections/musicbrainz-series/' + member.id}
                        >
                          {member.title}
                        </a>
                      ) : (
                        <a href={seriesMemberHref(member)}>{member.title}</a>
                      )}
                      {member.artist && (
                        <div className="ds-muted" title={member.artist}>
                          {member.artist}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      {formatCount(
                        member.sourcePosition ??
                          (list.page - 1) * list.pageSize + index + 1,
                      )}
                    </TableCell>
                    <TableCell>{member.number ?? EMPTY_VALUE}</TableCell>
                    <TableCell>
                      {entityLabels[member.entityType]}
                      {member.ended && ' · Ended'}
                    </TableCell>
                    <TableCell>
                      <AlbumMatch seriesId={id} member={member} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </>
      )}
    </Section>
  )
}
