import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { SoundchartsPlatform } from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc, validIsrcSql } from '@/lib/isrc'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  catalogMediaAlias,
  libraryTrack,
  mediaItem,
  providerReference,
} from '@/schemas/db'
import {
  lockLibraryTrackWrites,
  removeOrphanTracks,
} from './album-library-tracks'
import { resolveArtistIds, writeArtistCredits } from './artist-names'
import {
  catalogReferenceValues,
  newCatalogMediaId,
  observeCatalogOccurrence,
  resolveCatalogMediaId,
  resolveCatalogReferences,
  setCatalogMediaAlias,
  writeOutsideCatalogMedia,
  type CatalogMedia,
  type CatalogOrigin,
} from './catalog-discoveries'
import { readKeptSeparate } from './keep-separate-effects'
import {
  soundchartsProvider,
  soundchartsProviderId,
} from './soundcharts-playlists'
import { creditedArtists } from './tracks'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<typeof db, 'execute'>
export type SoundchartsEvidence = {
  observedAt: Date
  jobId: string
  responseId: string
}

export const soundchartsEntrySchema = z.object({
  position: z.number().int().positive(),
  addedAt: z.string().nullish(),
  recordingId: soundchartsProviderId.nullable(),
  title: z.string().nullable(),
  artist: z.string().nullable(),
  artworkUrl: z.string().url().nullable(),
  durationSec: z.number().int().nonnegative().nullable(),
  platformTrackId: z.string().nullish(),
  isrc: z.string().nullish(),
})
export type SoundchartsEntry = z.infer<typeof soundchartsEntrySchema>
const recordingRef = { provider: soundchartsProvider, referenceType: 'track' }
// Keep the writes well below the PostgreSQL bind limit without per-track round trips.
const recordingWriteBatchSize = 1_000
const validReference = sql`${providerReference.metadata}->>'verified' is distinct from 'false'
  and ${providerReference.metadata}->>'rejected' is distinct from 'true'
  and ${providerReference.metadata}->>'superseded' is distinct from 'true'`

/** Library merges can leave the reference at its old address. Count distinct surviving tracks. */
async function resolveSoundchartsReferences(
  tx: Transaction,
  recordings: CatalogMedia[],
) {
  const matches = await resolveCatalogReferences(tx, recordings)
  const ids = [
    ...new Set(
      [...matches.values()].flatMap(({ references, blocked }) => [
        ...references,
        ...blocked,
      ]),
    ),
  ]
  if (!ids.length) return matches
  const aliases = await tx
    .select()
    .from(catalogMediaAlias)
    .where(sql`${catalogMediaAlias.aliasId} = any(${sql.param(ids)}::text[])`)
  const byAlias = new Map(
    aliases.map(({ aliasId, mediaItemId }) => [aliasId, mediaItemId]),
  )
  for (const match of matches.values()) {
    match.blocked = new Set(
      [...match.blocked].map((id) => byAlias.get(id) ?? id),
    )
    match.references = new Set(
      [...match.references]
        .map((id) => byAlias.get(id) ?? id)
        .filter((id) => !match.blocked.has(id)),
    )
  }
  return matches
}

/** The metadata value of a Soundcharts recording reference linked by title and artist. */
export const soundchartsTitleArtistMatch = 'title-artist'
const titleArtistReference = sql`${providerReference.metadata}->>'matchedBy' = ${soundchartsTitleArtistMatch}`

/**
 * The track's one Soundcharts recording. A recording found by an identifier
 * wins over one linked only by title and artist.
 */
export async function readSoundchartsRecordingId(
  reader: Reader,
  itemId: string,
) {
  return (await recordingIds(reader, [itemId])).get(itemId) ?? null
}

