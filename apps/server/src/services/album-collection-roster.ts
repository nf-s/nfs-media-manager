import { and, eq, inArray, sql } from 'drizzle-orm'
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
  type SeriesMember,
} from '@repo/schemas/musicbrainz-series-directory'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { toIsoString } from '@/lib/media-utils'
import { album, mediaItem } from '@/schemas/db'
import { albumAddedDateExpression } from './album-added-dates'
import { catalogScopeCondition } from './catalog-scope'
import { loadAlbums } from './media'
import {
  readCollectionRosterWindow,
  type RosterEntry,
} from './collection-roster-window'
import { requireSavedAlbumSeries } from './musicbrainz-series-directory'
import {
  seriesMemberFromRow,
  seriesMemberPageSize,
  seriesMemberRows,
  seriesMemberTotal,
} from './musicbrainz-series-members'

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
  linked: ReadonlyMap<number, SeriesMember>,
  scope: CatalogScopeQuery,
  entries: RosterEntry[],
): Promise<AlbumCollectionRosterPage['items']> {
  const members = entries.flatMap((entry) => {
    const member = linked.get(entry.member.relationId)
    return member ? [{ entry, member }] : []
  })
  const ids = [
    ...new Set(members.flatMap(({ member }) => member.savedAlbumId ?? [])),
  ]
  const local = ids.length ? await rosterLocalAlbums(ids, scope) : undefined
  const sourceOnlyInScope =
    scope.libraryScope !== 'library' &&
    (!discoveryOperations(scope).length ||
      scope.discoverySourceMode === 'exclude')

  return members.flatMap(({ entry, member }) => {
    const details = member.savedAlbumId
      ? local?.get(member.savedAlbumId)
      : undefined
    if (!(details?.inScope ?? sourceOnlyInScope)) return []
    const localDate = toIsoString(details?.releaseDate)
    const partialReleaseDate = localDate
      ? partialCoreAlbumDate(localDate, details?.coreAlbum)
      : member.releaseDate && member.releaseDate.length < 10
        ? member.releaseDate
        : undefined
    return [
      {
        id: `${member.entityType}:${member.id}:${member.relationId}`,
        position: entry.ordinal,
        title: member.title,
        artists: member.artist ? [member.artist] : [],
        artworkUrl: details?.artworkUrl ?? coreSeriesCoverArtUrl(member),
        releaseDate: localDate ?? coreSeriesMemberDate(member),
        partialReleaseDate,
        durationSec: details?.durationSec ?? null,
        source: details?.source ?? 'MusicBrainz',
        dateAdded: toIsoString(details?.dateAdded),
        seriesMember: details
          ? member
          : {
              ...member,
              savedAlbumId: null,
              matchId: null,
              matchReason: undefined,
            },
        // Read for the returned page alone (`withBrowseItems`).
        browseItem: null,
      },
    ]
  })
}

/** Each saved member's Albums Browse item, read in one call for the page. */
async function withBrowseItems(
  page: AlbumCollectionRosterPage,
): Promise<AlbumCollectionRosterPage> {
  const ids = [
    ...new Set(
      page.items.flatMap((row) => row.seriesMember.savedAlbumId ?? []),
    ),
  ]
  const items = new Map(
    (await loadAlbums(ids, undefined)).map((item) => [item.id, item]),
  )
  return {
    ...page,
    items: page.items.map((row) => ({
      ...row,
      browseItem: row.seriesMember.savedAlbumId
        ? (items.get(row.seriesMember.savedAlbumId) ?? null)
        : null,
    })),
  }
}

export async function getAlbumCollectionRoster(
  collectionId: string,
  query: AlbumCollectionRosterQuery,
) {
  const series = await requireSavedAlbumSeries(collectionId)
  const sourceTotal = await seriesMemberTotal(series.id)
  const scope = { ...query, libraryScope: query.libraryScope ?? 'all' }
  // Members of the pages read so far, with their links, by relationship.
  const linked = new Map<number, SeriesMember>()
  const result = await readCollectionRosterWindow({
    query,
    sourceTotal,
    readPage: async (page) => {
      const members = (await seriesMemberRows(series.id, page)).map(
        seriesMemberFromRow,
      )
      if (
        members.length !==
        Math.min(
          seriesMemberPageSize,
          sourceTotal - (page - 1) * seriesMemberPageSize,
        )
      )
        throw new ServerError({
          statusCode: 409,
          message: 'The series changed while it was read',
        })
      for (const member of members) linked.set(member.relationId, member)
      return members
    },
    resolveRows: (_page, entries) => resolveRosterRows(linked, scope, entries),
  })
  return AlbumCollectionRosterPageSchema.parse(await withBrowseItems(result))
}
