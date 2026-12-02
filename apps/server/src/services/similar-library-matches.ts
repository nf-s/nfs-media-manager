import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { normalizedTagSql } from '@/lib/tag-sql'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  SpotifyCodeMatchSchema,
  TidalSimilarItemSchema,
  TidalSimilarTrackSchema,
  normalizeSimilarGenres,
  type SpotifyCodeLookupSource,
  type TidalSimilarItem,
  type TidalSimilarKind,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { spotifyAlbumId } from '@/lib/spotify-api'
import { spotifyCodeLookup } from '@/schemas/db'
import { spotifyAlbumReleaseIds } from './album-library-tracks'
import { codeKey, upcVariants } from './spotify-code-search'
import {
  albumTrackDurationExpression,
  isoTimestamp,
  trackPlaylistsExpression,
  trackProvidersExpression,
  trackSourcesExpression,
  trackSpotifyMatchExpression,
} from './track-values'
import { artistTagsForItems } from './music-tags'
import { linkedTrackScrobbles } from './browse-listening'
import { listedEntry } from './library-playlist-entries'
import { effectiveRecordingMbid } from './effective-recording-mbid'
import { tagAncestorKeys } from './tag-hierarchy'
import { trackTagsForItems } from './tracks'
import { verifiedTrackKey, verifiedTrackNumber } from './track-facts'
import {
  TrackBrowseLinkTargetsSchema,
  trackBrowseLinks,
  trackBrowseLinkTargets,
} from './track-browse-links'

type Reader = Pick<typeof db, 'execute'>

const LibraryRowSchema = z.object({
  code: z.string(),
  id: z.string(),
  title: z.string(),
  artwork_url: z.string().nullable(),
  spotify_id: z.string().nullable(),
  album_id: z.string().nullable(),
  album_title: z.string().nullable(),
  album_name: z.string().nullable(),
  track_count: z.number().int().nullable(),
})
export type SimilarLibraryItem = {
  id: string
  title: string
  artworkUrl: string | null
  spotifyId: string | null
  album: { id: string; title: string } | null
  albumName: string | null
  trackCount: number | null
}

const legacyHidden = (alias: string) =>
  sql.raw(`${alias}.metadata->>'legacyHidden' is not distinct from 'true'`)
const visible = (alias: string) =>
  sql`${sql.raw(`${alias}.in_library`)} and not (${legacyHidden(alias)})`

const spotifyAlbumIdFromUrl = spotifyAlbumIdSql(sql`a.spotify_url`)

function toItem(row: z.infer<typeof LibraryRowSchema>): SimilarLibraryItem {
  return {
    id: row.id,
    title: row.title,
    artworkUrl: row.artwork_url,
    spotifyId: row.spotify_id,
    album:
      row.album_id && row.album_title
        ? { id: row.album_id, title: row.album_title }
        : null,
    albumName: row.album_name,
    trackCount: row.track_count,
  }
}

function collect(rows: unknown[]) {
  const items = new Map<string, SimilarLibraryItem>()
  const ambiguous = new Set<string>()
  for (const row of z
    .array(LibraryRowSchema.extend({ conflicting: z.boolean().optional() }))
    .parse(rows)) {
    if (ambiguous.has(row.code)) continue
    const existing = items.get(row.code)
    if (row.conflicting || (existing && existing.id !== row.id)) {
      items.delete(row.code)
      ambiguous.add(row.code)
    } else if (!existing) items.set(row.code, toItem(row))
  }
  return { items, ambiguous }
}

const LibraryMembershipRowSchema = LibraryRowSchema.extend({
  hidden: z.boolean(),
  in_library: z.boolean(),
  matched_by: z.unknown().optional(),
  inferred: z.boolean().optional(),
  core_conflict: z.boolean().optional(),
  core_spotify: z.boolean().optional(),
})

