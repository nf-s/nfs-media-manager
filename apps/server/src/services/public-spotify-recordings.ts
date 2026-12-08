import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { artist, providerReference } from '@/schemas/db'
import { spotifyAlbumReleaseIds } from './album-library-tracks'
import { resolveArtistIds, writeArtistCredits } from './artist-names'
import {
  findNamedArtistIdentities,
  observeNamedArtistIdentitiesWithoutMerging,
} from './catalog-artist-identities'
import {
  catalogCreditOccurrence,
  catalogReferenceValues,
  newCatalogMediaId,
  observeCatalogOccurrences,
  provisionalCatalogArtistId,
  writeOutsideCatalogMedia,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import { musicBrainzLocalMarker } from './musicbrainz-id-pass/library'
import {
  alignListingArtists,
  type ListingAlbumCredits,
  type ListingCreditedArtist,
  type ListingTrackCredit,
} from './public-spotify-album-credits'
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

/**
 * The album rows, in the library or outside it, that hold each Spotify album
 * ID by reference or address: how many, and the first of them.
 */
export async function spotifyAlbumClaims(
  tx: Pick<Transaction, 'execute'>,
  spotifyAlbumIds: readonly (string | null | undefined)[],
) {
  const albumIds = [
    ...new Set(
      spotifyAlbumIds.flatMap((id) => SpotifyIdSchema.safeParse(id).data ?? []),
    ),
  ]
  if (!albumIds.length) return new Map<string, { id: string; albums: number }>()
  const { rows } = await tx.execute(sql`
    select r.spotify_id as "spotifyAlbumId", min(r.album_id) as id,
      count(distinct r.album_id)::int as albums
    from (${spotifyAlbumReleaseIds()}) r join media_item album on album.id = r.album_id
    where r.spotify_id = any(${sql.param(albumIds)}::text[])
      and album.metadata->>'legacyHidden' is distinct from 'true'
    group by r.spotify_id`)
  return new Map(
    z
      .array(
        z.object({
          spotifyAlbumId: z.string(),
          id: z.string(),
          albums: z.number().int(),
        }),
      )
      .parse(rows)
      .map(({ spotifyAlbumId, ...claim }) => [spotifyAlbumId, claim]),
  )
}

/**
 * The album row, in the library or outside it, that holds each Spotify album
 * ID by reference or address. An ID that more than one album holds has none.
 */
async function listingAlbumOwners(tx: Transaction, shadows: Shadow[]) {
  const claims = await spotifyAlbumClaims(
    tx,
    shadows.map(({ media }) => media.spotifyAlbumId),
  )
  return new Map(
    [...claims].flatMap(
      ([spotifyAlbumId, { id, albums }]): [string, string][] =>
        albums === 1 ? [[spotifyAlbumId, id]] : [],
    ),
  )
}

/** The listed names of a recording, with the MusicBrainz artist each one aligns with. */
export function listingArtistCredits(
  recording: {
    id: string
    spotifyTrackId: string | null | undefined
    spotifyAlbumId: string | null | undefined
  },
  listed: readonly { name: string; position: number }[],
  albumCredits: ListingAlbumCredits,
): ListingArtistCredit[] {
  const answer = recording.spotifyTrackId
    ? albumCredits.get(recording.spotifyTrackId)
    : undefined
  const track =
    answer && answer.spotifyAlbumId === recording.spotifyAlbumId
      ? answer
      : undefined
  const aligned = track
    ? alignListingArtists(
        listed.map(({ name }) => name),
        track.artists,
      )
    : []
  return listed.map(({ name, position }, index) => {
    const artist = aligned[index]
    return {
      recordingId: recording.id,
      name,
      position,
      spotifyAlbumId: recording.spotifyAlbumId ?? null,
      ...(track && artist ? { musicBrainz: { track, artist } } : {}),
    }
  })
}

/** The listed names of a shadow, with the MusicBrainz artist each one aligns with. */
function shadowCredits(
  { id, media, artists }: Shadow,
  albumCredits: ListingAlbumCredits,
): ListingArtistCredit[] {
  return listingArtistCredits(
    {
      id,
      spotifyTrackId: media.externalId,
      spotifyAlbumId: media.spotifyAlbumId,
    },
    artists.map((name, position) => ({ name, position })),
    albumCredits,
  )
}

async function insertShadows(
  tx: Transaction,
  shadows: Shadow[],
  origin: CatalogOrigin,
  albumCredits: ListingAlbumCredits,
) {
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
  const albums = await listingAlbumOwners(
    tx,
    shadows.filter(({ id }) => !occupied.has(id)),
  )
  const inserted = shadows.flatMap((shadow) => {
    if (occupied.has(shadow.id)) return []
    const albumId = shadow.media.spotifyAlbumId
      ? albums.get(shadow.media.spotifyAlbumId)
      : undefined
    // An album ID with a stored album links the track as `spotify-album`.
    return albumId
      ? [{ ...shadow, media: { ...shadow.media, albumId } }]
      : [shadow]
  })
  await writeOutsideCatalogMedia(tx, inserted)
  const references = inserted.flatMap(
    ({ id, media }) => catalogReferenceValues(id, media) ?? [],
  )
  if (references.length)
    await tx.insert(providerReference).values(references).onConflictDoNothing()

  await creditListingArtists(
    tx,
    inserted.flatMap((shadow) => shadowCredits(shadow, albumCredits)),
    origin,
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

/** A listed name, with the MusicBrainz artist it aligns with on its paired track. */
export type ListingArtistCredit = ListingCredit & {
  musicBrainz?: { track: ListingTrackCredit; artist: ListingCreditedArtist }
}

/** How a MusicBrainz artist chose the credited artist row. */
export type MusicBrainzChoice = {
  artistId: string
  chosenBy: 'existing-artist-identity' | 'new-artist-identity'
  spotifyArtistId: string | null
}

/**
 * The artist row each MusicBrainz-aligned name credits: an artist that already
 * holds one of the MusicBrainz artist's Spotify artist IDs or its MBID; else,
 * when no library artist has the listed name, the catalog artist of its one
 * Spotify artist ID, or of its MBID. Nothing is merged and no artist joins the
 * library. A name left out is credited by name.
 */
export async function chooseMusicBrainzArtists(
  tx: Transaction,
  credits: readonly ListingArtistCredit[],
  library: ReadonlyMap<string, unknown>,
) {
  const chosen = new Map<ListingArtistCredit, MusicBrainzChoice>()
  const aligned = credits.flatMap((credit) =>
    credit.musicBrainz ? [{ credit, artist: credit.musicBrainz.artist }] : [],
  )
  if (!aligned.length) return chosen
  // Spotify knows an artist by the listed spelling, MusicBrainz by its own.
  const spotifyNames = new Map<string, string>()
  const mbidNames = new Map<string, string>()
  for (const { credit, artist } of aligned) {
    for (const id of artist.spotifyArtistIds)
      if (!spotifyNames.has(id)) spotifyNames.set(id, credit.name)
    if (!mbidNames.has(artist.mbid)) mbidNames.set(artist.mbid, artist.name)
  }
  const spotify = await findNamedArtistIdentities(tx, 'spotify', spotifyNames)
  const musicBrainz = await findNamedArtistIdentities(
    tx,
    'musicbrainz',
    mbidNames,
  )
  const create: typeof aligned = []
  for (const item of aligned) {
    const { mbid, spotifyArtistIds } = item.artist
    if (
      musicBrainz.blocked.has(mbid) ||
      spotifyArtistIds.some((id) => spotify.blocked.has(id))
    )
      continue
    const holders = new Map<string, string | null>()
    for (const id of spotifyArtistIds) {
      const holder = spotify.identities.get(id)
      if (holder && !holders.has(holder)) holders.set(holder, id)
    }
    const holder = musicBrainz.identities.get(mbid)
    if (holder && !holders.has(holder)) holders.set(holder, null)
    if (holders.size > 1) continue
    const [held] = holders
    if (held)
      chosen.set(item.credit, {
        artistId: held[0],
        chosenBy: 'existing-artist-identity',
        spotifyArtistId: held[1],
      })
    else if (!library.has(item.credit.name)) create.push(item)
  }
  const onlySpotifyId = ({ spotifyArtistIds }: ListingCreditedArtist) =>
    spotifyArtistIds.length === 1 ? spotifyArtistIds[0] : undefined
  const newSpotify = new Map<string, string>()
  const newMusicBrainz = new Map<string, string>()
  for (const { credit, artist } of create) {
    const id = onlySpotifyId(artist)
    if (id) newSpotify.set(id, spotifyNames.get(id) ?? credit.name)
    else
      newMusicBrainz.set(artist.mbid, mbidNames.get(artist.mbid) ?? artist.name)
  }
  // Created as any observation that knows the ID creates it; a batch that
  // would need a merge after all is credited by name instead.
  const createdSpotify = newSpotify.size
    ? await observeNamedArtistIdentitiesWithoutMerging(
        tx,
        'spotify',
        newSpotify,
        new Map(),
      )
    : undefined
  const createdMusicBrainz = newMusicBrainz.size
    ? await observeNamedArtistIdentitiesWithoutMerging(
        tx,
        'musicbrainz',
        newMusicBrainz,
        new Map(),
      )
    : undefined
  for (const { credit, artist } of create) {
    const spotifyArtistId = onlySpotifyId(artist) ?? null
    const artistId = spotifyArtistId
      ? createdSpotify?.get(spotifyArtistId)
      : createdMusicBrainz?.get(artist.mbid)
    if (artistId)
      chosen.set(credit, {
        artistId,
        chosenBy: 'new-artist-identity',
        spotifyArtistId,
      })
  }
  return chosen
}

/** The evidence of a credit MusicBrainz chose, shown with the artist's and the track's discoveries. */
export function musicBrainzCreditOccurrence(
  credit: ListingArtistCredit,
  choice: MusicBrainzChoice,
  origin: CatalogOrigin,
) {
  const track = credit.musicBrainz?.track
  const artist = credit.musicBrainz?.artist
  if (!track || !artist) return []
  return [
    catalogCreditOccurrence(
      { kind: 'artist', id: choice.artistId },
      {
        ...origin,
        details: {
          source: 'musicbrainz-local',
          exportName: track.exportName,
          listedName: credit.name,
          spotifyAlbumId: track.spotifyAlbumId,
          releaseMbid: track.releaseMbid,
          releaseTrackMbid: track.trackMbid,
          pairedBy: track.method,
          artistMbid: artist.mbid,
          spotifyArtistId: choice.spotifyArtistId,
          chosenBy: choice.chosenBy,
        },
      },
      'track',
      credit.recordingId,
      'artist',
      credit.position,
    ),
  ]
}

async function creditListingArtists(
  tx: Transaction,
  credits: readonly ListingArtistCredit[],
  origin: CatalogOrigin,
) {
  if (!credits.length) return
  const { library, provisional } = await resolveListingArtists(tx, credits)
  const chosen = await chooseMusicBrainzArtists(tx, credits, library)
  const named = new Set(
    credits.flatMap((credit) =>
      chosen.has(credit) || library.has(credit.name)
        ? []
        : [listingArtistId(credit)],
    ),
  )
  const { current } = await writeListingArtists(
    tx,
    new Map([...provisional].filter(([id]) => named.has(id))),
  )
  await writeArtistCredits(
    tx,
    credits.map((credit) => {
      const base = {
        mediaItemId: credit.recordingId,
        name: credit.name,
        role: 'artist',
        billingOrder: credit.position,
      }
      const choice = chosen.get(credit)
      // The listed name is kept as the credited name where it differs.
      if (choice) return { ...base, artistId: choice.artistId }
      const resolved = library.get(credit.name)
      const id = listingArtistId(credit)
      return {
        ...base,
        artistId: resolved?.artistId ?? current.get(id) ?? id,
        creditedAs: resolved?.creditedAs,
      }
    }),
  )
  await observeCatalogOccurrences(
    tx,
    credits.flatMap((credit) => {
      const choice = chosen.get(credit)
      return choice ? musicBrainzCreditOccurrence(credit, choice, origin) : []
    }),
  )
}

/** Resolve a validated page of occurrences without changing library membership or local metadata. */
export async function observeSpotifyListingRecordings(
  tx: Transaction,
  entries: readonly SpotifyListingEntry[],
  origin: CatalogOrigin,
  albumCredits: ListingAlbumCredits = new Map(),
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
  for (const shadow of await insertShadows(
    tx,
    [...shadows.values()],
    origin,
    albumCredits,
  )) {
    if (shadow.media.externalId)
      owners.set(shadow.media.externalId, [shadow.id])
  }
  // Keep every position even when more than one occurrence uses the same ID.
  return entries.map(({ spotifyId }) => {
    const exact = spotifyId ? owners.get(spotifyId) : undefined
    return exact?.length === 1 ? (exact[0] ?? null) : null
  })
}
