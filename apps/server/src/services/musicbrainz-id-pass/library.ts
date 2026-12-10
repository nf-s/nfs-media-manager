import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  albumDisplayArtists,
  coreSeriesCreditsMetadataKey,
  readCoreSeriesArtistCredits,
} from '@repo/schemas/album-artist-credits'
import {
  MusicBrainzIdSchema,
  musicBrainzIdPattern,
} from '@repo/schemas/musicbrainz-core'
import {
  MUSICBRAINZ_ID_PASS_PAGE_LIMIT,
  MusicBrainzIdPassItemSchema,
  type MusicBrainzIdPassIdentity,
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassItemKind,
} from '@repo/schemas/musicbrainz-id-pass'
import { spotifyAlbumId } from '@repo/schemas/provider-identification'
import type { db } from '@/lib/db'
import { validIsrc } from '@/lib/isrc'
import {
  coreProvider,
  spotifyTrackReferenceTypes,
} from '@/lib/musicbrainz-reference-identities'
import {
  musicBrainzUrlServices,
  type MusicBrainzUrlService,
} from '@/lib/musicbrainz-url-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { normalizeArtistProviderId } from '@/plugins/builtin/artist-providers'
import { recordingMbidCandidates } from '@/services/effective-recording-mbid'
import {
  musicBrainzIdPassHeldMbidSources,
  type MusicBrainzIdPassHeldMbidSource,
} from './held-mbid'

type Reader = Pick<typeof db, 'execute'>
type Origin = MusicBrainzIdPassItem['identities'][number]['origin']

/** The marker every reference row the pass writes carries in its metadata. */
export const musicBrainzLocalMarker = 'musicBrainzLocal'

const mbidKinds = new Set(['release-group', 'release', 'recording', 'artist'])
const barcodeTypes = new Set(['upc', 'ean', 'barcode'])

function isUrlService(value: string): value is MusicBrainzUrlService {
  return musicBrainzUrlServices.some((service) => service === value)
}

const identity = (
  service: string,
  kind: string,
  value: string | null | undefined,
): MusicBrainzIdPassIdentity | null =>
  value && value.length <= 2000 ? { service, kind, value } : null

const mbid = (kind: string, value: string) =>
  identity(
    'musicbrainz',
    kind,
    MusicBrainzIdSchema.safeParse(value.trim()).data ?? null,
  )

/** Digits of a barcode, without the leading zeroes MusicBrainz omits. */
function barcode(value: string) {
  const digits = value.replace(/\D/g, '')
  return identity(
    'barcode',
    'barcode',
    /^\d{6,20}$/.test(digits) ? digits : null,
  )
}

/**
 * A stored reference of an album or track in the resolver's vocabulary, or
 * null when the pass cannot use it. Core and Sonovault spell another
 * service's ID as `<service>-<kind>`; Last.fm keeps recording MBIDs as
 * `recording-mbid`; older imports keep Spotify album IDs as `spotify` under
 * their own provider. A Core `spotify-album` is returned as `core-spotify`:
 * normal Spotify lookups do not read it, so it is a candidate, not a held ID.
 */