function collectMembership(rows: unknown[]) {
  const visible = new Map<string, SimilarLibraryItem>()
  const hidden = new Set<string>()
  const ambiguous = new Set<string>()
  const evidence = new Map<string, TidalSimilarItem['libraryMatch']>()
  type OwnerEvidence = {
    inferred: boolean
    conflict: boolean
    coreSpotify: boolean
  }
  const ownersByCode = new Map<string, Map<string, OwnerEvidence>>()
  for (const row of z.array(LibraryMembershipRowSchema).parse(rows)) {
    if (!row.hidden) {
      const owners =
        ownersByCode.get(row.code) ?? new Map<string, OwnerEvidence>()
      owners.set(row.id, {
        inferred: row.inferred ?? false,
        conflict: row.core_conflict ?? false,
        coreSpotify: row.core_spotify ?? false,
      })
      ownersByCode.set(row.code, owners)
    }
    if (row.hidden) hidden.add(row.code)
    else if (row.in_library && !ambiguous.has(row.code)) {
      const prior = visible.get(row.code)
      if (prior && prior.id !== row.id) {
        ambiguous.add(row.code)
        visible.delete(row.code)
        evidence.delete(row.code)
        continue
      }
      visible.set(row.code, toItem(row))
      const match = TidalSimilarItemSchema.shape.libraryMatch.safeParse(
        row.matched_by,
      ).data
      if (match) evidence.set(row.code, match)
    }
  }
  return { visible, hidden, evidence, ownersByCode, ambiguous }
}

/**
 * Library tracks by ISRC reference, or library albums by UPC reference with
 * leading zeros ignored, keyed by the code as given (an ISRC, or a UPC key
 * without leading zeros). Multiple visible owners leave the code unresolved.
 */
export async function libraryItemsByCode(
  database: Reader,
  kind: TidalSimilarKind,
  codes: readonly string[],
) {
  if (!codes.length) return collect([])
  if (kind === 'track') {
    const result = await database.execute(sql`
      select r.external_id as code, m.id, m.title,
        coalesce(m.artwork_url, am.artwork_url) as artwork_url,
        lt.spotify_track_id as spotify_id, am.id as album_id,
        am.title as album_title, lt.album_name, null::integer as track_count
      from provider_reference r
      join media_item m on m.id = r.media_item_id and m.media_type = 'track'
      join library_track lt on lt.media_item_id = m.id
      left join media_item am on am.id = lt.album_media_item_id
      where r.reference_type = 'isrc'
        and r.metadata->>'verified' is distinct from 'false'
        and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'superseded' is distinct from 'true'
        and r.external_id = any(${sql.param([...codes])}::text[])
        and ${visible('m')}
      order by m.created_at, m.id`)
    return collect(result.rows)
  }
  const variants = codes.flatMap((code) =>
    upcVariants(code).map((variant) => ({ variant, code })),
  )
  const keyOf = new Map(variants.map(({ variant, code }) => [variant, code]))
  const result = await database.execute(sql`
    select r.external_id as code, m.id, m.title, m.artwork_url,
      ${spotifyAlbumIdFromUrl} as spotify_id, null as album_id,
      null as album_title, null as album_name, a.track_count,
      exists (
        select from provider_reference other where other.media_item_id=r.media_item_id
          and other.provider=r.provider and other.reference_type in ('upc','ean')
          and other.external_id ~ '^[0-9]{8,14}$' and other.external_id ~ '[1-9]'
          and lpad(other.external_id,14,'0') <> lpad(r.external_id,14,'0')
          and other.metadata->>'verified' is distinct from 'false'
          and other.metadata->>'rejected' is distinct from 'true'
          and other.metadata->>'superseded' is distinct from 'true') as conflicting
    from provider_reference r
    join media_item m on m.id = r.media_item_id and m.media_type = 'album'
    join album a on a.media_item_id = m.id
    where r.reference_type in ('upc', 'ean')
      and r.metadata->>'verified' is distinct from 'false'
      and r.metadata->>'rejected' is distinct from 'true'
      and r.metadata->>'superseded' is distinct from 'true'
      and r.external_id = any(${sql.param(variants.map(({ variant }) => variant))}::text[])
      and ${visible('m')}
    order by m.created_at, m.id`)
  return collect(
    result.rows.map((row) => {
      const parsed = z.object({ code: z.string() }).passthrough().parse(row)
      return { ...parsed, code: keyOf.get(parsed.code) ?? parsed.code }
    }),
  )
}

