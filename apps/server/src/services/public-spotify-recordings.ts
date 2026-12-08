import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { artist, providerReference } from '@/schemas/db'
import { resolveArtistIds, writeArtistCredits } from './artist-names'
import {
  catalogReferenceValues,
  newCatalogMediaId,
  provisionalCatalogArtistId,
  writeOutsideCatalogMedia,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import { musicBrainzLocalMarker } from './musicbrainz-id-pass/library'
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
  playback: z.boolean(),
  inferred: z.boolean(),
})
type ExactOwner = z.infer<typeof ExactOwnerSchema>

/**
 * The one owner that plays the ID, when every other accepted owner only holds
 * a reference that a MusicBrainz pass inferred.
 */
function soleOwners(claims: ExactOwner[]) {
  const accepted = claims.filter((claim) => claim.accepted)
  const playback = accepted.filter((claim) => claim.playback)
  const [player] = playback
  if (
    accepted.length > 1 &&
    player &&
    playback.length === 1 &&
    accepted.every((claim) => claim === player || claim.inferred)
  )
    return [player.id]
  return accepted.map(({ id }) => id)
}

async function exactOwners(tx: Transaction, spotifyIds: string[]) {
  const ids = sql`${sql.param(spotifyIds)}::text[]`
  const types = sql`${sql.param(spotifyTrackReferenceTypes)}::text[]`
  const { rows } = await tx.execute(sql`
    with claims as (
      select media_item_id, spotify_track_id as spotify_id, true as accepted, false as inferred
      from library_track where spotify_track_id = any(${ids})
      union all
      select r.media_item_id, r.external_id, ${acceptedSoundchartsPlaylistReference},
        coalesce(r.metadata ? ${musicBrainzLocalMarker}, false)
      from provider_reference r join media_item m on m.id = r.media_item_id
      where r.provider = 'spotify' and r.reference_type = any(${types})
        and r.external_id = any(${ids}) and m.media_type = 'track'
    )
    select claims.spotify_id as "spotifyId", target.id,
      bool_and(claims.accepted and track.media_item_id is not null
        and target.metadata->>'legacyHidden' is distinct from 'true'
        and (track.spotify_track_id is null or track.spotify_track_id = claims.spotify_id)) as accepted,
      coalesce(bool_or(track.spotify_track_id = claims.spotify_id), false) as playback,
      bool_and(claims.inferred) as inferred
    from claims
    left join catalog_media_alias alias on alias.alias_id = claims.media_item_id
    join media_item target on target.id = coalesce(alias.media_item_id, claims.media_item_id)
    left join library_track track on track.media_item_id = target.id
    group by claims.spotify_id, target.id
  `)
  const claims = new Map<string, ExactOwner[]>()
  for (const claim of ExactOwnerSchema.array().parse(rows))
    claims.set(claim.spotifyId, [...(claims.get(claim.spotifyId) ?? []), claim])
  return new Map(
    [...claims].map(([spotifyId, owned]) => [spotifyId, soleOwners(owned)]),
  )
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

  await creditListingArtists(
    tx,
    inserted.flatMap(({ id, media, artists }) =>
      artists.map((name, position) => ({
        recordingId: id,
        name,
        position,
        spotifyAlbumId: media.spotifyAlbumId ?? null,
      })),
    ),
  )
  return inserted
}

/**
 * The provisional artist of a listed name with no library artist. Every track
 * of one Spotify album shares it; a track without an album keeps its own.
 */
export function listingArtistId(credit: ListingCredit) {
  const album = SpotifyIdSchema.safeParse(credit.spotifyAlbumId).data
  return album
    ? provisionalCatalogArtistId(
        'spotify',
        `spotify-album:${album}`,
        'artist',
        0,
        credit.name,
      )
    : provisionalCatalogArtistId(
        'spotify',
        credit.recordingId,
        'artist',
        credit.position,
        credit.name,
      )
}

export type ListingCredit = {
  recordingId: string
  name: string
  position: number
  spotifyAlbumId: string | null
}

/** Credit the library artist of each exact name, else the listing's provisional artist. */
export async function resolveListingArtists(
  tx: Transaction,
  credits: readonly ListingCredit[],
) {
  const library = await resolveArtistIds(
    tx,
    credits.map(({ name }) => name),
    { create: false },
  )
  const provisional = new Map<string, string>()
  for (const credit of credits)
    if (!library.has(credit.name))
      provisional.set(listingArtistId(credit), credit.name)
  return { library, provisional }
}

/** Write provisional listing artists, returning where each one now reads. */
export async function writeListingArtists(
  tx: Transaction,
  provisional: ReadonlyMap<string, string>,
) {
  const rows = [...provisional].map(([id, name]) => ({ id, name }))
  const current = new Map<string, string>()
  const created = new Set<string>()
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500)
    const inserted = await tx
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
    for (const { id } of inserted) created.add(id)
    if (inserted.length !== batch.length) {
      const existing = await tx
        .select({ id: artist.id, target: artist.mergedIntoId })
        .from(artist)
        .where(
          inArray(
            artist.id,
            batch.map(({ id }) => id),
          ),
        )
      for (const { id, target } of existing) if (target) current.set(id, target)
    }
  }
  return { current, created }
}

async function creditListingArtists(
  tx: Transaction,
  credits: readonly ListingCredit[],
) {
  if (!credits.length) return
  const { library, provisional } = await resolveListingArtists(tx, credits)
  const { current } = await writeListingArtists(tx, provisional)
  await writeArtistCredits(
    tx,
    credits.map((credit) => {
      const resolved = library.get(credit.name)
      const id = listingArtistId(credit)
      return {
        mediaItemId: credit.recordingId,
        name: credit.name,
        role: 'artist',
        billingOrder: credit.position,
        artistId: resolved?.artistId ?? current.get(id) ?? id,
        creditedAs: resolved?.creditedAs,
      }
    }),
  )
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
