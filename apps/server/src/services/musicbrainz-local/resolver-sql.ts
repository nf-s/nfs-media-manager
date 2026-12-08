import {
  musicBrainzEntityTable,
  musicBrainzLinkedEntityTypes,
  musicBrainzUrlRelationship,
  type MusicBrainzLinkedEntityType,
} from './database'
import { subseriesLinkType } from './derived-tables'

const uuid = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
const relation = /^[a-z_][a-z0-9_.]*$/

function checked(name: string) {
  if (!relation.test(name)) throw new Error(`Invalid relation name ${name}`)
  return name
}

/**
 * The input relation of the set-based path. Load one row per thing to resolve
 * (rows come from `musicBrainzLocalInputRow`), `analyze` it, then run
 * `musicBrainzLocalMatchSql` against it.
 */
export function musicBrainzLocalInputTableSql(name: string) {
  return `create temporary table ${checked(name)} (
    key text not null,
    type text not null,
    entity_type text,
    service text,
    kind text,
    value text,
    artist_key text,
    artist_part_keys text[] not null default '{}',
    title_key text,
    base_title_key text
  )`
}

/**
 * The artist credits each text input's artist fits, computed once per input
 * so that every title candidate costs a hash probe: `whole_credit` holds the
 * credits whose whole key, or one of whose credited artists' name keys, equals
 * the input's artist key; `part_credit` those with a credited artist whose name
 * key equals one of the input's artist part keys; `fitting_credit` either,
 * with `whole` true when the whole artist fits.
 */
function creditSetsSql(source: string) {
  const text = `input.type in ('album', 'recording')`
  return `whole_credit as materialized (
      select input.key, credit_key.artist_credit_id as credit
      from ${source} input
      join media_manager.artist_credit_key credit_key
        on credit_key.name_key = input.artist_key
      where ${text}
      union
      select input.key, credited.artist_credit
      from ${source} input
      join media_manager.artist_name_key artist_key
        on artist_key.name_key = input.artist_key
      join musicbrainz.artist_credit_name credited
        on credited.artist = artist_key.artist_id
      where ${text}),
    part_credit as materialized (
      select distinct input.key, credited.artist_credit as credit
      from ${source} input
      join media_manager.artist_name_key artist_key
        on artist_key.name_key = any(input.artist_part_keys)
      join musicbrainz.artist_credit_name credited
        on credited.artist = artist_key.artist_id
      where ${text}),
    fitting_credit as materialized (
      select key, credit, bool_or(whole) as whole
      from (
        select key, credit, true as whole from whole_credit
        union all
        select key, credit, false from part_credit
      ) fit
      group by key, credit)`
}

/**
 * Keeps the rows whose `credit` fits the input. One hash probe per row: the
 * join carries what `creditMethod` reads, so no credit set is read again.
 */
function creditJoins(credit: string) {
  return `join fitting_credit fitting
      on fitting.key = input.key and fitting.credit = ${credit}`
}

/** `whole` when the whole artist fits the credit, else `name-artist-part`: one part does. */
function creditMethod(whole: string) {
  return `case when fitting.whole then '${whole}' else 'name-artist-part' end`
}

/**
 * One statement that answers every row of `input` from the local database.
 * Columns: key, entity_type, entity_id, mbid, method, ended. An input can
 * return several rows; inputs with no row have no exact match.
 */
