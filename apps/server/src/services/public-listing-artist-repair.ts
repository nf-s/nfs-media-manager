import { sql, TransactionRollbackError, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS,
  type MusicBrainzLocalLookupUnavailableReason,
} from '@repo/schemas/musicbrainz-local'
import { db } from '@/lib/db'
import type { SpotifyListingEntry } from '@/plugins/builtin/public-spotify'
import { writeArtistCredits, type ResolvedArtist } from './artist-names'
import {
  observeCatalogOccurrences,
  provisionalCatalogArtistId,
  writeOutsideCatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import {
  lookUpListingAlbumAnswers,
  type ListingAlbumAnswers,
  type ListingAlbumCreditLookup,
} from './public-spotify-album-credits'
import {
  chooseMusicBrainzArtists,
  listingArtistCredits,
  listingArtistId,
  mergedNameCreditOccurrences,
  musicBrainzCreditOccurrence,
  resolveListingArtists,
  spotifyAlbumClaims,
  writeListingArtists,
  type ListingArtistCredit,
  type ListingCredit,
  type MusicBrainzChoice,
} from './public-spotify-recordings'

type Database = Pick<typeof db, 'transaction'>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Every column of an `artist` row; timestamps keep their full precision as text. */
const ArtistRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  sortName: z.string().nullable(),
  catalogProvider: z.string().nullable(),
  catalogExternalId: z.string().nullable(),
  addedToLibrary: z.boolean(),
  scrobbleCount: z.number().int(),
  mergedIntoId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/** An automatic MusicBrainz Core match, with its evidence and update time as text. */
const CreatedCoreMatchSchema = z.object({
  id: z.string(),
  evidence: z.string(),
  updatedAt: z.string(),
})
type CreatedCoreMatch = z.infer<typeof CreatedCoreMatchSchema>

/** One moved credit, with what is needed to put it back. */
export const PublicListingArtistUndoSchema = z.object({
  /** The deleted provisional artist, exactly as it was. */
  oldArtist: ArtistRowSchema,
  trackId: z.string(),
  role: z.literal('artist'),
  position: z.number().int(),
  oldCreditedAs: z.string().nullable(),
  newArtistId: z.string(),
  /** The credit the repair left, which undo expects to find unchanged. */
  newPosition: z.number().int(),
  newCreditedAs: z.string().nullable(),
  /** The artist this repair made, removed on undo once it has no credits. */
  createdArtist: z
    .object({
      id: z.string(),
      name: z.string(),
      catalogProvider: z.string(),
      /** The identity a MusicBrainz upgrade created the artist for; absent for album artists. */
      catalogExternalId: z.string().optional(),
      /** Automatic MusicBrainz Core matches creating the artist saved, as saved. */
      coreMatches: z.array(CreatedCoreMatchSchema).optional(),
      /** Profiles those matches saved; their current state goes with them. */
      profileSnapshots: z
        .array(z.object({ id: z.string(), provider: z.string() }))
        .optional(),
    })
    .nullable(),
  /** The track already credited the new artist, so undo keeps that credit. */
  alreadyCredited: z.boolean(),
  /**
   * False when the old artist stayed because something else still credited
   * or referred to it. Absent in name repairs, which always delete it.
   */
  oldArtistDeleted: z.boolean().optional(),
  /** The credit evidence a MusicBrainz upgrade wrote, removed on undo. */
  evidenceId: z.string().optional(),
})
export type PublicListingArtistUndo = z.infer<
  typeof PublicListingArtistUndoSchema
>

/** An album link the album pass wrote to a track that had none. */
export const PublicListingAlbumLinkUndoSchema = z.object({
  trackId: z.string(),
  albumId: z.string(),
  spotifyAlbumId: z.string(),
  /** The track's album link strategy before, restored on undo. */
  oldStrategy: z.string().nullable(),
  /** The track's update time before and after the link, with full precision. */
  oldUpdatedAt: z.string(),
  linkedUpdatedAt: z.string(),
})
export type PublicListingAlbumLinkUndo = z.infer<
  typeof PublicListingAlbumLinkUndoSchema
>

export type PublicListingArtistRepair = {
  apply: boolean
  tracks: number
  candidates: number
  toLibraryArtist: number
  toAlbumArtist: number
  unchanged: number
  albumArtistsCreated: number
  creditsMoved: number
  artistsDeleted: number
  next: string | null
}

type RepairCounts = Omit<PublicListingArtistRepair, 'apply' | 'tracks' | 'next'>
const countKeys: (keyof RepairCounts)[] = [
  'candidates',
  'toLibraryArtist',
  'toAlbumArtist',
  'unchanged',
  'albumArtistsCreated',
  'creditsMoved',
  'artistsDeleted',
]

const CandidateRowsSchema = z.array(
  z.object({
    artist_id: z.string(),
    name: z.string(),
    sort_name: z.string().nullable(),
    catalog_provider: z.string().nullable(),
    catalog_external_id: z.string().nullable(),
    added_to_library: z.boolean(),
    scrobble_count: z.number().int(),
    merged_into_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    track_id: z.string(),
    billing_order: z.number().int(),
    credited_as: z.string().nullable(),
    spotify_album_id: z.string().nullable(),
  }),
)
const CreditRowsSchema = z.array(
  z.object({
    media_item_id: z.string(),
    artist_id: z.string(),
    billing_order: z.number().int(),
    credited_as: z.string().nullable(),
  }),
)
const creditKey = (track: string, artist: string) => `${track}\n${artist}`

/** Timestamps as ISO text, so a restored row keeps every microsecond. */
const artistColumns = sql`a.id, a.name, a.sort_name, a.catalog_provider, a.catalog_external_id,
  a.added_to_library, a.scrobble_count, a.merged_into_id,
  to_json(a.created_at)#>>'{}' as created_at, to_json(a.updated_at)#>>'{}' as updated_at`
const IdRowsSchema = z.array(z.object({ id: z.string() }))

/**
 * Nothing but its credits refers to the artist: no merge, observation,
 * addition, profile, selection, MusicBrainz match, provider response, album
 * listing, series member or change journal entry. The observations, Core
 * matches and profile snapshots in `ignoring`, and current profiles pointing
 * at those snapshots, are ones an undo is about to remove.
 */
function artistUnreferenced(
  id: SQL,
  ignoring: {
    observations?: readonly string[]
    coreMatches?: readonly string[]
    snapshots?: readonly string[]
  } = {},
) {
  const except = (column: SQL, ids: readonly string[] = []) =>
    ids.length
      ? sql` and ${column} <> all(${sql.param([...ids])}::text[])`
      : sql``
  const observations = except(sql`o.id`, ignoring.observations)
  return sql`not exists (select from artist n where n.merged_into_id = ${id})
    and not exists (select from catalog_observation o
      where o.target_kind in ('artist', 'person') and o.target_id = ${id}${observations})
    and not exists (select from catalog_observation o
      where o.subject_kind in ('artist', 'person') and o.subject_id = ${id}${observations})
    and not exists (select from catalog_native_addition n
      where n.target_kind in ('artist', 'person') and n.target_id = ${id})
    and not exists (select from artist_provider_current_state s
      where s.artist_id = ${id}${except(sql`s.latest_snapshot_id`, ignoring.snapshots)})
    and not exists (select from artist_provider_snapshot s
      where s.artist_id = ${id}${except(sql`s.id`, ignoring.snapshots)})
    and not exists (select from artist_selection_member s where s.artist_id = ${id})
    and not exists (select from musicbrainz_core_match x
      where x.artist_id = ${id}${except(sql`x.id`, ignoring.coreMatches)})
    and not exists (select from musicbrainz_local_identity x where x.artist_id = ${id})
    and not exists (select from provider_response x where x.artist_id = ${id})
    and not exists (select from spotify_artist_album_listing x where x.artist_id = ${id})
    and not exists (select from typed_series_member x where x.local_artist_id = ${id})
    and not exists (select from typed_series_member_history x where x.local_artist_id = ${id})
    and not exists (select from library_change_effect e
      where e.record_ids && array[${id}]::text[])`
}

/** A stored entry of a public Spotify listing for track `m`. */
const listingEntryObservation = sql`o.target_kind = 'track' and o.target_id = m.id
  and o.operation = 'playlist-contents' and o.provider in ('social-fetch', 'groundsocial')
  and o.relationship_role = 'playlist_entry'`

/**
 * Track `m` is outside the library and a public Spotify listing made it; it
 * was not merged, aliased, edited or added since.
 */
const listingShadowTrack = sql`m.media_type = 'track' and not m.in_library and m.source_label = 'spotify'
  and m.metadata->>'legacyHidden' is distinct from 'true'
  and exists (select from catalog_observation o where ${listingEntryObservation})
  and not exists (select from catalog_native_addition n
    where n.target_kind = 'track' and n.target_id = m.id)
  and not exists (select from library_change_effect e
    where e.record_ids && array[m.id]::text[])
  and not exists (select from catalog_media_alias x
    where x.alias_id = m.id or x.media_item_id = m.id)
  and not exists (select from media_override x where x.media_item_id = m.id)
  and not exists (select from provider_reference_override x where x.media_item_id = m.id)`

/** Artist `a` may be one a listing made: Spotify, without an ID, unmerged and outside the library. */
const provisionalArtistColumns = sql`a.catalog_provider = 'spotify' and a.catalog_external_id is null
  and a.merged_into_id is null and not a.added_to_library
  and left(a.id, 15) = 'catalog-artist_'`

/**
 * Provisional artists a public Spotify listing made for one credit of one
 * track outside the library, which nothing else refers to. A track that was
 * merged, aliased, edited or added is left alone.
 */
async function readCandidates(
  tx: Transaction,
  after: string | null,
  tracks: number,
) {
  const { rows } = await tx.execute(sql`
    with eligible as (
      select ${artistColumns}, a.id as artist_id, c.media_item_id as track_id,
        c.billing_order, c.credited_as, lt.spotify_album_id
      from artist a
      join media_credit c on c.artist_id = a.id and c.role = 'artist' and c.credited_as is null
      join media_item m on m.id = c.media_item_id
      join library_track lt on lt.media_item_id = m.id
      where ${provisionalArtistColumns}
        and ${listingShadowTrack}
        ${after === null ? sql`` : sql`and m.id > ${after}`}
        and not exists (select from media_credit other where other.artist_id = a.id
          and (other.media_item_id, other.role) <> (c.media_item_id, c.role))
        and ${artistUnreferenced(sql`a.id`)}
    ), page as (
      select distinct track_id from eligible order by track_id limit ${tracks}
    )
    select eligible.* from eligible join page using (track_id)
    order by eligible.track_id, eligible.billing_order`)
  const all = CandidateRowsSchema.parse(rows)
  const pageTracks = [...new Set(all.map(({ track_id }) => track_id))]
  return {
    tracks: pageTracks.length,
    last: pageTracks.at(-1) ?? null,
    // Only the per-recording rows a listing wrote; album rows are already shared.
    rows: all.filter(
      (row) =>
        row.artist_id ===
        provisionalCatalogArtistId(
          'spotify',
          row.track_id,
          'artist',
          row.billing_order,
          row.name,
        ),
    ),
  }
}

async function repairPage(
  tx: Transaction,
  apply: boolean,
  rows: z.infer<typeof CandidateRowsSchema>,
  previewed: Set<string>,
  onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>,
): Promise<RepairCounts> {
  const credits: ListingCredit[] = rows.map((row) => ({
    recordingId: row.track_id,
    name: row.name,
    position: row.billing_order,
    spotifyAlbumId: row.spotify_album_id,
  }))
  const { library, provisional } = await resolveListingArtists(tx, credits)
  const moves = rows.flatMap((row, index) => {
    const credit = credits[index]
    const resolved = library.get(row.name)
    // A name that follows a catalog merge moves in the merged-name pass,
    // which records its evidence.
    if (!credit || resolved?.followsCatalogMerge) return []
    const target = resolved?.artistId ?? listingArtistId(credit)
    return target === row.artist_id
      ? []
      : [{ row, credit, resolved, target, library: Boolean(resolved) }]
  })
  const albumTargets = new Map(
    [...provisional].filter(([id]) =>
      moves.some((move) => !move.library && move.target === id),
    ),
  )
  const counts = {
    candidates: rows.length,
    toLibraryArtist: moves.filter((move) => move.library).length,
    toAlbumArtist: moves.filter((move) => !move.library).length,
    unchanged: rows.length - moves.length,
    albumArtistsCreated: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
  }
  if (!moves.length) return counts
  if (!apply) {
    // A dry run counts an album artist once, in the first page that needs it.
    const wanted = [...albumTargets.keys()].filter((id) => !previewed.has(id))
    const existing = new Set(
      wanted.length
        ? IdRowsSchema.parse(
            (
              await tx.execute(
                sql`select id from artist where id = any(${sql.param(wanted)}::text[])`,
              )
            ).rows,
          ).map(({ id }) => id)
        : [],
    )
    for (const id of wanted) previewed.add(id)
    return {
      ...counts,
      albumArtistsCreated: wanted.filter((id) => !existing.has(id)).length,
      creditsMoved: moves.length,
      artistsDeleted: moves.length,
    }
  }
  const { current, created } = await writeListingArtists(tx, albumTargets)
  const planned = moves.map((move) => ({
    ...move,
    artistId:
      move.resolved?.artistId ?? current.get(move.target) ?? move.target,
  }))
  const { credited, written, moved } = await moveListingCredits(
    tx,
    planned.map(({ row, credit, resolved, artistId }) => ({
      row,
      name: credit.name,
      artistId,
      creditedAs: resolved?.creditedAs,
    })),
  )
  const entries = planned.flatMap(
    ({ row, artistId, target }): PublicListingArtistUndo[] => {
      const key = creditKey(row.track_id, artistId)
      const credit = written.get(key)
      const name = albumTargets.get(target)
      return credit
        ? [
            {
              oldArtist: oldArtistRow(row),
              trackId: row.track_id,
              role: 'artist',
              position: row.billing_order,
              oldCreditedAs: row.credited_as,
              newArtistId: artistId,
              newPosition: credit.billing_order,
              newCreditedAs: credit.credited_as,
              createdArtist:
                created.has(target) && artistId === target && name
                  ? { id: target, name, catalogProvider: 'spotify' }
                  : null,
              alreadyCredited: credited.has(key),
            },
          ]
        : []
    },
  )
  if (entries.length !== planned.length)
    throw new Error('A moved listing credit was not written.')
  const deleted = await deleteEmptiedArtists(
    tx,
    planned.map(({ row }) => row.artist_id),
  )
  await onApplied?.(entries)
  return {
    ...counts,
    albumArtistsCreated: created.size,
    creditsMoved: moved,
    artistsDeleted: deleted.size,
  }
}

type ListingArtistRow = Omit<
  z.infer<typeof CandidateRowsSchema>[number],
  'spotify_album_id'
>

/** The provisional artist row a credit moves from, with every column. */
function oldArtistRow(
  row: ListingArtistRow,
): PublicListingArtistUndo['oldArtist'] {
  return {
    id: row.artist_id,
    name: row.name,
    sortName: row.sort_name,
    catalogProvider: row.catalog_provider,
    catalogExternalId: row.catalog_external_id,
    addedToLibrary: row.added_to_library,
    scrobbleCount: row.scrobble_count,
    mergedIntoId: row.merged_into_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Move each credit from its listing artist to `artistId`. Returns the artist
 * credits of the moved tracks before and after, and how many credits left.
 */
async function moveListingCredits(
  tx: Transaction,
  moves: readonly {
    row: ListingArtistRow
    name: string
    artistId: string
    creditedAs: string | null | undefined
  }[],
) {
  const trackIds = [...new Set(moves.map(({ row }) => row.track_id))]
  const trackCredits = async () =>
    new Map(
      CreditRowsSchema.parse(
        (
          await tx.execute(sql`
          select media_item_id, artist_id, billing_order, credited_as from media_credit
          where role = 'artist' and media_item_id = any(${sql.param(trackIds)}::text[])`)
        ).rows,
      ).map((credit) => [
        creditKey(credit.media_item_id, credit.artist_id),
        credit,
      ]),
    )
  const credited = await trackCredits()
  const removed = await tx.execute(sql`
    delete from media_credit c
    using jsonb_to_recordset(${JSON.stringify(
      moves.map(({ row }) => ({
        track: row.track_id,
        artist: row.artist_id,
      })),
    )}::jsonb) as old(track text, artist text)
    where c.media_item_id = old.track and c.artist_id = old.artist and c.role = 'artist'`)
  await writeArtistCredits(
    tx,
    moves.map(({ row, name, artistId, creditedAs }) => ({
      mediaItemId: row.track_id,
      name,
      role: 'artist',
      billingOrder: row.billing_order,
      artistId,
      creditedAs,
    })),
  )
  return {
    credited,
    written: await trackCredits(),
    moved: removed.rowCount ?? 0,
  }
}

/**
 * Delete the listing artists that no credit and nothing else refers to.
 * Credits in `leaving`, by `creditKey`, are ones a preview already moved.
 */
async function deleteEmptiedArtists(
  tx: Transaction,
  ids: readonly string[],
  leaving: ReadonlySet<string> = new Set(),
) {
  const moved = leaving.size
    ? sql` and c.media_item_id || ${'\n'} || c.artist_id <> all(${sql.param([...leaving])}::text[])`
    : sql``
  return new Set(
    IdRowsSchema.parse(
      (
        await tx.execute(sql`
          delete from artist a
          where a.id = any(${sql.param([...new Set(ids)])}::text[])
            and a.catalog_provider = 'spotify' and a.catalog_external_id is null
            and not exists (select from media_credit c where c.artist_id = a.id${moved})
            and ${artistUnreferenced(sql`a.id`)}
          returning a.id`)
      ).rows,
    ).map(({ id }) => id),
  )
}

/**
 * Join the per-recording artists that public Spotify listings made to the
 * library artist of the same exact name, else to one provisional artist per
 * Spotify album and name, and remove the emptied rows. A name with no library
 * artist that the owner merged into an artist is left to
 * `followPublicListingMergedNames`. Each page of tracks
 * commits on its own under the shared track-write lock. Without `apply` it
 * only counts.
 */
export async function repairPublicListingArtists(
  database: Database = db,
  {
    apply = false,
    limit = 500,
    pageSize = 100,
    after = null,
    onApplied,
  }: {
    apply?: boolean
    limit?: number
    pageSize?: number
    after?: string | null
    onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>
  } = {},
): Promise<PublicListingArtistRepair> {
  const totals: PublicListingArtistRepair = {
    apply,
    tracks: 0,
    candidates: 0,
    toLibraryArtist: 0,
    toAlbumArtist: 0,
    unchanged: 0,
    albumArtistsCreated: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
    next: after,
  }
  const previewed = new Set<string>()
  while (totals.tracks < limit) {
    const size = Math.min(pageSize, limit - totals.tracks)
    const cursor = totals.next
    const page = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      const { rows, tracks, last } = await readCandidates(tx, cursor, size)
      return {
        tracks,
        last,
        counts: await repairPage(tx, apply, rows, previewed, onApplied),
      }
    })
    totals.tracks += page.tracks
    for (const key of countKeys) totals[key] += page.counts[key]
    totals.next = page.tracks < size ? null : page.last
    if (totals.next === null) break
  }
  return totals
}

/** How long a repair page waits for MusicBrainz: the lookup's longest deadline, since nothing waits on a repair. */
export const PUBLIC_LISTING_REPAIR_LOOKUP_TIMEOUT_MS =
  MUSICBRAINZ_LOCAL_LOOKUP_MAX_TIMEOUT_MS

export type PublicListingMusicBrainzRepair = {
  apply: boolean
  /** Why MusicBrainz answered nothing. The pass stopped before that page; `next` resumes it. */
  unavailable: MusicBrainzLocalLookupUnavailableReason | null
  tracks: number
  paired: number
  pairedBySpotifyTrack: number
  pairedByTitle: number
  albumUnmatched: number
  albumConflict: number
  entryUnpaired: number
  entryAmbiguous: number
  notAsked: number
  /** Credits of paired tracks still on the provisional artist a listing made. */
  candidates: number
  toHeldArtistSameAsName: number
  toHeldArtistOtherThanName: number
  toLibraryArtist: number
  toNewArtist: number
  newArtistsCreated: number
  leftProvisional: number
  keptOtherArtist: number
  creditsMoved: number
  artistsDeleted: number
  next: string | null
}

type UpgradeCounts = Omit<
  PublicListingMusicBrainzRepair,
  'apply' | 'unavailable' | 'tracks' | 'newArtistsCreated' | 'next'
>
const upgradeCountKeys: (keyof UpgradeCounts)[] = [
  'paired',
  'pairedBySpotifyTrack',
  'pairedByTitle',
  'albumUnmatched',
  'albumConflict',
  'entryUnpaired',
  'entryAmbiguous',
  'notAsked',
  'candidates',
  'toHeldArtistSameAsName',
  'toHeldArtistOtherThanName',
  'toLibraryArtist',
  'toNewArtist',
  'leftProvisional',
  'keptOtherArtist',
  'creditsMoved',
  'artistsDeleted',
]

const UpgradeRowsSchema = z.array(
  CandidateRowsSchema.element.extend({
    title: z.string(),
    spotify_track_id: z.string(),
    spotify_album_id: z.string(),
    duration_sec: z.number().int().nullable(),
    /** The track's first stored listing entry, whose job and response the evidence cites. */
    origin: z.object({
      provider: z.string(),
      job_id: z.string(),
      response_id: z.string().nullable(),
      subject_kind: z.string().nullable(),
      subject_id: z.string().nullable(),
      page: z.number().int().nullable(),
    }),
  }),
)
type UpgradeRow = z.infer<typeof UpgradeRowsSchema>[number]

/**
 * Every artist credit of the listing tracks that still credit a provisional
 * listing artist and name their Spotify track and album, from `after` or of
 * `ids`; with `mergedNames`, only tracks whose provisional artist has the
 * exact name of an artist the owner merged. A track whose listing entries
 * name no job is left out, since its evidence would have no origin to cite.
 */
async function readUpgradeCandidates(
  tx: Transaction,
  {
    after = null,
    ids,
    tracks,
    mergedNames = false,
  }: {
    after?: string | null
    ids?: readonly string[]
    tracks: number
    mergedNames?: boolean
  },
) {
  const { rows } = await tx.execute(sql`
    with page as (
      select m.id from media_item m join library_track lt on lt.media_item_id = m.id
      where ${listingShadowTrack}
        and lt.spotify_track_id is not null and lt.spotify_album_id is not null
        ${after === null ? sql`` : sql`and m.id > ${after}`}
        ${ids ? sql`and m.id = any(${sql.param([...ids])}::text[])` : sql``}
        and exists (select from catalog_observation o
          where ${listingEntryObservation} and o.job_id is not null)
        and exists (select from media_credit c join artist a on a.id = c.artist_id
          where c.media_item_id = m.id and c.role = 'artist' and c.credited_as is null
            and ${provisionalArtistColumns}
            ${
              mergedNames
                ? sql`and exists (select from artist k
                    where k.merged_into_id is not null and k.name = a.name)`
                : sql``
            })
      order by m.id limit ${tracks}
    )
    select ${artistColumns}, a.id as artist_id, m.id as track_id, m.title,
      lt.spotify_track_id, lt.spotify_album_id, lt.duration_sec,
      c.billing_order, c.credited_as,
      (select row_to_json(x) from (
        select o.provider, o.job_id, o.response_id, o.subject_kind, o.subject_id, o.page
        from catalog_observation o where ${listingEntryObservation} and o.job_id is not null
        order by o.observed_at, o.id limit 1) x) as origin
    from page join media_item m on m.id = page.id
    join library_track lt on lt.media_item_id = m.id
    join media_credit c on c.media_item_id = m.id and c.role = 'artist'
    join artist a on a.id = c.artist_id
    order by m.id, c.billing_order, a.id`)
  const all = UpgradeRowsSchema.parse(rows)
  const trackIds = [...new Set(all.map(({ track_id }) => track_id))]
  return {
    rows: all,
    trackIds,
    tracks: trackIds.length,
    last: trackIds.at(-1) ?? null,
  }
}

/** Each track once, as the listing entry the lookup is asked about. */
function upgradeEntries(rows: readonly UpgradeRow[]) {
  const seen = new Set<string>()
  return rows.flatMap((row): SpotifyListingEntry[] => {
    if (seen.has(row.track_id)) return []
    seen.add(row.track_id)
    return [
      {
        position: seen.size,
        spotifyId: row.spotify_track_id,
        title: row.title,
        artists: [],
        album: null,
        spotifyAlbumId: row.spotify_album_id,
        artworkUrl: null,
        durationSec: row.duration_sec,
        isrc: null,
        unavailableReason: null,
      },
    ]
  })
}

/** The credit is still on the album-keyed or per-recording artist a listing made for it. */
function onListingArtist(row: UpgradeRow) {
  return (
    row.catalog_provider === 'spotify' &&
    row.catalog_external_id === null &&
    row.merged_into_id === null &&
    !row.added_to_library &&
    row.credited_as === null &&
    (row.artist_id ===
      listingArtistId({
        recordingId: row.track_id,
        name: row.name,
        position: row.billing_order,
        spotifyAlbumId: row.spotify_album_id,
      }) ||
      row.artist_id ===
        provisionalCatalogArtistId(
          'spotify',
          row.track_id,
          'artist',
          row.billing_order,
          row.name,
        ))
  )
}

/** The origin of the listing page that stored the track's entry, as the import passed it. */
function listingOrigin(origin: UpgradeRow['origin']): CatalogOrigin {
  return {
    provider: origin.provider,
    operation: 'playlist-contents',
    occurrenceKey: origin.job_id,
    jobId: origin.job_id,
    responseId: origin.response_id ?? undefined,
    subjectKind: origin.subject_kind ?? undefined,
    subjectId: origin.subject_id ?? undefined,
    page: origin.page ?? undefined,
  }
}

type CreatedArtist = {
  name: string
  catalogProvider: string
  catalogExternalId: string
  coreMatches: CreatedCoreMatch[]
  profileSnapshots: { id: string; provider: string }[]
}

/** What one run has done so far, across its pages. */
type UpgradeRun = {
  /** Artists this run created for a MusicBrainz identity. */
  created: Map<string, CreatedArtist>
  /** Credits earlier pages of a preview moved, which their rollback put back. */
  leaving: Set<string>
}

const CreatedRowsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    catalog_provider: z.string(),
    catalog_external_id: z.string(),
  }),
)
const EvidenceRowsSchema = z.array(
  z.object({ id: z.string(), subject_id: z.string(), position: z.number() }),
)
const CreatedCoreMatchRowsSchema = z.array(
  z.object({
    id: z.string(),
    artist_id: z.string(),
    evidence: z.string(),
    updated_at: z.string(),
  }),
)
const CreatedSnapshotRowsSchema = z.array(
  z.object({ id: z.string(), artist_id: z.string(), provider: z.string() }),
)

