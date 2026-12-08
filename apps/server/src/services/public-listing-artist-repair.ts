import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { writeArtistCredits } from './artist-names'
import { provisionalCatalogArtistId } from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import {
  listingArtistId,
  resolveListingArtists,
  writeListingArtists,
  type ListingCredit,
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
  /** The album artist this repair made, removed on undo once it has no credits. */
  createdArtist: z
    .object({
      id: z.string(),
      name: z.string(),
      catalogProvider: z.string(),
    })
    .nullable(),
  /** The track already credited the new artist, so undo keeps that credit. */
  alreadyCredited: z.boolean(),
})
export type PublicListingArtistUndo = z.infer<
  typeof PublicListingArtistUndoSchema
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
 * listing, series member or change journal entry.
 */
function artistUnreferenced(id: SQL) {
  return sql`not exists (select from artist n where n.merged_into_id = ${id})
    and not exists (select from catalog_observation o
      where o.target_kind in ('artist', 'person') and o.target_id = ${id})
    and not exists (select from catalog_observation o
      where o.subject_kind in ('artist', 'person') and o.subject_id = ${id})
    and not exists (select from catalog_native_addition n
      where n.target_kind in ('artist', 'person') and n.target_id = ${id})
    and not exists (select from artist_provider_current_state s where s.artist_id = ${id})
    and not exists (select from artist_provider_snapshot s where s.artist_id = ${id})
    and not exists (select from artist_selection_member s where s.artist_id = ${id})
    and not exists (select from musicbrainz_core_match x where x.artist_id = ${id})
    and not exists (select from musicbrainz_local_identity x where x.artist_id = ${id})
    and not exists (select from provider_response x where x.artist_id = ${id})
    and not exists (select from spotify_artist_album_listing x where x.artist_id = ${id})
    and not exists (select from typed_series_member x where x.local_artist_id = ${id})
    and not exists (select from typed_series_member_history x where x.local_artist_id = ${id})
    and not exists (select from library_change_effect e
      where e.record_ids && array[${id}]::text[])`
}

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
      where a.catalog_provider = 'spotify' and a.catalog_external_id is null
        and a.merged_into_id is null and not a.added_to_library
        and left(a.id, 15) = 'catalog-artist_'
        and m.media_type = 'track' and not m.in_library and m.source_label = 'spotify'
        and m.metadata->>'legacyHidden' is distinct from 'true'
        ${after === null ? sql`` : sql`and m.id > ${after}`}
        and exists (select from catalog_observation o
          where o.target_kind = 'track' and o.target_id = m.id and o.operation = 'playlist-contents'
            and o.provider in ('social-fetch', 'groundsocial') and o.relationship_role = 'playlist_entry')
        and not exists (select from media_credit other where other.artist_id = a.id
          and (other.media_item_id, other.role) <> (c.media_item_id, c.role))
        and ${artistUnreferenced(sql`a.id`)}
        and not exists (select from catalog_native_addition n
          where n.target_kind = 'track' and n.target_id = m.id)
        and not exists (select from library_change_effect e
          where e.record_ids && array[m.id]::text[])
        and not exists (select from catalog_media_alias x
          where x.alias_id = m.id or x.media_item_id = m.id)
        and not exists (select from media_override x where x.media_item_id = m.id)
        and not exists (select from provider_reference_override x where x.media_item_id = m.id)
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
    if (!credit) return []
    const resolved = library.get(row.name)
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
  const trackIds = [...new Set(planned.map(({ row }) => row.track_id))]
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
      planned.map(({ row }) => ({
        track: row.track_id,
        artist: row.artist_id,
      })),
    )}::jsonb) as old(track text, artist text)
    where c.media_item_id = old.track and c.artist_id = old.artist and c.role = 'artist'`)
  await writeArtistCredits(
    tx,
    planned.map(({ row, credit, resolved, artistId }) => ({
      mediaItemId: row.track_id,
      name: credit.name,
      role: 'artist',
      billingOrder: row.billing_order,
      artistId,
      creditedAs: resolved?.creditedAs,
    })),
  )
  const written = await trackCredits()
  const entries = planned.flatMap(
    ({ row, artistId, target }): PublicListingArtistUndo[] => {
      const key = creditKey(row.track_id, artistId)
      const credit = written.get(key)
      const name = albumTargets.get(target)
      return credit
        ? [
            {
              oldArtist: {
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
              },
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
  const deleted = IdRowsSchema.parse(
    (
      await tx.execute(sql`
        delete from artist a
        where a.id = any(${sql.param(planned.map(({ row }) => row.artist_id))}::text[])
          and a.catalog_provider = 'spotify' and a.catalog_external_id is null
          and not exists (select from media_credit c where c.artist_id = a.id)
        returning a.id`)
    ).rows,
  )
  await onApplied?.(entries)
  return {
    ...counts,
    albumArtistsCreated: created.size,
    creditsMoved: removed.rowCount ?? 0,
    artistsDeleted: deleted.length,
  }
}

/**
 * Join the per-recording artists that public Spotify listings made to the
 * library artist of the same exact name, else to one provisional artist per
 * Spotify album and name, and remove the emptied rows. Each page of tracks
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

export type PublicListingArtistUndoResult = {
  apply: boolean
  entries: number
  restored: number
  alreadyUndone: number
  changed: number
  artistsRemoved: number
  /** Album artists the repair made that stay, because something credits or refers to them. */
  artistsKept: number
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
 * Where each entry stands: as the repair left it, already undone, or changed
 * since. Entries that moved to the same credit of one track are judged
 * together, since undoing any of them removes that shared credit.
 */
async function readUndoState(
  tx: Transaction,
  entries: readonly PublicListingArtistUndo[],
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
      sameArtist(state.old_artist, entry.oldArtist) &&
      state.old_credit
    const pending = ({ state }: (typeof members)[number]) =>
      state.old_artist === null &&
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

/** Pages of whole groups, so entries sharing a credit are never split. */
function undoPages(
  entries: readonly PublicListingArtistUndo[],
  pageSize: number,
) {
  const groups = new Map<string, PublicListingArtistUndo[]>()
  for (const entry of entries) {
    const key = creditKey(entry.trackId, entry.newArtistId)
    groups.set(key, [...(groups.get(key) ?? []), entry])
  }
  const pages: PublicListingArtistUndo[][] = []
  let page: PublicListingArtistUndo[] = []
  for (const group of groups.values()) {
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
) {
  if (!entries.length) return
  await tx.execute(sql`
    insert into artist (id, name, sort_name, catalog_provider, catalog_external_id,
      added_to_library, scrobble_count, merged_into_id, created_at, updated_at)
    select r.id, r.name, r."sortName", r."catalogProvider", r."catalogExternalId",
      r."addedToLibrary", r."scrobbleCount", r."mergedIntoId",
      r."createdAt"::timestamp, r."updatedAt"::timestamp
    from jsonb_to_recordset(${JSON.stringify(entries.map(({ oldArtist }) => oldArtist))}::jsonb)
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