export function musicBrainzLocalMatchSql(input: string) {
  const source = checked(input)
  const byMbid = musicBrainzLinkedEntityTypes.flatMap((type) => {
    const table = musicBrainzEntityTable(type)
    const where = `input.type = 'mbid' and input.value ~ '${uuid}'
      and (input.entity_type is null or input.entity_type = '${type}')`
    const direct = `select input.key, '${type}'::text as entity_type,
        entity.id as entity_id, entity.gid as mbid, 'mbid'::text as method,
        null::boolean as ended
      from ${source} input
      join musicbrainz.${table} entity on entity.gid = input.value::uuid
      where ${where}`
    if (type === 'genre') return [direct]
    return [
      direct,
      `select input.key, '${type}'::text, entity.id, entity.gid,
        'mbid-redirect'::text, null::boolean
      from ${source} input
      join musicbrainz.${table}_gid_redirect redirect
        on redirect.gid = input.value::uuid
      join musicbrainz.${table} entity on entity.id = redirect.new_id
      where ${where}`,
    ]
  })
  // A release track's ID stands for its recording. Only an MBID given without
  // an entity type is tried: naming a type asks for that type's own IDs.
  const trackWhere = `input.type = 'mbid' and input.value ~ '${uuid}'
    and input.entity_type is null`
  const byTrack = [
    `select input.key, 'recording'::text, recording.id, recording.gid,
      'track'::text, null::boolean
    from ${source} input
    join musicbrainz.track track on track.gid = input.value::uuid
    join musicbrainz.recording recording on recording.id = track.recording
    where ${trackWhere}`,
    `select input.key, 'recording'::text, recording.id, recording.gid,
      'track-redirect'::text, null::boolean
    from ${source} input
    join musicbrainz.track_gid_redirect redirect
      on redirect.gid = input.value::uuid
    join musicbrainz.track track on track.id = redirect.new_id
    join musicbrainz.recording recording on recording.id = track.recording
    where ${trackWhere}`,
  ]
  const byUrl = musicBrainzLinkedEntityTypes.map((type) => {
    const relationship = musicBrainzUrlRelationship(type)
    return `select input.key, '${type}'::text, entity.id, entity.gid,
        'url'::text, link.ended
      from ${source} input
      join musicbrainz.url url on url.url = input.value
      join musicbrainz.${relationship.table} relationship
        on relationship.${relationship.url} = url.id
      join musicbrainz.link link on link.id = relationship.link
      join musicbrainz.${musicBrainzEntityTable(type)} entity
        on entity.id = relationship.${relationship.entity}
      where input.type = 'url'`
  })
  return `with ${creditSetsSql(source)}
  select distinct key, entity_type, entity_id, mbid, method, ended from (
    ${byMbid.join('\nunion all\n')}
    union all
    ${byTrack.join('\nunion all\n')}
    union all
    ${byUrl.join('\nunion all\n')}
    union all
    select input.key, id.entity_type, id.entity_id, id.entity_gid,
      'external-id'::text, id.ended
    from ${source} input
    join media_manager.external_id id
      on id.service = input.service and id.kind = input.kind
      and id.value = input.value
    where input.type = 'external-id'
    union all
    select input.key, 'recording'::text, recording.id, recording.gid,
      'isrc'::text, null::boolean
    from ${source} input
    join musicbrainz.isrc isrc on isrc.isrc = input.value::character(12)
    join musicbrainz.recording recording on recording.id = isrc.recording
    where input.type = 'isrc' and length(input.value) = 12
    union all
    select input.key, 'release'::text, release.id, release.gid,
      'barcode'::text, null::boolean
    from ${source} input
    -- offset 0 keeps this one index probe per input; a plain join reads every barcode.
    cross join lateral (
      select candidate.id, candidate.gid
      from musicbrainz.release candidate
      where ltrim(candidate.barcode, '0') = input.value
        and candidate.barcode is not null and candidate.barcode <> ''
      offset 0
    ) release
    where input.type = 'barcode' and input.value <> ''
    union all
    select key, 'release-group'::text, id, gid, method, null::boolean from (
      select input.key, release_group.id, release_group.gid,
        ${creditMethod('name')} as method
      from ${source} input
      join media_manager.release_group_key title
        on title.title_key = input.title_key
      join musicbrainz.release_group release_group
        on release_group.id = title.release_group_id
      ${creditJoins('release_group.artist_credit')}
      where input.type = 'album'
    ) named where method is not null
    union all
    select key, 'release-group'::text, id, gid, 'base-name'::text, null::boolean
    from (
      select input.key, release_group.id, release_group.gid,
        ${creditMethod('name')} as method
      from ${source} input
      join media_manager.release_group_key title
        on title.base_title_key = input.base_title_key
        and title.title_key <> input.title_key
      join musicbrainz.release_group release_group
        on release_group.id = title.release_group_id
      ${creditJoins('release_group.artist_credit')}
      where input.type = 'album'
    ) based where method is not null
    union all
    select key, 'release'::text, id, gid, 'release-name'::text, null::boolean
    from (
      select input.key, release.id, release.gid,
        ${creditMethod('name')} as method
      from ${source} input
      join media_manager.release_key title on title.title_key = input.title_key
      join musicbrainz.release release on release.id = title.release_id
      join media_manager.release_group_key group_title
        on group_title.release_group_id = release.release_group
        and group_title.title_key <> title.title_key
      ${creditJoins('release.artist_credit')}
      where input.type = 'album'
    ) released where method is not null
    union all
    select key, 'recording'::text, id, gid, method, null::boolean from (
      select input.key, recording.id, recording.gid,
        ${creditMethod('name')} as method
      from ${source} input
      join media_manager.recording_key title
        on title.title_key = input.title_key
      join musicbrainz.recording recording on recording.id = title.recording_id
      ${creditJoins('recording.artist_credit')}
      where input.type = 'recording'
    ) recorded where method is not null
    union all
    select input.key, 'artist'::text, artist.id, artist.gid, 'name'::text,
      null::boolean
    from ${source} input
    join media_manager.artist_name_key name on name.name_key = input.artist_key
    join musicbrainz.artist artist on artist.id = name.artist_id
    where input.type = 'artist'
  ) matched`
}

