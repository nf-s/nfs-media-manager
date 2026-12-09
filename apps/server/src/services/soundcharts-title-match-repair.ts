import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { validIsrc } from '@/lib/isrc'
import { providerReference } from '@/schemas/db'
import {
  catalogReferenceValues,
  newCatalogMediaId,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { lockLibraryTrackWrites } from './library-write-coordination'
import { soundchartsProvider } from './soundcharts-playlists'
import {
  loadSoundchartsIsrcMatches,
  loadSoundchartsTitleMatches,
  reconcileSoundchartsShadow,
  soundchartsTextKey,
  soundchartsTitleArtistMatch,
  soundchartsTitleCandidate,
} from './soundcharts-recordings'

type Database = Pick<typeof db, 'transaction'>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const repairOperation = 'soundcharts-title-match-repair'

/**
 * One outside-library Soundcharts track joined to the library track with its
 * title and artist, with what is needed to put it back. Rows are their
 * `to_jsonb` text, so every column and timestamp comes back as it was.
 */
export const SoundchartsTitleMatchUndoSchema = z.object({
  shadowId: z.string(),
  targetId: z.string(),
  recordingId: z.string(),
  /** The reference the repair wrote on the library track. */
  referenceId: z.string(),
  mediaItem: z.string(),
  libraryTrack: z.string(),
  credits: z.array(z.string()),
  references: z.array(z.string()),
  /** Observations that pointed at the outside track and now point at the library track. */
  observationIds: z.array(z.string()),
})
export type SoundchartsTitleMatchUndo = z.infer<
  typeof SoundchartsTitleMatchUndoSchema
>

/** The file the repair script writes with `--record` and reads with `--undo`. */
export const SoundchartsTitleMatchRecordSchema = z.object({
  version: z.literal(1),
  startedAt: z.string(),
  entries: z.array(SoundchartsTitleMatchUndoSchema),
})

export type SoundchartsTitleMatchRepair = {
  apply: boolean
  /** Outside-library Soundcharts tracks read. */
  tracks: number
  /** Not a provisional row of one recording that nothing else holds or chose. */
  notProvisional: number
  /** Playlist entries of the track carry no single title and artist. */
  noText: number
  /** No library track has the title and artist. */
  noMatch: number
  severalMatches: number
  /** The one match holds another recording, or a duration, ISRC, rejection or another outside track with the same text stands in the way. */
  conflicts: number
  /** Joined, or to be joined, to the library track. */
  repaired: number
  next: string | null
}

const PageRowsSchema = z.array(
  z.object({
    id: z.string(),
    media_item: z.string(),
    library_track: z.string(),
    credits: z.array(z.string()),
    references: z.array(z.string()),
    recordings: z.array(z.string()),
    other_references: z.number().int(),
    duration_sec: z.number().int().nullable(),
    texts: z.array(z.string()),
    observations: z.array(z.string()),
    provisional: z.boolean(),
  }),
)

const TextSchema = z.tuple([z.string().nullable(), z.string().nullable()])
/** What a playlist entry said about the recording: title, artist, ISRC and duration. */
const EntryTextSchema = z.tuple([
  z.string().nullable(),
  z.string().nullable(),
  z.string().nullable(),
  z.number().int().nonnegative().nullable(),
  z.string().nullable(),
])

const recordingReference = sql`r.provider = ${soundchartsProvider} and r.reference_type = 'track'`
const validReference = sql`r.metadata->>'verified' is distinct from 'false'
  and r.metadata->>'rejected' is distinct from 'true'
  and r.metadata->>'superseded' is distinct from 'true'`

/** A row nothing but its Soundcharts recording, credits and observations hold. */
const provisionalShadow = sql`lt.spotify_track_id is null and lt.album_media_item_id is null
  and lt.version_group_id is null
  and not coalesce(m.metadata ? 'soundchartsSpotifyMatch', false)
  and not exists (select from catalog_media_alias x where x.alias_id = m.id or x.media_item_id = m.id)
  and not exists (select from provider_reference_override x where x.media_item_id = m.id)
  and not exists (select from library_keep_separate x where x.low_id = m.id or x.high_id = m.id)
  and not exists (select from match_decision x where x.subject_id = m.id)
  and not exists (select from external_link x where x.media_item_id = m.id)
  and not exists (select from media_item_tag x where x.media_item_id = m.id)
  and not exists (select from tag_occurrence x where x.media_item_id = m.id)
  and not exists (select from playlist_item x where x.media_item_id = m.id)
  and not exists (select from library_playlist_entry x where x.media_item_id = m.id)
  and not exists (select from scrape_job_item x where x.media_item_id = m.id)
  and not exists (select from provider_snapshot x where x.media_item_id = m.id)
  and not exists (select from provider_current_state x where x.media_item_id = m.id)
  and not exists (select from tidal_similar x where x.media_item_id = m.id)
  and not exists (select from sonovault_track_lookup x where x.media_item_id = m.id)
  and not exists (select from sonovault_track_candidate x where x.media_item_id = m.id)
  and not exists (select from sonovault_album_lookup x where x.media_item_id = m.id or x.seed_track_id = m.id)
  and not exists (select from media_override x where x.media_item_id = m.id)
  and not exists (select from musicbrainz_core_match x where x.media_item_id = m.id)
  and not exists (select from musicbrainz_local_identity x where x.media_item_id = m.id)
  and not exists (select from track x where x.track_media_item_id = m.id)
  and not exists (select from track_fact x where x.media_item_id = m.id)
  and not exists (select from track_tag x where x.media_item_id = m.id)
  and not exists (select from lastfm_track_link x where x.track_media_item_id = m.id)
  and not exists (select from lastfm_track_source x where x.track_media_item_id = m.id)
  and not exists (select from catalog_addition x where x.media_item_id = m.id)`

const outsideSoundchartsTrack = sql`m.media_type = 'track' and not m.in_library
  and m.source_label = ${soundchartsProvider}`

function recordingMedia(recordingId: string): CatalogMedia {
  return {
    provider: soundchartsProvider,
    referenceType: 'track',
    kind: 'track',
    title: '',
    externalId: recordingId,
  }
}

function repairOrigin(recordingId: string): CatalogOrigin {
  return {
    provider: soundchartsProvider,
    operation: repairOperation,
    occurrenceKey: recordingId,
  }
}

/** The playlist entry texts of outside Soundcharts tracks with these titles. */
async function sharedTexts(tx: Transaction, titles: readonly string[]) {
  if (!titles.length) return new Map<string, Set<string>>()
  const { rows } = await tx.execute(sql`
    select distinct o.target_id as id,
      jsonb_build_array(o.details->>'title', o.details->>'artist')::text as text
    from media_item m join catalog_observation o on o.target_kind = 'track'
      and o.target_id = m.id and o.operation = 'playlist-contents' and o.provider = ${soundchartsProvider}
    where m.title = any(${sql.param([...new Set(titles)])}::text[]) and ${outsideSoundchartsTrack}`)
  const owners = new Map<string, Set<string>>()
  for (const { id, text } of z
    .array(z.object({ id: z.string(), text: z.string() }))
    .parse(rows)) {
    const parsed = TextSchema.parse(JSON.parse(text))
    const [title, artist] = parsed
    if (title === null || artist === null) continue
    const key = soundchartsTextKey({ title, artist })
    const ids = owners.get(key)
    if (ids) ids.add(id)
    else owners.set(key, new Set([id]))
  }
  return owners
}

/** References of these recordings that someone rejected or that more than one track holds. */
async function contestedRecordings(
  tx: Transaction,
  recordingIds: readonly string[],
) {
  if (!recordingIds.length) return new Set<string>()
  const { rows } = await tx.execute(sql`
    select r.external_id as id from provider_reference r
    where ${recordingReference} and r.external_id = any(${sql.param([...recordingIds])}::text[])
    group by r.external_id
    having count(distinct r.media_item_id) > 1 or not bool_and(${validReference})`)
  return new Set(
    z
      .array(z.object({ id: z.string() }))
      .parse(rows)
      .map(({ id }) => id),
  )
}

async function repairPage(
  tx: Transaction,
  apply: boolean,
  after: string | null,
  size: number,
  onApplied?: (entries: SoundchartsTitleMatchUndo[]) => Promise<void>,
) {
  const rows = PageRowsSchema.parse(
    (
      await tx.execute(sql`
        select m.id, to_jsonb(m)::text as media_item, to_jsonb(lt)::text as library_track,
          array(select to_jsonb(c)::text from media_credit c where c.media_item_id = m.id
            order by c.role, c.billing_order, c.artist_id) as credits,
          array(select to_jsonb(r)::text from provider_reference r where r.media_item_id = m.id
            order by r.id) as references,
          array(select distinct r.external_id from provider_reference r
            where r.media_item_id = m.id and ${recordingReference} and ${validReference}) as recordings,
          (select count(*)::int from provider_reference r where r.media_item_id = m.id
            and not (${recordingReference} and ${validReference})) as other_references,
          lt.duration_sec,
          array(select distinct jsonb_build_array(o.details->>'title', o.details->>'artist',
              o.details->>'isrc', o.details->'durationSec', o.details->>'platformTrackId')::text
            from catalog_observation o where o.target_kind = 'track' and o.target_id = m.id
              and o.operation = 'playlist-contents' and o.provider = ${soundchartsProvider}) as texts,
          array(select o.id from catalog_observation o where o.media_item_id = m.id order by o.id)
            as observations,
          ${provisionalShadow} as provisional
        from media_item m join library_track lt on lt.media_item_id = m.id
        where ${outsideSoundchartsTrack}
          ${after === null ? sql`` : sql`and m.id > ${after}`}
        order by m.id limit ${size}`)
    ).rows,
  )
  const counts = {
    notProvisional: 0,
    noText: 0,
    noMatch: 0,
    severalMatches: 0,
    conflicts: 0,
  }
  const shadows = rows.flatMap((row) => {
    const [recordingId] = row.recordings
    if (
      !row.provisional ||
      row.other_references ||
      row.recordings.length !== 1 ||
      !recordingId ||
      newCatalogMediaId(
        recordingMedia(recordingId),
        repairOrigin(recordingId),
      ) !== row.id
    ) {
      counts.notProvisional++
      return []
    }
    const [text] = row.texts
    const parsed = text ? EntryTextSchema.parse(JSON.parse(text)) : null
    const [title, artist, isrc, durationSec, platformTrackId] = parsed ?? [
      null,
      null,
      null,
      null,
      null,
    ]
    if (row.texts.length !== 1 || title === null || artist === null) {
      counts.noText++
      return []
    }
    // A snapshot makes an outside track from the recording, not the entry's
    // playback ID, only when that ID was rejected, disputed or unreadable.
    if (platformTrackId !== null) {
      counts.conflicts++
      return []
    }
    const entry = {
      position: 1,
      recordingId,
      title,
      artist,
      isrc,
      artworkUrl: null,
      durationSec: durationSec ?? row.duration_sec,
    }
    return [{ row, recordingId, title, artist, entry }]
  })
  const matches = await loadSoundchartsTitleMatches(tx, shadows)
  const codeOwners = await loadSoundchartsIsrcMatches(
    tx,
    shadows.map(({ entry }) => entry),
  )
  const shared = await sharedTexts(
    tx,
    shadows.map(({ title }) => title),
  )
  const contested = await contestedRecordings(
    tx,
    shadows.map(({ recordingId }) => recordingId),
  )
  const repairs = shadows.flatMap((shadow) => {
    const key = soundchartsTextKey(shadow)
    const found = matches.get(key)?.length ?? 0
    if (!found) {
      counts.noMatch++
      return []
    }
    if (found > 1) {
      counts.severalMatches++
      return []
    }
    const targetId = soundchartsTitleCandidate(shadow.entry, matches, null)
    const code = validIsrc(shadow.entry.isrc)
    if (
      !targetId ||
      (code && codeOwners.get(code)?.some((match) => match.id !== targetId)) ||
      contested.has(shadow.recordingId) ||
      (shared.get(key)?.size ?? 0) > 1
    ) {
      counts.conflicts++
      return []
    }
    return [{ ...shadow, targetId }]
  })
  // Two outside tracks reaching one library track stay as they are.
  const reached = new Map<string, number>()
  for (const { targetId } of repairs)
    reached.set(targetId, (reached.get(targetId) ?? 0) + 1)
  const single = repairs.filter(({ targetId }) => reached.get(targetId) === 1)
  counts.conflicts += repairs.length - single.length
  if (apply && single.length) {
    const entries: SoundchartsTitleMatchUndo[] = []
    for (const { row, recordingId, targetId } of single) {
      const recording = {
        ...recordingMedia(recordingId),
        referenceMetadata: {
          matchedBy: soundchartsTitleArtistMatch,
          source: repairOperation,
        },
      }
      const reference = catalogReferenceValues(targetId, recording)
      if (!reference) throw new Error('A Soundcharts reference was not built.')
      const [written] = await tx
        .insert(providerReference)
        .values(reference)
        .onConflictDoNothing()
        .returning({ id: providerReference.id })
      const joined = written
        ? await reconcileSoundchartsShadow(
            tx,
            targetId,
            recordingId,
            recording,
            repairOrigin(recordingId),
          )
        : undefined
      if (joined !== row.id)
        throw new Error('An outside Soundcharts track was not joined.')
      entries.push({
        shadowId: row.id,
        targetId,
        recordingId,
        referenceId: reference.id,
        mediaItem: row.media_item,
        libraryTrack: row.library_track,
        credits: row.credits,
        references: row.references,
        observationIds: row.observations,
      })
    }
    await onApplied?.(entries)
  }
  return {
    tracks: rows.length,
    last: rows.at(-1)?.id ?? null,
    counts: { ...counts, repaired: single.length },
  }
}

/**
 * Join each outside-library Soundcharts track to the one library track with
 * the same title and artist, as a new snapshot links a new entry: the
 * library track gets the recording, marked as matched by title and artist,
 * and the outside track becomes its alias, so every stored playlist entry
 * opens the library track. Each page commits on its own under the shared
 * track-write lock. Without `apply` it only counts.
 */
export async function repairSoundchartsTitleMatches(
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
    onApplied?: (entries: SoundchartsTitleMatchUndo[]) => Promise<void>
  } = {},
): Promise<SoundchartsTitleMatchRepair> {
  const totals: SoundchartsTitleMatchRepair = {
    apply,
    tracks: 0,
    notProvisional: 0,
    noText: 0,
    noMatch: 0,
    severalMatches: 0,
    conflicts: 0,
    repaired: 0,
    next: after,
  }
  while (totals.tracks < limit) {
    const size = Math.min(pageSize, limit - totals.tracks)
    const cursor = totals.next
    const page = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      return repairPage(tx, apply, cursor, size, onApplied)
    })
    totals.tracks += page.tracks
    totals.notProvisional += page.counts.notProvisional
    totals.noText += page.counts.noText
    totals.noMatch += page.counts.noMatch
    totals.severalMatches += page.counts.severalMatches
    totals.conflicts += page.counts.conflicts
    totals.repaired += page.counts.repaired
    totals.next = page.tracks < size ? null : page.last
    if (totals.next === null) break
  }
  return totals
}

