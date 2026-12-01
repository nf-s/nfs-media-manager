import { and, eq, inArray, sql } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import {
  AlbumCollectionRosterPageSchema,
  type AlbumCollectionRosterPage,
  type AlbumCollectionRosterQuery,
} from '@repo/schemas/album-collections'
import {
  discoveryOperations,
  type CatalogScopeQuery,
} from '@repo/schemas/catalog'
import {
  coreSeriesAlbumMetadataKey,
  coreSeriesCoverArtUrl,
  coreSeriesMemberDate,
  partialCoreAlbumDate,
  type SeriesMemberRosterPage,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { toIsoString } from '@/lib/media-utils'
import { album, mediaItem } from '@/schemas/db'
import { albumAddedDateExpression } from './album-added-dates'
import { catalogScopeCondition } from './catalog-scope'
import {
  readCollectionRosterWindow,
  type RosterEntry,
} from './collection-roster-window'
import { requireSavedAlbumSeries } from './musicbrainz-series-directory'
import { seriesRankMemberKey } from './musicbrainz-series-rank-matches'
import { resolvePinnedSeriesMembers } from './pinned-series-members'
import { pinnedSeriesRosterReader } from './pinned-series-roster'

async function rosterLocalAlbums(ids: string[], scope: CatalogScopeQuery) {
  const rows = await db
    .select({
      id: mediaItem.id,
      artworkUrl: mediaItem.artworkUrl,
      releaseDate: mediaItem.releaseDate,
      coreAlbum: sql<unknown>`${mediaItem.metadata}->${coreSeriesAlbumMetadataKey}`,
      durationSec: album.durationSec,
      source: mediaItem.sourceLabel,
      dateAdded:
        sql<Date | null>`case when ${mediaItem.inLibrary} then ${albumAddedDateExpression} end`.mapWith(
          album.dateAdded,
        ),
      inScope: sql<boolean>`${catalogScopeCondition(
        sql`${mediaItem.id}`,
        sql`${mediaItem.inLibrary}`,
        scope,
      )}`,
    })
    .from(mediaItem)
    .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
    .where(
      and(
        inArray(mediaItem.id, ids),
        eq(mediaItem.mediaType, 'album'),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    )
  return new Map(rows.map((row) => [row.id, row]))
}

async function resolveRosterRows(
  series: { id: string; collectionId: string | null },
  scope: CatalogScopeQuery,
  page: number,
  entries: RosterEntry[],
): Promise<AlbumCollectionRosterPage['items']> {
  const members = await resolvePinnedSeriesMembers(
    series,
    entries.map(({ member }) => member),
    page,
  )
  const ids = [
    ...new Set(members.flatMap(({ savedAlbumId }) => savedAlbumId ?? [])),
  ]
  const local = ids.length ? await rosterLocalAlbums(ids, scope) : undefined
  const sourceOnlyInScope =
    scope.libraryScope !== 'library' &&
    (!discoveryOperations(scope).length ||
      scope.discoverySourceMode === 'exclude')

  return members.flatMap((member, index) => {
    const entry = entries[index]
    const details = member.savedAlbumId
      ? local?.get(member.savedAlbumId)
      : undefined
    if (!entry || !(details?.inScope ?? sourceOnlyInScope)) return []
    const localDate = toIsoString(details?.releaseDate)
    const partialReleaseDate = localDate
      ? partialCoreAlbumDate(localDate, details?.coreAlbum)
      : member.releaseDate && member.releaseDate.length < 10
        ? member.releaseDate
        : undefined
    return [
      {
        id: `${member.entityType}:${seriesRankMemberKey(member)}`,
        position: entry.ordinal,
        title: member.title,
        artists: member.artist ? [member.artist] : [],
        artworkUrl: details?.artworkUrl ?? coreSeriesCoverArtUrl(member),
        releaseDate: localDate ?? coreSeriesMemberDate(member),
        partialReleaseDate,
        durationSec: details?.durationSec ?? null,
        source: details?.source ?? 'MusicBrainz Core',
        dateAdded: toIsoString(details?.dateAdded),
        seriesMember: details
          ? member
          : {
              ...member,
              savedAlbumId: null,
              matchId: null,
              matchReason: undefined,
            },
      },
    ]
  })
}

export async function getAlbumCollectionRoster(
  collectionId: string,
  query: AlbumCollectionRosterQuery,
) {
  const series = await requireSavedAlbumSeries(collectionId)
  const read = pinnedSeriesRosterReader(series)
  async function readRoster(page: number): Promise<SeriesMemberRosterPage> {
    try {
      return (await read(page)).roster
    } catch (error) {
      if (!(error instanceof HTTPException)) throw error
      throw new ServerError({
        statusCode: error.status,
        message: error.message,
      })
    }
  }
  const first = await readRoster(1)
  const scope = { ...query, libraryScope: query.libraryScope ?? 'all' }
  const result = await readCollectionRosterWindow({
    query,
    sourceTotal: first.total,
    readPage: async (page) => {
      const roster = page === 1 ? first : await readRoster(page)
      if (roster.total !== first.total)
        throw new ServerError({
          statusCode: 503,
          message: 'The complete MusicBrainz source roster is unavailable',
        })
      return roster.members
    },
    resolveRows: (page, entries) =>
      resolveRosterRows(series, scope, page, entries),
  })
  return AlbumCollectionRosterPageSchema.parse(result)
}
