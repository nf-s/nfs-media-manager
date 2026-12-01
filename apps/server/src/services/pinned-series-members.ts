import type { z } from 'zod'
import { SeriesMemberMatchSchema } from '@repo/schemas/musicbrainz-series-directory'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { seriesCollectionScope, typedSeriesMember } from '@/schemas/db'
import { requireMusicBrainzSeries } from './musicbrainz-series-directory'
import { HTTPException } from 'hono/http-exception'
import { coreSeriesCoverArtUrl } from '@repo/schemas/musicbrainz-series-directory'
import { MusicBrainzCoreAlbumPinSchema } from '@repo/schemas/musicbrainz-core'
import type {
  SeriesMember,
  SeriesMemberRosterPage,
  SeriesMembersPageSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  readScopedSeriesRankMatches,
  readSeriesRankMatches,
  readSeriesRankVetoesForScopes,
  type SeriesExactOwners,
  seriesRankMemberKey,
} from './musicbrainz-series-rank-matches'
import { readVerifiedCollectionAlbumScopes } from './musicbrainz-series-saved-albums'
import {
  pinnedSeriesRosterReader,
  readPinnedSeriesRosterPage,
} from './pinned-series-roster'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { exactEditionAlbums } from './album-series-identities'
import { currentTypedSeriesLinks } from './typed-series-import'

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
  const series = await requireMusicBrainzSeries(seriesId)
  if (!['release_group', 'release'].includes(series.entityType)) {
    const [header] = await db
      .select()
      .from(seriesCollectionScope)
      .where(
        and(
          eq(seriesCollectionScope.seriesId, series.id),
          eq(seriesCollectionScope.mirrorCommit, series.revision),
          eq(seriesCollectionScope.eligible, true),
        ),
      )
    if (header?.importedRevision && header.importedAt) {
      const start = (page - 1) * 50
      if (page > 1 && start >= header.sourceCount)
        throw new HTTPException(404, { message: 'Series page unavailable' })
      const stored = await db
        .select()
        .from(typedSeriesMember)
        .where(eq(typedSeriesMember.seriesId, series.id))
        .orderBy(asc(typedSeriesMember.ordinal))
        .limit(50)
        .offset(start)
      if (stored.length !== Math.min(50, header.sourceCount - start))
        throw new HTTPException(503, {
          message: 'Imported series page is incomplete',
        })
      const current = await currentTypedSeriesLinks(db, stored)
      const members = SeriesMemberMatchSchema.array().parse(
        current.map((m) => ({
          id: m.entityId,
          relationId: m.relationId,
          entityType: m.entityType,
          title: m.title,
          artist: m.artistCredit,
          number: m.number,
          sourceOrder: m.linkOrder,
          sourcePosition: m.ordinal,
          ended: m.ended,
          savedAlbumId: null,
          matchId: null,
          localTrackId: m.localTrackId ?? undefined,
          localArtistId: m.localArtistId ?? undefined,
        })),
      )
      return {
        seriesId,
        page,
        pageSize: 50,
        total: header.sourceCount,
        revision: header.importedRevision,
        snapshotDate: series.snapshotDate,
        members,
      }
    }
  }
  const { roster, revision, snapshotDate } =
    await pinnedSeriesRosterReader(series)(page)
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
  const [resolved] = await resolvePinnedSeriesScopes(
    [{ ...series, members, page }],
    true,
  )
  return resolved ?? []
}

export async function resolvePinnedSeriesScopes(
  scopes: readonly {
    id: string
    collectionId: string | null
    members: SeriesMemberRosterPage['members']
    page: number
  }[],
  singlePage = false,
  exactOwners?: SeriesExactOwners,
) {
  const requests = scopes.map((scope) => ({
    ...scope,
    groups: scope.members.filter(
      (member) => member.entityType === 'release_group',
    ),
  }))
  const wantedEditions = new Map<
    string,
    SeriesMemberRosterPage['members'][number]
  >()
  for (const { members } of scopes) {
    for (const member of members)
      if (member.entityType === 'release') wantedEditions.set(member.id, member)
  }
  const [saved, editions] = await Promise.all([
    readVerifiedCollectionAlbumScopes(
      requests.flatMap(({ collectionId, groups }) =>
        collectionId
          ? [{ collectionId, groupIds: groups.map(({ id }) => id) }]
          : [],
      ),
    ),
    exactEditionAlbums([...wantedEditions.values()]),
  ])
  const rankRequests = requests.map(({ id, collectionId, page, groups }) => ({
    seriesId: id,
    collectionId,
    page,
    members: groups.filter(
      (member) => !(collectionId && saved.get(collectionId)?.has(member.id)),
    ),
  }))
  const first = rankRequests[0]
  const [vetoes, rankMatches] = await Promise.all([
    readSeriesRankVetoesForScopes(
      requests.map(({ id }) => id),
      [
        ...new Set(
          [...saved.values()].flatMap((byGroup) => [...byGroup.keys()]),
        ),
      ],
    ),
    singlePage && first
      ? first.members.length
        ? readSeriesRankMatches(
            first.seriesId,
            first.members,
            first.page,
            first.collectionId,
          ).then((rank) => [rank])
        : []
      : readScopedSeriesRankMatches(rankRequests, exactOwners),
  ])
  const vetoBySeries = new Map<string, typeof vetoes>()
  for (const veto of vetoes) {
    const rows = vetoBySeries.get(veto.seriesId) ?? []
    rows.push(veto)
    vetoBySeries.set(veto.seriesId, rows)
  }
  return requests.map(({ id, collectionId, members }, index) => {
    const local = collectionId ? saved.get(collectionId) : undefined
    return members.map((member) => {
      const group = member.entityType === 'release_group' ? member.id : null
      const rank =
        group && !local?.has(group)
          ? rankMatches[index]?.get(seriesRankMemberKey(member))
          : undefined
      const { uniqueCreditTitle: _uniqueCreditTitle, ...source } = member
      const savedGroup = group ? local?.get(group) : undefined
      const directVeto =
        savedGroup &&
        vetoBySeries
          .get(id)
          ?.some(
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
  })
}