export function referenceIdentity(
  itemKind: Exclude<MusicBrainzIdPassItemKind, 'artist'>,
  provider: string,
  referenceType: string,
  externalId: string,
): MusicBrainzIdPassIdentity | 'core-spotify' | null {
  const value = externalId.trim()
  if (!value) return null
  if (referenceType === 'isrc')
    return identity('isrc', 'isrc', validIsrc(value))
  if (barcodeTypes.has(referenceType) || referenceType === 'digital-upc')
    return itemKind === 'album' ? barcode(value) : null
  if (provider === coreProvider || provider === 'sonovault') {
    if (mbidKinds.has(referenceType)) return mbid(referenceType, value)
    if (provider === coreProvider && referenceType === 'spotify-album')
      return itemKind === 'album' && spotifyAlbumId(value)
        ? 'core-spotify'
        : null
    const split = /^([a-z]+)-(.+)$/.exec(referenceType)
    const service = split?.[1]
    const kind = split?.[2]
    if (!service || !kind) return null
    if (service === 'musicbrainz' && mbidKinds.has(kind))
      return mbid(kind, value)
    return isUrlService(service)
      ? referenceIdentity(itemKind, service, kind, value)
      : null
  }
  if (referenceType === 'musicbrainz-recording')
    return itemKind === 'track' ? mbid('recording', value) : null
  if (provider === 'lastfm' && referenceType === 'recording-mbid')
    return itemKind === 'track' ? mbid('recording', value) : null
  if (
    itemKind === 'album' &&
    (referenceType === 'spotify' ||
      (provider === 'spotify' &&
        (referenceType === 'album' || referenceType === 'spotify_album')))
  )
    return identity('spotify', 'album', spotifyAlbumId(value))
  if (
    itemKind === 'track' &&
    provider === 'spotify' &&
    spotifyTrackReferenceTypes.includes(referenceType)
  )
    return identity('spotify', 'track', SpotifyIdSchema.safeParse(value).data)
  if (provider === 'musicbrainz')
    return mbidKinds.has(referenceType) ? mbid(referenceType, value) : null
  return isUrlService(provider)
    ? identity(provider, referenceType, value)
    : null
}

/** An artist ID from a catalog identity, a profile or a Core match in the resolver's vocabulary. */
export function artistIdentity(
  provider: string,
  kind: string,
  externalId: string,
): MusicBrainzIdPassIdentity | null {
  const value = externalId.trim()
  if (provider === 'musicbrainz' || provider === coreProvider)
    return kind === 'artist' ? mbid('artist', value) : null
  if (provider === 'lastfm') {
    const id = normalizeArtistProviderId('lastfm', value)
    if (!id) return null
    return MusicBrainzIdSchema.safeParse(id).success
      ? mbid('artist', id)
      : identity('lastfm', 'artist', id)
  }
  if (provider === 'spotify' || provider === 'discogs')
    return identity(
      provider,
      'artist',
      normalizeArtistProviderId(provider, value),
    )
  return isUrlService(provider) && kind === 'artist'
    ? identity(provider, 'artist', value)
    : null
}

const keyOf = (value: MusicBrainzIdPassIdentity) =>
  `${value.service}\u001f${value.kind}\u001f${value.value}`

/** What the library holds for each item: identities with their origin and the IDs it refused. */
export type HeldIdentities = {
  identities: Map<string, MusicBrainzIdPassIdentity & { origin: Origin }>
  /** IDs a rejected, unverified or superseded row holds. The pass never writes them. */
  blocked: Set<string>
  /** Spotify album IDs Core recorded, which normal Spotify lookups do not read. */
  coreSpotifyAlbums: Set<string>
}

function emptyHeld(): HeldIdentities {
  return {
    identities: new Map(),
    blocked: new Set(),
    coreSpotifyAlbums: new Set(),
  }
}

export const heldKey = keyOf

function hold(
  held: HeldIdentities,
  value: MusicBrainzIdPassIdentity | null,
  origin: Origin,
) {
  if (!value) return
  const key = keyOf(value)
  const existing = held.identities.get(key)
  // A value the library holds on its own stays the library's.
  if (existing?.origin === 'library') return
  held.identities.set(key, { ...value, origin })
}

const ReferenceRowsSchema = z.array(
  z.object({
    id: z.string(),
    source: z.enum(['reference', 'override', 'recording', 'native']),
    provider: z.string(),
    type: z.string(),
    value: z.string(),
    pass: z.boolean(),
    blocked: z.boolean(),
    columns: z.array(z.string()),
  }),
)

/** Native columns the pass fills when they are empty, named as its rows list them. */
export const musicBrainzIdPassNativeColumns = {
  album: 'album.spotify_url',
  track: 'library_track.spotify_track_id',
} as const

/**
 * Traces an app writer leaves when it records an ID itself, beside a
 * reference row (alias `r`) the pass also wrote: the item's own provider
 * snapshot listing that reference, or a catalog observation of the item
 * whose details carry the ID.
 */