/** Library tracks or albums by their Spotify ID. */
export async function libraryMembershipBySpotifyId(
  database: Reader,
  kind: TidalSimilarKind,
  spotifyIds: readonly string[],
) {
  if (!spotifyIds.length) return collectMembership([])
  const ids = sql.param([...spotifyIds])
  const result =
    kind === 'track'
      ? await database.execute(sql`
          select lt.spotify_track_id as code, m.id, m.title,
            coalesce(m.artwork_url, am.artwork_url) as artwork_url,
            lt.spotify_track_id as spotify_id, am.id as album_id,
            am.title as album_title, lt.album_name,
            null::integer as track_count, ${legacyHidden('m')} as hidden, m.in_library
          from library_track lt
          join media_item m on m.id = lt.media_item_id
          left join media_item am on am.id = lt.album_media_item_id
          where lt.spotify_track_id = any(${ids}::text[])
          order by m.created_at, m.id`)
      : await database.execute(sql`
          select r.spotify_id as code, m.id, m.title, m.artwork_url,
            r.spotify_id, null as album_id,
            null as album_title, null as album_name, a.track_count,
            ${legacyHidden('m')} as hidden, m.in_library
          from (${spotifyAlbumReleaseIds()}) r
          join media_item m on m.id = r.album_id and m.media_type = 'album'
          join album a on a.media_item_id = r.album_id
          where r.spotify_id = any(${ids}::text[])
          order by m.created_at, m.id`)
  return collectMembership(result.rows)
}

/** Library items with a TIDAL reference to this exact suggestion. */
export async function libraryMembershipByTidalId(
  database: Reader,
  kind: TidalSimilarKind,
  tidalIds: readonly string[],
) {
  if (!tidalIds.length) return collectMembership([])
  const ids = sql.param([...tidalIds])
  const coreSpotify = sql`exists (select 1 from musicbrainz_core_match c
    where c.media_item_id=m.id and c.status <> 'dismissed'
      and c.evidence @> jsonb_build_object('identities', jsonb_build_array(
        jsonb_build_object('provider', 'spotify', 'referenceType', ${kind}::text),
        jsonb_build_object('provider', 'tidal', 'referenceType', ${kind}::text, 'externalId', r.external_id)
      )))`
  const result =
    kind === 'track'
      ? await database.execute(sql`
          select r.external_id as code, r.metadata->'libraryMatch' as matched_by, m.id, m.title,
            r.metadata->>'inferredByCore' is not distinct from 'true' as inferred,
            r.metadata->>'coreIdentityConflict' is not distinct from 'true' as core_conflict,
            ${coreSpotify} as core_spotify,
            coalesce(m.artwork_url, am.artwork_url) as artwork_url,
            lt.spotify_track_id as spotify_id, am.id as album_id,
            am.title as album_title, lt.album_name,
            null::integer as track_count, ${legacyHidden('m')} as hidden, m.in_library
          from provider_reference r
          join media_item m on m.id = r.media_item_id and m.media_type = 'track'
          join library_track lt on lt.media_item_id = m.id
          left join media_item am on am.id = lt.album_media_item_id
          where r.provider = 'tidal' and r.reference_type = 'track'
            and r.external_id = any(${ids}::text[])
            and r.metadata->>'verified' is distinct from 'false'
            and r.metadata->>'rejected' is distinct from 'true'
          order by m.created_at, m.id`)
      : await database.execute(sql`
          select r.external_id as code, r.metadata->'libraryMatch' as matched_by, m.id, m.title, m.artwork_url,
            r.metadata->>'inferredByCore' is not distinct from 'true' as inferred,
            r.metadata->>'coreIdentityConflict' is not distinct from 'true' as core_conflict,
            ${coreSpotify} as core_spotify,
            ${spotifyAlbumIdFromUrl} as spotify_id, null as album_id,
            null as album_title, null as album_name, a.track_count,
            ${legacyHidden('m')} as hidden, m.in_library
          from provider_reference r
          join media_item m on m.id = r.media_item_id and m.media_type = 'album'
          join album a on a.media_item_id = m.id
          where r.provider = 'tidal' and r.reference_type = 'album'
            and r.external_id = any(${ids}::text[])
            and r.metadata->>'verified' is distinct from 'false'
            and r.metadata->>'rejected' is distinct from 'true'
          order by m.created_at, m.id`)
  return collectMembership(result.rows)
}

/** Each code's stored Spotify search, by code key. */
export async function spotifyLookups(
  database: Pick<typeof db, 'select'>,
  kind: TidalSimilarKind,
  keys: readonly string[],
) {
  if (!keys.length)
    return new Map<string, typeof spotifyCodeLookup.$inferSelect>()
  const rows = await database
    .select()
    .from(spotifyCodeLookup)
    .where(
      and(
        eq(spotifyCodeLookup.codeType, kind === 'album' ? 'upc' : 'isrc'),
        sql`${spotifyCodeLookup.code} = any(${sql.param([...keys])}::text[])`,
      ),
    )
  return new Map(rows.map((row) => [row.code, row]))
}