/** Resolve aliases and conflicting references once for the whole playlist. */
export function soundchartsRecordingIds(ids: SQL) {
  return sql`
    with addresses as (
      select id, id as address from unnest(${ids}) id
      union all
      select media_item_id, alias_id from catalog_media_alias
      where media_item_id = any(${ids})
    ), recordings as (
      select addresses.id, external_id,
        bool_and(coalesce(${titleArtistReference}, false)) as by_title
      from addresses join provider_reference on media_item_id = address
      where provider = ${recordingRef.provider} and reference_type = ${recordingRef.referenceType}
      group by addresses.id, external_id having bool_and(${validReference})
    )
    select id, coalesce(min(external_id) filter (where not by_title), min(external_id)) as recording
    from recordings group by id
    having count(*) filter (where not by_title) = 1 or count(*) = 1
  `
}

async function recordingIds(reader: Reader, ids: readonly string[]) {
  const result = await reader.execute(
    soundchartsRecordingIds(sql`${sql.param(ids)}::text[]`),
  )
  const rows = z
    .array(z.object({ id: z.string(), recording: z.string() }))
    .parse(result.rows)
  return new Map(
    rows.map(({ id, recording }) => [
      id,
      soundchartsProviderId.safeParse(recording).data ?? null,
    ]),
  )
}

const SeedSchema = z.object({
  itemId: z.string(),
  title: z.string(),
  artists: z.array(z.object({ name: z.string() })),
  durationSec: z.number().nullable(),
  spotifyId: z.string().nullable(),
  primaryIsrc: z.string().nullable(),
  codes: z.array(z.string()),
})

export async function getSoundchartsSeed(id: string) {
  const itemId = await resolveCatalogMediaId(db, id)
  const seed = (await getSoundchartsSeeds([itemId])).get(itemId)
  if (!seed)
    throw new ServerError({ statusCode: 404, message: 'Track not found' })
  return seed
}

/** Canonical track IDs, as returned by the playlist membership reader. */
export async function getSoundchartsSeeds(ids: readonly string[]) {
  const recordings = await recordingIds(db, ids)
  const result = await db.execute(sql`
    select m.id as "itemId", m.title, ${creditedArtists(sql`m.id`, 'artist')} as artists,
      lt.duration_sec as "durationSec", case when not exists (
        select 1 from provider_reference where media_item_id = m.id and provider = 'spotify'
          and reference_type in ('track', 'spotify-track', 'spotify_track', 'spotify')
          and external_id = lt.spotify_track_id and not (${validReference})
      ) then lt.spotify_track_id end as "spotifyId", case when not exists (
        select 1 from provider_reference where media_item_id = m.id and reference_type = 'isrc'
          and external_id = ${validIsrcSql(sql`lt.isrc`)} and not (${validReference})
      ) then lt.isrc end as "primaryIsrc", array(
        select distinct external_id from provider_reference where media_item_id = m.id
          and reference_type = 'isrc' and ${validReference}
      ) as codes
    from media_item m join library_track lt on lt.media_item_id = m.id
    where m.id = any(${sql.param(ids)}::text[]) and m.media_type = 'track'
  `)
  return new Map(
    SeedSchema.array()
      .parse(result.rows)
      .map((seed) => [
        seed.itemId,
        soundchartsSeed(seed, recordings.get(seed.itemId) ?? null),
      ]),
  )
}

function soundchartsSeed(
  seed: z.infer<typeof SeedSchema>,
  recordingId: string | null,
) {
  const isrcs = [
    ...new Set(seed.codes.map(validIsrc).filter((code) => code !== null)),
  ]
  const primary = validIsrc(seed.primaryIsrc)
  return {
    itemId: seed.itemId,
    title: seed.title,
    durationSec: seed.durationSec,
    artists: seed.artists.map(({ name }) => name),
    spotifyId: SpotifyIdSchema.safeParse(seed.spotifyId).data ?? null,
    isrc:
      isrcs.length === 1 && (!primary || primary === isrcs[0])
        ? (isrcs[0] ?? null)
        : isrcs.length === 0
          ? primary
          : null,
    recordingId,
  }
}