/**
 * The release groups each match leads to. `matches` has the columns of
 * `musicBrainzLocalMatchSql`. Columns: key, entity_type, entity_id,
 * release_group_id, release_group_mbid, release_id, release_mbid.
 */
export function musicBrainzLocalReleaseGroupSql(matches: string) {
  const source = checked(matches)
  return `select matched.key, matched.entity_type, matched.entity_id,
      release_group.id as release_group_id,
      release_group.gid as release_group_mbid,
      null::integer as release_id, null::uuid as release_mbid
    from ${source} matched
    join musicbrainz.release_group release_group
      on release_group.id = matched.entity_id
    where matched.entity_type = 'release-group'
    union all
    select matched.key, matched.entity_type, matched.entity_id,
      release_group.id, release_group.gid, release.id, release.gid
    from ${source} matched
    join musicbrainz.release release on release.id = matched.entity_id
    join musicbrainz.release_group release_group
      on release_group.id = release.release_group
    where matched.entity_type = 'release'
    union all
    select distinct matched.key, matched.entity_type, matched.entity_id,
      release_group.id, release_group.gid, release.id, release.gid
    from ${source} matched
    join musicbrainz.track track on track.recording = matched.entity_id
    join musicbrainz.medium medium on medium.id = track.medium
    join musicbrainz.release release on release.id = medium.release
    join musicbrainz.release_group release_group
      on release_group.id = release.release_group
    where matched.entity_type = 'recording'`
}

/** The methods that reach a recording by ID, then by name, best first. */
const recordingIdentifierMethods = [
  'mbid',
  'mbid-redirect',
  'track',
  'track-redirect',
  'name',
  'name-artist-part',
] as const
const recordingIdMethodCount = 4

/**
 * The recordings each row of `input` matches, with their identifiers and
 * nothing else: length, ISRCs, and the Spotify and TIDAL track IDs of URL
 * relationships that have not ended. A recording an input reaches more than
 * one way is answered once, by the best method. Each input keeps its first
 * `limit` recordings: ID matches, then name matches with an ISRC or a Spotify
 * track ID, then the other name matches, each by MBID. `matched` is how many
 * recordings the input matched in all. Columns: key, mbid, method, length_ms,
 * isrcs, spotify_track_ids, tidal_track_ids, matched; ordered by key, then as
 * above.
 */