function stateOf(
  library: SimilarLibraryItem | undefined,
  lookup: typeof spotifyCodeLookup.$inferSelect | undefined,
): TidalSimilarItem['state'] {
  if (library) return 'library'
  if (!lookup) return 'unsearched'
  return lookup.spotifyId ? 'spotify' : 'none'
}

export type MappedSimilarItem = TidalSimilarItem & {
  missingLibraryTidalId: boolean
  coreSpotifyCorroborated: boolean
  spotifySource: SpotifyCodeLookupSource | null
  sonovaultResponseId: string | null
}

/** The stored suggestions with what each maps to now. */
export async function mapSuggestions(
  database: Pick<typeof db, 'select' | 'execute'>,
  kind: TidalSimilarKind,
  suggestions: readonly TidalSuggestion[],
): Promise<MappedSimilarItem[]> {
  const keyOf = (suggestion: TidalSuggestion) =>
    suggestion.code ? codeKey(kind, suggestion.code) : null
  const keys = [...new Set(suggestions.flatMap((item) => keyOf(item) ?? []))]
  const [byTidalId, byCode, lookups] = await Promise.all([
    libraryMembershipByTidalId(
      database,
      kind,
      suggestions.map(({ tidalId }) => tidalId),
    ),
    libraryItemsByCode(database, kind, keys),
    spotifyLookups(database, kind, keys),
  ])
  const spotifyIds = [
    ...new Set(
      [...lookups.values()].flatMap(({ spotifyId }) => spotifyId ?? []),
    ),
  ]
  const bySpotifyId = await libraryMembershipBySpotifyId(
    database,
    kind,
    spotifyIds,
  )
  return suggestions.map((suggestion) => {
    const key = keyOf(suggestion)
    const owners = byTidalId.ownersByCode.get(suggestion.tidalId)
    const exact =
      suggestion.catalogMediaItemId &&
      (!suggestion.catalogCoreMatched ||
        owners?.has(suggestion.catalogMediaItemId))
        ? suggestion.catalogMediaItemId
        : undefined
    const soleOwner =
      owners?.size === 1 ? owners.entries().next().value : undefined
    const catalogMediaItemId =
      exact ?? (soleOwner?.[1].inferred ? soleOwner[0] : undefined)
    const activeOwner =
      (catalogMediaItemId ? owners?.get(catalogMediaItemId) : undefined) ??
      soleOwner?.[1]
    const catalogCoreMatched = Boolean(activeOwner?.inferred)
    const coreSpotifyCorroborated = Boolean(activeOwner?.coreSpotify)
    const preventFallbackMatch =
      byTidalId.ambiguous.has(suggestion.tidalId) ||
      Boolean(key && byCode.ambiguous.has(key)) ||
      catalogCoreMatched ||
      coreSpotifyCorroborated ||
      activeOwner?.conflict ||
      (suggestion.catalogCoreMatched && !exact)
    const lookup = key && !preventFallbackMatch ? lookups.get(key) : undefined
    const spotify = SpotifyCodeMatchSchema.safeParse(lookup?.result)
    const tidal = byTidalId.visible.get(suggestion.tidalId)
    const code =
      key && !preventFallbackMatch ? byCode.items.get(key) : undefined
    const spotifyId = lookup?.spotifyId
    const spotifyLibrary = spotifyId
      ? bySpotifyId.visible.get(spotifyId)
      : undefined
    const library = tidal ?? code ?? spotifyLibrary
    const hiddenLibraryMatch =
      !library &&
      (byTidalId.hidden.has(suggestion.tidalId) ||
        Boolean(
          spotifyId &&
          lookup?.source === 'spotify' &&
          bySpotifyId.hidden.has(spotifyId),
        ))
    const libraryMatch: TidalSimilarItem['libraryMatch'] = tidal
      ? (byTidalId.evidence.get(suggestion.tidalId) ?? {
          basis: 'tidal-id',
          value: suggestion.tidalId,
        })
      : code && suggestion.code
        ? { basis: kind === 'track' ? 'isrc' : 'upc', value: suggestion.code }
        : spotifyLibrary && spotifyId
          ? { basis: 'spotify-id', value: spotifyId }
          : null
    return {
      ...suggestion,
      catalogMediaItemId,
      catalogCoreMatched: catalogCoreMatched ? true : undefined,
      coreSpotifyCorroborated,
      genres: suggestion.genres ?? [],
      genreSource: suggestion.genres?.length ? 'tidal' : null,
      genreArtist: null,
      genreEvidence: null,
      state: stateOf(library, lookup),
      library: library ?? null,
      missingLibraryTidalId: Boolean(library && !tidal),
      libraryMatch,
      ...(hiddenLibraryMatch ? { hiddenLibraryMatch: true } : {}),
      spotify:
        spotify.success && spotify.data.spotifyId === lookup?.spotifyId
          ? spotify.data
          : null,
      spotifySource: lookup?.source ?? null,
      sonovaultResponseId:
        lookup?.source === 'sonovault' ? lookup.responseId : null,
    }
  })
}