export async function persistSoundchartsSeed(
  input: SoundchartsEvidence & { itemId: string; recordingId: string },
  transaction?: Transaction,
) {
  const persist = async (tx: Transaction) => {
    await lockLibraryTrackWrites(tx)
    const id = await resolveCatalogMediaId(tx, input.itemId)
    const externalId = soundchartsProviderId.parse(input.recordingId)
    const recording: CatalogMedia = {
      ...recordingRef,
      kind: 'track',
      title: '',
      externalId,
      referenceMetadata: {
        source: 'soundcharts-recording',
        jobId: input.jobId,
        responseId: input.responseId,
      },
    }
    const origin = {
      provider: soundchartsProvider,
      operation: 'soundcharts-recording',
      occurrenceKey: externalId,
      observedAt: input.observedAt,
      jobId: input.jobId,
      responseId: input.responseId,
    }
    const reference = catalogReferenceValues(id, recording)
    if (reference)
      await tx.insert(providerReference).values(reference).onConflictDoNothing()
    const shadowId = await reconcileSoundchartsShadow(
      tx,
      id,
      externalId,
      recording,
      origin,
    )
    await observeCatalogOccurrence(
      tx,
      { kind: 'track', id },
      {
        ...origin,
        details: { recordingId: externalId, ...(shadowId ? { shadowId } : {}) },
      },
    )
  }
  await (transaction ? persist(transaction) : db.transaction(persist))
}

export async function reconcileSoundchartsShadow(
  tx: Transaction,
  targetId: string,
  recordingId: string,
  recording: CatalogMedia,
  origin: CatalogOrigin,
) {
  const shadowId = newCatalogMediaId(recording, origin)
  if (shadowId === targetId) return
  // Only the provisional row created from this exact UUID can become an alias.
  const { rows } = await tx.execute(sql`
    select 1
    from media_item shadow join library_track lt on lt.media_item_id = shadow.id
    join media_item target on target.id = ${targetId} and target.media_type = 'track' and target.in_library
    where shadow.id = ${shadowId} and shadow.media_type = 'track'
      and shadow.source_label = ${soundchartsProvider} and not shadow.in_library
      and lt.spotify_track_id is null and lt.album_media_item_id is null and lt.version_group_id is null
      and not exists (select 1 from catalog_media_alias a where a.alias_id = shadow.id or a.media_item_id = shadow.id)
      and not exists (select 1 from provider_reference_override r where r.media_item_id = shadow.id)
      and not exists (
        select 1 from provider_reference where media_item_id = shadow.id
          and not (provider = ${soundchartsProvider} and reference_type = 'track' and external_id = ${recordingId} and ${validReference})
      )
  `)
  if (!rows.length) return
  if ((await readSoundchartsRecordingId(tx, targetId)) !== recordingId) return
  const match = (await resolveSoundchartsReferences(tx, [recording])).get(
    recordingId,
  )
  if (
    match?.references.size !== 2 ||
    !match.references.has(shadowId) ||
    !match.references.has(targetId)
  )
    return
  if (
    (await readKeptSeparate(tx, 'track', [shadowId], { others: true })).length
  )
    return
  await setCatalogMediaAlias(tx, shadowId, targetId)
  await removeOrphanTracks(tx, [shadowId])
  return shadowId
}

function nativeTrackId(entry: SoundchartsEntry, platform: SoundchartsPlatform) {
  return platform === 'spotify'
    ? (SpotifyIdSchema.safeParse(entry.platformTrackId).data ?? null)
    : entry.platformTrackId && /^\d+$/.test(entry.platformTrackId)
      ? entry.platformTrackId
      : null
}

const IsrcMatchSchema = z.object({
  id: z.string(),
  isrc: z.string(),
  title: z.string(),
  duration: z.number().nullable(),
  artists: z.array(z.object({ name: z.string() })),
})
type IsrcMatch = z.infer<typeof IsrcMatchSchema>

