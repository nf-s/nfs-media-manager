import type { z } from 'zod'
import type {
  SeriesMember,
  SeriesMemberRosterPage,
  SeriesMembersPageSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  readSeriesRankMatches,
  seriesRankMemberKey,
} from './musicbrainz-series-rank-matches'
import { readVerifiedCollectionAlbums } from './musicbrainz-series-saved-albums'
import { readPinnedSeriesRosterPage } from './pinned-series-roster'

export async function readPinnedSeriesMemberCount(seriesId: string) {
  const { roster } = await readPinnedSeriesRosterPage(seriesId, 1)
  return { total: roster.total }
}

export async function readPinnedSeriesMembers(
  seriesId: string,
  page: number,
): Promise<z.infer<typeof SeriesMembersPageSchema>> {
  const { series, roster, revision, snapshotDate } =
    await readPinnedSeriesRosterPage(seriesId, page)
  return {
    ...roster,
    revision,
    snapshotDate,
    members: await resolvePinnedSeriesMembers(series, roster.members, page),
  }
}

export async function resolvePinnedSeriesMembers(
  series: { id: string; collectionId: string | null },
  members: SeriesMemberRosterPage['members'],
  page: number,
): Promise<SeriesMember[]> {
  const groups = members.filter(
    (member) => member.entityType === 'release_group',
  )
  const groupIds = [...new Set(groups.map((member) => member.id))]
  const saved = await readVerifiedCollectionAlbums(
    series.collectionId,
    groupIds,
  )
  const unmatched = groups.filter((member) => !saved.has(member.id))
  const rankMatches = unmatched.length
    ? await readSeriesRankMatches(
        series.id,
        unmatched,
        page,
        series.collectionId,
      )
    : undefined
  return members.map((member) => {
    const group = member.entityType === 'release_group' ? member.id : null
    const rank =
      group && !saved.has(group)
        ? rankMatches?.get(seriesRankMemberKey(member))
        : undefined
    const { uniqueCreditTitle: _uniqueCreditTitle, ...source } = member
    return {
      ...source,
      savedAlbumId: (group ? saved.get(group) : null) ?? rank?.albumId ?? null,
      matchId: rank?.matchId ?? null,
      matchReason: rank?.reason,
    }
  })
}