const SimilarTrackRowsSchema = z.array(
  z.object({
    requestedId: z.string(),
    track: TidalSimilarTrackSchema,
    linkTargets: TrackBrowseLinkTargetsSchema,
  }),
)
const similarBrowseLinkProviders = ['spotify', 'tidal', 'musicbrainz', 'lastfm']

/** Resolve only the names already carried by the returned tracks. */
function similarTagFilterNames() {
  return sql`tag_keys as materialized (
    select distinct metadata."requestedId", ${normalizedTagSql(sql`labels.name`)} as name
    from metadata cross join lateral jsonb_array_elements_text(
      (metadata.track->'trackTags') || (metadata.track->'albumTags') || (metadata.track->'artistTags')
    ) labels(name)
  ), distinct_tags as materialized (select distinct name from tag_keys),
  ancestors as materialized (
    select distinct_tags.name, a.ancestor_key as parent
    from distinct_tags join tag_ancestor a on a.media_type = 'album' and a.descendant_key = distinct_tags.name
  ), names as materialized (
    select name, name as target from distinct_tags
    union select name, parent from ancestors
  ), filter_names as (
    select name, target as value from names
    union
    select names.name, i.normalized_name from names
    join tag t on t.media_type = 'album' and ${normalizedTagSql(sql`t.name`)} = names.target
    join tag_identity i on i.tag_id = t.id and i.media_type = 'album'
    union
    select names.name, ${normalizedTagSql(sql`original.name`)} from names
    join tag t on t.media_type = 'album' and ${normalizedTagSql(sql`t.name`)} = names.target
    join tag_alias alias on alias.target_tag_id = t.id
    join tag original on original.id = alias.source_tag_id and original.media_type = 'album'
  ), tag_choices as (
    select name, jsonb_build_object(
      'matches', array_agg(value order by value),
      'suggestedParents', coalesce((
        select array_agg(a.parent order by a.parent) from ancestors a
        join (${tagAncestorKeys('album')}) visible on visible.descendant_key = a.name and visible.ancestor_key = a.parent
        where a.name = filter_names.name), '{}')
    ) as choices
    from filter_names group by name
  )`
}

/** The additional Browse values, read only after the first recommendation rows. */
function similarBrowseTrackValues() {
  return sql`jsonb_build_object(
    'browseMetadata', true,
    'albumTags', coalesce((
      select array_agg(distinct t.name order by t.name)
      from media_item_tag mt join tag t on t.id = mt.tag_id
      where mt.media_item_id = lt.album_media_item_id
        and t.media_type = 'album' and not t.hidden), '{}'),
    'artistTags', coalesce(page_artist_tags.tags, '[]'::jsonb),
    'trackTags', coalesce(page_track_tags.tags, '{}'),
    'bpm', ${verifiedTrackNumber('bpm', sql`m.id`)},
    'musicalKey', ${verifiedTrackKey(sql`m.id`)},
    'lastfmListeners', ${verifiedTrackNumber('lastfmListeners', sql`m.id`)},
    'lastfmScrobbles', ${verifiedTrackNumber('lastfmScrobbles', sql`m.id`)},
    'lastListenedAt', ${isoTimestamp(sql`lt.last_listened_at`)},
    'listeningTimes', coalesce((
      select jsonb_agg(floor(extract(epoch from listened_at) * 1000)::bigint)
      from ${linkedTrackScrobbles} where listening_link.track_media_item_id = m.id), '[]'::jsonb),
    'libraryPlaylistIds', coalesce((
      select array_agg(distinct e.playlist_id)
      from library_playlist_entry e join library_playlist lp on lp.id = e.playlist_id
      where e.media_item_id = m.id and ${listedEntry(sql`lp.id`)}
        and lp.library = 'tracks' and lp.deleted_at is null), '{}'),
    'sources', ${trackSourcesExpression(sql`m.id`, sql`m.metadata`)},
    'providers', ${trackProvidersExpression(sql`m.id`, sql`lt.spotify_track_id`, sql`m.recording_mbid`)},
    'discoverySources', coalesce((
      select array_agg(distinct o.operation order by o.operation)
      from catalog_observation o where o.media_item_id = m.id), '{}'),
    'isrc', lt.isrc
  )`
}

