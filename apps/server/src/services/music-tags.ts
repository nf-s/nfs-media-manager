import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { TagLevel, TagLevels } from '@repo/schemas/browse'
import { artistTagFallbackThreshold } from '@repo/schemas/music-tags'
import { normalizeSimilarGenres } from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { normalizedTagSql } from '@/lib/tag-sql'
import {
  descendantTagNames,
  hiddenTagKey,
  tagAncestorKeys,
  unplacedTagKey,
} from './tag-hierarchy'

function canonicalTagRows(
  mediaType: 'album' | 'film',
  normalizedName?: SQL,
): SQL {
  const originalName = normalizedTagSql(sql`original.name`)
  return sql`select i.normalized_name, target.name, target.hidden, target.kind
    from tag_identity i join tag target on target.id = i.tag_id
    where i.media_type = ${mediaType} and target.media_type = ${mediaType}
    ${normalizedName ? sql`and i.normalized_name = ${normalizedName}` : sql``}
    union all
    select ${originalName} as normalized_name, target.name, target.hidden, target.kind from tag original
    left join tag_alias a on a.source_tag_id = original.id
    join tag target on target.id = coalesce(a.target_tag_id, original.id)
    where original.media_type = ${mediaType} and target.media_type = ${mediaType}
    ${normalizedName ? sql`and ${originalName} = ${normalizedName}` : sql``}`
}

/**
 * Explicit filters still resolve stored aliases, including hidden groups, and
 * a tag also matches the visible tags beneath it in the hierarchy.
 */
export function matchingTagNames(
  name: string,
  mediaType: 'album' | 'film',
): SQL {
  return sql`with named(name) as (
      select ${name}::text union
      select ${normalizedTagSql(sql`canonical.name`)} from (${canonicalTagRows(mediaType, sql`${name}`)}) canonical
    )
    select name from named
    union ${descendantTagNames(mediaType, sql`select name from named`)}`
}

/** Album-library tag IDs a filter on `name` matches: the tag, its aliases and its visible subtags. */
export function matchingTagIds(name: string): SQL {
  return sql`select t.id from tag t where t.media_type = 'album'
    and ${normalizedTagSql(sql`t.name`)} in (${matchingTagNames(name, 'album')})`
}

/**
 * TTAG-20 to TTAG-22: library tracks whose tags at `levels` include the tag
 * or a visible subtag, as one set of track IDs with the tag set resolved once.
 * Without levels (Auto, TTAG-21) a track is judged by its own tags, and by
 * its album's and artists' tags (the artists' when the album has fewer than
 * two) when it has none of its own or no verified Sonovault tag in Browse is
 * in the tag set. `has_own_tags` is stored, so that is never worked out here.
 */
export function trackIdsWithTag(
  name: string,
  levels: readonly TagLevel[] | undefined,
): SQL {
  const own = sql`select tt.media_item_id from track_tag tt
    where tt.in_browse and tt.tag_id = any(array(select id from location_tags))`
  const albums = sql`select mt.media_item_id from media_item_tag mt
    where mt.tag_id = any(array(select id from location_tags))`
  const artists = sql`select media_item_id from (${mediaIdsWithArtistTag(name)}) artist_items`
  const sets: SQL[] = []
  if (!levels) {
    // A track with tags of its own inherits only tags Sonovault does not use.
    const inherits = sql`(not lt.has_own_tags or not exists (
      select 1 from track_tag sonovault_tag where sonovault_tag.in_browse
        and sonovault_tag.sonovault and sonovault_tag.tag_id = any(array(select id from location_tags))))`
    sets.push(
      own,
      sql`select lt.media_item_id from library_track lt
        where lt.album_media_item_id in (${albums}) and ${inherits}`,
      sql`select lt.media_item_id from library_track lt
        where lt.media_item_id in (${artists}) and ${inherits}
          and (lt.album_media_item_id is null
            or lt.album_media_item_id not in (${albumsWithEnoughTags()}))`,
    )
  } else {
    if (levels.includes('track')) sets.push(own)
    if (levels.includes('album'))
      sets.push(sql`select lt.media_item_id from library_track lt
        where lt.album_media_item_id in (${albums})`)
    if (levels.includes('artist')) sets.push(artists)
  }
  // An array of the IDs lets each membership read the tag's index entries.
  return sql`with location_tags as materialized (${matchingTagIds(name)})
    ${sql.join(sets, sql` union all `)}`
}

/**
 * TTAG-23: albums whose tags include the tag or a visible subtag. Auto uses
 * release tags plus artist tags for albums with too few visible release tags.
 */