export const independentTraceSql = sql`(
  exists (select from provider_snapshot s
    where s.media_item_id = r.media_item_id and s.provider = r.provider
      and jsonb_typeof(s.normalized_data->'references') = 'array'
      and s.normalized_data->'references' @> jsonb_build_array(
        jsonb_build_object('referenceType', r.reference_type, 'externalId', r.external_id)))
  or exists (select from catalog_observation o
    where o.media_item_id = r.media_item_id and o.details is not null
      and jsonb_path_exists(o.details, '$.** ? (@ == $id)', jsonb_build_object('id', r.external_id))))`

/** A reference row the library accepts: not unverified, rejected or superseded. */
export const accepted = (metadata: SQL) => sql`(
  ${metadata}->>'verified' is distinct from 'false'
  and ${metadata}->>'rejected' is distinct from 'true'
  and ${metadata}->>'superseded' is distinct from 'true')`

/**
 * Reads, in one statement, every identity the library holds for a set of
 * albums or tracks: their accepted references and manual choices, the native
 * Spotify columns and, for tracks, every source of a recording MBID the
 * effective recording resolver reads.
 */
export async function readHeldIdentities(
  database: Reader,
  kind: Exclude<MusicBrainzIdPassItemKind, 'artist'>,
  ids: readonly string[],
) {
  const held = new Map(ids.map((id) => [id, emptyHeld()]))
  if (!ids.length) return held
  const native =
    kind === 'album'
      ? sql`select a.media_item_id as id, 'native' as source, 'spotify' as provider,
          'album' as type, a.spotify_url as value, false as pass, false as blocked,
          '[]'::jsonb as columns
        from album a join w on w.id = a.media_item_id where a.spotify_url is not null`
      : sql`select t.media_item_id, 'native', 'spotify', 'track', t.spotify_track_id, false, false, '[]'::jsonb
        from library_track t join w on w.id = t.media_item_id where t.spotify_track_id is not null
        union all
        select t.media_item_id, 'native', 'library', 'isrc', t.isrc, false, false, '[]'::jsonb
        from library_track t join w on w.id = t.media_item_id where t.isrc is not null
        union all
        select w.id, 'recording', c.provider, 'musicbrainz-recording', c.external_id, false, false, '[]'::jsonb
        from w cross join lateral (${recordingMbidCandidates(sql`w.id`)}) c
        where c.provider <> 'musicbrainz'`
  const marked = sql`coalesce(r.metadata ? ${musicBrainzLocalMarker}, false)`
  const rows = ReferenceRowsSchema.parse(
    (
      await database.execute(sql`
        with w as (select unnest(${sql.param([...ids])}::text[]) as id)
        select r.media_item_id as id, 'reference' as source, r.provider, r.reference_type as type,
          r.external_id as value,
          -- A marked row the app also recorded is the library's.
          ${marked} and not ${independentTraceSql} as pass,
          not ${accepted(sql`r.metadata`)}
            or (r.provider = 'sonovault' and r.metadata->'verified' is distinct from 'true'::jsonb
              and r.metadata->'matchedEdition' is distinct from 'true'::jsonb) as blocked,
          case when ${marked} and jsonb_typeof(r.metadata->${musicBrainzLocalMarker}->'columns') = 'array'
            then r.metadata->${musicBrainzLocalMarker}->'columns' else '[]'::jsonb end as columns
        from provider_reference r join w on w.id = r.media_item_id
        union all
        select o.media_item_id, 'override', o.provider, o.reference_type, o.external_id, false, false, '[]'::jsonb
        from provider_reference_override o join w on w.id = o.media_item_id
        union all
        ${native}`)
    ).rows,
  )
  const passKeys = new Set<string>()
  const resolved = rows.flatMap((row) => {
    const value =
      row.source === 'native'
        ? row.type === 'isrc'
          ? identity('isrc', 'isrc', validIsrc(row.value))
          : referenceIdentity(kind, 'spotify', row.type, row.value)
        : referenceIdentity(kind, row.provider, row.type, row.value)
    if (!value) return []
    // The native column is the pass's only while its row says it filled it.
    if (
      value !== 'core-spotify' &&
      row.pass &&
      !row.blocked &&
      row.columns.includes(musicBrainzIdPassNativeColumns[kind])
    )
      passKeys.add(`${row.id}\u001e${keyOf(value)}`)
    return [{ row, value }]
  })
  for (const { row, value } of resolved) {
    const item = held.get(row.id)
    if (!item) continue
    if (value === 'core-spotify') {
      const id = spotifyAlbumId(row.value)
      if (id && !row.blocked) item.coreSpotifyAlbums.add(id)
      continue
    }
    if (row.blocked) {
      // An unverified Sonovault ID is not a refusal, only too weak to hold.
      if (row.provider !== 'sonovault' || row.source !== 'reference')
        item.blocked.add(keyOf(value))
      continue
    }
    // A native column the pass filled is the pass's while its row is.
    const pass =
      (row.source === 'reference' && row.pass) ||
      (row.source === 'native' &&
        passKeys.has(`${row.id}\u001e${keyOf(value)}`))
    hold(item, value, pass ? 'pass' : 'library')
  }
  return held
}