export function musicBrainzLocalRecordingIdentifierSql(
  input: string,
  options: { limit: number },
) {
  const count = String(Math.max(1, Math.trunc(options.limit)))
  const methods = recordingIdentifierMethods
    .map((method) => `'${method}'`)
    .join(', ')
  const trackIds = (service: 'spotify' | 'tidal') => `array(
      select distinct id.value collate "C"
      from media_manager.external_id id
      where id.entity_type = 'recording' and id.entity_id = found.entity_id
        and id.service = '${service}' and id.kind = 'track' and not id.ended
      order by 1)`
  return `with matched as materialized (${musicBrainzLocalMatchSql(input)}),
    found as materialized (
      select key, entity_id, mbid,
        min(array_position(array[${methods}], method)) as method_rank
      from matched
      where entity_type = 'recording'
      group by key, entity_id, mbid),
    identified as (
      select found.key, found.mbid, found.method_rank,
        recording.length as length_ms,
        array(
          select distinct trim(isrc.isrc) collate "C"
          from musicbrainz.isrc isrc
          where isrc.recording = found.entity_id
          order by 1) as isrcs,
        ${trackIds('spotify')} as spotify_track_ids,
        ${trackIds('tidal')} as tidal_track_ids
      from found
      join musicbrainz.recording recording on recording.id = found.entity_id),
    ranked as (
      select identified.*,
        row_number() over (
          partition by key
          order by method_rank > ${String(recordingIdMethodCount)},
            method_rank > ${String(recordingIdMethodCount)}
              and cardinality(isrcs) = 0
              and cardinality(spotify_track_ids) = 0,
            mbid) as position,
        count(*) over (partition by key)::integer as matched
      from identified)
    select key, mbid, (array[${methods}])[method_rank] as method, length_ms,
      isrcs, spotify_track_ids, tidal_track_ids, matched
    from ranked
    where position <= ${count}
    order by key, position`
}

/**
 * Copies every row of `source`, which has the columns of an input relation,
 * into the input relation `table`.
 */
export function musicBrainzLocalInputInsertSql(table: string, source: string) {
  const columns = `key, type, entity_type, service, kind, value, artist_key,
    artist_part_keys, title_key, base_title_key`
  return `insert into ${checked(table)} (${columns})
    select ${columns} from ${checked(source)}`
}

/**
 * IDs that identify an entity, to choose working IDs from: every recognised
 * external ID with its relationship, the entity's own MBID and, for a
 * recording, each ISRC (`isrc`/`isrc`). A release group also brings the
 * external IDs of each of its releases, each release's MBID
 * (`musicbrainz`/`release`) and each barcode that is not empty or all zeros
 * (`barcode`/`barcode`). `entities` has a column entity_id; each entity is
 * answered once. Columns: entity_id, entity_mbid, service, kind, value,
 * source_type, source_mbid, link_type, ended, release_id (the release that
 * supplies the row, else null).
 */
export function musicBrainzLocalIdCandidateSql(
  type: 'release-group' | 'recording' | 'artist',
  entities: string,
) {
  const chosen = `(select distinct entity_id from ${checked(entities)}) chosen
    join musicbrainz.${musicBrainzEntityTable(type)} entity
      on entity.id = chosen.entity_id`
  const own = `select entity.id as entity_id, entity.gid as entity_mbid,
      'musicbrainz'::text as service, '${type}'::text as kind,
      entity.gid::text as value, '${type}'::text as source_type,
      entity.gid as source_mbid, null::text as link_type, false as ended,
      null::integer as release_id
    from ${chosen}`
  // Joined to external_id directly rather than through album_external_id: a
  // view of a union cannot be probed per entity, so it would be read whole.
  const linked = `select entity.id, entity.gid, id.service, id.kind, id.value,
      '${type}'::text, entity.gid, id.link_type, id.ended, null::integer
    from ${chosen}
    join media_manager.external_id id
      on id.entity_type = '${type}' and id.entity_id = entity.id`
  if (type === 'release-group') {
    const releases = `${chosen}
      join musicbrainz.release release on release.release_group = entity.id`
    return [
      own,
      linked,
      `select entity.id, entity.gid, id.service, id.kind, id.value,
        'release'::text, release.gid, id.link_type, id.ended, release.id
      from ${releases}
      join media_manager.external_id id
        on id.entity_type = 'release' and id.entity_id = release.id`,
      `select entity.id, entity.gid, 'musicbrainz'::text, 'release'::text,
        release.gid::text, 'release'::text, release.gid, null::text, false,
        release.id
      from ${releases}`,
      `select entity.id, entity.gid, 'barcode'::text, 'barcode'::text,
        release.barcode::text, 'release'::text, release.gid, null::text, false,
        release.id
      from ${releases}
      where release.barcode is not null and ltrim(release.barcode, '0') <> ''`,
    ].join('\nunion all\n')
  }
  if (type === 'artist') return [own, linked].join('\nunion all\n')
  return [
    own,
    linked,
    `select entity.id, entity.gid, 'isrc'::text, 'isrc'::text,
      trim(isrc.isrc), 'recording'::text, entity.gid, null::text, false,
      null::integer
    from ${chosen}
    join musicbrainz.isrc isrc on isrc.recording = entity.id`,
  ].join('\nunion all\n')
}