/** Reads track metadata in one statement for library tracks and discoveries. */
export async function similarTrackDetails(
  database: Reader,
  trackIds: readonly string[],
  browse = false,
): Promise<Map<string, z.infer<typeof TidalSimilarTrackSchema>>> {
  if (!trackIds.length) return new Map()
  const ids = sql`any(array(select id from resolved))`
  const mbid = browse
    ? sql`, ${effectiveRecordingMbid(sql`m.id`)} as recording_mbid`
    : sql``
  const linkTargets = browse
    ? trackBrowseLinkTargets(
        sql`m.id`,
        similarBrowseLinkProviders,
        sql`m.recording_mbid`,
      )
    : sql`null::jsonb`
  const tagJoins = browse
    ? sql`
    left join (${artistTagsForItems(ids)}) page_artist_tags on page_artist_tags.media_item_id = m.id
    left join (${trackTagsForItems(ids)}) page_track_tags on page_track_tags.media_item_id = m.id`
    : sql``
  const tagFilterColumns = browse
    ? sql` || jsonb_build_object('tagFilterNames', coalesce((
    select jsonb_object_agg(tag_keys.name, tag_choices.choices)
    from tag_keys join tag_choices using (name)
    where tag_keys."requestedId" = metadata."requestedId"), '{}'::jsonb))`
    : sql``
  const result = await database.execute(sql`
    with resolved as materialized (
      select requested.id as requested_id, m.id, m.title, m.in_library,
        m.artwork_url, m.release_date, m.source_label, m.metadata ${mbid}
      from unnest(${sql.param([...trackIds])}::text[]) requested(id)
      left join catalog_media_alias alias on alias.alias_id = requested.id
      join media_item m on m.id = coalesce(alias.media_item_id, requested.id)
      where m.media_type = 'track' and not (${legacyHidden('m')})
    ), metadata as materialized (
    select m.requested_id as "requestedId", jsonb_build_object(
      'id', m.id,
      'title', m.title,
      'inLibrary', m.in_library,
      'artistCredits', coalesce((
        select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name)
          order by c.billing_order, a.name, a.id)
        from media_credit c
        join artist a on a.id = c.artist_id
        where c.media_item_id = m.id and c.role = 'artist'
      ), '[]'::jsonb),
      'album', case when am.id is not null
        then jsonb_build_object('id', am.id, 'title', am.title) ||
          case when not am.in_library then '{"inLibrary":false}'::jsonb else '{}'::jsonb end end,
      'albumName', coalesce(lt.album_name, am.title),
      'albumLinkStrategy', lt.album_link_strategy,
      'artworkUrl', coalesce(m.artwork_url, am.artwork_url),
      'durationSec', coalesce(lt.duration_sec,
        ${albumTrackDurationExpression(sql`m.id`, sql`lt.album_media_item_id`)}),
      'releaseDate', ${isoTimestamp(sql`coalesce(m.release_date, am.release_date)`)},
      'dateAdded', case when m.in_library then ${isoTimestamp(sql`lt.date_added`)} end,
      'scrobbles', lt.scrobble_count,
      'playlists', ${trackPlaylistsExpression(sql`m.id`)},
      'spotifyTrackId', lt.spotify_track_id,
      'spotifyAlbumId', lt.spotify_album_id,
      'spotifyMatch', ${trackSpotifyMatchExpression(sql`lt.spotify_track_id`, sql`m.source_label`)},
      'spotifyUrl', coalesce(lt.spotify_url, 'https://open.spotify.com/track/' || lt.spotify_track_id),
      'lastfmSource', (
        select jsonb_build_object('artistName', s.artist_name, 'trackName', s.track_name)
        from lastfm_track_source l
        join lastfm_scrobble s on s.username = l.username
          and s.artist_key = l.artist_key and s.track_key = l.track_key
        where l.track_media_item_id = m.id
        group by l.username, l.artist_key, l.track_key, s.artist_name, s.track_name
        order by count(*) desc, s.artist_name, s.track_name, l.username
        limit 1
      )
    ) ${browse ? sql`|| ${similarBrowseTrackValues()}` : sql``} as track,
      ${linkTargets} as "linkTargets"
    from resolved m
    join library_track lt on lt.media_item_id = m.id
    ${tagJoins}
    left join lateral (
      select o.media_item_id
      from catalog_observation o
      where lt.album_media_item_id is null
        and o.subject_kind = 'track' and o.subject_id in (m.id, m.requested_id)
        and o.provider = 'tidal' and o.operation = 'similar'
        and o.target_kind = 'album' and o.relationship_role = 'release'
        and o.media_item_id is not null
      order by o.observed_at desc, o.position, o.id
      limit 1
    ) observed_album on true
    left join media_item am on am.id = coalesce(lt.album_media_item_id, observed_album.media_item_id)
    ) ${browse ? sql`, ${similarTagFilterNames()}` : sql``}
    select metadata."requestedId", metadata."linkTargets",
      metadata.track ${tagFilterColumns} as track
    from metadata`)
  return new Map(
    SimilarTrackRowsSchema.parse(result.rows).map(
      ({ requestedId, track, linkTargets }) => [
        requestedId,
        {
          ...track,
          links: trackBrowseLinks(
            similarBrowseLinkProviders,
            linkTargets,
            track.spotifyTrackId,
          ),
          spotifyAlbumId: track.spotifyAlbumId
            ? spotifyAlbumId(track.spotifyAlbumId)
            : null,
        },
      ],
    ),
  )
}