export async function loadSoundchartsIsrcMatches(
  tx: Pick<Transaction, 'execute'>,
  entries: readonly SoundchartsEntry[],
) {
  const codes = [
    ...new Set(entries.flatMap((entry) => validIsrc(entry.isrc) ?? [])),
  ]
  const byCode = new Map<string, IsrcMatch[]>()
  if (!codes.length) return byCode
  const { rows } = await tx.execute(sql`
    select distinct m.id, r.external_id as isrc, m.title, lt.duration_sec as duration,
      ${creditedArtists(sql`m.id`, 'artist')} as artists
    from provider_reference r join media_item m on m.id = r.media_item_id
    join library_track lt on lt.media_item_id = m.id
    where r.reference_type = 'isrc' and r.external_id = any(${sql.param(codes)}::text[])
      and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
      and r.metadata->>'superseded' is distinct from 'true' and m.metadata->>'legacyHidden' is distinct from 'true'
  `)
  for (const match of IsrcMatchSchema.array().parse(rows)) {
    const matches = byCode.get(match.isrc)
    if (matches) matches.push(match)
    else byCode.set(match.isrc, [match])
  }
  return byCode
}

function recordingText(value: string) {
  return value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')
}

export function corroboratesSoundchartsIsrc(
  entry: SoundchartsEntry,
  match: IsrcMatch,
) {
  return (
    entry.title &&
    entry.artist &&
    entry.durationSec !== null &&
    match.duration !== null &&
    recordingText(entry.title) === recordingText(match.title) &&
    recordingText(entry.artist) ===
      recordingText(match.artists.map(({ name }) => name).join(', ')) &&
    Math.abs(entry.durationSec - match.duration) <= 3
  )
}

const TitleMatchSchema = z.object({
  title: z.string(),
  artist: z.string(),
  id: z.string(),
  duration: z.number().nullable(),
  spotifyIds: z.array(z.string()),
  isrcs: z.array(z.string()),
  recordings: z.array(z.string()),
})
export type SoundchartsTitleMatch = z.infer<typeof TitleMatchSchema>
type EntryText = { title: string; artist: string }

/** The marker and evidence of a reference linked by title and artist. */
export function soundchartsTitleMatchMetadata(
  origin: Pick<CatalogOrigin, 'jobId' | 'responseId'>,
): Record<string, string> {
  return {
    matchedBy: soundchartsTitleArtistMatch,
    ...(origin.jobId && { jobId: origin.jobId }),
    ...(origin.responseId && { responseId: origin.responseId }),
  }
}

export function soundchartsTextKey({ title, artist }: EntryText) {
  return JSON.stringify([title, artist])
}

/**
 * Library tracks whose title and full artist credit, the names in billing
 * order joined by ", ", equal an entry's text exactly.
 */
export async function loadSoundchartsTitleMatches(
  tx: Pick<Transaction, 'execute'>,
  texts: readonly EntryText[],
) {
  const wanted = [
    ...new Map(texts.map((text) => [soundchartsTextKey(text), text])).values(),
  ]
  const byText = new Map<string, SoundchartsTitleMatch[]>()
  if (!wanted.length) return byText
  const valid = sql`r.metadata->>'verified' is distinct from 'false'
    and r.metadata->>'rejected' is distinct from 'true'
    and r.metadata->>'superseded' is distinct from 'true'`
  const owned = sql`(r.media_item_id = m.id or r.media_item_id in (
    select alias_id from catalog_media_alias where media_item_id = m.id))`
  const { rows } = await tx.execute(sql`
    with wanted as materialized (
      select title, artist from jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb)
        as w(title text, artist text)
    )
    select w.title, w.artist, m.id, lt.duration_sec as duration,
      array(select lt.spotify_track_id where lt.spotify_track_id is not null
        union select r.external_id from provider_reference r
        where ${owned} and r.provider = 'spotify' and r.reference_type = 'track' and ${valid})
        as "spotifyIds",
      array(select distinct r.external_id from provider_reference r
        where ${owned} and r.reference_type = 'isrc' and ${valid}) as isrcs,
      array(select distinct r.external_id from provider_reference r
        where ${owned} and r.provider = ${soundchartsProvider} and r.reference_type = 'track'
          and ${valid}) as recordings
    from wanted w
    join media_item m on m.title = w.title and m.media_type = 'track' and m.in_library
      and m.metadata->>'legacyHidden' is distinct from 'true'
    join library_track lt on lt.media_item_id = m.id
    where (select string_agg(a.name, ', ' order by c.billing_order, a.name)
      from media_credit c join artist a on a.id = c.artist_id
      where c.media_item_id = m.id and c.role = 'artist') = w.artist
  `)
  for (const match of TitleMatchSchema.array().parse(rows)) {
    const key = soundchartsTextKey(match)
    const matches = byText.get(key)
    if (matches) matches.push(match)
    else byText.set(key, [match])
  }
  return byText
}