const ArtistReferenceRowsSchema = z.array(
  z.object({
    id: z.string(),
    provider: z.string(),
    kind: z.string(),
    value: z.string(),
  }),
)

/** Artist IDs from catalog identities, current profiles and Core matches, including merged names. */
export async function readArtistIdentities(
  database: Reader,
  ids: readonly string[],
) {
  const held = new Map(ids.map((id) => [id, emptyHeld()]))
  if (!ids.length) return held
  const rows = ArtistReferenceRowsSchema.parse(
    (
      await database.execute(sql`
        with w as (select unnest(${sql.param([...ids])}::text[]) as id),
        names as (
          select w.id, a.id as artist_id, a.catalog_provider, a.catalog_external_id
          from w join artist a on a.id = w.id
          union all
          select w.id, a.id, a.catalog_provider, a.catalog_external_id
          from w join artist a on a.merged_into_id = w.id
        )
        select id, catalog_provider as provider, 'artist' as kind, catalog_external_id as value
        from names where catalog_provider is not null and catalog_external_id is not null
        union all
        select n.id, s.provider, 'artist', p.normalized_data->>'externalId'
        from names n
        join artist_provider_current_state s on s.artist_id = n.artist_id
        join artist_provider_snapshot p on p.id = s.latest_snapshot_id
        where p.normalized_data->>'externalId' is not null
        union all
        select w.id, i.value->>'provider', i.value->>'referenceType', i.value->>'externalId'
        from w join musicbrainz_core_match c on c.artist_id = w.id and c.status in ('automatic', 'manual')
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(c.evidence->'identities') = 'array' then c.evidence->'identities' else '[]'::jsonb end) i(value)
        where i.value->>'provider' is not null and i.value->>'referenceType' is not null
          and i.value->>'externalId' is not null`)
    ).rows,
  )
  for (const row of rows) {
    const item = held.get(row.id)
    if (item)
      hold(item, artistIdentity(row.provider, row.kind, row.value), 'library')
  }
  return held
}

const HeldMbidRowsSchema = z.array(
  z.object({
    id: z.string(),
    source: z.enum(musicBrainzIdPassHeldMbidSources),
    value: z.string(),
  }),
)

const DurationRowsSchema = z.array(
  z.object({ id: z.string(), durationSec: z.number().int().nullable() }),
)

export type MusicBrainzIdPassHeldMbids = Map<
  string,
  {
    held: Map<string, Set<MusicBrainzIdPassHeldMbidSource>>
    durationSec: number | null
  }
>