/** Rows this transaction inserted. */
const insertedHere = sql`xmin = pg_current_xact_id()::xid`

/**
 * The artists among `ids` this transaction created, with the rows creating
 * them wrote: an automatic MusicBrainz Core match and the profile it saved.
 */
async function artistsCreatedHere(tx: Transaction, ids: readonly string[]) {
  const created = new Map<string, CreatedArtist>()
  if (!ids.length) return created
  const artists = CreatedRowsSchema.parse(
    (
      await tx.execute(sql`
        select id, name, catalog_provider, catalog_external_id from artist
        where id = any(${sql.param([...ids])}::text[]) and ${insertedHere}
          and catalog_provider is not null and catalog_external_id is not null`)
    ).rows,
  )
  if (!artists.length) return created
  const createdIds = sql`${sql.param(artists.map(({ id }) => id))}::text[]`
  const matches = CreatedCoreMatchRowsSchema.parse(
    (
      await tx.execute(sql`
        select id, artist_id, evidence::text as evidence,
          to_json(updated_at)#>>'{}' as updated_at
        from musicbrainz_core_match
        where artist_id = any(${createdIds}) and ${insertedHere}`)
    ).rows,
  )
  const snapshots = CreatedSnapshotRowsSchema.parse(
    (
      await tx.execute(sql`
        select id, artist_id, provider from artist_provider_snapshot
        where artist_id = any(${createdIds}) and ${insertedHere}`)
    ).rows,
  )
  for (const artist of artists)
    created.set(artist.id, {
      name: artist.name,
      catalogProvider: artist.catalog_provider,
      catalogExternalId: artist.catalog_external_id,
      coreMatches: matches.flatMap(({ id, artist_id, evidence, updated_at }) =>
        artist_id === artist.id
          ? [{ id, evidence, updatedAt: updated_at }]
          : [],
      ),
      profileSnapshots: snapshots.flatMap(({ id, artist_id, provider }) =>
        artist_id === artist.id ? [{ id, provider }] : [],
      ),
    })
  return created
}

