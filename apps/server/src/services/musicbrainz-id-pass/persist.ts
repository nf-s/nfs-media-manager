import { type SQL, and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { JsonValueSchema, type JsonValue } from '@repo/media-plugin-sdk'
import type {
  MusicBrainzIdPassCandidate,
  MusicBrainzIdPassItemKind,
  MusicBrainzIdPassSelection,
} from '@repo/schemas/musicbrainz-id-pass'
import { createAlbumMatchRejectionPredicate } from '@/lib/album-match-identities'
import type { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { musicBrainzLocalIdentity, providerReference } from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from '@/services/album-match-rejections'
import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { rawSpotifyAlbumReleaseIds } from '@/services/spotify-release-claims'
import { recordTrackIsrcs } from '@/services/track-isrcs'
import { retainIdPassReviews } from '../match-review-items'
import {
  heldKey,
  musicBrainzIdPassNativeColumns,
  musicBrainzLocalMarker,
  readHeldIdentities,
  referenceIdentity,
} from './library'
import { musicBrainzIdPassHeldMbidMethod } from './held-mbid'
import type { MusicBrainzIdPassDecided } from './selection'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type MusicBrainzIdPassRun = {
  runId: string
  jobId: string | null
  exportName: string
}

/** Kinds of working ID the pass writes for each kind of item. */
/**
 * The only (item kind, service, kind) pairs the pass writes as working IDs.
 * Every other selection stays evidence in `musicbrainz_local_identity`. Each
 * entry names the reader that finds the stored row; no reader matches an
 * `album` or `track` reference type without also matching its provider.
 */
export const musicBrainzIdPassWorkingIds = {
  album: [
    // catalog-discoveries resolveCatalogReferences, album-imports findAlbumCandidates,
    // header link and playback (album.spotify_url).
    { service: 'spotify', kind: 'album' },
    // provider-identification hasProviderIdentifier and the TIDAL album adapter.
    { service: 'tidal', kind: 'album' },
    // provider-identification hasProviderIdentifier (Discogs), album-match-identities.
    { service: 'discogs', kind: 'master' },
    { service: 'discogs', kind: 'release' },
    // provider-identification hasProviderIdentifier (Last.fm album URL).
    { service: 'lastfm', kind: 'url' },
    // provider-identification hasProviderIdentifier and the serply RYM lookup.
    { service: 'rym', kind: 'rym-url' },
    // musicbrainz-reference-identities typedMusicBrainzReference, resolveCatalogReferences.
    { service: 'musicbrainz', kind: 'release-group' },
    // No lookup reads these yet; the owner keeps them (audited: no reader takes
    // an `album` reference without its provider).
    { service: 'applemusic', kind: 'album' },
    { service: 'deezer', kind: 'album' },
    { service: 'bandcamp', kind: 'album' },
  ],
  track: [
    // effective-recording-mbid recordingMbidCandidates, typedMusicBrainzReference.
    { service: 'musicbrainz', kind: 'recording' },
    // track-browse-links, catalog-discoveries existingMedia, library_track.spotify_track_id.
    { service: 'spotify', kind: 'track' },
    // track-browse-links, tidal-similar currentTidalReference, tidal-track-match.
    { service: 'tidal', kind: 'track' },
    // track-isrcs recordTrackIsrcs; read by trackIsrcsExpression and similar-library-matches.
    { service: 'isrc', kind: 'isrc' },
    // track-browse-links (Last.fm track link).
    { service: 'lastfm', kind: 'track-url' },
    // sonovault-track-lookup directTrackIds (applemusic_id and beatport_id inputs).
    { service: 'applemusic', kind: 'track' },
    { service: 'beatport', kind: 'track' },
    // No lookup reads these yet; the owner keeps them.
    { service: 'deezer', kind: 'track' },
    { service: 'bandcamp', kind: 'track' },
  ],
} as const satisfies Record<
  'album' | 'track',
  readonly { service: string; kind: string }[]
>

/** Whether a service and kind is written as a working ID for this kind of item. */
export function isWorkingIdPair(
  itemKind: MusicBrainzIdPassItemKind,
  selection: Pick<MusicBrainzIdPassSelection, 'service' | 'kind'>,
) {
  if (itemKind === 'artist') return false
  const pairs: readonly { service: string; kind: string }[] =
    musicBrainzIdPassWorkingIds[itemKind]
  return pairs.some(
    (pair) =>
      pair.service === selection.service && pair.kind === selection.kind,
  )
}

/**
 * Whether a selection becomes a working ID: a new or replaced value of an
 * allow-listed pair. Artists are evidence only: the app keeps artist IDs in
 * provider profiles and catalog identities, which claim and merge artists.
 */
export function writesWorkingId(
  itemKind: MusicBrainzIdPassItemKind,
  selection: MusicBrainzIdPassSelection,
) {
  if (selection.value === null) return false
  if (selection.state !== 'new' && selection.state !== 'replaced') return false
  return isWorkingIdPair(itemKind, selection)
}

/** Where a working ID is stored: ISRCs under MusicBrainz, everything else under its own service. */
function referenceTarget(selection: { service: string; kind: string }) {
  return selection.service === 'isrc'
    ? { provider: 'musicbrainz', referenceType: 'isrc' }
    : { provider: selection.service, referenceType: selection.kind }
}

const emptyCounts = () => ({
  evidence: 0,
  references: 0,
  columns: 0,
  /** Earlier runs' rows this run moved into its own row's `supersedes`. */
  superseded: 0,
  clearedColumns: 0,
  /** Earlier pass rows the library also holds: unmarked and left in place. */
  referencesKeptAsLibrary: 0,
  stale: 0,
  blocked: 0,
})
export type MusicBrainzIdPassWriteCounts = ReturnType<typeof emptyCounts>

/**
 * An earlier run's row this run replaced, kept inside the replacing row's
 * marker so reverting the replacing run can put it back exactly. `columns`
 * are the native columns the replacing run cleared.
 */
type Superseded = {
  id: string
  provider: string
  referenceType: string
  externalId: string
  isPrimary: boolean
  metadata: { [key: string]: JsonValue }
  columns: string[]
}

const SupersededSchema = z.object({
  id: z.string(),
  provider: z.string(),
  referenceType: z.string(),
  externalId: z.string(),
  isPrimary: z.boolean(),
  metadata: z.record(z.string(), JsonValueSchema),
  columns: z.array(z.string()),
})

const MarkerSchema = z.object({
  runId: z.string(),
  columns: z.array(z.string()).catch([]),
  supersedes: z.array(SupersededSchema).catch([]),
})

const markerOf = (metadata: { [key: string]: JsonValue }) =>
  MarkerSchema.safeParse(metadata[musicBrainzLocalMarker]).data

/** The metadata with the marker's `supersedes` replaced. */
function withSupersedes(
  metadata: { [key: string]: JsonValue },
  entries: Superseded[],
): { [key: string]: JsonValue } {
  const marker = z
    .record(z.string(), JsonValueSchema)
    .safeParse(metadata[musicBrainzLocalMarker]).data
  return marker
    ? {
        ...metadata,
        [musicBrainzLocalMarker]: { ...marker, supersedes: entries },
      }
    : metadata
}

/** Drops one run's entries; what such an entry itself superseded takes its place. */
function withoutRun(entries: Superseded[], runId: string): Superseded[] {
  return entries.flatMap((entry) => {
    const marker = markerOf(entry.metadata)
    if (!marker) return []
    const nested = withoutRun(marker.supersedes, runId)
    return marker.runId === runId
      ? nested
      : [{ ...entry, metadata: withSupersedes(entry.metadata, nested) }]
  })
}

const PassRowsSchema = z.array(
  z.object({
    id: z.string(),
    mediaItemId: z.string(),
    kind: z.enum(['album', 'track']),
    provider: z.string(),
    referenceType: z.string(),
    externalId: z.string(),
    isPrimary: z.boolean(),
    metadata: z.record(z.string(), JsonValueSchema),
  }),
)
type PassRow = z.infer<typeof PassRowsSchema>[number]

/** The pass's own reference rows that match `condition` (alias `r`), locked for this transaction. */
async function readPassRows(tx: Transaction, condition: SQL) {
  return PassRowsSchema.parse(
    (
      await tx.execute(sql`
        select r.id, r.media_item_id as "mediaItemId", m.media_type as kind, r.provider,
          r.reference_type as "referenceType", r.external_id as "externalId",
          r.is_primary as "isPrimary", r.metadata
        from provider_reference r join media_item m on m.id = r.media_item_id
        where r.metadata ? ${musicBrainzLocalMarker} and m.media_type in ('album', 'track')
          and ${condition}
        order by r.id
        for update of r`)
    ).rows,
  )
}

/**
 * Splits pass rows into those the library also holds by independent
 * evidence (another accepted reference, a manual choice, a native column the
 * run did not fill, a provider snapshot or catalog observation naming the
 * ID) and those only the pass holds.
 */
async function splitIndependent(tx: Transaction, rows: readonly PassRow[]) {
  const independent = new Set<string>()
  for (const kind of ['album', 'track'] as const) {
    const own = rows.filter((row) => row.kind === kind)
    if (!own.length) continue
    const held = await readHeldIdentities(tx, kind, [
      ...new Set(own.map((row) => row.mediaItemId)),
    ])
    for (const row of own) {
      const value = referenceIdentity(
        kind,
        row.provider,
        row.referenceType,
        row.externalId,
      )
      if (
        value &&
        value !== 'core-spotify' &&
        held.get(row.mediaItemId)?.identities.get(heldKey(value))?.origin ===
          'library'
      )
        independent.add(row.id)
    }
  }
  return {
    independent: rows.filter((row) => independent.has(row.id)),
    passOnly: rows.filter((row) => !independent.has(row.id)),
  }
}

/** Makes pass rows the library's own: the marker goes, the row and native columns stay. */
async function keepAsLibrary(tx: Transaction, rows: readonly PassRow[]) {
  if (!rows.length) return 0
  const kept = await tx.execute(sql`
    update provider_reference set metadata = metadata - ${musicBrainzLocalMarker}, updated_at = now()
    where id = any(${sql.param(rows.map((row) => row.id))}::text[])
    returning id`)
  return kept.rows.length
}

const ClearedSchema = z.array(z.object({ id: z.string(), column: z.string() }))

/**
 * Deletes pass rows and clears each native column a row lists while it still
 * holds the row's value. Returns the columns cleared per row.
 */
async function deletePassRows(tx: Transaction, rows: readonly PassRow[]) {
  const cleared = new Map<string, string[]>()
  if (!rows.length) return cleared
  const ids = sql.param(rows.map((row) => row.id))
  const result = ClearedSchema.parse(
    (
      await tx.execute(sql`
        with removed as (
          delete from provider_reference r
          where r.id = any(${ids}::text[]) and r.metadata ? ${musicBrainzLocalMarker}
          returning r.id, r.media_item_id, r.external_id,
            coalesce(r.metadata->${musicBrainzLocalMarker}->'columns', '[]'::jsonb) as columns
        ), albums as (
          update album a set spotify_url = null, updated_at = now() from removed
          where a.media_item_id = removed.media_item_id
            and removed.columns ? ${musicBrainzIdPassNativeColumns.album}
            and ${spotifyAlbumIdSql(sql`a.spotify_url`)} = removed.external_id
          returning removed.id, ${musicBrainzIdPassNativeColumns.album}::text as "column"
        ), tracks as (
          update library_track t set spotify_track_id = null, updated_at = now() from removed
          where t.media_item_id = removed.media_item_id
            and removed.columns ? ${musicBrainzIdPassNativeColumns.track}
            and t.spotify_track_id = removed.external_id
          returning removed.id, ${musicBrainzIdPassNativeColumns.track}::text as "column"
        )
        select id, "column" from albums union all select id, "column" from tracks`)
    ).rows,
  )
  for (const row of rows) cleared.set(row.id, [])
  for (const { id, column } of result) cleared.get(id)?.push(column)
  return cleared
}

/** Puts superseded rows back and refills the native columns their replacement cleared, when empty. */
async function restoreSuperseded(
  tx: Transaction,
  entries: readonly (Superseded & { mediaItemId: string })[],
) {
  let references = 0
  let columns = 0
  for (const entry of entries) {
    const inserted = await tx
      .insert(providerReference)
      .values({
        id: entry.id,
        mediaItemId: entry.mediaItemId,
        provider: entry.provider,
        referenceType: entry.referenceType,
        externalId: entry.externalId,
        isPrimary: entry.isPrimary,
        metadata: entry.metadata,
      })
      .onConflictDoNothing()
      .returning({ id: providerReference.id })
    if (!inserted.length) continue
    references += 1
    if (entry.columns.includes(musicBrainzIdPassNativeColumns.album))
      columns += (
        await tx.execute(sql`update album set spotify_url = ${`https://open.spotify.com/album/${entry.externalId}`},
          updated_at = now() where media_item_id = ${entry.mediaItemId} and spotify_url is null
          returning media_item_id`)
      ).rows.length
    if (entry.columns.includes(musicBrainzIdPassNativeColumns.track))
      columns += (
        await tx.execute(sql`update library_track set spotify_track_id = ${entry.externalId},
          updated_at = now() where media_item_id = ${entry.mediaItemId} and spotify_track_id is null
            and not exists (select from library_track other where other.spotify_track_id = ${entry.externalId})
          returning media_item_id`)
      ).rows.length
  }
  return { references, columns }
}

/**
 * The match method stored for a decision: `held-mbid` when that rule
 * identified the item, else the resolver's method of its identity.
 */
function matchMethod(decision: MusicBrainzIdPassDecided) {
  return decision.heldMbid?.outcome === 'identified'
    ? musicBrainzIdPassHeldMbidMethod
    : (decision.identity?.method ?? null)
}

function referenceMetadata(
  run: MusicBrainzIdPassRun,
  decision: MusicBrainzIdPassDecided,
  selection: MusicBrainzIdPassSelection,
  supersedes: Superseded[] = [],
): Record<string, JsonValue> {
  const entity = decision.identity?.target
  const candidate: MusicBrainzIdPassCandidate | null = selection.candidate
  return {
    [musicBrainzLocalMarker]: {
      runId: run.runId,
      jobId: run.jobId,
      exportName: run.exportName,
      basis: decision.basis,
      method: matchMethod(decision),
      entity: entity
        ? { entityType: entity.entityType, mbid: entity.mbid }
        : null,
      source: candidate
        ? {
            entityType: candidate.source.entityType,
            mbid: candidate.source.mbid,
          }
        : null,
      linkType: candidate?.linkType ?? null,
      ended: candidate?.ended ?? false,
      decidedBy: selection.decidedBy,
      columns: [],
      supersedes,
    },
  }
}

/** One evidence row per distinct candidate of each identified item. */
function evidenceRows(
  decisions: readonly MusicBrainzIdPassDecided[],
  run: MusicBrainzIdPassRun,
) {
  return decisions.flatMap((decision) => {
    const identity = decision.identity
    if (!identity || !decision.basis) return []
    const basis = decision.basis
    const seen = new Set<string>()
    return decision.evidence.flatMap(
      (candidate): (typeof musicBrainzLocalIdentity.$inferInsert)[] => {
        const key = JSON.stringify([
          candidate.service,
          candidate.kind,
          candidate.value,
          candidate.source.mbid,
        ])
        if (seen.has(key)) return []
        seen.add(key)
        return [
          {
            id: createStableId(
              'mbl-identity',
              JSON.stringify([decision.kind, decision.id, key]),
            ),
            runId: run.runId,
            jobId: run.jobId,
            itemKind: decision.kind,
            mediaItemId: decision.kind === 'artist' ? null : decision.id,
            artistId: decision.kind === 'artist' ? decision.id : null,
            exportName: run.exportName,
            basis,
            matchMethod: matchMethod(decision) ?? identity.method,
            // The held-MBID rule records which source held the MBID.
            matchInput:
              identity.input && decision.heldMbid?.outcome === 'identified'
                ? { ...identity.input, source: decision.heldMbid.source }
                : identity.input,
            entityType: identity.target.entityType,
            entityMbid: identity.target.mbid,
            service: candidate.service,
            kind: candidate.kind,
            value: candidate.value,
            sourceType: candidate.source.entityType,
            sourceMbid: candidate.source.mbid,
            linkType: candidate.linkType,
            ended: candidate.ended,
          },
        ]
      },
    )
  })
}

type Write = {
  decision: MusicBrainzIdPassDecided
  selection: MusicBrainzIdPassSelection & { value: string }
  replaces: boolean
}

function isSpotifyAlbumSelection({
  service,
  kind,
}: Pick<MusicBrainzIdPassSelection, 'service' | 'kind'>) {
  return service === 'spotify' && kind === 'album'
}

const IdRowsSchema = z.array(z.object({ id: z.string() }))

/** Lock in catalogue order, then fence edits to each proposed album before rechecking. */
async function lockSpotifyAlbumTargets(
  tx: Transaction,
  decisions: readonly MusicBrainzIdPassDecided[],
) {
  const ids = decisions.flatMap((decision) =>
    decision.kind === 'album' &&
    decision.identity !== null &&
    decision.selections.some(
      (selection) =>
        isSpotifyAlbumSelection(selection) &&
        writesWorkingId('album', selection),
    )
      ? [decision.id]
      : [],
  )
  if (!ids.length) return new Set<string>()
  await lockLibraryTrackWrites(tx)
  const { rows } = await tx.execute(sql`
    select m.id from media_item m join album a on a.media_item_id = m.id
    where m.id = any(${sql.param(ids)}::text[]) and m.media_type = 'album'
      and m.metadata->>'legacyHidden' is distinct from 'true'
    order by m.id for no key update of m`)
  return new Set(IdRowsSchema.parse(rows).map(({ id }) => id))
}

const SpotifyAlbumClaimsSchema = z.array(
  z.object({ album_id: z.string(), spotify_id: z.string() }),
)

/** Count stored and proposed owners together before any working IDs are replaced. */
async function filterSpotifyAlbumWrites(
  tx: Transaction,
  writes: readonly Write[],
  targets: ReadonlySet<string>,
  counts: MusicBrainzIdPassWriteCounts,
) {
  const owners = new Map<string, Set<string>>()
  const eligible = writes.filter(({ decision, selection }) => {
    if (!isSpotifyAlbumSelection(selection)) return true
    if (!targets.has(decision.id)) {
      counts.stale += 1
      return false
    }
    const ids = owners.get(selection.value) ?? new Set<string>()
    ids.add(decision.id)
    owners.set(selection.value, ids)
    return true
  })
  if (!owners.size) return eligible
  const claims = rawSpotifyAlbumReleaseIds(
    undefined,
    sql`= any(${sql.param([...owners.keys()])}::text[])`,
  )
  const { rows } = await tx.execute(sql`select * from (${claims}) held`)
  for (const { album_id, spotify_id } of SpotifyAlbumClaimsSchema.parse(rows))
    owners.get(spotify_id)?.add(album_id)

  return eligible.filter(({ selection }) => {
    if (
      !isSpotifyAlbumSelection(selection) ||
      (owners.get(selection.value)?.size ?? 0) <= 1
    )
      return true
    counts.blocked += 1
    return false
  })
}

/** The writes still valid against what the library holds now, inside the job's transaction. */
async function currentWrites(
  tx: Transaction,
  kind: 'album' | 'track',
  decisions: readonly MusicBrainzIdPassDecided[],
  counts: MusicBrainzIdPassWriteCounts,
  staleReplaced: Omit<Write, 'replaces'>[],
) {
  const ids = decisions.map((decision) => decision.id)
  const held = await readHeldIdentities(tx, kind, ids)
  const rejections =
    kind === 'album'
      ? await readAlbumMatchRejectionsForItems(tx, ids)
      : new Map<string, never[]>()
  return decisions.flatMap((decision) =>
    decision.selections.flatMap((selection): Write[] => {
      const value = selection.value
      if (value === null || !writesWorkingId(kind, selection)) return []
      const item = held.get(decision.id)
      if (!item) return []
      const same = [...item.identities.values()].filter(
        (held) =>
          held.service === selection.service && held.kind === selection.kind,
      )
      // Already held, whether this pass or the library wrote it.
      if (same.some((held) => held.value === value)) return []
      // The library gained its own ID since the plan, or another run wrote one.
      if (
        same.some((held) => held.origin === 'library') ||
        (selection.state === 'new' && same.length > 0)
      ) {
        counts.stale += 1
        // A replaced pass row the library also holds becomes the library's.
        if (selection.state === 'replaced')
          staleReplaced.push({ decision, selection: { ...selection, value } })
        return []
      }
      const rejected = createAlbumMatchRejectionPredicate(
        selection.service,
        rejections.get(decision.id) ?? [],
      )
      if (
        item.blocked.has(heldKey({ ...selection, value })) ||
        rejected({ referenceType: selection.kind, externalId: value }) ||
        (selection.service === 'spotify' &&
          rejected({ referenceType: 'spotify', externalId: value }))
      ) {
        counts.blocked += 1
        return []
      }
      return [
        {
          decision,
          selection: { ...selection, value },
          replaces: selection.state === 'replaced',
        },
      ]
    }),
  )
}

/** Fills the empty native Spotify column of each item whose new reference row was inserted. */
async function fillNativeColumns(
  tx: Transaction,
  kind: 'album' | 'track',
  inserted: readonly { id: string; mediaItemId: string; value: string }[],
) {
  if (!inserted.length) return 0
  // Two tracks can never take one Spotify track ID.
  const repeated = new Set(
    inserted
      .map((row) => row.value)
      .filter((value, index, values) => values.indexOf(value) !== index),
  )
  const values = JSON.stringify(
    inserted.filter((row) => kind === 'album' || !repeated.has(row.value)),
  )
  const column = sql`jsonb_build_array(${musicBrainzIdPassNativeColumns[kind]}::text)`
  const filled =
    kind === 'album'
      ? sql`update album a set spotify_url = 'https://open.spotify.com/album/' || v.value, updated_at = now()
          from v where a.media_item_id = v."mediaItemId" and a.spotify_url is null
          returning v.id`
      : sql`update library_track t set spotify_track_id = v.value, updated_at = now()
          from v where t.media_item_id = v."mediaItemId" and t.spotify_track_id is null
            and not exists (select from library_track other where other.spotify_track_id = v.value)
          returning v.id`
  const rows = IdRowsSchema.parse(
    (
      await tx.execute(sql`
        with v as (
          select * from jsonb_to_recordset(${values}::jsonb) as v(id text, "mediaItemId" text, value text)
        ), filled as (${filled})
        update provider_reference r
        set metadata = jsonb_set(r.metadata, ${`{${musicBrainzLocalMarker},columns}`}::text[], ${column})
        from filled where r.id = filled.id
        returning r.id`)
    ).rows,
  )
  return rows.length
}

/**
 * Stores decided windows: evidence rows for every identified item, and for
 * albums and tracks each new working ID in the store the normal lookups read,
 * under the pass's marker. Persisting the same decisions again writes nothing.
 * Never updates or deletes a row without the marker and never overwrites a
 * native column that holds a value.
 */
export async function persistMusicBrainzIdPassDecisions(
  tx: Transaction,
  decisions: readonly MusicBrainzIdPassDecided[],
  run: MusicBrainzIdPassRun,
): Promise<MusicBrainzIdPassWriteCounts> {
  const counts = emptyCounts()
  const spotifyAlbumTargets = await lockSpotifyAlbumTargets(tx, decisions)
  await retainIdPassReviews(tx, decisions, run.jobId)
  const evidence = evidenceRows(decisions, run)
  for (let start = 0; start < evidence.length; start += 500) {
    const inserted = await tx
      .insert(musicBrainzLocalIdentity)
      .values(evidence.slice(start, start + 500))
      .onConflictDoNothing()
      .returning({ id: musicBrainzLocalIdentity.id })
    counts.evidence += inserted.length
  }
  for (const kind of ['album', 'track'] as const) {
    const candidates = decisions.filter(
      (decision) =>
        decision.kind === kind &&
        decision.identity !== null &&
        decision.selections.some((selection) =>
          writesWorkingId(kind, selection),
        ),
    )
    if (!candidates.length) continue
    const staleReplaced: Omit<Write, 'replaces'>[] = []
    const current = await currentWrites(
      tx,
      kind,
      candidates,
      counts,
      staleReplaced,
    )
    const planned =
      kind === 'album'
        ? await filterSpotifyAlbumWrites(
            tx,
            current,
            spotifyAlbumTargets,
            counts,
          )
        : current
    for (const { decision, selection } of staleReplaced) {
      const target = referenceTarget(selection)
      const { independent } = await splitIndependent(
        tx,
        await readPassRows(
          tx,
          sql`r.media_item_id = ${decision.id} and r.provider = ${target.provider}
            and r.reference_type = ${target.referenceType}`,
        ),
      )
      counts.referencesKeptAsLibrary += await keepAsLibrary(tx, independent)
    }
    // A replaced ID moves into the replacing row, unless the library holds it too.
    const supersedes = new Map<Write, Superseded[]>()
    const writes: Write[] = []
    for (const write of planned) {
      if (!write.replaces) {
        writes.push(write)
        continue
      }
      const target = referenceTarget(write.selection)
      const { independent, passOnly } = await splitIndependent(
        tx,
        await readPassRows(
          tx,
          sql`r.media_item_id = ${write.decision.id} and r.provider = ${target.provider}
            and r.reference_type = ${target.referenceType}
            and r.external_id <> ${write.selection.value}`,
        ),
      )
      if (independent.length) {
        counts.referencesKeptAsLibrary += await keepAsLibrary(tx, independent)
        counts.stale += 1
        continue
      }
      const cleared = await deletePassRows(tx, passOnly)
      counts.superseded += passOnly.length
      supersedes.set(
        write,
        passOnly.map((row) => {
          const columns = cleared.get(row.id) ?? []
          counts.clearedColumns += columns.length
          return {
            id: row.id,
            provider: row.provider,
            referenceType: row.referenceType,
            externalId: row.externalId,
            isPrimary: row.isPrimary,
            metadata: row.metadata,
            columns,
          }
        }),
      )
      writes.push(write)
    }
    const isrcs = writes.filter((write) => write.selection.service === 'isrc')
    counts.references += await recordTrackIsrcs(
      tx,
      isrcs.map((write) => ({
        mediaItemId: write.decision.id,
        isrc: write.selection.value,
        provider: 'musicbrainz',
        source: { kind: 'musicbrainz-local-id-pass' },
        metadata: referenceMetadata(
          run,
          write.decision,
          write.selection,
          supersedes.get(write),
        ),
      })),
    )
    const rows = writes
      .filter((write) => write.selection.service !== 'isrc')
      .map((write) => {
        const { decision, selection } = write
        const target = referenceTarget(selection)
        return {
          id: createStableId(
            'mbl-ref',
            JSON.stringify([
              decision.id,
              target.provider,
              target.referenceType,
              selection.value,
            ]),
          ),
          mediaItemId: decision.id,
          provider: target.provider,
          referenceType: target.referenceType,
          externalId: selection.value,
          isPrimary: false,
          metadata: referenceMetadata(
            run,
            decision,
            selection,
            supersedes.get(write),
          ),
        }
      })
    const spotify: { id: string; mediaItemId: string; value: string }[] = []
    for (let start = 0; start < rows.length; start += 500) {
      const inserted = await tx
        .insert(providerReference)
        .values(rows.slice(start, start + 500))
        .onConflictDoNothing()
        .returning({
          id: providerReference.id,
          mediaItemId: providerReference.mediaItemId,
          provider: providerReference.provider,
          referenceType: providerReference.referenceType,
          externalId: providerReference.externalId,
        })
      counts.references += inserted.length
      for (const row of inserted)
        if (
          row.provider === 'spotify' &&
          row.referenceType === (kind === 'album' ? 'album' : 'track')
        )
          spotify.push({
            id: row.id,
            mediaItemId: row.mediaItemId,
            value: row.externalId,
          })
    }
    counts.columns += await fillNativeColumns(tx, kind, spotify)
    // A replacing row that could not be stored gives back what it superseded.
    for (const [write, entries] of supersedes) {
      const target = referenceTarget(write.selection)
      const stored = await readPassRows(
        tx,
        sql`r.media_item_id = ${write.decision.id} and r.provider = ${target.provider}
          and r.reference_type = ${target.referenceType}
          and r.external_id = ${write.selection.value}
          and r.metadata->${musicBrainzLocalMarker}->>'runId' = ${run.runId}`,
      )
      if (stored.length) continue
      const restored = await restoreSuperseded(
        tx,
        entries.map((entry) => ({ ...entry, mediaItemId: write.decision.id })),
      )
      counts.superseded -= restored.references
      counts.clearedColumns -= restored.columns
    }
  }
  return counts
}

const CountSchema = z.array(z.object({ count: z.coerce.number().int() }))

/**
 * Removes one run. Its reference rows go, with the native columns they
 * filled while they still hold the run's value, and each row it replaced
 * comes back with the column it had filled. A row the library also holds by
 * independent evidence stays as the library's own, unmarked. Rows an earlier
 * run's row was moved into keep everything but that entry. Evidence rows go,
 * except those that back a working ID another run still holds.
 */
export async function revertMusicBrainzIdPassRun(
  tx: Transaction,
  runId: string,
) {
  const rows = await readPassRows(
    tx,
    sql`r.metadata->${musicBrainzLocalMarker}->>'runId' = ${runId}`,
  )
  const { independent, passOnly } = await splitIndependent(tx, rows)
  const referencesKeptAsLibrary = await keepAsLibrary(tx, independent)
  const cleared = await deletePassRows(tx, passOnly)
  const restored = await restoreSuperseded(
    tx,
    passOnly.flatMap((row) =>
      withoutRun(markerOf(row.metadata)?.supersedes ?? [], runId).map(
        (entry) => ({ ...entry, mediaItemId: row.mediaItemId }),
      ),
    ),
  )
  // Later runs' rows that superseded this run's rows forget them.
  const holders = await readPassRows(
    tx,
    sql`r.metadata->${musicBrainzLocalMarker}->>'runId' <> ${runId}
      and jsonb_path_exists(r.metadata->${musicBrainzLocalMarker}, '$.supersedes.**.runId ? (@ == $run)',
        jsonb_build_object('run', ${runId}::text))`,
  )
  for (const holder of holders)
    await tx
      .update(providerReference)
      .set({
        metadata: withSupersedes(
          holder.metadata,
          withoutRun(markerOf(holder.metadata)?.supersedes ?? [], runId),
        ),
      })
      .where(eq(providerReference.id, holder.id))
  // Evidence that backs a working ID another run still holds stays.
  const backing = sql`exists (select from provider_reference r
    where r.media_item_id = ${musicBrainzLocalIdentity.mediaItemId}
      and r.metadata->${musicBrainzLocalMarker}->>'runId' <> ${runId}
      and r.external_id = ${musicBrainzLocalIdentity.value}
      and ((r.provider = ${musicBrainzLocalIdentity.service} and r.reference_type = ${musicBrainzLocalIdentity.kind})
        or (${musicBrainzLocalIdentity.service} = 'isrc' and r.provider = 'musicbrainz'
          and r.reference_type = 'isrc')))`
  const evidence = await tx
    .delete(musicBrainzLocalIdentity)
    .where(and(eq(musicBrainzLocalIdentity.runId, runId), sql`not ${backing}`))
    .returning({ id: musicBrainzLocalIdentity.id })
  const [kept] = CountSchema.parse(
    (
      await tx.execute(
        sql`select count(*) as count from ${musicBrainzLocalIdentity}
          where ${musicBrainzLocalIdentity.runId} = ${runId}`,
      )
    ).rows,
  )
  return {
    evidence: evidence.length,
    evidenceKept: kept?.count ?? 0,
    references: passOnly.length,
    columns: [...cleared.values()].reduce(
      (total, columns) => total + columns.length,
      0,
    ),
    restored: restored.references,
    restoredColumns: restored.columns,
    referencesKeptAsLibrary,
  }
}