/**
 * Facts for choosing between the IDs releases carry. `releases` has a column
 * release_id; nulls are ignored and each release is answered once. Columns:
 * release_id, facts (JSON: mbid, rowId, status, formats, trackCount,
 * firstDate as `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, countries as ISO 3166-1
 * codes where `XW` is worldwide, and barcode, null when empty).
 */
export function musicBrainzLocalReleaseFactsSql(releases: string) {
  return `select release.id as release_id, json_build_object(
      'mbid', release.gid, 'rowId', release.id,
      'status', (select name from musicbrainz.release_status status
        where status.id = release.status),
      'formats', coalesce((
        select json_agg(formats.name order by formats.name)
        from (
          select distinct format.name::text as name
          from musicbrainz.medium medium
          join musicbrainz.medium_format format on format.id = medium.format
          where medium.release = release.id
        ) formats), '[]'::json),
      'trackCount', (select coalesce(sum(medium.track_count), 0)::integer
        from musicbrainz.medium medium where medium.release = release.id),
      'firstDate', (
        select min(dated.date collate "C")
        from (
          select ${partialDateSql('event.date')} as date
          from musicbrainz.release_country event
          where event.release = release.id
          union all
          select ${partialDateSql('event.date')}
          from musicbrainz.release_unknown_country event
          where event.release = release.id
        ) dated),
      'countries', coalesce((
        select json_agg(codes.code order by codes.code)
        from (
          select distinct iso.code::text as code
          from musicbrainz.release_country event
          join musicbrainz.iso_3166_1 iso on iso.area = event.country
          where event.release = release.id
        ) codes), '[]'::json),
      'barcode', nullif(release.barcode, '')
    ) as facts
    from (select distinct release_id from ${checked(releases)}) chosen
    join musicbrainz.release release on release.id = chosen.release_id`
}

/**
 * A relation of recording identities for
 * `musicBrainzLocalSharedRecordingSql`: one row per ISRC (`type` `isrc`) or
 * service track ID (`type` `external-id`) of each owner, with values as
 * `musicBrainzLocalInputRow` stores them. `key` names one identity of its owner.
 */
export function musicBrainzLocalRecordingIdentityTableSql(name: string) {
  return `create temporary table ${checked(name)} (
    owner text not null,
    key text not null,
    type text not null,
    service text,
    kind text,
    value text not null
  )`
}

/**
 * How many of each owner's recording identities the tracks of each release
 * carry, each identity counted once per release. `identities` has the columns
 * of `musicBrainzLocalRecordingIdentityTableSql`; `groups` has columns owner
 * and release_group_id, and only releases of an owner's own groups are
 * counted. Columns: owner, release_id, shared.
 */
export function musicBrainzLocalSharedRecordingSql(
  identities: string,
  groups: string,
) {
  const source = checked(identities)
  // Start from the owners' own releases: a recording can appear on thousands
  // of releases, a release group's releases hold few tracks.
  return `with recorded as materialized (
      select identity.owner, identity.key, isrc.recording
      from ${source} identity
      join musicbrainz.isrc isrc
        on isrc.isrc = identity.value::character(12)
      where identity.type = 'isrc' and length(identity.value) = 12
      union
      select identity.owner, identity.key, id.entity_id
      from ${source} identity
      join media_manager.external_id id
        on id.service = identity.service and id.kind = identity.kind
        and id.value = identity.value and id.entity_type = 'recording'
      where identity.type = 'external-id'
    ),
    released as materialized (
      select owned.owner, release.id as release_id, track.recording
      from (
        select distinct owner, release_group_id from ${checked(groups)}
        where owner in (select owner from recorded)
      ) owned
      join musicbrainz.release release
        on release.release_group = owned.release_group_id
      join musicbrainz.medium medium on medium.release = release.id
      join musicbrainz.track track on track.medium = medium.id
    )
    select released.owner, released.release_id,
      count(distinct recorded.key)::integer as shared
    from released
    join recorded on recorded.owner = released.owner
      and recorded.recording = released.recording
    group by released.owner, released.release_id`
}