/** The artist credit evidence this transaction wrote for `trackIds`, by track and position. */
async function creditEvidenceWrittenHere(
  tx: Transaction,
  trackIds: readonly string[],
) {
  return new Map(
    EvidenceRowsSchema.parse(
      (
        await tx.execute(sql`
          select id, subject_id, position from catalog_observation
          where target_kind = 'artist' and subject_kind = 'track' and relationship_role = 'artist'
            and subject_id = any(${sql.param([...new Set(trackIds)])}::text[]) and ${insertedHere}`)
      ).rows,
    ).map(({ id, subject_id, position }) => [
      creditKey(subject_id, String(position)),
      id,
    ]),
  )
}

type UpgradeMove = {
  row: UpgradeRow
  credit: ListingArtistCredit
  artistId: string
  creditedAs: string | null | undefined
  choice?: MusicBrainzChoice
  counted: keyof UpgradeCounts
}

/**
 * The moves that leave no other credit of their track on the same artist,
 * dropped until none does: a provisional credit never moves onto an artist
 * its track already credits or another credit moves to.
 */
function unsharedMoves<Move extends { row: UpgradeRow; artistId: string }>(
  rows: readonly UpgradeRow[],
  moves: readonly Move[],
) {
  let kept = moves
  for (;;) {
    const target = new Map(kept.map((move) => [move.row, move.artistId]))
    const shared = new Set(
      kept.filter((move) =>
        rows.some(
          (row) =>
            row !== move.row &&
            row.track_id === move.row.track_id &&
            (target.get(row) ?? row.artist_id) === move.artistId,
        ),
      ),
    )
    if (!shared.size) return kept
    kept = kept.filter((move) => !shared.has(move))
  }
}