/**
 * For the held-MBID rule: the MusicBrainz IDs each track or artist holds
 * from a source the pass otherwise reads as one ID among others, with the
 * source, and each track's length. A Sonovault recording counts only when the
 * reference is verified and the lookup that produced it was keyed by the
 * track's own Spotify track ID; a scrobble MBID only when every scrobble of
 * the track carries the same one.
 */
export async function readMusicBrainzIdPassHeldMbids(
  database: Reader,
  kind: Exclude<MusicBrainzIdPassItemKind, 'album'>,
  ids: readonly string[],
): Promise<MusicBrainzIdPassHeldMbids> {
  const found: MusicBrainzIdPassHeldMbids = new Map(
    ids.map((id) => [id, { held: new Map(), durationSec: null }]),
  )
  if (!ids.length) return found
  const window = sql`with w as (select unnest(${sql.param([...ids])}::text[]) as id)`
  const rows = HeldMbidRowsSchema.parse(
    (
      await database.execute(
        kind === 'track'
          ? sql`${window}
            select r.media_item_id as id, 'sonovault' as source, lower(btrim(r.external_id)) as value
            from provider_reference r join w on w.id = r.media_item_id
            join library_track t on t.media_item_id = r.media_item_id
            join sonovault_track_lookup l on l.media_item_id = r.media_item_id
            where r.provider = 'sonovault' and r.reference_type = 'musicbrainz-recording'
              and ${accepted(sql`r.metadata`)} and r.metadata->'verified' = 'true'::jsonb
              and r.metadata->>'inputType' = 'spotify_id'
              and l.input_type = 'spotify_id' and l.input = t.spotify_track_id
            union all
            select r.media_item_id, 'lastfm-reference', lower(btrim(r.external_id))
            from provider_reference r join w on w.id = r.media_item_id
            where r.provider = 'lastfm' and r.reference_type = 'recording-mbid'
              and ${accepted(sql`r.metadata`)}
            union all
            select l.track_media_item_id, 'lastfm-scrobble', min(lower(btrim(s.track_mbid)))
            from w join lastfm_track_source l on l.track_media_item_id = w.id
            join lastfm_scrobble s using (username, artist_key, track_key)
            where s.track_mbid is not null
              and btrim(s.track_mbid) ~* ${musicBrainzIdPattern.source}
            group by l.track_media_item_id
            having count(distinct lower(btrim(s.track_mbid))) = 1`
          : sql`${window},
            names as (
              select w.id, a.id as artist_id, a.catalog_provider, a.catalog_external_id
              from w join artist a on a.id = w.id
              union all
              select w.id, a.id, a.catalog_provider, a.catalog_external_id
              from w join artist a on a.merged_into_id = w.id
            )
            select id, 'lastfm-artist' as source, catalog_external_id as value
            from names where catalog_provider = 'lastfm' and catalog_external_id is not null
            union all
            select n.id, 'lastfm-artist', p.normalized_data->>'externalId'
            from names n
            join artist_provider_current_state s
              on s.artist_id = n.artist_id and s.provider = 'lastfm'
            join artist_provider_snapshot p on p.id = s.latest_snapshot_id
            where p.normalized_data->>'externalId' is not null`,
      )
    ).rows,
  )
  for (const row of rows) {
    const value =
      kind === 'track'
        ? mbid('recording', row.value)
        : artistIdentity('lastfm', 'artist', row.value)
    const item = found.get(row.id)
    if (!item || value?.service !== 'musicbrainz') continue
    const sources: Set<MusicBrainzIdPassHeldMbidSource> =
      item.held.get(value.value) ?? new Set()
    item.held.set(value.value, sources.add(row.source))
  }
  if (kind === 'track') {
    const durations = DurationRowsSchema.parse(
      (
        await database.execute(sql`
          select t.media_item_id as id, t.duration_sec as "durationSec"
          from library_track t
          where t.media_item_id = any(${sql.param([...ids])}::text[])`)
      ).rows,
    )
    for (const row of durations) {
      const item = found.get(row.id)
      if (item) item.durationSec = row.durationSec
    }
  }
  return found
}