const variousArtists = '89ad4ac3-39f7-470e-963a-56509c546377'

/**
 * Similar names for text inputs, by trigram similarity of the same keys. Run
 * it only for inputs without an exact match. `threshold` is the lowest artist
 * or title similarity kept; the index search itself uses the server's
 * `pg_trgm.similarity_threshold`. Columns: key, entity_type, mbid, name,
 * artist_credit, method, score.
 */
export function musicBrainzLocalCandidateSql(
  input: string,
  options: { limit: number; threshold: number },
) {
  const source = checked(input)
  const count = String(Math.max(1, Math.trunc(options.limit)))
  const threshold = Math.min(Math.max(options.threshold, 0.3), 1).toFixed(3)
  const artists = `select input.key, input.type, input.title_key, nearest.artist_id,
      nearest.score
    from ${source} input
    cross join lateral (
      select name.artist_id,
        max(public.similarity(name.name_key, input.artist_key)) as score
      from media_manager.artist_name_key name
      where name.name_key operator(public.%) input.artist_key
        and public.similarity(name.name_key, input.artist_key) >= ${threshold}
        and name.artist_id is distinct from (
          select id from musicbrainz.artist where gid = '${variousArtists}')
      group by name.artist_id
      order by score desc, name.artist_id
      limit ${count}
    ) nearest
    where input.type in ('album', 'recording', 'artist')
      and input.artist_key is not null`
  const titled = (
    table: 'release_group' | 'recording',
    type: 'album' | 'recording',
  ) => `select near.key, '${table.replace('_', '-')}'::text as entity_type,
      titled.gid as mbid, titled.name::text as name,
      titled.credit::text as artist_credit, 'trigram-artist'::text as method,
      (near.score * titled.score)::float8 as score
    from near
    cross join lateral (
      select entity.gid, entity.name, credit.name as credit,
        public.similarity(title.title_key, near.title_key) as score
      from musicbrainz.artist_credit_name credited
      join musicbrainz.${table} entity
        on entity.artist_credit = credited.artist_credit
      join media_manager.${table}_key title on title.${table}_id = entity.id
      join musicbrainz.artist_credit credit on credit.id = entity.artist_credit
      where credited.artist = near.artist_id
        and public.similarity(title.title_key, near.title_key) >= ${threshold}
      order by score desc, entity.id
      limit ${count}
    ) titled
    where near.type = '${type}'`
  return `with near as materialized (${artists})
    select key, entity_type, mbid, name, artist_credit, method, score from (
      ${titled('release_group', 'album')}
      union all
      ${titled('recording', 'recording')}
      union all
      select near.key, 'artist'::text, artist.gid, artist.name::text,
        null::text, 'trigram-artist'::text, near.score::float8
      from near
      join musicbrainz.artist artist on artist.id = near.artist_id
      where near.type = 'artist'
      union all
      select input.key, 'release-group'::text, titled.gid, titled.name::text,
        titled.credit::text, 'trigram-title'::text,
        (titled.score * titled.credit_score)::float8
      from ${source} input
      cross join lateral (
        select release_group.gid, release_group.name, credit.name as credit,
          public.similarity(title.title_key, input.title_key) as score,
          public.similarity(credit_key.name_key, input.artist_key)
            as credit_score
        from media_manager.release_group_key title
        join musicbrainz.release_group release_group
          on release_group.id = title.release_group_id
        join musicbrainz.artist_credit credit
          on credit.id = release_group.artist_credit
        join media_manager.artist_credit_key credit_key
          on credit_key.artist_credit_id = credit.id
        where title.title_key operator(public.%) input.title_key
          and public.similarity(title.title_key, input.title_key) >= ${threshold}
        order by public.similarity(title.title_key, input.title_key)
          * public.similarity(credit_key.name_key, input.artist_key) desc,
          release_group.id
        limit ${count}
      ) titled
      where input.type = 'album'
        and not exists (select 1 from near where near.key = input.key)
        and titled.score * titled.credit_score > 0
    ) candidate
    order by key, score desc, mbid`
}