/**
 * Where an aligned provisional credit goes: the artist MusicBrainz chose,
 * else the library artist of the exact listed name. A name MusicBrainz did
 * not align, or whose artist it could not settle without a library artist of
 * that name, stays.
 */
function upgradeMove(
  row: UpgradeRow,
  credit: ListingArtistCredit,
  choice: MusicBrainzChoice | undefined,
  named: { artistId: string; creditedAs: string | null } | undefined,
  created: ReadonlyMap<string, CreatedArtist>,
): UpgradeMove | undefined {
  if (choice)
    return {
      row,
      credit,
      artistId: choice.artistId,
      creditedAs: undefined,
      choice,
      counted: created.has(choice.artistId)
        ? 'toNewArtist'
        : named?.artistId === choice.artistId
          ? 'toHeldArtistSameAsName'
          : 'toHeldArtistOtherThanName',
    }
  if (credit.musicBrainz && named)
    return {
      row,
      credit,
      artistId: named.artistId,
      creditedAs: named.creditedAs,
      counted: 'toLibraryArtist',
    }
}

async function upgradePage(
  tx: Transaction,
  apply: boolean,
  rows: readonly UpgradeRow[],
  answers: ListingAlbumAnswers,
  run: UpgradeRun,
  onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>,
): Promise<UpgradeCounts> {
  const counts: UpgradeCounts = {
    paired: 0,
    pairedBySpotifyTrack: 0,
    pairedByTitle: 0,
    albumUnmatched: 0,
    albumConflict: 0,
    entryUnpaired: 0,
    entryAmbiguous: 0,
    notAsked: 0,
    candidates: 0,
    toHeldArtistSameAsName: 0,
    toHeldArtistOtherThanName: 0,
    toLibraryArtist: 0,
    toNewArtist: 0,
    leftProvisional: 0,
    keptOtherArtist: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
  }
  const tracks = new Map<string, UpgradeRow[]>()
  for (const row of rows)
    tracks.set(row.track_id, [...(tracks.get(row.track_id) ?? []), row])
  const considered: { row: UpgradeRow; credit: ListingArtistCredit }[] = []
  // The artists of the credits that stay, which no moved credit may take.
  const kept = new Map<string, string[]>()
  for (const [trackId, credited] of tracks) {
    const [first] = credited
    if (!first) continue
    const outcome = answers.outcomes.get(first.spotify_track_id)
    const method = answers.credits.get(first.spotify_track_id)?.method
    if (outcome === 'paired') {
      counts.paired++
      if (method === 'title') counts.pairedByTitle++
      else counts.pairedBySpotifyTrack++
    } else if (outcome === 'unpaired') counts.entryUnpaired++
    else if (outcome === 'ambiguous') counts.entryAmbiguous++
    else if (outcome === 'album-unmatched') counts.albumUnmatched++
    else if (outcome === 'album-conflict') counts.albumConflict++
    else counts.notAsked++
    if (outcome !== 'paired') continue
    // The track's credits in billing order are its listed names.
    const listed = listingArtistCredits(
      {
        id: trackId,
        spotifyTrackId: first.spotify_track_id,
        spotifyAlbumId: first.spotify_album_id,
      },
      credited.map((row) => ({
        name: row.credited_as ?? row.name,
        position: row.billing_order,
      })),
      answers.credits,
    )
    credited.forEach((row, index) => {
      const credit = listed[index]
      if (credit && onListingArtist(row)) considered.push({ row, credit })
      else {
        counts.keptOtherArtist++
        kept.set(trackId, [...(kept.get(trackId) ?? []), row.artist_id])
      }
    })
  }
  counts.candidates = considered.length
  if (!considered.length) return counts
  const credits = considered.map(({ credit }) => credit)
  const { library } = await resolveListingArtists(tx, credits)
  const chosen = await chooseMusicBrainzArtists(tx, credits, library, kept)
  const chosenIds = [
    ...new Set([...chosen.values()].map(({ artistId }) => artistId)),
  ]
  for (const [id, artist] of await artistsCreatedHere(tx, chosenIds))
    if (!run.created.has(id)) run.created.set(id, artist)
  const moves = unsharedMoves(
    rows,
    considered.flatMap(({ row, credit }) => {
      const move = upgradeMove(
        row,
        credit,
        chosen.get(credit),
        library.get(credit.name),
        run.created,
      )
      return move && move.artistId !== row.artist_id ? [move] : []
    }),
  )
  counts.leftProvisional = considered.length - moves.length
  for (const { counted } of moves) counts[counted]++
  if (!moves.length) return counts

  const { credited, written, moved } = await moveListingCredits(
    tx,
    moves.map(({ row, credit, artistId, creditedAs }) => ({
      row,
      name: credit.name,
      artistId,
      creditedAs,
    })),
  )
  await observeCatalogOccurrences(
    tx,
    moves.flatMap(({ row, credit, choice }) =>
      choice
        ? musicBrainzCreditOccurrence(credit, choice, listingOrigin(row.origin))
        : [],
    ),
  )
  const evidence = await creditEvidenceWrittenHere(
    tx,
    moves.map(({ row }) => row.track_id),
  )
  const deleted = await deleteEmptiedArtists(
    tx,
    moves.map(({ row }) => row.artist_id),
    run.leaving,
  )
  if (!apply)
    for (const { row } of moves)
      run.leaving.add(creditKey(row.track_id, row.artist_id))
  const entries = moves.map(({ row, artistId }): PublicListingArtistUndo => {
    const key = creditKey(row.track_id, artistId)
    const credit = written.get(key)
    if (!credit) throw new Error('A moved listing credit was not written.')
    const created = run.created.get(artistId)
    // Credit evidence is numbered from 1.
    const evidenceId = evidence.get(
      creditKey(row.track_id, String(row.billing_order + 1)),
    )
    return {
      oldArtist: oldArtistRow(row),
      trackId: row.track_id,
      role: 'artist',
      position: row.billing_order,
      oldCreditedAs: row.credited_as,
      newArtistId: artistId,
      newPosition: credit.billing_order,
      newCreditedAs: credit.credited_as,
      createdArtist: created ? { id: artistId, ...created } : null,
      alreadyCredited: credited.has(key),
      oldArtistDeleted: deleted.has(row.artist_id),
      ...(evidenceId ? { evidenceId } : {}),
    }
  })
  if (apply) await onApplied?.(entries)
  return { ...counts, creditsMoved: moved, artistsDeleted: deleted.size }
}

