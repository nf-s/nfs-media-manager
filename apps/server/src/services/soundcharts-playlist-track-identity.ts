import { sql, type SQL } from 'drizzle-orm'
import { spotifyIdPattern } from '@repo/schemas/playback'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { acceptedRecordingReference } from './effective-recording-mbid'

export const acceptedSoundchartsPlaylistReference = sql`${acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)}
  and r.metadata->>'selection' is distinct from 'alternate'
  and r.metadata->>'coreIdentityConflict' is distinct from 'true'`

export function soundchartsSpotifyTargetIsCurrent(id: SQL, spotifyId: SQL) {
  return sql`${spotifyId} ~ ${spotifyIdPattern.source} and not exists (
    select from provider_reference r where r.media_item_id = ${id}
      and r.external_id = ${spotifyId}
      and r.provider = 'spotify'
      and r.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[])
      and (${acceptedSoundchartsPlaylistReference}) is not true)`
}

/** Current local identity of an observed track address, including an owner's exact Spotify choice. */
export function soundchartsPlaylistTrackId(address: SQL) {
  return sql<string | null>`(
    select coalesce(target.id, source.id)
    from media_item source
    left join library_track spotify on source.source_label = 'soundcharts'
      and spotify.media_item_id = source.metadata->'soundchartsSpotifyMatch'->>'targetId'
      and spotify.spotify_track_id = source.metadata->'soundchartsSpotifyMatch'->>'spotifyTrackId'
      and ${soundchartsSpotifyTargetIsCurrent(sql`spotify.media_item_id`, sql`spotify.spotify_track_id`)}
    left join media_item target on target.id = spotify.media_item_id
      and target.media_type = 'track' and target.metadata->>'legacyHidden' is distinct from 'true'
    where source.id = coalesce((select media_item_id from catalog_media_alias where alias_id = ${address}), ${address})
  )`
}