const ItemRowsSchema = z.array(
  z.object({
    id: z.string(),
    inLibrary: z.boolean(),
    title: z.string().nullable(),
    name: z.string().nullable(),
    credits: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          role: z.string(),
          billingOrder: z.number().int().nonnegative(),
        }),
      )
      .nullable(),
    seriesCredits: z.unknown(),
    trackCount: z.coerce.number().int().nonnegative().nullable(),
  }),
)

const credits = sql`(select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name,
    'role', c.role, 'billingOrder', c.billing_order) order by c.billing_order, a.name)
  from media_credit c join artist a on a.id = c.artist_id
  where c.media_item_id = m.id and c.role = 'artist')`

/** The items one read covers: a window after a cursor, or a list of item IDs. */
type ItemScope =
  | { after: string | null; limit: number }
  | { ids: readonly string[] }

function windowRows(kind: MusicBrainzIdPassItemKind, scope: ItemScope) {
  const from =
    'ids' in scope
      ? sql`and m.id = any(${sql.param([...scope.ids])}::text[])`
      : scope.after === null
        ? sql``
        : sql`and m.id > ${scope.after}`
  const limit = 'ids' in scope ? sql`` : sql`limit ${scope.limit}`
  if (kind === 'artist')
    return sql`select m.id, true as "inLibrary", null as title, m.name, null as credits,
        null as "seriesCredits", null as "trackCount"
      from artist m where m.merged_into_id is null ${from}
      order by m.id ${limit}`
  if (kind === 'album')
    return sql`select m.id, m.in_library as "inLibrary", m.title, null as name, ${credits} as credits,
        m.metadata->${coreSeriesCreditsMetadataKey} as "seriesCredits",
        (select count(*) from track t where t.album_media_item_id = m.id) as "trackCount"
      from media_item m join album on album.media_item_id = m.id
      where m.media_type = 'album' and m.metadata->>'legacyHidden' is distinct from 'true' ${from}
      order by m.id ${limit}`
  return sql`select m.id, m.in_library as "inLibrary", m.title, null as name, ${credits} as credits,
      null as "seriesCredits", null as "trackCount"
    from media_item m join library_track t on t.media_item_id = m.id
    where m.media_type = 'track' ${from}
    order by m.id ${limit}`
}

const TrackIdentityRowsSchema = z.array(
  z.object({
    id: z.string(),
    kind: z.enum(['spotify', 'isrc']),
    value: z.string(),
  }),
)

/** ISRCs and Spotify track IDs of each album's tracks, for choosing its edition. */
async function readTrackIdentities(database: Reader, ids: readonly string[]) {
  const found = new Map<string, Map<string, MusicBrainzIdPassIdentity>>()
  if (!ids.length) return found
  const rows = TrackIdentityRowsSchema.parse(
    (
      await database.execute(sql`
        with members as (
          select distinct t.album_media_item_id as id, t.track_media_item_id as track
          from track t where t.album_media_item_id = any(${sql.param([...ids])}::text[])
        )
        select m.id, 'spotify' as kind, l.spotify_track_id as value
        from members m join library_track l on l.media_item_id = m.track
        where l.spotify_track_id is not null
        union all
        select m.id, 'isrc', l.isrc from members m join library_track l on l.media_item_id = m.track
        where l.isrc is not null
        union all
        select m.id, 'isrc', r.external_id from members m
        join provider_reference r on r.media_item_id = m.track and r.reference_type = 'isrc'
        where ${accepted(sql`r.metadata`)}`)
    ).rows,
  )
  for (const row of rows) {
    const value =
      row.kind === 'isrc'
        ? identity('isrc', 'isrc', validIsrc(row.value))
        : identity(
            'spotify',
            'track',
            SpotifyIdSchema.safeParse(row.value).data,
          )
    if (!value) continue
    const album =
      found.get(row.id) ?? new Map<string, MusicBrainzIdPassIdentity>()
    album.set(keyOf(value), value)
    found.set(row.id, album)
  }
  return found
}