/**
 * Runs `work` under the track-write lock and commits it; without `apply` it
 * rolls everything back and returns what `work` returned.
 */
async function writeOrPreview<T extends object>(
  database: Database,
  apply: boolean,
  work: (tx: Transaction) => Promise<T>,
) {
  const previews: T[] = []
  try {
    return await database.transaction(async (tx) => {
      await lockLibraryTrackWrites(tx)
      const value = await work(tx)
      if (!apply) {
        previews.push(value)
        tx.rollback()
      }
      return value
    })
  } catch (error) {
    const [preview] = previews
    if (error instanceof TransactionRollbackError && preview) return preview
    throw error
  }
}

/**
 * Move the credits of public listing tracks that are still on a provisional
 * listing artist to the artist the local MusicBrainz copy names for their
 * Spotify album, chosen as a new listing page chooses it, and remove the
 * emptied provisional artists. A credit on any other artist stays. Each page
 * is asked about before its transaction, then commits on its own under the
 * shared track-write lock. Without `apply` each page is written and rolled
 * back, so the counts are what applying would do.
 */
export async function upgradePublicListingArtists(
  database: Database = db,
  {
    apply = false,
    limit = 500,
    pageSize = 100,
    after = null,
    lookup,
    onApplied,
  }: {
    apply?: boolean
    limit?: number
    pageSize?: number
    after?: string | null
    lookup?: ListingAlbumCreditLookup
    onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>
  } = {},
): Promise<PublicListingMusicBrainzRepair> {
  const totals: PublicListingMusicBrainzRepair = {
    apply,
    unavailable: null,
    tracks: 0,
    paired: 0,
    pairedBySpotifyTrack: 0,
    pairedByTitle: 0,
    albumUnmatched: 0,
    albumConflict: 0,
    entryUnpaired: 0,
    entryAmbiguous: 0,
    notAsked: 0,
    candidates: 0,
    toHeldArtistSameAsName: 0,
    toHeldArtistOtherThanName: 0,
    toLibraryArtist: 0,
    toNewArtist: 0,
    newArtistsCreated: 0,
    leftProvisional: 0,
    keptOtherArtist: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
    next: after,
  }
  const run: UpgradeRun = { created: new Map(), leaving: new Set() }
  while (totals.tracks < limit) {
    const size = Math.min(pageSize, limit - totals.tracks)
    const cursor = totals.next
    const read = await database.transaction(async (tx) => {
      await tx.execute(sql`set transaction read only`)
      return readUpgradeCandidates(tx, { after: cursor, tracks: size })
    })
    if (read.tracks) {
      // Asked before the page's transaction, which holds the library's write lock.
      const answers = await lookUpListingAlbumAnswers(
        upgradeEntries(read.rows),
        lookup,
        { timeoutMs: PUBLIC_LISTING_REPAIR_LOOKUP_TIMEOUT_MS },
      )
      if (answers.unavailable) {
        totals.unavailable = answers.unavailable
        break
      }
      const counts = await writeOrPreview(database, apply, async (tx) => {
        const { rows } = await readUpgradeCandidates(tx, {
          ids: read.trackIds,
          tracks: size,
        })
        return upgradePage(tx, apply, rows, answers, run, onApplied)
      })
      for (const key of upgradeCountKeys) totals[key] += counts[key]
    }
    totals.tracks += read.tracks
    totals.next = read.tracks < size ? null : read.last
    if (totals.next === null) break
  }
  totals.newArtistsCreated = run.created.size
  return totals
}

export type PublicListingMergedNameRepair = {
  apply: boolean
  tracks: number
  /** Credits still on the provisional artist a listing made for them. */
  candidates: number
  /** Their name follows artists of that name the owner merged into one artist. */
  toMergedArtist: number
  /** The name follows no merge, or the move would credit an artist twice. */
  leftProvisional: number
  creditsMoved: number
  artistsDeleted: number
  next: string | null
}

type MergedNameCounts = Omit<
  PublicListingMergedNameRepair,
  'apply' | 'tracks' | 'next'
>
const mergedNameCountKeys: (keyof MergedNameCounts)[] = [
  'candidates',
  'toMergedArtist',
  'leftProvisional',
  'creditsMoved',
  'artistsDeleted',
]

async function mergedNamePage(
  tx: Transaction,
  apply: boolean,
  rows: readonly UpgradeRow[],
  leaving: Set<string>,
  onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>,
): Promise<MergedNameCounts> {
  const considered = rows.flatMap((row) =>
    onListingArtist(row)
      ? [
          {
            row,
            credit: {
              recordingId: row.track_id,
              name: row.name,
              position: row.billing_order,
              spotifyAlbumId: row.spotify_album_id,
            },
          },
        ]
      : [],
  )
  const counts: MergedNameCounts = {
    candidates: considered.length,
    toMergedArtist: 0,
    leftProvisional: considered.length,
    creditsMoved: 0,
    artistsDeleted: 0,
  }
  if (!considered.length) return counts
  const { library } = await resolveListingArtists(
    tx,
    considered.map(({ credit }) => credit),
  )
  const moves = unsharedMoves(
    rows,
    considered.flatMap(({ row, credit }) => {
      const resolved: ResolvedArtist | undefined = library.get(credit.name)
      return resolved?.mergedArtistId && resolved.artistId !== row.artist_id
        ? [{ row, credit, resolved, artistId: resolved.artistId }]
        : []
    }),
  )
  counts.toMergedArtist = moves.length
  counts.leftProvisional = considered.length - moves.length
  if (!moves.length) return counts
  const { credited, written, moved } = await moveListingCredits(
    tx,
    moves.map(({ row, credit, resolved }) => ({
      row,
      name: credit.name,
      artistId: resolved.artistId,
      creditedAs: resolved.creditedAs,
    })),
  )
  await observeCatalogOccurrences(
    tx,
    await mergedNameCreditOccurrences(
      tx,
      moves.map(({ row, credit, resolved }) => ({
        credit,
        resolved,
        origin: listingOrigin(row.origin),
      })),
    ),
  )
  const evidence = await creditEvidenceWrittenHere(
    tx,
    moves.map(({ row }) => row.track_id),
  )
  const deleted = await deleteEmptiedArtists(
    tx,
    moves.map(({ row }) => row.artist_id),
    leaving,
  )
  if (!apply)
    for (const { row } of moves)
      leaving.add(creditKey(row.track_id, row.artist_id))
  const entries = moves.map(({ row, artistId }): PublicListingArtistUndo => {
    const key = creditKey(row.track_id, artistId)
    const credit = written.get(key)
    if (!credit) throw new Error('A moved listing credit was not written.')
    // Credit evidence is numbered from 1.
    const evidenceId = evidence.get(
      creditKey(row.track_id, String(row.billing_order + 1)),
    )
    return {
      oldArtist: oldArtistRow(row),
      trackId: row.track_id,
      role: 'artist',
      position: row.billing_order,
      oldCreditedAs: row.credited_as,
      newArtistId: artistId,
      newPosition: credit.billing_order,
      newCreditedAs: credit.credited_as,
      createdArtist: null,
      alreadyCredited: credited.has(key),
      oldArtistDeleted: deleted.has(row.artist_id),
      ...(evidenceId ? { evidenceId } : {}),
    }
  })
  if (apply) await onApplied?.(entries)
  return { ...counts, creditsMoved: moved, artistsDeleted: deleted.size }
}

/**
 * Move the credits of public listing tracks that are still on a provisional
 * listing artist, album-keyed or per-recording, whose exact name the owner
 * merged into one artist, to that artist, with evidence naming the merge, and
 * remove the emptied provisional artists. A name merged into different
 * artists stays. Covers tracks with a Spotify track and album ID whose
 * listing entry names its job, which the evidence cites. Each page commits on
 * its own under the shared track-write lock; without `apply` each page is
 * written and rolled back, so the counts are what applying would do.
 */
export async function followPublicListingMergedNames(
  database: Database = db,
  {
    apply = false,
    limit = 500,
    pageSize = 100,
    after = null,
    onApplied,
  }: {
    apply?: boolean
    limit?: number
    pageSize?: number
    after?: string | null
    onApplied?: (entries: PublicListingArtistUndo[]) => Promise<void>
  } = {},
): Promise<PublicListingMergedNameRepair> {
  const totals: PublicListingMergedNameRepair = {
    apply,
    tracks: 0,
    candidates: 0,
    toMergedArtist: 0,
    leftProvisional: 0,
    creditsMoved: 0,
    artistsDeleted: 0,
    next: after,
  }
  const leaving = new Set<string>()
  while (totals.tracks < limit) {
    const size = Math.min(pageSize, limit - totals.tracks)
    const cursor = totals.next
    const read = await database.transaction(async (tx) => {
      await tx.execute(sql`set transaction read only`)
      return readUpgradeCandidates(tx, {
        after: cursor,
        tracks: size,
        mergedNames: true,
      })
    })
    if (read.tracks) {
      const counts = await writeOrPreview(database, apply, async (tx) => {
        const { rows } = await readUpgradeCandidates(tx, {
          ids: read.trackIds,
          tracks: size,
          mergedNames: true,
        })
        return mergedNamePage(tx, apply, rows, leaving, onApplied)
      })
      for (const key of mergedNameCountKeys) totals[key] += counts[key]
    }
    totals.tracks += read.tracks
    totals.next = read.tracks < size ? null : read.last
    if (totals.next === null) break
  }
  return totals
}

