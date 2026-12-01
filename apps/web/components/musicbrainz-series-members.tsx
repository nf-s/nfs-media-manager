'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { z } from 'zod'
import {
  SeriesMemberCountSchema,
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
import { albumHref } from '@/utils/track-browse'
import { useConfig } from './providers'
import { SecondaryTableToolbar } from './secondary-table'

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

export function MusicBrainzSourceListLink({ id }: { id: string }) {
  const { apiBaseUrl } = useConfig()
  const { data } = useQuery({
    queryKey: ['musicbrainz-series-member-count', id],
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        membersEndpoint(id) + '/count',
        SeriesMemberCountSchema,
        { signal },
      ),
  })
  return (
    <Button asChild size="md">
      <Link href={`/collections/musicbrainz-series/${encodeURIComponent(id)}`}>
        View complete source list
        {data
          ? ` (${formatItemCount(data.total, { one: 'entry', other: 'entries' })})`
          : ''}
      </Link>
    </Button>
  )
}

function UndoSeriesMatch({
  seriesId,
  matchId,
}: {
  seriesId: string
  matchId: string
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
    onSuccess: () => client.invalidateQueries({ queryKey: queryKey(seriesId) }),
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

function SavedAlbum({
  seriesId,
  member,
}: {
  seriesId: string
  member: SeriesMember
}) {
  const { matchId, matchReason, savedAlbumId } = member
  if (member.entityType !== 'release_group' && member.entityType !== 'release')
    return EMPTY_VALUE
  if (!savedAlbumId) return 'Match open'
  return (
    <>
      <Link prefetch={false} href={albumHref(savedAlbumId)}>
        Open linked album
      </Link>
      {matchReason && <div>{matchReason}</div>}
      {matchId && <UndoSeriesMatch seriesId={seriesId} matchId={matchId} />}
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
                <TableHead>Rank</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Album match</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.members.map((member) => (
                <TableRow key={`${member.entityType}:${member.relationId}`}>
                  <TableCell>
                    <a
                      href={`https://musicbrainz.org/${member.entityType.replace('_', '-')}/${member.id}`}
                    >
                      {member.title}
                    </a>
                    {member.artist && (
                      <div className="ds-muted" title={member.artist}>
                        {member.artist}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{member.number ?? EMPTY_VALUE}</TableCell>
                  <TableCell>
                    {entityLabels[member.entityType]}
                    {member.ended && ' · Ended'}
                  </TableCell>
                  <TableCell>
                    <SavedAlbum seriesId={id} member={member} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </Section>
  )
}