/**
 * The one library track an entry's exact title and artist name, when no
 * Soundcharts recording, playback ID, ISRC or duration of it disagrees.
 */
export function soundchartsTitleCandidate(
  entry: SoundchartsEntry,
  matches: ReadonlyMap<string, SoundchartsTitleMatch[]>,
  nativeId: string | null,
) {
  if (!entry.recordingId || !entry.title || !entry.artist) return
  const found = matches.get(
    soundchartsTextKey({ title: entry.title, artist: entry.artist }),
  )
  const [match] = found ?? []
  if (!match || found?.length !== 1 || match.recordings.length) return
  const code = validIsrc(entry.isrc)
  const codes = match.isrcs.flatMap((value) => validIsrc(value) ?? [])
  if (code && codes.length && !codes.includes(code)) return
  if (
    entry.durationSec !== null &&
    match.duration !== null &&
    Math.abs(entry.durationSec - match.duration) > 3
  )
    return
  if (
    nativeId &&
    match.spotifyIds.length &&
    !match.spotifyIds.includes(nativeId)
  )
    return
  return match.id
}

function singleReference(
  match: { references: Set<string>; blocked: Set<string> } | undefined,
) {
  const accepted =
    match && [...match.references].filter((id) => !match.blocked.has(id))
  return accepted?.length === 1 ? accepted[0] : undefined
}

/**
 * Credit a new shadow whose whole artist text is the exact name of a library
 * artist. Other names stay as text: Soundcharts gives no artist IDs.
 */
async function creditSoundchartsShadows(
  tx: Transaction,
  named: ReadonlyMap<string, string>,
) {
  if (!named.size) return
  const library = await resolveArtistIds(tx, [...named.values()], {
    create: false,
  })
  const ids = [...named].flatMap(([id, name]) => (library.has(name) ? id : []))
  if (!ids.length) return
  const { rows } = await tx.execute(sql`
    select m.id from media_item m
    where m.id = any(${sql.param(ids)}::text[]) and not m.in_library
      and not exists (select from media_credit c where c.media_item_id = m.id and c.role = 'artist')`)
  await writeArtistCredits(
    tx,
    z
      .array(z.object({ id: z.string() }))
      .parse(rows)
      .flatMap(({ id }) => {
        const name = named.get(id)
        const resolved = name === undefined ? undefined : library.get(name)
        return name && resolved
          ? [
              {
                mediaItemId: id,
                name,
                role: 'artist',
                billingOrder: 0,
                artistId: resolved.artistId,
                creditedAs: resolved.creditedAs,
              },
            ]
          : []
      }),
  )
}

/**
 * Resolve exact native IDs, then known Soundcharts IDs and corroborated ISRCs,
 * then the one library track with the same title and artist, without
 * admitting tracks.
 */