export type PublicListingAlbumLinkRepair = {
  apply: boolean
  /** Listing tracks with a Spotify album ID. */
  tracks: number
  alreadyLinked: number
  /** Linked, or to be linked, to the one album that holds their Spotify album ID. */
  linked: number
  noAlbum: number
  severalAlbums: number
  next: string | null
}

const AlbumLinkRowsSchema = z.array(
  z.object({
    track_id: z.string(),
    title: z.string(),
    spotify_track_id: z.string().nullable(),
    spotify_album_id: z.string(),
    album_name: z.string().nullable(),
    duration_sec: z.number().int().nullable(),
    album_media_item_id: z.string().nullable(),
    album_link_strategy: z.string().nullable(),
    updated_at: z.string(),
  }),
)

const AlbumLinkStateRowsSchema = z.array(
  z.object({
    media_item_id: z.string(),
    album_media_item_id: z.string().nullable(),
    album_link_strategy: z.string().nullable(),
    updated_at: z.string(),
  }),
)

async function linkAlbumPage(
  tx: Transaction,
  apply: boolean,
  after: string | null,
  tracks: number,
  onApplied?: (links: PublicListingAlbumLinkUndo[]) => Promise<void>,
) {
  const rows = AlbumLinkRowsSchema.parse(
    (
      await tx.execute(sql`
        select m.id as track_id, m.title, lt.spotify_track_id, lt.spotify_album_id,
          lt.album_name, lt.duration_sec, lt.album_media_item_id, lt.album_link_strategy,
          to_json(lt.updated_at)#>>'{}' as updated_at
        from media_item m join library_track lt on lt.media_item_id = m.id
        where ${listingShadowTrack} and lt.spotify_album_id is not null
          ${after === null ? sql`` : sql`and m.id > ${after}`}
        order by m.id limit ${tracks}`)
    ).rows,
  )
  const unlinked = rows.filter(
    ({ album_media_item_id }) => album_media_item_id === null,
  )
  const claims = await spotifyAlbumClaims(
    tx,
    unlinked.map(({ spotify_album_id }) => spotify_album_id),
  )
  const links = unlinked.flatMap((row) => {
    const claim = claims.get(row.spotify_album_id)
    return claim?.albums === 1 ? [{ row, albumId: claim.id }] : []
  })
  const counts = {
    alreadyLinked: rows.length - unlinked.length,
    linked: links.length,
    noAlbum: unlinked.filter(
      ({ spotify_album_id }) => !claims.has(spotify_album_id),
    ).length,
    severalAlbums: unlinked.filter(
      ({ spotify_album_id }) => (claims.get(spotify_album_id)?.albums ?? 0) > 1,
    ).length,
  }
  if (apply && links.length) {
    // The track is stored again with the album, which fills only an empty link.
    await writeOutsideCatalogMedia(
      tx,
      links.map(({ row, albumId }) => ({
        id: row.track_id,
        media: {
          kind: 'track',
          provider: 'spotify',
          referenceType: 'track',
          externalId: row.spotify_track_id,
          title: row.title,
          durationSec: row.duration_sec,
          albumId,
          albumName: row.album_name,
          spotifyAlbumId: row.spotify_album_id,
        },
      })),
    )
    const written = new Map(
      AlbumLinkStateRowsSchema.parse(
        (
          await tx.execute(sql`
            select media_item_id, album_media_item_id, album_link_strategy,
              to_json(updated_at)#>>'{}' as updated_at
            from library_track
            where media_item_id = any(${sql.param(links.map(({ row }) => row.track_id))}::text[])`)
        ).rows,
      ).map((row) => [row.media_item_id, row]),
    )
    const entries = links.flatMap(
      ({ row, albumId }): PublicListingAlbumLinkUndo[] => {
        const link = written.get(row.track_id)
        return link?.album_media_item_id === albumId &&
          link.album_link_strategy === 'spotify-album'
          ? [
              {
                trackId: row.track_id,
                albumId,
                spotifyAlbumId: row.spotify_album_id,
                oldStrategy: row.album_link_strategy,
                oldUpdatedAt: row.updated_at,
                linkedUpdatedAt: link.updated_at,
              },
            ]
          : []
      },
    )
    if (entries.length !== links.length)
      throw new Error('A listing album link was not written.')
    await onApplied?.(entries)
  }
  return { tracks: rows.length, last: rows.at(-1)?.track_id ?? null, counts }
}

/**
 * Link each public listing track that has no album to the one album row, in
 * the library or outside it, that holds its Spotify album ID, as a new
 * listing page links it. No album is created, and an ID that two albums hold
 * links neither. Each page commits on its own under the shared track-write
 * lock. Without `apply` it only counts.
 */
export async function linkPublicListingAlbums(
  database: Database = db,
  {
    apply = false,
    limit = 500,
    pageSize = 100,
    after = null,
    onApplied,
  }: {
    apply?: boolean
    limit?: number
    pageSize?: number
    after?: string | null
    onApplied?: (links: PublicListingAlbumLinkUndo[]) => Promise<void>
  } = {},
): Promise<PublicListingAlbumLinkRepair> {
  const totals: PublicListingAlbumLinkRepair = {
    apply,
    tracks: 0,
    alreadyLinked: 0,
    linked: 0,
    noAlbum: 0,
    severalAlbums: 0,
    next: after,
  }
  while (totals.tracks < limit) {
    const size = Math.min(pageSize, limit - totals.tracks)
    const cursor = totals.next
    const page = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      return linkAlbumPage(tx, apply, cursor, size, onApplied)
    })
    totals.tracks += page.tracks
    totals.alreadyLinked += page.counts.alreadyLinked
    totals.linked += page.counts.linked
    totals.noAlbum += page.counts.noAlbum
    totals.severalAlbums += page.counts.severalAlbums
    totals.next = page.tracks < size ? null : page.last
    if (totals.next === null) break
  }
  return totals
}

export type PublicListingArtistUndoResult = {
  apply: boolean
  entries: number
  restored: number
  alreadyUndone: number
  changed: number
  artistsRemoved: number
  /** Artists the repair made that stay, because something credits or refers to them. */
  artistsKept: number
  /** Credit evidence of restored entries, for records of a MusicBrainz upgrade. */
  evidenceRemoved?: number
  /** Automatic Core matches saved for artists a MusicBrainz upgrade created. */
  coreMatchesRemoved?: number
  /** Such matches confirmed, dismissed or replaced since, which stay with their artist. */
  coreMatchesKept?: number
  /** For records of the album link pass. */
  albumLinksRemoved?: number
  albumLinksAlreadyRemoved?: number
  albumLinksChanged?: number
}

const UndoStateRowsSchema = z.array(
  z.object({
    index: z.number().int(),
    old_artist: z
      .object({
        id: z.string(),
        name: z.string(),
        sort_name: z.string().nullable(),
        catalog_provider: z.string().nullable(),
        catalog_external_id: z.string().nullable(),
        added_to_library: z.boolean(),
        scrobble_count: z.number().int(),
        merged_into_id: z.string().nullable(),
        created_at: z.string(),
        updated_at: z.string(),
      })
      .nullable(),
    old_credit: z.boolean(),
    new_credit: z
      .object({
        billing_order: z.number().int(),
        credited_as: z.string().nullable(),
      })
      .nullable(),
    new_artist_current: z.boolean(),
    track: z.boolean(),
  }),
)

function sameArtist(
  row: NonNullable<z.infer<typeof UndoStateRowsSchema>[number]['old_artist']>,
  recorded: PublicListingArtistUndo['oldArtist'],
) {
  return (
    row.id === recorded.id &&
    row.name === recorded.name &&
    row.sort_name === recorded.sortName &&
    row.catalog_provider === recorded.catalogProvider &&
    row.catalog_external_id === recorded.catalogExternalId &&
    row.added_to_library === recorded.addedToLibrary &&
    row.scrobble_count === recorded.scrobbleCount &&
    row.merged_into_id === recorded.mergedIntoId &&
    row.created_at === recorded.createdAt &&
    row.updated_at === recorded.updatedAt
  )
}

type UndoStatus = 'undone' | 'repaired' | 'changed'

/**
 * The old artists a record deleted. A name repair always deleted its old
 * artist; a MusicBrainz upgrade says whether it did, and an artist several
 * of its pages moved credits from was deleted by the last of them.
 */
function deletedOldArtists(entries: readonly PublicListingArtistUndo[]) {
  return new Set(
    entries.flatMap(({ oldArtist, oldArtistDeleted }) =>
      oldArtistDeleted === false ? [] : [oldArtist.id],
    ),
  )
}

