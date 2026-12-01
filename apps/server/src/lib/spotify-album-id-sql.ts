import { sql, type SQLWrapper } from 'drizzle-orm'
import { spotifyAlbumUrlPattern } from '@repo/schemas/spotify-album-address'

/** SQL counterpart of spotifyAlbumId for indexed local owner lookups. */
export function spotifyAlbumIdSql(value: SQLWrapper) {
  return sql<
    string | null
  >`coalesce(substring(${value} from '^(?:spotify:album:)?([A-Za-z0-9]{22})$'),
    substring(${value} from ${sql.raw("'" + spotifyAlbumUrlPattern + "'")}))`
}

/** Older imports keep Spotify IDs under their source provider with type `spotify`. */
export function spotifyAlbumReferenceSql(
  provider: SQLWrapper,
  referenceType: SQLWrapper,
  includeLegacy = false,
) {
  return includeLegacy
    ? sql`(${referenceType} = 'spotify' or (${provider} = 'spotify' and ${referenceType} in ('album','spotify_album')))`
    : sql`(${provider} = 'spotify' and ${referenceType} in ('spotify','album','spotify_album'))`
}