export function partialDateSql(prefix: string) {
  return `case when ${prefix}_year is null then null else
    lpad(${prefix}_year::text, 4, '0')
    || coalesce('-' || lpad(${prefix}_month::text, 2, '0')
      || coalesce('-' || lpad(${prefix}_day::text, 2, '0'), ''), '') end`
}

/**
 * An artist credit as JSON: its whole name and each credited artist. With
 * `spotifyArtistIds`, each artist also lists the Spotify artist IDs of its URL
 * relationships that have not ended, sorted.
 */
export function artistCreditSql(
  credit: string,
  options: { spotifyArtistIds?: boolean } = {},
) {
  const spotify = options.spotifyArtistIds
    ? `, 'spotifyArtistIds', array(
            select distinct id.value collate "C"
            from media_manager.external_id id
            where id.entity_type = 'artist' and id.entity_id = artist.id
              and id.service = 'spotify' and id.kind = 'artist'
              and not id.ended
            order by 1)`
    : ''
  return `(select json_build_object(
      'name', credit.name,
      'artists', coalesce((
        select json_agg(json_build_object(
          'mbid', artist.gid, 'name', artist.name,
          'creditedAs', credited.name, 'joinPhrase', credited.join_phrase${spotify})
          order by credited.position)
        from musicbrainz.artist_credit_name credited
        join musicbrainz.artist artist on artist.id = credited.artist
        where credited.artist_credit = credit.id), '[]'::json))
    from musicbrainz.artist_credit credit where credit.id = ${credit})`
}

/**
 * Every release that links one of the Spotify albums in `$1` (`text[]`)
 * through a release URL relationship that has not ended, with its tracks in
 * order. A link on a release group names no edition and is not read. Columns:
 * album (the Spotify album ID), facts (as `musicBrainzLocalReleaseFactsSql`),
 * release_title, release_group_mbid, release_credit (an artist credit's row
 * ID) and tracks (JSON: mbid, recordingMbid, mediumPosition, position, title,
 * lengthMs as the track's own length else its recording's, credit as a row
 * ID, and spotifyTrackIds, the recording's Spotify track IDs whose
 * relationships have not ended); ordered by album and release row ID.
 */
export function musicBrainzLocalSpotifyAlbumReleaseSql() {
  return `with linked as materialized (
      select distinct id.value as album, id.entity_id as release_id
      from media_manager.external_id id
      where id.service = 'spotify' and id.kind = 'album'
        and id.value = any($1::text[])
        and id.entity_type = 'release' and not id.ended),
    facts as materialized (${musicBrainzLocalReleaseFactsSql('linked')})
    select linked.album, facts.facts, release.name as release_title,
      release_group.gid as release_group_mbid,
      release.artist_credit as release_credit,
      coalesce((
        select json_agg(json_build_object(
          'mbid', track.gid, 'recordingMbid', recording.gid,
          'mediumPosition', medium.position, 'position', track.position,
          'title', track.name,
          'lengthMs', coalesce(track.length, recording.length),
          'credit', track.artist_credit,
          'spotifyTrackIds', array(
            select distinct id.value collate "C"
            from media_manager.external_id id
            where id.entity_type = 'recording'
              and id.entity_id = recording.id
              and id.service = 'spotify' and id.kind = 'track'
              and not id.ended
            order by 1))
          order by medium.position, track.position, track.id)
        from musicbrainz.medium medium
        join musicbrainz.track track on track.medium = medium.id
        join musicbrainz.recording recording on recording.id = track.recording
        where medium.release = release.id), '[]'::json) as tracks
    from linked
    join facts on facts.release_id = linked.release_id
    join musicbrainz.release release on release.id = linked.release_id
    join musicbrainz.release_group release_group
      on release_group.id = release.release_group
    order by linked.album, linked.release_id`
}

/**
 * The artist credits whose row IDs are in `$1` (`integer[]`), each with its
 * artists' Spotify artist IDs. Columns: id, credit (JSON as `artistCreditSql`).
 */