export function albumIdsWithTag(
  name: string,
  levels: readonly TagLevel[] | undefined,
  candidateAlbums?: SQL,
) {
  const release = sql`select mt.media_item_id from media_item_tag mt
    where mt.tag_id = any(array(select id from location_tags))`
  if (!levels) {
    const candidates = candidateAlbums
      ? sql`select id from location_albums`
      : undefined
    const albums = candidateAlbums
      ? sql`, location_albums as materialized (${candidateAlbums})`
      : sql``
    return sql`with location_tags as materialized (${matchingTagIds(name)})${albums}
      ${release}${candidates ? sql` and mt.media_item_id in (${candidates})` : sql``}
      union all
      select artist_items.media_item_id
      from (${mediaIdsWithArtistTag(name, 'album', candidates)}) artist_items
      where not exists (
        select 1 from (${albumsWithEnoughTags(candidates)}) dense
        where dense.media_item_id = artist_items.media_item_id
      )`
  }

  const sets: SQL[] = []
  if (levels.includes('track'))
    sets.push(sql`select lt.album_media_item_id from library_track lt
      where lt.album_media_item_id is not null and lt.media_item_id in (
        select tt.media_item_id from track_tag tt
        where tt.in_browse and tt.tag_id = any(array(select id from location_tags)))`)
  if (levels.includes('album')) sets.push(release)
  if (levels.includes('artist'))
    sets.push(
      sql`select media_item_id from (${mediaIdsWithArtistTag(name)}) artist_items`,
    )
  return sql`with location_tags as materialized (${matchingTagIds(name)})
    ${sql.join(sets, sql` union all `)}`
}

/** Resolve the requested canonical labels back to raw profile keys before reading snapshots. */
export function mediaIdsWithArtistTag(
  name: string,
  mediaType?: 'album',
  candidateAlbums?: SQL,
): SQL {
  const names = matchingTagNames(name, 'album')
  return sql`with wanted(key) as (${names}), targets as (
      select id from tag where media_type = 'album' and ${normalizedTagSql(sql`name`)} in (select key from wanted)
    ), candidates(key) as (
      select key from wanted union
      select normalized_name from tag_identity where media_type = 'album' and tag_id in (select id from targets) union
      select ${normalizedTagSql(sql`original.name`)} from tag_alias a join tag original on original.id = a.source_tag_id
      where original.media_type = 'album' and a.target_tag_id in (select id from targets)
    ), raw_keys(key) as (
      select c.key from candidates c where c.key <> '' and coalesce((
        select ${normalizedTagSql(sql`min(name)`)} from (${canonicalTagRows('album', sql`c.key`)}) labels
      ), c.key) in (select key from wanted)
    )
    select c.media_item_id from media_credit c
    ${mediaType && !candidateAlbums ? sql`join media_item m on m.id = c.media_item_id and m.media_type = ${mediaType}` : sql``}
    where c.role = 'artist'
      ${candidateAlbums ? sql`and c.media_item_id in (${candidateAlbums})` : sql``}
      and c.artist_id in (
        select state.artist_id from artist_provider_current_state state
        join artist_provider_snapshot s on s.id = state.latest_snapshot_id
        where artist_profile_tag_keys(s.normalized_data->'tags')
          && array(select key from raw_keys)
      )`
}

const currentArtistProfiles = sql`select state.artist_id, state.latest_snapshot_id
  from artist_provider_current_state state`

function profileTagRows(profiles: SQL, includeEvidence = false): SQL {
  return sql`select p.artist_id, provider_tag.name
    ${
      includeEvidence
        ? sql`, provider_tag.position, s.id as snapshot_id, s.provider,
            s.scrape_job_id, s.normalized_data->>'url' as url,
            s.normalized_data->'tagReleaseSupport' as tag_release_support`
        : sql``
    }
    from (${profiles}) p
    join artist_provider_snapshot s on s.id = p.latest_snapshot_id
    cross join lateral jsonb_array_elements_text(s.normalized_data->'tags')
      ${includeEvidence ? sql`with ordinality provider_tag(name, position)` : sql`provider_tag(name)`}`
}

/** Read artist evidence once per provider profile and resolve aliases once per label. */
function projectedArtistTags(
  profiles: SQL,
  scope: 'all' | 'page' | 'genres' = 'all',
): SQL {
  return projectedArtistTagRows(profileTagRows(profiles), scope)
}

function projectedArtistTagRows(
  tags: SQL,
  scope: 'all' | 'page' | 'genres' = 'all',
): SQL {
  const genreKeys =
    scope === 'genres'
      ? sql`any(array(select normalized_name from normalized_labels))`
      : undefined
  const canonical =
    scope === 'page'
      ? sql`left join lateral (${canonicalTagRows('album', sql`l.normalized_name`)}) canonical on true`
      : sql`left join (${canonicalTagRows('album', genreKeys)}) canonical using (normalized_name)`
  return sql`with artist_labels as materialized (
    select distinct artist_id, name from (${tags}) tags
  ), normalized_labels as materialized (
    select name, ${normalizedTagSql(sql`name`)} as normalized_name
    from (select distinct name from artist_labels) names
  ), album_labels as materialized (
    select l.normalized_name, min(canonical.name) as name,
      ${normalizedTagSql(sql`min(canonical.name)`)} as name_key, bool_or(canonical.hidden) as hidden
    from (select distinct normalized_name from normalized_labels where normalized_name <> '') l
    ${canonical}
    group by l.normalized_name
    ${
      scope === 'genres'
        ? sql`having min(canonical.name) = min(canonical.name)
          filter (where canonical.kind in ('genre', 'subgenre', 'style'))`
        : sql``
    }
  )
  select a.artist_id, coalesce(l.name, a.name) as name,
    coalesce(l.name_key, n.normalized_name) as name_key
  from artist_labels a join normalized_labels n using (name)
  join album_labels l on l.normalized_name = n.normalized_name
  where not coalesce(l.hidden, false)`
}

