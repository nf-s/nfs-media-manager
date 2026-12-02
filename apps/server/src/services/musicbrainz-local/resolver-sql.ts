import {
  musicBrainzEntityTable,
  musicBrainzLinkedEntityTypes,
  musicBrainzUrlRelationship,
  type MusicBrainzLinkedEntityType,
} from './database'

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

function creditMatches(credit: string, input: string) {
  return `(exists (
      select 1 from media_manager.artist_credit_key credit_key
      where credit_key.artist_credit_id = ${credit}
        and credit_key.name_key = ${input}.artist_key)
    or exists (
      select 1 from musicbrainz.artist_credit_name credited
      join media_manager.artist_name_key artist_key
        on artist_key.artist_id = credited.artist
      where credited.artist_credit = ${credit}
        and artist_key.name_key = ${input}.artist_key))`
}

function creditPartMatches(credit: string, input: string) {
  return `exists (
      select 1 from musicbrainz.artist_credit_name credited
      join media_manager.artist_name_key artist_key
        on artist_key.artist_id = credited.artist
      where credited.artist_credit = ${credit}
        and artist_key.name_key = any(${input}.artist_part_keys))`
}

function creditMethod(credit: string, whole: string) {
  return `case when ${creditMatches(credit, 'input')} then '${whole}'
    when ${creditPartMatches(credit, 'input')} then 'name-artist-part' end`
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
  return `select distinct key, entity_type, entity_id, mbid, method, ended from (
    ${byMbid.join('\nunion all\n')}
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
        ${creditMethod('release_group.artist_credit', 'name')} as method
      from ${source} input
      join media_manager.release_group_key title
        on title.title_key = input.title_key
      join musicbrainz.release_group release_group
        on release_group.id = title.release_group_id
      where input.type = 'album'
    ) named where method is not null
    union all
    select key, 'release-group'::text, id, gid, 'base-name'::text, null::boolean
    from (
      select input.key, release_group.id, release_group.gid,
        ${creditMethod('release_group.artist_credit', 'name')} as method
      from ${source} input
      join media_manager.release_group_key title
        on title.base_title_key = input.base_title_key
        and title.title_key <> input.title_key
      join musicbrainz.release_group release_group
        on release_group.id = title.release_group_id
      where input.type = 'album'
    ) based where method is not null
    union all
    select key, 'release'::text, id, gid, 'release-name'::text, null::boolean
    from (
      select input.key, release.id, release.gid,
        ${creditMethod('release.artist_credit', 'name')} as method
      from ${source} input
      join media_manager.release_key title on title.title_key = input.title_key
      join musicbrainz.release release on release.id = title.release_id
      join media_manager.release_group_key group_title
        on group_title.release_group_id = release.release_group
        and group_title.title_key <> title.title_key
      where input.type = 'album'
    ) released where method is not null
    union all
    select key, 'recording'::text, id, gid, method, null::boolean from (
      select input.key, recording.id, recording.gid,
        ${creditMethod('recording.artist_credit', 'name')} as method
      from ${source} input
      join media_manager.recording_key title
        on title.title_key = input.title_key
      join musicbrainz.recording recording on recording.id = title.recording_id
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

export function artistCreditSql(credit: string) {
  return `(select json_build_object(
      'name', credit.name,
      'artists', coalesce((
        select json_agg(json_build_object(
          'mbid', artist.gid, 'name', artist.name,
          'creditedAs', credited.name, 'joinPhrase', credited.join_phrase)
          order by credited.position)
        from musicbrainz.artist_credit_name credited
        join musicbrainz.artist artist on artist.id = credited.artist
        where credited.artist_credit = credit.id), '[]'::json))
    from musicbrainz.artist_credit credit where credit.id = ${credit})`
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
            parent.position, parent.number, 1 as depth,
            array[parent.member_id] as path
          from media_manager.series_member parent
          where parent.member_type = 'series'
            and parent.member_id = member.series_id
          union all
          select parent.series_id, parent.member_gid, parent.position,
            parent.number, ancestor.depth + 1,
            ancestor.path || parent.member_id
          from ancestor
          join media_manager.series_member parent
            on parent.member_type = 'series'
            and parent.member_id = ancestor.series_id
          where ancestor.depth < 8
            and parent.series_id <> all(ancestor.path)
        )
        select json_agg(json_build_object(
          'series', ${seriesReferenceSql('ancestor.series_id')},
          'childMbid', ancestor.child_gid, 'position', ancestor.position,
          'number', ancestor.number, 'depth', ancestor.depth)
          order by ancestor.depth, ancestor.series_id)
        from ancestor), '[]'::json)) as membership,
      member.series_id, member.position
    from media_manager.series_member member
    where member.member_type = '${type}' and member.member_id = ${id}`
}