/**
 * Where each entry stands: as the repair left it, already undone, or changed
 * since. Entries that moved to the same credit of one track are judged
 * together, since undoing any of them removes that shared credit. An old
 * artist the repair kept must still be there, unmerged.
 */
async function readUndoState(
  tx: Transaction,
  entries: readonly PublicListingArtistUndo[],
  deleted: ReadonlySet<string>,
) {
  const { rows } = await tx.execute(sql`
    select e.index,
      (select row_to_json(x) from (select ${artistColumns} from artist a where a.id = e.old_artist) x) as old_artist,
      exists (select from media_credit c where c.media_item_id = e.track
        and c.artist_id = e.old_artist and c.role = 'artist') as old_credit,
      (select row_to_json(y) from (select c.billing_order, c.credited_as from media_credit c
        where c.media_item_id = e.track and c.artist_id = e.new_artist and c.role = 'artist') y) as new_credit,
      exists (select from artist a where a.id = e.new_artist and a.merged_into_id is null) as new_artist_current,
      exists (select from media_item m where m.id = e.track) as track
    from jsonb_to_recordset(${JSON.stringify(
      entries.map((entry, index) => ({
        index,
        track: entry.trackId,
        old_artist: entry.oldArtist.id,
        new_artist: entry.newArtistId,
      })),
    )}::jsonb) as e(index int, track text, old_artist text, new_artist text)
    order by e.index`)
  const states = UndoStateRowsSchema.parse(rows).flatMap(
    ({ index, ...state }) => {
      const entry = entries[index]
      return entry ? [{ entry, state }] : []
    },
  )
  const groups = new Map<string, typeof states>()
  for (const item of states) {
    const key = creditKey(item.entry.trackId, item.entry.newArtistId)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  return [...groups.values()].flatMap((members) => {
    const shared = members[0]?.state.new_credit ?? null
    // A credit the track had before the repair stays when the repair is undone.
    const kept = members.some(({ entry }) => entry.alreadyCredited)
    const restored = ({ entry, state }: (typeof members)[number]) =>
      state.old_artist !== null &&
      (!deleted.has(entry.oldArtist.id) ||
        sameArtist(state.old_artist, entry.oldArtist)) &&
      state.old_credit
    const pending = ({ entry, state }: (typeof members)[number]) =>
      (deleted.has(entry.oldArtist.id)
        ? state.old_artist === null
        : state.old_artist?.merged_into_id === null) &&
      !state.old_credit &&
      state.track &&
      state.new_artist_current
    const intact =
      members.every((member) => restored(member) || pending(member)) &&
      (shared
        ? members.every(
            ({ entry }) =>
              shared.billing_order === entry.newPosition &&
              shared.credited_as === entry.newCreditedAs,
          )
        : // Only an earlier undo of a sibling may have removed the shared credit.
          !kept && members.some(restored))
    return members.map((member) => {
      const status: UndoStatus =
        restored(member) && (kept || shared === null)
          ? 'undone'
          : intact && pending(member)
            ? 'repaired'
            : 'changed'
      return { entry: member.entry, status }
    })
  })
}

/**
 * Pages of whole groups, so entries sharing a credit, or an old artist the
 * undo restores once for all of them, are never split.
 */
function undoPages(
  entries: readonly PublicListingArtistUndo[],
  pageSize: number,
) {
  const groups: PublicListingArtistUndo[][] = []
  const byKey = new Map<string, PublicListingArtistUndo[]>()
  const keysOf = (entry: PublicListingArtistUndo) => [
    creditKey(entry.trackId, entry.newArtistId),
    `\n${entry.oldArtist.id}`,
  ]
  for (const entry of entries) {
    const [group, ...joined] = [
      ...new Set(
        keysOf(entry).flatMap((key) => {
          const found = byKey.get(key)
          return found ? [found] : []
        }),
      ),
    ]
    const target = group ?? []
    if (!group) groups.push(target)
    for (const other of joined) {
      target.push(...other)
      groups.splice(groups.indexOf(other), 1)
      for (const member of other)
        for (const key of keysOf(member)) byKey.set(key, target)
    }
    target.push(entry)
    for (const key of keysOf(entry)) byKey.set(key, target)
  }
  const pages: PublicListingArtistUndo[][] = []
  let page: PublicListingArtistUndo[] = []
  for (const group of groups) {
    if (page.length && page.length + group.length > pageSize) {
      pages.push(page)
      page = []
    }
    page.push(...group)
  }
  if (page.length) pages.push(page)
  return pages
}

async function restoreEntries(
  tx: Transaction,
  entries: readonly PublicListingArtistUndo[],
  deleted: ReadonlySet<string>,
) {
  if (!entries.length) return
  const artists = new Map(
    entries.flatMap(
      ({ oldArtist }): [string, PublicListingArtistUndo['oldArtist']][] =>
        deleted.has(oldArtist.id) ? [[oldArtist.id, oldArtist]] : [],
    ),
  )
  if (artists.size)
    await tx.execute(sql`
    insert into artist (id, name, sort_name, catalog_provider, catalog_external_id,
      added_to_library, scrobble_count, merged_into_id, created_at, updated_at)
    select r.id, r.name, r."sortName", r."catalogProvider", r."catalogExternalId",
      r."addedToLibrary", r."scrobbleCount", r."mergedIntoId",
      r."createdAt"::timestamp, r."updatedAt"::timestamp
    from jsonb_to_recordset(${JSON.stringify([...artists.values()])}::jsonb)
      as r(id text, name text, "sortName" text, "catalogProvider" text, "catalogExternalId" text,
        "addedToLibrary" boolean, "scrobbleCount" int, "mergedIntoId" text,
        "createdAt" text, "updatedAt" text)`)
  const moved = entries.filter(({ alreadyCredited }) => !alreadyCredited)
  if (moved.length)
    await tx.execute(sql`
      delete from media_credit c
      using jsonb_to_recordset(${JSON.stringify(
        moved.map(({ trackId, newArtistId }) => ({
          track: trackId,
          artist: newArtistId,
        })),
      )}::jsonb) as r(track text, artist text)
      where c.media_item_id = r.track and c.artist_id = r.artist and c.role = 'artist'`)
  await tx.execute(sql`
    insert into media_credit (media_item_id, artist_id, role, billing_order, credited_as)
    select r.track, r.artist, 'artist', r.position, r.credited_as
    from jsonb_to_recordset(${JSON.stringify(
      entries.map((entry) => ({
        track: entry.trackId,
        artist: entry.oldArtist.id,
        position: entry.position,
        credited_as: entry.oldCreditedAs,
      })),
    )}::jsonb) as r(track text, artist text, position int, credited_as text)
    order by r.track, r.position`)
}

type CreatedArtistRecord = NonNullable<PublicListingArtistUndo['createdArtist']>

const CoreMatchStateRowsSchema = z.array(
  z.object({ id: z.string(), unchanged: z.boolean() }),
)

/**
 * Remove the artists a repair made once nothing credits them, with the
 * automatic MusicBrainz Core matches and profiles creating them saved. One
 * that was renamed, merged or has gained any reference since stays, and so
 * does one whose Core match was confirmed, dismissed or replaced since, with
 * that match. Evidence in `leavingEvidence` is evidence this undo removes.
 */
async function removeCreatedArtists(
  tx: Transaction,
  created: ReadonlyMap<string, CreatedArtistRecord>,
  apply: boolean,
  leaving: ReadonlySet<string>,
  leavingEvidence: readonly string[] = [],
) {
  const matches = [...created.values()].flatMap(({ id, coreMatches = [] }) =>
    coreMatches.map((match) => ({ artist: id, ...match })),
  )
  if (!created.size)
    return { removed: 0, kept: 0, coreMatchesRemoved: 0, coreMatchesKept: 0 }
  const states = matches.length
    ? CoreMatchStateRowsSchema.parse(
        (
          await tx.execute(sql`
            select x.id, (x.status = 'automatic' and x.artist_id = r.artist
              and x.evidence::text = r.evidence
              and to_json(x.updated_at)#>>'{}' = r."updatedAt") as unchanged
            from musicbrainz_core_match x
            join jsonb_to_recordset(${JSON.stringify(matches)}::jsonb)
              as r(id text, artist text, evidence text, "updatedAt" text) on r.id = x.id`)
        ).rows,
      )
    : []
  const coreMatches = states.flatMap(({ id, unchanged }) =>
    unchanged ? [id] : [],
  )
  const snapshots = [...created.values()].flatMap(({ profileSnapshots = [] }) =>
    profileSnapshots.map(({ id }) => id),
  )
  const rows = [...created].map(([id, artist]) => ({
    id,
    name: artist.name,
    catalogProvider: artist.catalogProvider,
    catalogExternalId: artist.catalogExternalId,
  }))
  const CandidateSchema = z.array(
    z.object({ id: z.string(), unchanged: z.boolean() }),
  )
  const existing = CandidateSchema.parse(
    (
      await tx.execute(sql`
        select a.id, (a.name = r.name and a.catalog_provider = r."catalogProvider"
          and a.catalog_external_id is not distinct from r."catalogExternalId"
          and a.merged_into_id is null
          and not a.added_to_library and ${artistUnreferenced(sql`a.id`, {
            observations: leavingEvidence,
            coreMatches,
            snapshots,
          })}) as unchanged
        from artist a
        join jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as r(id text, name text, "catalogProvider" text, "catalogExternalId" text) on r.id = a.id`)
    ).rows,
  )
  const candidates = existing
    .filter(({ unchanged }) => unchanged)
    .map(({ id }) => id)
  const credits = candidates.length
    ? CreditRowsSchema.parse(
        (
          await tx.execute(sql`
            select media_item_id, artist_id, billing_order, credited_as from media_credit
            where artist_id = any(${sql.param(candidates)}::text[])`)
        ).rows,
      )
    : []
  const empty = candidates.filter((id) =>
    credits.every(
      (credit) =>
        credit.artist_id !== id ||
        leaving.has(creditKey(credit.media_item_id, credit.artist_id)),
    ),
  )
  const leavingMatches = matches.filter(
    ({ id, artist }) => coreMatches.includes(id) && empty.includes(artist),
  )
  if (!apply || !empty.length)
    return {
      removed: empty.length,
      kept: existing.length - empty.length,
      coreMatchesRemoved: leavingMatches.length,
      coreMatchesKept: states.length - leavingMatches.length,
    }
  const artists = sql`${sql.param(empty)}::text[]`
  await tx.execute(sql`
    delete from artist_provider_current_state
    where artist_id = any(${artists})
      and latest_snapshot_id = any(${sql.param(snapshots)}::text[])`)
  await tx.execute(sql`
    delete from artist_provider_snapshot
    where artist_id = any(${artists}) and id = any(${sql.param(snapshots)}::text[])`)
  const matchesRemoved = IdRowsSchema.parse(
    (
      await tx.execute(sql`
        delete from musicbrainz_core_match
        where artist_id = any(${artists})
          and id = any(${sql.param(leavingMatches.map(({ id }) => id))}::text[])
        returning id`)
    ).rows,
  ).length
  const removed = IdRowsSchema.parse(
    (
      await tx.execute(sql`
        delete from artist a where a.id = any(${artists})
          and not exists (select from media_credit c where c.artist_id = a.id)
        returning a.id`)
    ).rows,
  ).length
  return {
    removed,
    kept: existing.length - removed,
    coreMatchesRemoved: matchesRemoved,
    coreMatchesKept: states.length - matchesRemoved,
  }
}

/** Remove the evidence of restored entries, or count what is there to remove. */
async function removeEvidence(
  tx: Transaction,
  ids: readonly string[],
  apply: boolean,
) {
  if (!ids.length) return 0
  const found = apply
    ? sql`delete from catalog_observation where id = any(${sql.param([...ids])}::text[]) returning id`
    : sql`select id from catalog_observation where id = any(${sql.param([...ids])}::text[])`
  return IdRowsSchema.parse((await tx.execute(found)).rows).length
}

const AlbumLinkUndoStateRowsSchema = z.array(
  z.object({
    index: z.number().int(),
    album_media_item_id: z.string().nullable(),
    album_link_strategy: z.string().nullable(),
  }),
)

/**
 * Take off the album links a link pass wrote while they are as it left them,
 * with the track's earlier update time unless it was written again since. A
 * link changed since is counted and left alone.
 */
async function undoAlbumLinks(
  tx: Transaction,
  links: readonly PublicListingAlbumLinkUndo[],
  apply: boolean,
) {
  const { rows } = await tx.execute(sql`
    select l.index, lt.album_media_item_id, lt.album_link_strategy
    from jsonb_to_recordset(${JSON.stringify(
      links.map(({ trackId }, index) => ({ index, track: trackId })),
    )}::jsonb) as l(index int, track text)
    join library_track lt on lt.media_item_id = l.track
    order by l.index`)
  const states = new Map(
    AlbumLinkUndoStateRowsSchema.parse(rows).map((row) => [row.index, row]),
  )
  const counts = { removed: 0, alreadyRemoved: 0, changed: 0 }
  const linked = links.filter((link, index) => {
    const state = states.get(index)
    if (
      state?.album_media_item_id === link.albumId &&
      state.album_link_strategy === 'spotify-album'
    )
      return true
    if (
      state?.album_media_item_id === null &&
      state.album_link_strategy === link.oldStrategy
    )
      counts.alreadyRemoved++
    else counts.changed++
    return false
  })
  counts.removed =
    apply && linked.length
      ? IdRowsSchema.parse(
          (
            await tx.execute(sql`
              update library_track lt
              set album_media_item_id = null, album_link_strategy = r.old_strategy,
                updated_at = case when lt.updated_at = r.linked_updated_at::timestamp
                  then r.old_updated_at::timestamp else lt.updated_at end
              from jsonb_to_recordset(${JSON.stringify(
                linked.map((link) => ({
                  track: link.trackId,
                  album: link.albumId,
                  old_strategy: link.oldStrategy,
                  old_updated_at: link.oldUpdatedAt,
                  linked_updated_at: link.linkedUpdatedAt,
                })),
              )}::jsonb) as r(track text, album text, old_strategy text,
                old_updated_at text, linked_updated_at text)
              where lt.media_item_id = r.track and lt.album_media_item_id = r.album
                and lt.album_link_strategy = 'spotify-album'
              returning lt.media_item_id as id`)
          ).rows,
        ).length
      : linked.length
  return counts
}

/**
 * Put back the credits and artists of a repair record, remove the evidence
 * and artists it created and the album links it wrote. An entry is restored
 * only while it is as the repair left it; one changed since is counted and
 * left alone. Without `apply` it only counts.
 */
export async function undoPublicListingArtistRepair(
  database: Database,
  entries: readonly PublicListingArtistUndo[],
  {
    apply = false,
    pageSize = 200,
    albumLinks,
  }: {
    apply?: boolean
    pageSize?: number
    albumLinks?: readonly PublicListingAlbumLinkUndo[]
  } = {},
): Promise<PublicListingArtistUndoResult> {
  const result: PublicListingArtistUndoResult = {
    apply,
    entries: entries.length,
    restored: 0,
    alreadyUndone: 0,
    changed: 0,
    artistsRemoved: 0,
    artistsKept: 0,
  }
  const deleted = deletedOldArtists(entries)
  if (entries.some(({ evidenceId }) => evidenceId)) result.evidenceRemoved = 0
  // Credits and evidence this undo takes off the artists it may then remove.
  const leaving = new Set<string>()
  const leavingEvidence: string[] = []
  for (const page of undoPages(entries, pageSize)) {
    const { states, evidence } = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      const read = await readUndoState(tx, page, deleted)
      const repaired = read.flatMap(({ entry, status }) =>
        status === 'repaired' ? [entry] : [],
      )
      if (apply) await restoreEntries(tx, repaired, deleted)
      return {
        states: read,
        evidence: await removeEvidence(
          tx,
          repaired.flatMap(({ evidenceId }) => evidenceId ?? []),
          apply,
        ),
      }
    })
    if (result.evidenceRemoved !== undefined) result.evidenceRemoved += evidence
    for (const { entry, status } of states) {
      if (status === 'repaired') {
        result.restored++
        if (!entry.alreadyCredited)
          leaving.add(creditKey(entry.trackId, entry.newArtistId))
        if (entry.evidenceId) leavingEvidence.push(entry.evidenceId)
      } else if (status === 'undone') result.alreadyUndone++
      else result.changed++
    }
  }
  const created = new Map<string, CreatedArtistRecord>()
  for (const { createdArtist } of entries)
    if (createdArtist) created.set(createdArtist.id, createdArtist)
  const artists = await database.transaction(async (tx) => {
    if (apply) await lockLibraryTrackWrites(tx)
    else await tx.execute(sql`set transaction read only`)
    return removeCreatedArtists(
      tx,
      created,
      apply,
      apply ? new Set() : leaving,
      apply ? [] : leavingEvidence,
    )
  })
  result.artistsRemoved = artists.removed
  result.artistsKept = artists.kept
  if (entries.some(({ createdArtist }) => createdArtist?.coreMatches?.length)) {
    result.coreMatchesRemoved = artists.coreMatchesRemoved
    result.coreMatchesKept = artists.coreMatchesKept
  }
  if (albumLinks) {
    result.albumLinksRemoved = 0
    result.albumLinksAlreadyRemoved = 0
    result.albumLinksChanged = 0
    for (let start = 0; start < albumLinks.length; start += pageSize) {
      const links = await database.transaction(async (tx) => {
        if (apply) await lockLibraryTrackWrites(tx)
        else await tx.execute(sql`set transaction read only`)
        return undoAlbumLinks(
          tx,
          albumLinks.slice(start, start + pageSize),
          apply,
        )
      })
      result.albumLinksRemoved += links.removed
      result.albumLinksAlreadyRemoved += links.alreadyRemoved
      result.albumLinksChanged += links.changed
    }
  }
  return result
}

/** The file the repair script writes with `--record` and reads with `--undo`. */
export const PublicListingArtistRecordSchema = z.object({
  version: z.literal(1),
  startedAt: z.string(),
  entries: z.array(PublicListingArtistUndoSchema),
  /** Written by the album link pass only. */
  albumLinks: z.array(PublicListingAlbumLinkUndoSchema).optional(),
})