/** Artist evidence remains on its snapshot. Library reads apply album tag management. */
function artistTagRows(mediaId: SQL): SQL {
  const profiles = sql`${currentArtistProfiles}
    join media_credit c on c.artist_id = state.artist_id and c.role = 'artist'
    where c.media_item_id = ${mediaId}`
  const name = sql`coalesce(album_labels.name, artist_labels.name)`
  return sql`with artist_labels as materialized (
    select name, ${normalizedTagSql(sql`name`)} as normalized_name
    from (${profileTagRows(profiles)}) tags
  ), album_labels as (
    select l.normalized_name, min(canonical.name) as name, bool_or(canonical.hidden) as hidden
    from (select distinct normalized_name from artist_labels where normalized_name <> '') l
    left join lateral (${canonicalTagRows('album', sql`l.normalized_name`)}) canonical on true
    group by l.normalized_name
  )
  select min(${name}) as name, ${normalizedTagSql(name)} as name_key
  from artist_labels join album_labels using (normalized_name)
  where not coalesce(album_labels.hidden, false)
  group by name_key`
}

/**
 * Projected labels of distinct provider tag lists (`list_id`, `tags`, a JSON
 * array), as artistTagLabels projects a profile's; `artist_id` is the list.
 * Profiles often share a list, so each is resolved once.
 */
export function tagListLabels(lists: SQL): SQL {
  return projectedArtistTagRows(sql`select list.list_id as artist_id, provider_tag.name
    from (${lists}) list
    cross join lateral jsonb_array_elements_text(list.tags) provider_tag(name)`)
}

/** Current profiles of the artists credited on the items `mediaIds` matches, as `= any(...)`. */
export function creditedArtistProfiles(mediaIds: SQL): SQL {
  return sql`${currentArtistProfiles} where state.artist_id in (
    select c.artist_id from media_credit c
    where c.media_item_id = ${mediaIds} and c.role = 'artist')`
}

/**
 * Projected artist tags of every current profile, or of `profiles`. `page`
 * resolves each label's canonical tag by its own key, for a few profiles,
 * instead of reading every canonical tag once; the labels are the same.
 */
export function artistTagLabels(
  profiles: SQL = currentArtistProfiles,
  lookup: 'all' | 'page' = 'all',
): SQL {
  return projectedArtistTags(profiles, lookup)
}

/**
 * Library-wide reads, or reads limited to some albums (`albums`, compared as
 * `mt.media_item_id = albums`) and to the labels of some artists.
 */
export type MusicTagScope = { albums?: SQL; artistTags?: SQL }

export function artistTagMemberships(
  mediaType: 'album' | 'track',
  labels: SQL = artistTagLabels(),
): SQL {
  return sql`select c.media_item_id, artist_tag.name, artist_tag.name_key
    from (${labels}) artist_tag
    join media_credit c on c.artist_id = artist_tag.artist_id and c.role = 'artist'
    join media_item m on m.id = c.media_item_id and m.media_type = ${mediaType}`
}

/** Resolve displayed tag keys and their ancestors before joining media credits. */
export function artistTagFacetKeys(profiles = currentArtistProfiles): SQL {
  return sql`with projected as materialized (${projectedArtistTags(profiles)})
    select artist_id, name_key as value from projected
    union all
    select p.artist_id, a.ancestor_key from projected p
    join (${tagAncestorKeys('album')}) a on a.descendant_key = p.name_key`
}

export function albumArtistTagFacetKeys(
  matches: SQL | undefined,
  scope: SQL,
  groupProfiles: boolean,
): SQL {
  const eligibleArtists = sql`select distinct c.artist_id
    from media_credit c join media_item m on m.id = c.media_item_id
    where c.role = 'artist' and m.media_type = 'album' and ${scope}`
  // On wide reads, project the profiles directly and filter before the facet
  // keys are materialized.
  if (!matches || !groupProfiles) {
    const profiles = sql`${currentArtistProfiles}
      where state.artist_id in (${eligibleArtists})`
    const condition = matches ? sql`where ${matches}` : sql``
    return sql`select artist_id, value from (${artistTagFacetKeys(profiles)}) keys ${condition}`
  }

  const tags = sql`select list.list_id as artist_id, provider_tag.name from profile_lists list
    cross join lateral jsonb_array_elements_text(case when jsonb_typeof(list.tags) = 'array'
      then list.tags else '[]'::jsonb end) provider_tag(name)`
  // Project each distinct provider tag list before expanding it to artists.
  // A typed miss can stop at the lists without creating artist/label pairs.
  return sql`with eligible_artists as materialized (${eligibleArtists}),
    profiles as materialized (
      select distinct state.artist_id, s.normalized_data->'tags' as tags
      from artist_provider_current_state state
      join eligible_artists a using (artist_id)
      join artist_provider_snapshot s on s.id = state.latest_snapshot_id
      where s.normalized_data ? 'tags'
    ), profile_lists as materialized (
      select tags, row_number() over () as list_id from (select distinct tags from profiles) lists
    ), projected as materialized (${projectedArtistTagRows(tags)}),
    matching_lists as materialized (
      select artist_id as list_id, value from (
        select artist_id, name_key as value from projected
        union
        select p.artist_id, a.ancestor_key from projected p
        join (${tagAncestorKeys('album')}) a on a.descendant_key = p.name_key
      ) labels where ${matches}
    )
    select p.artist_id, m.value from matching_lists m
    join profile_lists list using (list_id) join profiles p using (tags)`
}