const byIdentity = (
  left: MusicBrainzIdPassIdentity,
  right: MusicBrainzIdPassIdentity,
) => (keyOf(left) < keyOf(right) ? -1 : keyOf(left) > keyOf(right) ? 1 : 0)

export type MusicBrainzIdPassLibraryWindow = {
  items: MusicBrainzIdPassItem[]
  /** The last item ID when the window was full; null when the kind is exhausted. */
  next: string | null
  /** Core Spotify album IDs per album, which the plan adds as candidates. */
  coreSpotifyAlbums: Map<string, string[]>
}

/** Library items of one kind in item ID order, and the number of rows read. */
async function readItems(
  database: Reader,
  kind: MusicBrainzIdPassItemKind,
  scope: ItemScope,
) {
  const rows = ItemRowsSchema.parse(
    (await database.execute(windowRows(kind, scope))).rows,
  )
  const ids = rows.map((row) => row.id)
  const [held, tracks] = await Promise.all([
    kind === 'artist'
      ? readArtistIdentities(database, ids)
      : readHeldIdentities(database, kind, ids),
    kind === 'album'
      ? readTrackIdentities(database, ids)
      : Promise.resolve(
          new Map<string, Map<string, MusicBrainzIdPassIdentity>>(),
        ),
  ])
  const coreSpotifyAlbums = new Map<string, string[]>()
  const items = rows.map((row) => {
    const own = held.get(row.id) ?? emptyHeld()
    if (own.coreSpotifyAlbums.size)
      coreSpotifyAlbums.set(row.id, [...own.coreSpotifyAlbums].sort())
    const artists =
      kind === 'artist'
        ? row.name
        : albumDisplayArtists({
            credits: row.credits ?? [],
            sourceArtistCredits:
              kind === 'album'
                ? readCoreSeriesArtistCredits(row.seriesCredits)
                : undefined,
          })
            .map((credit) => credit.name)
            .join(', ') || null
    return MusicBrainzIdPassItemSchema.parse({
      kind,
      id: row.id,
      inLibrary: row.inLibrary,
      title: row.title,
      artist: artists,
      identities: [...own.identities.values()].sort(byIdentity),
      trackCount: row.trackCount ? row.trackCount : null,
      trackIdentities: [...(tracks.get(row.id)?.values() ?? [])].sort(
        byIdentity,
      ),
    })
  })
  return { items, coreSpotifyAlbums }
}

/**
 * One window of library items of one kind, in item ID order, with every
 * identity the library holds in the resolver's vocabulary. Reads only; never
 * reads the pass's own evidence table.
 */
export async function readMusicBrainzIdPassItems(
  database: Reader,
  window: {
    kind: MusicBrainzIdPassItemKind
    after: string | null
    limit: number
  },
): Promise<MusicBrainzIdPassLibraryWindow> {
  const { items, coreSpotifyAlbums } = await readItems(
    database,
    window.kind,
    window,
  )
  const last = items.at(-1)
  return {
    items,
    next: last && items.length === window.limit ? last.id : null,
    coreSpotifyAlbums,
  }
}

/**
 * The items of one kind with the given IDs, read as `readMusicBrainzIdPassItems`
 * reads a window, in item ID order. An item that no longer exists, or that a
 * window would leave out (a hidden legacy album, a merged artist), is absent.
 */
export async function readMusicBrainzIdPassItemsById(
  database: Reader,
  page: { kind: MusicBrainzIdPassItemKind; ids: readonly string[] },
): Promise<MusicBrainzIdPassLibraryWindow> {
  if (page.ids.length > MUSICBRAINZ_ID_PASS_PAGE_LIMIT)
    throw new Error(
      `At most ${MUSICBRAINZ_ID_PASS_PAGE_LIMIT} items are read by ID at once.`,
    )
  if (!page.ids.length)
    return { items: [], next: null, coreSpotifyAlbums: new Map() }
  const { items, coreSpotifyAlbums } = await readItems(database, page.kind, {
    ids: page.ids,
  })
  return { items, next: null, coreSpotifyAlbums }
}