const GenreRowsSchema = z.array(
  z.object({
    id: z.string(),
    source: z.enum(['track', 'album', 'member-tracks']),
    names: z.array(z.string()),
  }),
)

/** Read genre tags for the matched library items and exact Spotify album members. */
export async function librarySimilarGenres(
  database: Reader,
  input: {
    trackIds: readonly string[]
    albumIds: readonly string[]
    spotifyAlbumIds: readonly string[]
  },
) {
  const genres = {
    track: new Map<string, string[]>(),
    album: new Map<string, string[]>(),
    'member-tracks': new Map<string, string[]>(),
  }
  const { trackIds, albumIds, spotifyAlbumIds } = input
  if (!trackIds.length && !albumIds.length && !spotifyAlbumIds.length)
    return genres
  const exactKinds = sql`('genre', 'subgenre', 'style')`
  const result = await database.execute(sql`
    select tt.media_item_id as id, 'track' as source,
      coalesce(array_agg(distinct t.name order by t.name)
        filter (where tt.in_browse and not t.hidden), '{}') as names
    from track_tag tt
    join tag t on t.id = tt.tag_id
    where tt.media_item_id = any(${sql.param([...trackIds])}::text[])
      and (tt.owner = 'removed' or (
        tt.in_browse and (t.kind in ${exactKinds} or (tt.sonovault and tt.verified))
      ))
    group by tt.media_item_id
    union all
    select mt.media_item_id, 'album',
      array_agg(distinct t.name order by t.name)
    from media_item_tag mt
    join tag t on t.id = mt.tag_id
    join media_item m on m.id = mt.media_item_id
    where mt.media_item_id = any(${sql.param([...albumIds])}::text[])
      and not t.hidden and ${visible('m')}
      and (t.kind in ${exactKinds} or exists (
        select 1 from tag_occurrence o
        where o.tag_id = t.id and o.media_item_id = mt.media_item_id
          and o.kind in ${exactKinds}
      ))
    group by mt.media_item_id
    union all
    select lt.spotify_album_id, 'member-tracks',
      array_agg(distinct t.name order by t.name)
    from library_track lt
    join media_item m on m.id = lt.media_item_id
    join track_tag tt on tt.media_item_id = lt.media_item_id
    join tag t on t.id = tt.tag_id
    where lt.spotify_album_id = any(${sql.param([...spotifyAlbumIds])}::text[])
      and ${visible('m')} and not t.hidden and tt.in_browse
      and tt.sonovault and tt.verified
    group by lt.spotify_album_id`)
  for (const row of GenreRowsSchema.parse(result.rows))
    genres[row.source].set(row.id, normalizeSimilarGenres(row.names))
  return genres
}