/**
 * Where an item's tags are read: `tags` follows the Tags field and its Tag
 * location (Auto when `levels` is undefined); a level reads that location's
 * own tags, as the Track tags, Album tags and Artist tags fields do.
 */
export type TagLocation = 'tags' | TagLevel
/** Any visible tag, or only visible tags outside the hierarchy. */
export type TagSelection = 'visible' | 'unplaced'
type TagLibrary = 'album' | 'film'

/**
 * Sets a statement already holds over the same candidates, read in place of
 * building them again: albums with enough release tags (albumsWithEnoughTags)
 * and the items credited to an artist with a selected tag, without names
 * Sonovault uses when `unspoken`.
 */
export type HeldTagSets = {
  denseAlbums?: SQL
  artistItems: (selection: TagSelection, unspoken: boolean) => SQL
}

/**
 * Whether a projected artist label key gives its artist a selected tag, as
 * the tag sets below decide it.
 */
export function selectedArtistLabel(
  key: SQL,
  selection: TagSelection,
  unspoken: boolean,
): SQL {
  return sql`(${selectedTagKey('album', key, selection)}
    ${unspoken ? sql`and not ${spokenTagKey(key)}` : sql``})`
}

function selectedTagKey(
  library: TagLibrary,
  key: SQL,
  selection: TagSelection,
): SQL {
  const visible = sql`${key} <> '' and not ${hiddenTagKey(sql`${library}`, key)}`
  return selection === 'visible'
    ? visible
    : sql`${visible} and ${unplacedTagKey(library, key)}`
}

function withinCandidates(id: SQL, candidates: SQL | undefined): SQL {
  return candidates ? sql`and ${id} in (${candidates})` : sql``
}

/**
 * Whether `id` is in `ids`, a set of item IDs these helpers return, built
 * once and hashed. `id in (ids)` is hashed only while PostgreSQL estimates the
 * set to fit in working memory; above that it walks the set for every item
 * (seconds on 36,000 synthetic albums). Read from an array, the set is
 * estimated small and always hashed.
 */
export function inTagSet(id: SQL, ids: SQL): SQL {
  return sql`coalesce(${id} in (select unnest(array(${ids}))), false)`
}

/**
 * TTAG-21 for a name with no visible subtag: a verified Sonovault tag in
 * Browse has it, so a track with tags of its own does not inherit it.
 */
function spokenTagKey(key: SQL): SQL {
  // Resolve the name to its tags first, then probe their Browse rows.
  return sql`exists (select 1 from tag spoken_tag
    where spoken_tag.media_type = 'album'
      and ${normalizedTagSql(sql`spoken_tag.name`)} = ${key}
      and exists (select 1 from track_tag spoken
        where spoken.tag_id = spoken_tag.id and spoken.in_browse and spoken.sonovault))`
}

/**
 * The items of `memberships` (`media_item_id`, `tag_id`) whose tag is a
 * selected tag. With candidates, the memberships are read first, so each tag
 * they carry is resolved once rather than every tag of the library.
 */
function membershipsWithTags(
  library: TagLibrary,
  memberships: SQL,
  selection: TagSelection,
  candidates: SQL | undefined,
  unspoken: boolean,
): SQL {
  const key = normalizedTagSql(sql`t.name`)
  const selected = (tags: SQL) => sql`select t.id from tag t
    where ${tags} t.media_type = ${library} and not t.hidden
      and ${selectedTagKey(library, key, selection)}
      ${unspoken ? sql`and not ${spokenTagKey(key)}` : sql``}`
  if (!candidates)
    return sql`select m.media_item_id from (${memberships}) m
      where m.tag_id in (${selected(sql``)})`
  // Wrapped, so that it can stand in a union.
  return sql`select selected_items.media_item_id from (
    with item_memberships as materialized (${memberships}),
    selected_tags as materialized (${selected(
      sql`t.id in (select tag_id from item_memberships) and`,
    )})
    select m.media_item_id from item_memberships m
    where m.tag_id in (select id from selected_tags)) selected_items`
}

