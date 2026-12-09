import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { artist, providerReference } from '@/schemas/db'
import { spotifyAlbumReleaseIds } from './album-library-tracks'
import {
  artistMergeChanges,
  resolveArtistIds,
  writeArtistCredits,
  type ResolvedArtist,
} from './artist-names'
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

/**
 * Credit the library artist of each exact name, or the artist the owner
 * merged catalog artists of that name into, else the listing's provisional
 * artist.
 */
export async function resolveListingArtists(
  tx: Transaction,
  credits: readonly ListingCredit[],
) {
  const library = await resolveArtistIds(
    tx,
    credits.map(({ name }) => name),
    { create: false, followCatalogMerges: true },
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
 * The credits whose MusicBrainz artist no other listed name of the same
 * recording also has: by MusicBrainz, by name, or by a credit outside
 * `credits` in `credited`. Two names MusicBrainz would put on one artist both
 * give it up; a name whose MusicBrainz artist another name has by name gives
 * it up. A name that gives it up is credited by name, which can in turn take
 * another name's MusicBrainz artist, so this repeats until nothing is shared.
 */
function unsharedChoices(
  credits: readonly ListingArtistCredit[],
  planned: ReadonlyMap<ListingArtistCredit, string>,
  byName: (credit: ListingArtistCredit) => string,
  credited: ReadonlyMap<string, readonly string[]>,
) {
  const recordings = new Map<string, ListingArtistCredit[]>()
  for (const credit of credits)
    recordings.set(credit.recordingId, [
      ...(recordings.get(credit.recordingId) ?? []),
      credit,
    ])
  const using = new Set(planned.keys())
  for (;;) {
    const artistOf = (credit: ListingArtistCredit) =>
      (using.has(credit) ? planned.get(credit) : undefined) ?? byName(credit)
    const shared = [...using].filter((credit) => {
      const artist = planned.get(credit)
      return (
        (credited.get(credit.recordingId) ?? []).some((id) => id === artist) ||
        (recordings.get(credit.recordingId) ?? []).some(
          (other) => other !== credit && artistOf(other) === artist,
        )
      )
    })
    if (!shared.length) return using
    for (const credit of shared) using.delete(credit)
  }
}

/**
 * The artist row each MusicBrainz-aligned name credits: an artist that already
 * holds one of the MusicBrainz artist's Spotify artist IDs or its MBID; else,
 * when no library artist has the listed name, the catalog artist of its one
 * Spotify artist ID, or of its MBID. Nothing is merged and no artist joins the
 * library. A name left out is credited by name, and so is a name whose artist
 * another listed name of the recording also has (`unsharedChoices`); that is
 * decided before any artist is created. `credited` lists, by recording, the
 * artists of credits outside `credits` that stay.
 */
export async function chooseMusicBrainzArtists(
  tx: Transaction,
  credits: readonly ListingArtistCredit[],
  library: ReadonlyMap<string, { artistId: string }>,
  credited: ReadonlyMap<string, readonly string[]> = new Map(),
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
  const onlySpotifyId = ({ spotifyArtistIds }: ListingCreditedArtist) =>
    spotifyArtistIds.length === 1 ? spotifyArtistIds[0] : undefined
  // The artist each choice would credit; a new one by its identity, which no
  // artist ID can equal.
  const planned = new Map<ListingArtistCredit, string>()
  const held = new Map<ListingArtistCredit, MusicBrainzChoice>()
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
    const [found] = holders
    if (found) {
      held.set(item.credit, {
        artistId: found[0],
        chosenBy: 'existing-artist-identity',
        spotifyArtistId: found[1],
      })
      planned.set(item.credit, found[0])
    } else if (!library.has(item.credit.name)) {
      create.push(item)
      const spotifyArtistId = onlySpotifyId(item.artist)
      planned.set(
        item.credit,
        spotifyArtistId
          ? `\nspotify\n${spotifyArtistId}`
          : `\nmusicbrainz\n${mbid}`,
      )
    }
  }
  // A name without a library artist is credited by the listing's own artist,
  // or the artist that one was merged into.
  const provisional = [
    ...new Set(
      credits.flatMap((credit) =>
        library.has(credit.name) ? [] : [listingArtistId(credit)],
      ),
    ),
  ]
  const merged = new Map(
    provisional.length
      ? z
          .array(z.object({ id: z.string(), merged_into_id: z.string() }))
          .parse(
            (
              await tx.execute(sql`
                select id, merged_into_id from artist
                where id = any(${sql.param(provisional)}::text[]) and merged_into_id is not null`)
            ).rows,
          )
          .map(({ id, merged_into_id }) => [id, merged_into_id])
      : [],
  )
  const byName = (credit: ListingArtistCredit) => {
    const id = listingArtistId(credit)
    return library.get(credit.name)?.artistId ?? merged.get(id) ?? id
  }
  const using = unsharedChoices(credits, planned, byName, credited)
  for (const [credit, choice] of held)
    if (using.has(credit)) chosen.set(credit, choice)
  const creating = create.filter(({ credit }) => using.has(credit))
  const newSpotify = new Map<string, string>()
  const newMusicBrainz = new Map<string, string>()
  for (const { credit, artist } of creating) {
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
  for (const { credit, artist } of creating) {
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
  // An identity can resolve to an artist that already existed, which another
  // name may have; a newly created artist is no other name's.
  const final = unsharedChoices(
    credits,
    new Map([...chosen].map(([credit, { artistId }]) => [credit, artistId])),
    byName,
    credited,
  )
  for (const credit of chosen.keys())
    if (!final.has(credit)) chosen.delete(credit)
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

/**
 * The evidence of credits that follow a name the owner merged into their
 * artist: the listed name, the merged artist row and its merge in History.
 */
export async function mergedNameCreditOccurrences(
  tx: Transaction,
  credits: readonly {
    credit: ListingCredit
    resolved: ResolvedArtist
    origin: CatalogOrigin
  }[],
) {
  const following = credits.flatMap(({ credit, resolved, origin }) =>
    resolved.mergedArtistId
      ? [{ credit, resolved, origin, mergedArtistId: resolved.mergedArtistId }]
      : [],
  )
  if (!following.length) return []
  const changes = await artistMergeChanges(
    tx,
    following.map(({ mergedArtistId }) => mergedArtistId),
  )
  return following.map(({ credit, resolved, origin, mergedArtistId }) =>
    catalogCreditOccurrence(
      { kind: 'artist', id: resolved.artistId },
      {
        ...origin,
        details: {
          source: 'artist-merge',
          listedName: credit.name,
          spotifyAlbumId: credit.spotifyAlbumId,
          mergedArtistId,
          libraryChangeId: changes.get(mergedArtistId) ?? null,
        },
      },
      'track',
      credit.recordingId,
      'artist',
      credit.position,
    ),
  )
}

const FollowedCreditRowsSchema = z.array(
  z.object({
    observation_id: z.string(),
    track_id: z.string(),
    billing_order: z.number().int(),
    listed_name: z.string(),
    spotify_album_id: z.string().nullable(),
  }),
)

/**
 * When a merge of `sourceId` into `targetId` is undone, the listing credits
 * that came to the target by following a merged name, with evidence naming
 * the source or a name it kept, are credited again as a new listing page
 * would credit them: the artist the name still resolves to, else the
 * listing's own album artist. Their evidence goes. Runs after the merged
 * rows are restored and before credits given under the source's names
 * return to it, so these never return to another album's artist.
 */
export async function returnMergeFollowedListingCredits(
  tx: Transaction,
  {
    sourceId,
    targetId,
    names,
  }: { sourceId: string; targetId: string; names: readonly string[] },
) {
  const rows = FollowedCreditRowsSchema.parse(
    (
      await tx.execute(sql`
        select distinct on (c.media_item_id) o.id as observation_id,
          c.media_item_id as track_id, c.billing_order,
          o.details->>'listedName' as listed_name, lt.spotify_album_id
        from catalog_observation o
        join media_credit c on c.media_item_id = o.subject_id
          and c.artist_id = ${targetId} and c.role = 'artist'
        left join library_track lt on lt.media_item_id = c.media_item_id
        where o.target_kind = 'artist' and o.target_id = ${targetId}
          and o.subject_kind = 'track' and o.relationship_role = 'artist'
          and o.details->>'source' = 'artist-merge'
          and o.details->>'listedName' is not null
          and o.details->>'mergedArtistId' = any(${sql.param([sourceId, ...names])}::text[])
        order by c.media_item_id, o.observed_at desc, o.id`)
    ).rows,
  )
  if (!rows.length) return
  const credits = rows.map((row) => ({
    row,
    credit: {
      recordingId: row.track_id,
      name: row.listed_name,
      position: row.billing_order,
      spotifyAlbumId: row.spotify_album_id,
    },
  }))
  const { library, provisional } = await resolveListingArtists(
    tx,
    credits.map(({ credit }) => credit),
  )
  const moving = credits.filter(
    ({ credit }) => library.get(credit.name)?.artistId !== targetId,
  )
  const { current } = await writeListingArtists(
    tx,
    new Map(
      [...provisional].filter(([id]) =>
        moving.some(({ credit }) => listingArtistId(credit) === id),
      ),
    ),
  )
  const changes = await artistMergeChanges(
    tx,
    credits.flatMap(
      ({ credit }) => library.get(credit.name)?.mergedArtistId ?? [],
    ),
  )
  // A credit that still resolves to the target stays, its evidence renewed.
  const moves = credits.map(({ row, credit }) => {
    const resolved = library.get(credit.name)
    const id = listingArtistId(credit)
    const merged = resolved?.mergedArtistId ?? null
    return {
      observation_id: row.observation_id,
      track_id: row.track_id,
      artist_id: resolved?.artistId ?? current.get(id) ?? id,
      credited_as: resolved?.creditedAs ?? null,
      listed_name: credit.name,
      merged_artist_id: merged,
      library_change_id: merged ? (changes.get(merged) ?? null) : null,
    }
  })
  await tx.execute(sql`
    update media_credit c set artist_id = r.artist_id,
      credited_as = coalesce(r.credited_as, nullif(r.listed_name, a.name))
    from jsonb_to_recordset(${JSON.stringify(moves)}::jsonb)
      as r(track_id text, artist_id text, credited_as text, listed_name text),
      artist a
    where a.id = r.artist_id and r.artist_id <> ${targetId}
      and c.media_item_id = r.track_id
      and c.artist_id = ${targetId} and c.role = 'artist'
      and not exists (select from media_credit o
        where o.media_item_id = c.media_item_id and o.role = 'artist'
          and o.artist_id = r.artist_id)`)
  // A credit that still follows a merge keeps its evidence, naming that merge.
  await tx.execute(sql`
    update catalog_observation o set target_id = r.artist_id,
      details = o.details || jsonb_build_object('mergedArtistId', r.merged_artist_id,
        'libraryChangeId', r.library_change_id)
    from jsonb_to_recordset(${JSON.stringify(moves)}::jsonb)
      as r(observation_id text, artist_id text, merged_artist_id text, library_change_id text)
    where o.id = r.observation_id and r.merged_artist_id is not null`)
  await tx.execute(sql`
    delete from catalog_observation
    where id = any(${sql.param(
      moves.flatMap(({ observation_id, merged_artist_id }) =>
        merged_artist_id ? [] : [observation_id],
      ),
    )}::text[])`)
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
  await observeCatalogOccurrences(tx, [
    ...credits.flatMap((credit) => {
      const choice = chosen.get(credit)
      return choice ? musicBrainzCreditOccurrence(credit, choice, origin) : []
    }),
    ...(await mergedNameCreditOccurrences(
      tx,
      credits.flatMap((credit) => {
        const resolved = chosen.has(credit)
          ? undefined
          : library.get(credit.name)
        return resolved ? [{ credit, resolved, origin }] : []
      }),
    )),
  ])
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