export type SoundchartsTitleMatchUndoResult = {
  apply: boolean
  entries: number
  restored: number
  alreadyUndone: number
  changed: number
}

const UndoStateRowsSchema = z.array(
  z.object({
    index: z.number().int(),
    aliased: z.boolean(),
    shadow_exists: z.boolean(),
    reference_kept: z.boolean(),
  }),
)

/**
 * Put back each outside track a repair joined while it is as the repair left
 * it: its rows, its observations and its playlist entries, and take the
 * repair's reference off the library track. An entry changed since is
 * counted and left alone. Without `apply` it only counts.
 */
export async function undoSoundchartsTitleMatches(
  database: Database,
  entries: readonly SoundchartsTitleMatchUndo[],
  {
    apply = false,
    pageSize = 100,
  }: { apply?: boolean; pageSize?: number } = {},
): Promise<SoundchartsTitleMatchUndoResult> {
  const result: SoundchartsTitleMatchUndoResult = {
    apply,
    entries: entries.length,
    restored: 0,
    alreadyUndone: 0,
    changed: 0,
  }
  for (let start = 0; start < entries.length; start += pageSize) {
    const page = entries.slice(start, start + pageSize)
    const states = await database.transaction(async (tx) => {
      if (apply) await lockLibraryTrackWrites(tx)
      else await tx.execute(sql`set transaction read only`)
      const { rows } = await tx.execute(sql`
        select e.index,
          exists (select from catalog_media_alias a
            where a.alias_id = e.shadow and a.media_item_id = e.target) as aliased,
          exists (select from media_item m where m.id = e.shadow) as shadow_exists,
          exists (select from provider_reference r where r.id = e.reference
            and r.media_item_id = e.target and r.external_id = e.recording
            and r.metadata->>'matchedBy' = ${soundchartsTitleArtistMatch}) as reference_kept
        from jsonb_to_recordset(${JSON.stringify(
          page.map((entry, index) => ({
            index,
            shadow: entry.shadowId,
            target: entry.targetId,
            reference: entry.referenceId,
            recording: entry.recordingId,
          })),
        )}::jsonb) as e(index int, shadow text, target text, reference text, recording text)
        order by e.index`)
      const read = UndoStateRowsSchema.parse(rows)
      const repaired = read.flatMap(
        ({ index, aliased, shadow_exists, reference_kept }) => {
          const entry = page[index]
          return entry && aliased && !shadow_exists && reference_kept
            ? [entry]
            : []
        },
      )
      if (apply) await restoreShadows(tx, repaired)
      return read
    })
    for (const { aliased, shadow_exists, reference_kept } of states) {
      if (aliased && !shadow_exists && reference_kept) result.restored++
      else if (!aliased && shadow_exists) result.alreadyUndone++
      else result.changed++
    }
  }
  return result
}