/** Albums or films (of `candidates`) carrying a selected tag themselves. */
function releasesWithTags(
  library: TagLibrary,
  selection: TagSelection,
  candidates?: SQL,
  unspoken = false,
): SQL {
  return membershipsWithTags(
    library,
    sql`select mt.media_item_id, mt.tag_id from media_item_tag mt
      where true ${withinCandidates(sql`mt.media_item_id`, candidates)}`,
    selection,
    candidates,
    unspoken,
  )
}

/**
 * Raw artist profile keys that do not give their artist a selected tag, as an
 * array: the empty key, and every key the tag tables decide (a tag's own
 * name, an identity or a name in the hierarchy) whose label, as
 * artistTagLabels resolves it, is hidden or not selected. Any other key is a
 * selected tag of its own name: no tag hides, renames or places it.
 */
function unselectedArtistKeys(selection: TagSelection, unspoken: boolean): SQL {
  const placed =
    selection === 'unplaced'
      ? sql`union select descendant_key from tag_ancestor where media_type = 'album'
          union select ancestor_key from tag_ancestor where media_type = 'album'`
      : sql``
  const key = sql`coalesce(${normalizedTagSql(sql`l.name`)}, l.normalized_name)`
  return sql`array(select ''::text union all
    select l.normalized_name from (
      select k.normalized_name, min(canonical.name) as name,
        bool_or(canonical.hidden) as hidden
      from (
        select normalized_name from tag_identity where media_type = 'album'
        union select ${normalizedTagSql(sql`name`)} from tag where media_type = 'album'
        ${placed}
      ) k
      left join (${canonicalTagRows('album')}) canonical using (normalized_name)
      where k.normalized_name <> ''
      group by k.normalized_name
    ) l
    where coalesce(l.hidden, false)
      or not ${selectedArtistLabel(key, selection, unspoken)})`
}

/**
 * Albums or library tracks (of `candidates`) credited to an artist whose
 * current profile carries a selected tag. A profile none of whose keys is
 * unselected has one when it has any label; the GIN index of profile keys
 * finds the few profiles with an unselected key, and only those have their
 * keys compared.
 */
function mediaWithArtistTags(
  items: 'album' | 'track',
  selection: TagSelection,
  candidates?: SQL,
  unspoken = false,
): SQL {
  const unselected = unselectedArtistKeys(selection, unspoken)
  const tags = sql`s.normalized_data->'tags'`
  const ofType =
    items === 'album'
      ? sql`select m.id from media_item m where m.media_type = 'album'`
      : sql`select lt.media_item_id from library_track lt`
  return sql`select c.media_item_id from media_credit c
    where c.role = 'artist' and c.media_item_id in (${candidates ?? ofType})
      and c.artist_id in (
        select state.artist_id from artist_provider_current_state state
        join artist_provider_snapshot s on s.id = state.latest_snapshot_id
        where case when jsonb_typeof(${tags}) = 'array'
            then not (${tags} <@ '[null]'::jsonb) else false end
          and (not ${inTagSet(
            sql`s.id`,
            sql`select suspect.id from artist_provider_snapshot suspect
              where artist_profile_tag_keys(suspect.normalized_data->'tags') && ${unselected}`,
          )}
            or not (artist_profile_tag_keys(${tags}) <@ ${unselected})))`
}

/** Library tracks (of `candidates`) with a selected tag of their own. */
function tracksWithOwnTags(selection: TagSelection, candidates?: SQL): SQL {
  if (selection === 'visible')
    return sql`select lt.media_item_id from library_track lt
      where lt.has_own_tags ${withinCandidates(sql`lt.media_item_id`, candidates)}`
  // A hashed set of the candidates: one pass over the Browse rows, never a
  // probe per track.
  return membershipsWithTags(
    'album',
    sql`select tt.media_item_id, tt.tag_id from track_tag tt where tt.in_browse
      ${candidates ? sql`and coalesce(tt.media_item_id in (${candidates}), false)` : sql``}`,
    selection,
    candidates,
    false,
  )
}

/**
 * Library tracks (of `candidates`, a set of track IDs) with at least one
 * selected tag at `location`, as one set of IDs. Auto (TTAG-21) reads the
 * track's own tags, and its album's and artists' (the artists' when the album
 * has fewer than two) when it has none of its own or Sonovault does not use
 * the tag.
 */