export async function observeSoundchartsRecordings(
  tx: Transaction,
  platform: SoundchartsPlatform,
  entries: SoundchartsEntry[],
  origin: CatalogOrigin,
) {
  const recordingMedia: CatalogMedia[] = entries.map((entry) => ({
    ...recordingRef,
    kind: 'track',
    externalId: entry.recordingId,
    title: entry.title ?? '',
    artworkUrl: entry.artworkUrl,
    durationSec: entry.durationSec,
  }))
  const nativeMedia: CatalogMedia[] = entries.map((entry) => ({
    provider: platform,
    referenceType: 'track',
    kind: 'track',
    externalId: nativeTrackId(entry, platform),
    title: entry.title ?? '',
    artworkUrl: entry.artworkUrl,
    durationSec: entry.durationSec,
  }))
  const spotifyIds =
    platform === 'spotify'
      ? [...new Set(nativeMedia.flatMap((item) => item.externalId ?? []))]
      : []
  const recordingMatches = await resolveSoundchartsReferences(
    tx,
    recordingMedia,
  )
  const nativeMatches = await resolveCatalogReferences(tx, nativeMedia)
  const spotifyTracks = spotifyIds.length
    ? await tx
        .select({
          id: libraryTrack.mediaItemId,
          spotifyId: libraryTrack.spotifyTrackId,
        })
        .from(libraryTrack)
        .where(
          sql`${libraryTrack.spotifyTrackId} = any(${sql.param(spotifyIds)}::text[])`,
        )
    : []
  const isrcMatches = await loadSoundchartsIsrcMatches(tx, entries)
  const storedSpotify = new Map(
    spotifyTracks.map(({ id, spotifyId }) => [spotifyId, id]),
  )
  // The tracks each entry's own identifiers name.
  const identified = entries.map((entry, index) => {
    const recordingId = recordingMedia[index]?.externalId
    const nativeId = nativeMedia[index]?.externalId
    const recordingMatch = recordingId
      ? recordingMatches.get(recordingId)
      : undefined
    const nativeMatch = nativeId ? nativeMatches.get(nativeId) : undefined
    const stored = nativeId ? storedSpotify.get(nativeId) : undefined
    const nativeOwner =
      stored && !nativeMatch?.blocked.has(stored)
        ? stored
        : singleReference(nativeMatch)
    const knownRecording = singleReference(recordingMatch)
    const code = validIsrc(entry.isrc)
    const corroborated = code
      ? isrcMatches
          .get(code)
          ?.filter((match) => corroboratesSoundchartsIsrc(entry, match))
      : undefined
    const verifiedCodeOwner =
      corroborated?.length === 1 ? corroborated[0]?.id : undefined
    return { nativeOwner, knownRecording, code, verifiedCodeOwner }
  })
  // Only entries no identifier names are compared by title and artist.
  const unnamed = entries.map((entry, index) => {
    const recording = entry.recordingId
      ? recordingMatches.get(entry.recordingId)
      : undefined
    const nativeId = nativeMedia[index]?.externalId
    const native = nativeId ? nativeMatches.get(nativeId) : undefined
    return Boolean(
      entry.recordingId &&
      entry.title &&
      entry.artist &&
      !recording?.references.size &&
      !recording?.blocked.size &&
      !(nativeId && storedSpotify.has(nativeId)) &&
      !native?.references.size &&
      !native?.blocked.size,
    )
  })
  const titleMatches = await loadSoundchartsTitleMatches(
    tx,
    entries.flatMap(({ title, artist }, index) =>
      unnamed[index] && title && artist ? [{ title, artist }] : [],
    ),
  )
  const titleCandidates = entries.map((entry, index) =>
    unnamed[index]
      ? soundchartsTitleCandidate(
          entry,
          titleMatches,
          platform === 'spotify'
            ? (nativeMedia[index]?.externalId ?? null)
            : null,
        )
      : undefined,
  )
  // A library track that two recordings of the snapshot would reach, by an
  // identifier or by name, is not linked by name.
  const reachingRecordings = new Map<string, Set<string>>()
  entries.forEach((entry, index) => {
    const owners = identified[index]
    if (!entry.recordingId || !owners) return
    for (const track of [
      owners.nativeOwner,
      owners.knownRecording,
      owners.verifiedCodeOwner,
      titleCandidates[index],
    ]) {
      if (!track) continue
      const recordings = reachingRecordings.get(track)
      if (recordings) recordings.add(entry.recordingId)
      else reachingRecordings.set(track, new Set([entry.recordingId]))
    }
  })
  const newMedia = new Map<string, CatalogMedia>()
  const shadowArtists = new Map<string, string>()
  const projectedRecordingIds = new Map<string, string>()
  const projectedNativeIds = new Map<string, string>()
  const references = new Map<
    string,
    NonNullable<ReturnType<typeof catalogReferenceValues>>
  >()
  const linked = entries.map((entry, index) => {
    const recording = recordingMedia[index]
    const native = nativeMedia[index]
    if (!recording || !native) return null
    const recordingId = recording.externalId
    const nativeId = native.externalId
    const recordingMatch = recordingId
      ? recordingMatches.get(recordingId)
      : undefined
    const nativeMatch = nativeId ? nativeMatches.get(nativeId) : undefined
    const owners = identified[index]
    if (!owners) return null
    const { nativeOwner, knownRecording, code, verifiedCodeOwner } = owners
    const priorNative = nativeId ? projectedNativeIds.get(nativeId) : undefined
    const priorRecording = recordingId
      ? projectedRecordingIds.get(recordingId)
      : undefined
    // Conflicting or rejected evidence must not fill a playback ID or collapse tracks.
    const blockedNative = Boolean(
      nativeMatch?.blocked.size ||
      (nativeMatch && nativeMatch.references.size > 1),
    )
    const blockedRecording = Boolean(
      recordingMatch?.blocked.size ||
      (recordingMatch && recordingMatch.references.size > 1),
    )
    let id = [
      nativeOwner,
      priorNative,
      knownRecording,
      priorRecording,
      verifiedCodeOwner,
    ].find(
      (candidate) =>
        candidate &&
        !nativeMatch?.blocked.has(candidate) &&
        !recordingMatch?.blocked.has(candidate),
    )
    const titleCandidate = titleCandidates[index]
    const titleMatched = Boolean(
      !id &&
      titleCandidate &&
      !blockedRecording &&
      !blockedNative &&
      reachingRecordings.get(titleCandidate)?.size === 1 &&
      !(
        code &&
        isrcMatches.get(code)?.some((match) => match.id !== titleCandidate)
      ),
    )
    if (titleMatched) id = titleCandidate
    if (
      !id &&
      !knownRecording &&
      entry.title &&
      !blockedRecording &&
      (recordingId || (nativeId && !blockedNative))
    ) {
      const media = nativeId && !blockedNative ? native : recording
      id = newCatalogMediaId(media, origin)
      newMedia.set(id, media)
      if (entry.artist) shadowArtists.set(id, entry.artist)
    }
    if (!id) return null
    if (
      recordingId &&
      !blockedRecording &&
      (!knownRecording || knownRecording === id)
    ) {
      const reference = catalogReferenceValues(
        id,
        titleMatched
          ? {
              ...recording,
              referenceMetadata: soundchartsTitleMatchMetadata(origin),
            }
          : recording,
      )
      // A repeated recording keeps the marker of the entry that linked it.
      if (reference && !references.has(reference.id))
        references.set(reference.id, reference)
      projectedRecordingIds.set(recordingId, id)
    }
    // A previously resolved recording may have several editions. Only a native identity on
    // the same existing track, or the exact ID that created a new shadow, is playable here.
    if (
      nativeId &&
      !blockedNative &&
      (nativeOwner === id || newMedia.get(id)?.externalId === nativeId)
    ) {
      const reference = catalogReferenceValues(id, native)
      if (reference) references.set(reference.id, reference)
      projectedNativeIds.set(nativeId, id)
    }
    return id
  })
  const shadows = [...newMedia].map(([id, media]) => ({ id, media }))
  const refs = [...references.values()]
  for (let start = 0; start < shadows.length; start += recordingWriteBatchSize)
    await writeOutsideCatalogMedia(
      tx,
      shadows.slice(start, start + recordingWriteBatchSize),
    )
  for (let start = 0; start < refs.length; start += recordingWriteBatchSize)
    await tx
      .insert(providerReference)
      .values(refs.slice(start, start + recordingWriteBatchSize))
      .onConflictDoNothing()
  await creditSoundchartsShadows(tx, shadowArtists)
  return linked.map((id, index) => {
    if (id) return id
    const nativeId = nativeMedia[index]?.externalId
    const recordingId = recordingMedia[index]?.externalId
    const projected =
      (nativeId ? projectedNativeIds.get(nativeId) : undefined) ??
      (recordingId ? projectedRecordingIds.get(recordingId) : undefined)
    if (
      !projected ||
      (nativeId && nativeMatches.get(nativeId)?.blocked.has(projected)) ||
      (recordingId && recordingMatches.get(recordingId)?.blocked.has(projected))
    )
      return null
    return projected
  })
}