async function restoreShadows(
  tx: Transaction,
  entries: readonly SoundchartsTitleMatchUndo[],
) {
  if (!entries.length) return
  const rows = (pick: (entry: SoundchartsTitleMatchUndo) => string[]) =>
    sql`${JSON.stringify(entries.flatMap(pick))}::jsonb`
  await tx.execute(sql`
    insert into media_item select r.* from jsonb_array_elements_text(${rows(({ mediaItem }) => [mediaItem])}) as t(value),
      jsonb_populate_record(null::media_item, t.value::jsonb) r`)
  await tx.execute(sql`
    insert into library_track select r.* from jsonb_array_elements_text(${rows(({ libraryTrack }) => [libraryTrack])}) as t(value),
      jsonb_populate_record(null::library_track, t.value::jsonb) r`)
  await tx.execute(sql`
    insert into media_credit select r.* from jsonb_array_elements_text(${rows(({ credits }) => credits)}) as t(value),
      jsonb_populate_record(null::media_credit, t.value::jsonb) r`)
  await tx.execute(sql`
    insert into provider_reference select r.* from jsonb_array_elements_text(${rows(({ references }) => references)}) as t(value),
      jsonb_populate_record(null::provider_reference, t.value::jsonb) r`)
  const pairs = sql`${JSON.stringify(
    entries.map(({ shadowId, targetId, referenceId, observationIds }) => ({
      shadow: shadowId,
      target: targetId,
      reference: referenceId,
      observations: observationIds,
    })),
  )}::jsonb`
  await tx.execute(sql`
    delete from catalog_media_alias a
    using jsonb_to_recordset(${pairs}) as e(shadow text, target text)
    where a.alias_id = e.shadow and a.media_item_id = e.target`)
  await tx.execute(sql`
    update catalog_observation o set media_item_id = e.shadow
    from jsonb_to_recordset(${pairs}) as e(shadow text, target text, observations jsonb)
    where o.media_item_id = e.target and o.id in (select jsonb_array_elements_text(e.observations))`)
  await tx.execute(sql`
    delete from provider_reference r
    using jsonb_to_recordset(${pairs}) as e(target text, reference text)
    where r.id = e.reference and r.media_item_id = e.target`)
}