export function tracksWithTags(
  location: TagLocation,
  levels: TagLevels | undefined,
  selection: TagSelection,
  candidates?: SQL,
  held?: HeldTagSets,
): SQL {
  const artists = (unspoken = false) =>
    held
      ? held.artistItems(selection, unspoken)
      : mediaWithArtistTags('track', selection, candidates, unspoken)
  const albums = candidates
    ? sql`select lt.album_media_item_id from library_track lt
        where lt.media_item_id in (${candidates})`
    : undefined
  const albumTracks = (unspoken = false) =>
    inTagSet(
      sql`lt.album_media_item_id`,
      releasesWithTags('album', selection, albums, unspoken),
    )
  const artistTracks = (unspoken = false) =>
    inTagSet(sql`lt.media_item_id`, artists(unspoken))
  const tracks = (
    condition: SQL,
  ) => sql`select lt.media_item_id from library_track lt
    where ${condition} ${withinCandidates(sql`lt.media_item_id`, candidates)}`
  const own = tracksWithOwnTags(selection, candidates)
  if (location === 'track') return own
  if (location === 'album') return tracks(albumTracks())
  if (location === 'artist') return artists()
  if (levels)
    return sql.join(
      levels.map((level) =>
        tracksWithTags(level, undefined, selection, candidates, held),
      ),
      sql` union all `,
    )
  // No album, or one with too few tags. Each way of inheriting is a branch of
  // its own, so that every set is joined rather than tested per track.
  const sparse = sql`not ${inTagSet(
    sql`lt.album_media_item_id`,
    held?.denseAlbums ?? albumsWithEnoughTags(albums),
  )}`
  const inherited = (owner: SQL, unspoken = false) => [
    tracks(sql`${owner} and ${albumTracks(unspoken)}`),
    tracks(sql`${owner} and ${sparse} and ${artistTracks(unspoken)}`),
  ]
  // A visible tag of its own already counts; outside the hierarchy, a track
  // with tags of its own inherits only names Sonovault does not use.
  const inherits =
    selection === 'visible'
      ? inherited(sql`true`)
      : [
          ...inherited(sql`not lt.has_own_tags`),
          ...inherited(sql`lt.has_own_tags`, true),
        ]
  return sql.join([own, ...inherits], sql` union all `)
}

/**
 * Albums (of `candidates`) with at least one selected tag at `location`.
 * Auto (TTAG-23) reads release tags, and artist tags for albums with fewer
 * than two; the track level reads the own tags of the album's tracks.
 */
export function albumsWithTags(
  location: TagLocation,
  levels: TagLevels | undefined,
  selection: TagSelection,
  candidates?: SQL,
  held?: HeldTagSets,
): SQL {
  const artists = held
    ? held.artistItems(selection, false)
    : mediaWithArtistTags('album', selection, candidates)
  if (location === 'album')
    return releasesWithTags('album', selection, candidates)
  if (location === 'artist') return artists
  if (location === 'track') {
    const tracks = candidates
      ? sql`select lt.media_item_id from library_track lt
          where lt.album_media_item_id in (${candidates})`
      : undefined
    return sql`select lt.album_media_item_id from library_track lt
      where lt.album_media_item_id is not null
        and ${inTagSet(sql`lt.media_item_id`, tracksWithOwnTags(selection, tracks))}`
  }
  if (levels)
    return sql.join(
      levels.map((level) =>
        albumsWithTags(level, undefined, selection, candidates, held),
      ),
      sql` union all `,
    )
  return sql`${releasesWithTags('album', selection, candidates)}
    union all
    select artist_items.media_item_id
    from (${artists}) artist_items(media_item_id)
    where not ${inTagSet(
      sql`artist_items.media_item_id`,
      held?.denseAlbums ?? albumsWithEnoughTags(candidates),
    )}`
}

/** Films (of `candidates`) with at least one selected tag. */
export function filmsWithTags(selection: TagSelection, candidates?: SQL): SQL {
  return releasesWithTags('film', selection, candidates)
}

/**
 * TAGP-16: the items a tag presence field (`hasTags`, `hasAlbumTags`,
 * `hasArtistTags`) answers Yes for, as one set of IDs: the With tags sets of
 * the tags panel, so a filter and its With count agree. Undefined for a
 * field the library does not have.
 */
export function tagPresenceIds(
  mediaType: 'album' | 'track' | 'film',
  key: string,
  levels: TagLevels | undefined,
): SQL | undefined {
  const location: TagLocation | undefined =
    key === 'hasTags'
      ? 'tags'
      : key === 'hasAlbumTags'
        ? 'album'
        : key === 'hasArtistTags'
          ? 'artist'
          : undefined
  if (!location) return undefined
  if (mediaType === 'track') return tracksWithTags(location, levels, 'visible')
  if (mediaType === 'album') return albumsWithTags(location, levels, 'visible')
  return location === 'tags' ? filmsWithTags('visible') : undefined
}

/** The normalised name of the tag a filter on `key` names: its merge target, or itself. */
export function canonicalTagKey(mediaType: TagLibrary, key: SQL): SQL {
  return sql`coalesce((select ${normalizedTagSql(sql`min(canonical.name)`)}
    from (${canonicalTagRows(mediaType, key)}) canonical), ${key})`
}

/**
 * The visible artist tags of the items `ids` selects (as `= any(...)`), with
 * the provider of each current profile that carries the label. Labels resolve
 * as artistTagLabels resolves them.
 */