/**
 * Remove the album artists a repair made once nothing credits them. One that
 * was renamed, merged or has gained any reference since stays.
 */
async function removeCreatedArtists(
  tx: Transaction,
  created: ReadonlyMap<string, { name: string; catalogProvider: string }>,
  apply: boolean,
  leaving: ReadonlySet<string>,
) {
  if (!created.size) return { removed: 0, kept: 0 }
  const rows = [...created].map(([id, artist]) => ({ id, ...artist }))
  const CandidateSchema = z.array(
    z.object({ id: z.string(), unchanged: z.boolean() }),
  )
  const existing = CandidateSchema.parse(
    (
      await tx.execute(sql`
        select a.id, (a.name = r.name and a.catalog_provider = r."catalogProvider"
          and a.catalog_external_id is null and a.merged_into_id is null
          and not a.added_to_library and ${artistUnreferenced(sql`a.id`)}) as unchanged
        from artist a
        join jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as r(id text, name text, "catalogProvider" text) on r.id = a.id`)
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
  const removed =
    apply && empty.length
      ? IdRowsSchema.parse(
          (
            await tx.execute(sql`
              delete from artist a where a.id = any(${sql.param(empty)}::text[])
                and not exists (select from media_credit c where c.artist_id = a.id)
              returning a.id`)
          ).rows,
        ).length
      : empty.length
  return { removed, kept: existing.length - removed }
}

/**
 * Put back the credits and artists of a repair record. An entry is restored
 * only while it is as the repair left it; one changed since is counted and
 * left alone. Without `apply` it only counts.
 */
export async function undoPublicListingArtistRepair(
  database: Database,
  entries: readonly PublicListingArtistUndo[],
  {
    apply = false,
    pageSize = 200,
  }: { apply?: boolean; pageSize?: number } = {},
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
  // Credits this undo takes off the album artists it may then remove.
  const leaving = new Set<string>()
  for (const page of undoPages(entries, pageSize)) {
    const states = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      const read = await readUndoState(tx, page)
      if (apply)
        await restoreEntries(
          tx,
          read.flatMap(({ entry, status }) =>
            status === 'repaired' ? [entry] : [],
          ),
        )
      return read
    })
    for (const { entry, status } of states) {
      if (status === 'repaired') {
        result.restored++
        if (!entry.alreadyCredited)
          leaving.add(creditKey(entry.trackId, entry.newArtistId))
      } else if (status === 'undone') result.alreadyUndone++
      else result.changed++
    }
  }
  const created = new Map<string, { name: string; catalogProvider: string }>()
  for (const { createdArtist } of entries)
    if (createdArtist)
      created.set(createdArtist.id, {
        name: createdArtist.name,
        catalogProvider: createdArtist.catalogProvider,
      })
  const artists = await database.transaction(async (tx) => {
    if (apply) await lockLibraryTrackWrites(tx)
    else await tx.execute(sql`set transaction read only`)
    return removeCreatedArtists(tx, created, apply, apply ? new Set() : leaving)
  })
  result.artistsRemoved = artists.removed
  result.artistsKept = artists.kept
  return result
}

/** The file the repair script writes with `--record` and reads with `--undo`. */
export const PublicListingArtistRecordSchema = z.object({
  version: z.literal(1),
  startedAt: z.string(),
  entries: z.array(PublicListingArtistUndoSchema),
})