export function musicBrainzLocalArtistCreditRowsSql() {
  return `select wanted.id,
      ${artistCreditSql('wanted.id', { spotifyArtistIds: true })} as credit
    from (select distinct id from unnest($1::integer[]) as given(id)) wanted`
}

/** Rows of link JSON for one entity: every URL relationship, typed where recognised. */
export function linkRowsSql(
  type: MusicBrainzLinkedEntityType,
  id: string,
  gid: string,
) {
  const relationship = musicBrainzUrlRelationship(type)
  return `select json_build_object(
      'source', json_build_object('entityType', '${type}', 'mbid', ${gid}),
      'url', url.url, 'linkType', link_type.name, 'ended', link.ended,
      'service', identity.service, 'kind', identity.kind,
      'value', identity.value) as link,
      relationship.id as relationship_id
    from musicbrainz.${relationship.table} relationship
    join musicbrainz.url url on url.id = relationship.${relationship.url}
    join musicbrainz.link link on link.id = relationship.link
    join musicbrainz.link_type link_type on link_type.id = link.link_type
    left join media_manager.external_id identity
      on identity.entity_type = '${type}'
      and identity.entity_id = relationship.${relationship.entity}
      and identity.relationship_id = relationship.id
    where relationship.${relationship.entity} = ${id}`
}

export function seriesReferenceSql(id: string) {
  return `(select json_build_object(
      'mbid', series.gid, 'name', series.name, 'type', series_type.name,
      'memberType', replace(series_type.entity_type, '_', '-'),
      'ordering', ordering.name)
    from musicbrainz.series series
    join musicbrainz.series_type series_type on series_type.id = series.type
    join musicbrainz.series_ordering_type ordering
      on ordering.id = series.ordering_type
    where series.id = ${id})`
}

/**
 * The parent edges of one series: `part of` from the derived members, with
 * position and number, and `subseries` read from the source relationship,
 * where the parent is entity0 and there is no position or number.
 */
export function seriesParentRowsSql(child: string) {
  return `select edge.series_id, edge.member_id, edge.member_gid,
      'part of'::text as relationship, edge.position, edge.number
    from media_manager.series_member edge
    where edge.member_type = 'series' and edge.member_id = ${child}
    union all
    select edge.entity0, edge.entity1, child.gid, 'subseries'::text,
      null::integer, null::text
    from musicbrainz.l_series_series edge
    join musicbrainz.link link on link.id = edge.link
    join musicbrainz.link_type link_type on link_type.id = link.link_type
    join musicbrainz.series child on child.id = edge.entity1
    where edge.entity1 = ${child}
      and link_type.gid = '${subseriesLinkType}'`
}

/** Rows of series membership JSON for one entity, each with the series' ancestors. */
export function seriesRowsSql(
  type: MusicBrainzLinkedEntityType,
  id: string,
  gid: string,
) {
  return `select json_build_object(
      'source', json_build_object('entityType', '${type}', 'mbid', ${gid}),
      'series', ${seriesReferenceSql('member.series_id')},
      'position', member.position, 'number', member.number,
      'ended', member.ended,
      'ancestors', coalesce((
        with recursive ancestor as (
          select parent.series_id, parent.member_gid as child_gid,
            parent.relationship, parent.position, parent.number, 1 as depth,
            array[parent.member_id] as path
          from (${seriesParentRowsSql('member.series_id')}) parent
          union all
          select parent.series_id, parent.member_gid, parent.relationship,
            parent.position, parent.number, ancestor.depth + 1,
            ancestor.path || parent.member_id
          from ancestor
          cross join lateral (
            ${seriesParentRowsSql('ancestor.series_id')}) parent
          where ancestor.depth < 8
            and parent.series_id <> all(ancestor.path)
        )
        select json_agg(json_build_object(
          'series', ${seriesReferenceSql('ancestor.series_id')},
          'childMbid', ancestor.child_gid,
          'relationship', ancestor.relationship,
          'position', ancestor.position,
          'number', ancestor.number, 'depth', ancestor.depth)
          order by ancestor.depth, ancestor.series_id, ancestor.relationship)
        from ancestor), '[]'::json)) as membership,
      member.series_id, member.position
    from media_manager.series_member member
    where member.member_type = '${type}' and member.member_id = ${id}`
}