export function artistTagProvidersForItems(ids: SQL): SQL {
  const labels = sql`select distinct tags.artist_id, tags.provider, tags.name,
    ${normalizedTagSql(sql`tags.name`)} as normalized_name
    from (${profileTagRows(creditedArtistProfiles(ids), true)}) tags`
  return sql`with item_labels as materialized (${labels}),
    item_canonical as materialized (
      select l.normalized_name, min(canonical.name) as name,
        bool_or(canonical.hidden) as hidden
      from (select distinct normalized_name from item_labels
        where normalized_name <> '') l
      left join lateral (${canonicalTagRows('album', sql`l.normalized_name`)}) canonical on true
      group by l.normalized_name
    )
    select c.media_item_id, l.provider, coalesce(k.name, l.name) as name,
      coalesce(${normalizedTagSql(sql`k.name`)}, l.normalized_name) as name_key
    from item_labels l join item_canonical k using (normalized_name)
    join media_credit c on c.artist_id = l.artist_id and c.role = 'artist'
    where c.media_item_id = ${ids} and not coalesce(k.hidden, false)`
}

export function firstArtistTag(mediaId: SQL): SQL {
  return sql`(select min(a.name) from (${artistTagRows(mediaId)}) a)`
}

export function releaseTagMemberships(
  albumId?: SQL,
  candidateAlbums?: SQL,
): SQL {
  const nameKey = normalizedTagSql(sql`t.name`)
  return sql`select mt.media_item_id, min(t.name) as name, ${nameKey} as name_key
    from media_item_tag mt join tag t on t.id = mt.tag_id
    where t.media_type = 'album' and not t.hidden and ${nameKey} <> ''
    ${albumId ? sql`and mt.media_item_id = ${albumId}` : sql``}
    ${candidateAlbums ? sql`and mt.media_item_id in (${candidateAlbums})` : sql``}
    group by mt.media_item_id, name_key`
}

export function albumsWithEnoughTags(candidateAlbums?: SQL): SQL {
  return sql`select media_item_id from (${releaseTagMemberships(undefined, candidateAlbums)}) release_tags
    group by media_item_id having count(*) >= ${artistTagFallbackThreshold}`
}

/** First displayed tag for each item, retaining release labels on a duplicate. */
export function firstMusicTagRows(
  mediaType: 'album' | 'track',
  /** Limits Tracks to the library tracks it holds for (alias `lt`). */
  tracks: SQL = sql`true`,
  scope: MusicTagScope = {},
): SQL {
  // A track's first tag is its album's first, or its artists' first when the
  // album has too few tags. Read each album's first tag once, not per track.
  if (mediaType === 'track')
    return sql`with album_firsts as materialized (
        select media_item_id, min(name) as name, count(*) as tags
        from (${releaseTagMemberships(scope.albums)}) r group by media_item_id
      ), artist_firsts as (
        select a.media_item_id, min(a.name) as name from (${artistTagMemberships('track', scope.artistTags)}) a
        join library_track lt on lt.media_item_id = a.media_item_id
        where ${tracks} and (lt.album_media_item_id is null or lt.album_media_item_id not in (
          select media_item_id from album_firsts where tags >= ${artistTagFallbackThreshold}))
        group by a.media_item_id
      )
      select lt.media_item_id, least(album.name, artist.name) as name
      from library_track lt
      left join album_firsts album on album.media_item_id = lt.album_media_item_id
      left join artist_firsts artist on artist.media_item_id = lt.media_item_id
      where ${tracks} and (album.name is not null or artist.name is not null)`
  const releaseRows = releaseTagMemberships(scope.albums)
  return sql`with item_release_tags as materialized (${releaseRows}),
    dense_items as (select media_item_id from item_release_tags group by media_item_id
      having count(*) >= ${artistTagFallbackThreshold})
    select media_item_id, min(name) as name from (
      select media_item_id, name from item_release_tags
      union all
      select a.media_item_id, a.name from (${artistTagMemberships(mediaType, scope.artistTags)}) a
      where a.media_item_id not in (select media_item_id from dense_items)
        and not exists (select 1 from item_release_tags r
          where r.media_item_id = a.media_item_id and r.name_key = a.name_key)
    ) tags group by media_item_id`
}

export function firstMusicTag(mediaId: SQL, albumId: SQL): SQL {
  return sql`(with release_tags as materialized (${releaseTagMemberships(albumId)})
    select min(t.name) from (
      select r.name from release_tags r
      union all select a.name from (${artistTagRows(mediaId)}) a
        where (select count(*) from release_tags) < ${artistTagFallbackThreshold}
          and not exists (select 1 from release_tags r where r.name_key = a.name_key)
    ) t)`
}

const MusicTagRowsSchema = z.array(
  z.object({ id: z.string(), tags: z.array(z.string()) }),
)

/** Page-bounded tag hydration shared by Tracks and Albums. */
export function artistTagsForItems(ids: SQL): SQL {
  const profiles = sql`${currentArtistProfiles} where state.artist_id in (
    select c.artist_id from media_credit c where c.media_item_id = ${ids} and c.role = 'artist'
  )`
  return sql`select media_item_id, jsonb_agg(name order by name) as tags from (
      select c.media_item_id, min(a.name) as name
      from (${projectedArtistTags(profiles, 'page')}) a
      join media_credit c on c.artist_id = a.artist_id and c.role = 'artist'
      where c.media_item_id = ${ids}
      group by c.media_item_id, a.name_key
    ) labels group by media_item_id`
}

