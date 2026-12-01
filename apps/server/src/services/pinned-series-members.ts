import type { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { coreSeriesCoverArtUrl } from '@repo/schemas/musicbrainz-series-directory'
import { MusicBrainzCoreAlbumPinSchema } from '@repo/schemas/musicbrainz-core'
import type {
  SeriesMember,
  SeriesMemberRosterPage,
  SeriesMembersPageSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  readSeriesRankMatches,
  readSeriesRankVetoes,
  seriesRankMemberKey,
} from './musicbrainz-series-rank-matches'
import { readVerifiedCollectionAlbums } from './musicbrainz-series-saved-albums'
import { readPinnedSeriesRosterPage } from './pinned-series-roster'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { exactEditionAlbums } from './album-series-identities'

export async function readPinnedSeriesAlbum(
  seriesId: string,
  relationId: number,
  page: number,
) {
  const { series, roster, revision, snapshotDate } =
    await readPinnedSeriesRosterPage(seriesId, page)
  const source = roster.members.find(
    (member) =>
      member.relationId === relationId &&
      (member.entityType === 'release' ||
        member.entityType === 'release_group'),
  )
  if (!source)
    throw new HTTPException(404, {
      message: 'Album absent from this series page',
    })
  const [member] = await resolvePinnedSeriesMembers(series, [source], page)
  if (!member)
    throw new HTTPException(404, { message: 'Series member unavailable' })
  let groupId =
    member.entityType === 'release_group' ? member.id : member.groupId
  if (!groupId) {
    // Older roster pages contain the edition MBID only. Resolve its exact
    // group from the same pinned snapshot, never from a title search.
    const edition = await musicBrainzCatalogueLookup()?.('edition:' + member.id)
    const row = edition?.value
    if (
      edition?.snapshotDate === snapshotDate &&
      edition.revision.includes(
        snapshotDate + '-' + series.revision.slice(0, 12),
      ) &&
      isJsonRecord(row) &&
      row.kind === 'edition' &&
      isJsonRecord(row.edition) &&
      row.edition.id === member.id &&
      typeof row.groupId === 'string'
    )
      groupId = row.groupId
  }
  const albumPin =
    MusicBrainzCoreAlbumPinSchema.safeParse({
      groupId,
      releaseId: member.entityType === 'release' ? member.id : undefined,
      revision,
      snapshotDate,
      mirrorCommit: series.revision,
    }).data ?? null
  return {
    series,
    member,
    revision,
    snapshotDate,
    albumPin,
    artworkUrl: coreSeriesCoverArtUrl(member),
  }
}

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
  const [saved, editions] = await Promise.all([
    readVerifiedCollectionAlbums(series.collectionId, groupIds),
    exactEditionAlbums(
      members.filter((member) => member.entityType === 'release'),
    ),
  ])
  const unmatched = groups.filter((member) => !saved.has(member.id))
  const [vetoes, rankMatches] = await Promise.all([
    readSeriesRankVetoes(series.id, [...saved.keys()]),
    unmatched.length
      ? readSeriesRankMatches(series.id, unmatched, page, series.collectionId)
      : undefined,
  ])
  return members.map((member) => {
    const group = member.entityType === 'release_group' ? member.id : null
    const rank =
      group && !saved.has(group)
        ? rankMatches?.get(seriesRankMemberKey(member))
        : undefined
    const { uniqueCreditTitle: _uniqueCreditTitle, ...source } = member
    const savedGroup = group ? saved.get(group) : undefined
    const directVeto =
      savedGroup &&
      vetoes.some(
        (veto) =>
          veto.albumId === savedGroup &&
          veto.groupId === group &&
          (member.relationId === undefined ||
            veto.relationId === member.relationId),
      )
    return {
      ...source,
      savedAlbumId:
        (group
          ? directVeto
            ? null
            : savedGroup
          : member.entityType === 'release'
            ? editions.get(member.id)
            : null) ??
        rank?.albumId ??
        null,
      matchId: rank?.matchId ?? null,
      matchReason: rank?.reason,
    }
  })
}
