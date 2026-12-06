import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { artist, mediaCredit, providerReference } from '@/schemas/db'
import {
  catalogReferenceValues,
  newCatalogMediaId,
  provisionalCatalogArtistId,
  writeOutsideCatalogMedia,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import { acceptedSoundchartsPlaylistReference } from './soundcharts-playlist-track-identity'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Shadow = {
  id: string
  media: CatalogMedia
  artists: string[]
}

const ExactOwnerSchema = z.object({
  spotifyId: z.string(),
  id: z.string(),
  accepted: z.boolean(),
})

async function exactOwners(tx: Transaction, spotifyIds: string[]) {
  const ids = sql`${sql.param(spotifyIds)}::text[]`
  const types = sql`${sql.param(spotifyTrackReferenceTypes)}::text[]`
  const { rows } = await tx.execute(sql`
    with claims as (
      select media_item_id, spotify_track_id as spotify_id, true as accepted
      from library_track where spotify_track_id = any(${ids})
      union all
      select r.media_item_id, r.external_id, ${acceptedSoundchartsPlaylistReference}
      from provider_reference r join media_item m on m.id = r.media_item_id
      where r.provider = 'spotify' and r.reference_type = any(${types})
        and r.external_id = any(${ids}) and m.media_type = 'track'
    )
    select claims.spotify_id as "spotifyId", target.id,
      bool_and(claims.accepted and track.media_item_id is not null
        and target.metadata->>'legacyHidden' is distinct from 'true'
        and (track.spotify_track_id is null or track.spotify_track_id = claims.spotify_id)) as accepted
    from claims
    left join catalog_media_alias alias on alias.alias_id = claims.media_item_id
    join media_item target on target.id = coalesce(alias.media_item_id, claims.media_item_id)
    left join library_track track on track.media_item_id = target.id
    group by claims.spotify_id, target.id
  `)
  const owners = new Map<string, string[]>()
  for (const { id, spotifyId, accepted } of ExactOwnerSchema.array().parse(
    rows,
  )) {
    const matching = owners.get(spotifyId) ?? []
    if (accepted) matching.push(id)
    owners.set(spotifyId, matching)
  }
  return owners
}

function listingShadow(entry: SpotifyListingEntry, origin: CatalogOrigin) {
  const { spotifyId, title, unavailableReason } = entry
  if (!spotifyId || !title || unavailableReason) return
  const media: CatalogMedia = {
    kind: 'track',
    provider: 'spotify',
    referenceType: 'track',
    externalId: spotifyId,
    title,
    artworkUrl: entry.artworkUrl,
    durationSec: entry.durationSec,
    albumName: entry.album,
    spotifyAlbumId: entry.spotifyAlbumId,
    spotifyUrl: `https://open.spotify.com/track/${spotifyId}`,
  }
  return { id: newCatalogMediaId(media, origin), media, artists: entry.artists }
}

async function insertShadows(tx: Transaction, shadows: Shadow[]) {
  if (!shadows.length) return []
  // An old deterministic address may still be reserved by a merge or an edit.
  const ids = sql`${sql.param(shadows.map(({ id }) => id))}::text[]`
  const { rows } = await tx.execute(sql`
    select id from media_item where id = any(${ids})
    union
    select alias_id from catalog_media_alias where alias_id = any(${ids})
  `)
  const occupied = new Set(
    z
      .array(z.object({ id: z.string() }))
      .parse(rows)
      .map(({ id }) => id),
  )
  const inserted = shadows.filter(({ id }) => !occupied.has(id))
  await writeOutsideCatalogMedia(tx, inserted)
  const references = inserted.flatMap(
    ({ id, media }) => catalogReferenceValues(id, media) ?? [],
  )
  if (references.length)
    await tx.insert(providerReference).values(references).onConflictDoNothing()

  const credits = inserted.flatMap(({ id, artists }) =>
    artists.map((name, position) => ({
      id: provisionalCatalogArtistId('spotify', id, 'artist', position, name),
      name,
      position,
      recordingId: id,
    })),
  )
  for (let start = 0; start < credits.length; start += 500) {
    const batch = credits.slice(start, start + 500)
    const insertedArtists = await tx
      .insert(artist)
      .values(
        batch.map(({ id, name }) => ({
          id,
          name,
          sortName: name,
          catalogProvider: 'spotify',
        })),
      )
      .onConflictDoNothing()
      .returning({ id: artist.id })
    const merged = new Map<string, string | null>()
    if (insertedArtists.length !== batch.length) {
      const existing = await tx
        .select({ id: artist.id, target: artist.mergedIntoId })
        .from(artist)
        .where(
          inArray(
            artist.id,
            batch.map(({ id }) => id),
          ),
        )
      for (const { id, target } of existing) merged.set(id, target)
    }
    await tx
      .insert(mediaCredit)
      .values(
        batch.map(({ id, position, recordingId }) => ({
          artistId: merged.get(id) ?? id,
          mediaItemId: recordingId,
          role: 'artist',
          billingOrder: position,
        })),
      )
      .onConflictDoNothing()
  }
  return inserted
}

/** Resolve a validated page of occurrences without changing library membership or local metadata. */
export async function observeSpotifyListingRecordings(
  tx: Transaction,
  entries: readonly SpotifyListingEntry[],
  origin: CatalogOrigin,
): Promise<(string | null)[]> {
  const spotifyIds = [
    ...new Set(entries.flatMap(({ spotifyId }) => spotifyId ?? [])),
  ]
  if (!spotifyIds.length) return entries.map(() => null)
  // Share Spotify's uniqueness guard with foreground add and merge operations.
  // The caller commits this page separately after storing its occurrences.
  await lockLibraryTrackWrites(tx)
  const owners = await exactOwners(tx, spotifyIds)
  const shadows = new Map<string, Shadow>()
  for (const entry of entries) {
    const spotifyId = entry.spotifyId
    if (!spotifyId || owners.has(spotifyId) || shadows.has(spotifyId)) continue
    const shadow = listingShadow(entry, origin)
    if (shadow) shadows.set(spotifyId, shadow)
  }
  for (const shadow of await insertShadows(tx, [...shadows.values()])) {
    if (shadow.media.externalId)
      owners.set(shadow.media.externalId, [shadow.id])
  }
  // Keep every position even when more than one occurrence uses the same ID.
  return entries.map(({ spotifyId }) => {
    const exact = spotifyId ? owners.get(spotifyId) : undefined
    return exact?.length === 1 ? (exact[0] ?? null) : null
  })
}