/** Visible genre labels for exact billed names, including retained artist names. */
export async function artistGenresByBilledName(
  database: Pick<typeof db, 'execute'>,
  names: readonly string[],
) {
  const result = new Map<
    string,
    { artist: { id: string; name: string }; genres: string[] }
  >()
  if (!names.length) return result
  const profiles = sql`${currentArtistProfiles}
    where state.artist_id in (select id from credited)`
  const rows = z
    .array(
      z.object({
        billed: z.string(),
        id: z.string(),
        name: z.string(),
        genres: z.array(z.string()),
      }),
    )
    .parse(
      (
        await database.execute(sql`
          with credited as materialized (
            select source.name as billed, target.id, target.name
            from artist source
            join artist target on target.id = coalesce(source.merged_into_id, source.id)
            where source.name = any(${sql.param([...new Set(names)])}::text[])
              and target.merged_into_id is null
          )
          select c.billed, c.id, c.name,
            array_agg(distinct p.name order by p.name) as genres
          from credited c
          join (${projectedArtistTags(profiles, 'genres')}) p on p.artist_id = c.id
          group by c.billed, c.id, c.name`)
      ).rows,
    )
  for (const { billed, id, name, genres } of rows)
    result.set(billed, {
      artist: { id, name },
      genres: normalizeSimilarGenres(genres),
    })
  return result
}

export async function loadArtistTags(
  mediaIds: string[],
): Promise<Map<string, string[]>> {
  if (!mediaIds.length) return new Map()
  const ids = sql`any(${sql.param(mediaIds)}::text[])`
  const rows = MusicTagRowsSchema.parse(
    (
      await db.execute(sql`select m.id, coalesce(t.tags, '[]'::jsonb) as tags
        from media_item m left join (${artistTagsForItems(ids)}) t on t.media_item_id = m.id
        where m.id = ${ids}`)
    ).rows,
  )
  return new Map(rows.map((row) => [row.id, row.tags]))
}

const ArtistTagEvidenceSchema = z.object({
  artistId: z.string(),
  artistName: z.string(),
  provider: z.string(),
  rawName: z.string(),
  snapshotId: z.string(),
  jobId: z.string().nullable(),
  url: z.string().nullable(),
  releaseSupport: z.unknown(),
})

export async function loadArtistTagEvidence(
  scope: { artistId: string } | { mediaId: string },
  name: string,
  page: number,
  size: number,
) {
  const directArtist = 'artistId' in scope
  const profiles = directArtist
    ? sql`${currentArtistProfiles} where state.artist_id = ${scope.artistId}`
    : sql`${currentArtistProfiles}
      join media_credit c on c.artist_id = state.artist_id and c.role = 'artist'
      where c.media_item_id = ${scope.mediaId}`
  const rawKey = sql`profile_label.key`
  const displayKey = directArtist
    ? rawKey
    : normalizedTagSql(sql`coalesce(canonical.name, e.name)`)
  const canonical = directArtist
    ? sql``
    : sql`left join lateral (
        select min(name) as name, bool_or(hidden) as hidden
        from (${canonicalTagRows('album', rawKey)}) matching
      ) canonical on true`
  const visible = directArtist
    ? sql``
    : sql`and not coalesce(canonical.hidden, false)`
  const rows = await db.execute(sql`
    with matches as materialized (
      select distinct on (e.artist_id, e.snapshot_id, ${rawKey})
        e.artist_id as "artistId", a.name as "artistName",
        e.provider, e.name as "rawName", e.snapshot_id as "snapshotId",
        e.scrape_job_id as "jobId", e.url, support.tag as "releaseSupport"
      from (${profileTagRows(profiles, true)}) e
      join artist a on a.id = e.artist_id
      cross join lateral (select ${normalizedTagSql(sql`e.name`)} as key) profile_label
      left join lateral (
        select tag
        from jsonb_array_elements(
          case when jsonb_typeof(e.tag_release_support) = 'array'
            then e.tag_release_support else '[]'::jsonb end
        ) support(tag)
        where ${normalizedTagSql(sql`tag->>'name'`)} = ${rawKey}
        limit 1
      ) support on true
      ${canonical}
      where ${displayKey} = ${name} ${visible}
      order by e.artist_id, e.snapshot_id, ${rawKey}, e.position
    )
    select (select count(*)::int from matches) as "totalCount",
      coalesce((select jsonb_agg(e) from (
        select * from matches
        order by provider, "artistName", "artistId", "rawName", "snapshotId"
        limit ${size} offset ${(page - 1) * size}
      ) e), '[]'::jsonb) as items
  `)
  const [evidence] = z
    .tuple([
      z.object({
        totalCount: z.number().int().nonnegative(),
        items: z.array(ArtistTagEvidenceSchema),
      }),
    ])
    .parse(rows.rows)
  return evidence
}
