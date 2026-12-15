import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import {
  spotifyAlbumIdSql,
  spotifyAlbumReferenceSql,
} from '@/lib/spotify-album-id-sql'

/** Includes displaced claims for review, change detection and provider writes. */
export function rawSpotifyAlbumReleaseIds(albumId?: string | SQL, match?: SQL) {
  const albumScope =
    albumId === undefined ? sql`` : sql`and release.media_item_id = ${albumId}`
  // Exact reads have only a handful of hits. The review budget fixture caught
  // a hash join that scanned the entire album table to verify those hits.
  const exact = match !== undefined || albumId !== undefined
  const references = (owner: SQL) => sql`
    select release.media_item_id as album_id, ${spotifyAlbumIdSql(sql`release.external_id`)} as spotify_id
    from provider_reference release
    ${exact ? sql`` : sql`join album a on a.media_item_id = release.media_item_id`}
    where ${owner}
      and ${spotifyAlbumIdSql(sql`release.external_id`)} is not null
      ${match ? sql`and ${spotifyAlbumIdSql(sql`release.external_id`)} ${match}` : sql``}
      and release.metadata->>'rejected' is distinct from 'true' and release.metadata->>'verified' is distinct from 'false'
      and release.metadata->>'superseded' is distinct from 'true'
      ${exact ? sql`and exists(select from album a where a.media_item_id=release.media_item_id offset 0)` : sql``}
      ${albumScope}`
  return sql`
    ${references(spotifyAlbumReferenceSql(sql`release.provider`, sql`release.reference_type`))}
    union all
    ${references(sql`release.reference_type='spotify' and release.provider<>'spotify'`)}
    union
    select release.media_item_id, ${spotifyAlbumIdSql(sql`release.spotify_url`)}
    from album release where release.spotify_url is not null ${albumScope}
      ${match ? sql`and ${spotifyAlbumIdSql(sql`release.spotify_url`)} ${match}` : sql``}`
}

/** Hash just the source references for the release, independent of membership and listening. */
export function spotifyClaimVersion(album: SQLWrapper, release: SQLWrapper) {
  return sql`(select md5(string_agg(jsonb_build_array(v.id,v.provider,v.reference_type,v.external_id,v.metadata)::text,',' order by v.id))
    from provider_reference v where v.media_item_id=${album}
      and ${spotifyAlbumReferenceSql(sql`v.provider`, sql`v.reference_type`, true)}
      and ${spotifyAlbumIdSql(sql`v.external_id`)}=${release})`
}

/** Overrides are a history. Compare only the current choice for each field,
 * using the same ordering as provider-state. No choice yields SQL null. */
export function manualSpotifyClaim(album: SQLWrapper, release: SQLWrapper) {
  return sql`select bool_and(${spotifyAlbumIdSql(sql`manual.value`)} is not distinct from ${release}) as agrees
    from (
      (select distinct on (o.provider,o.reference_type) o.external_id as value
       from provider_reference_override o where o.media_item_id=${album}
         and ${spotifyAlbumReferenceSql(sql`o.provider`, sql`o.reference_type`, true)}
       order by o.provider,o.reference_type,o.created_at desc,o.id desc)
      union all
      (select o.value #>> '{}' from media_override o
       where o.media_item_id=${album} and o.field='spotifyUrl'
       order by o.created_at desc,o.id desc limit 1)
    ) manual`
}

/** Check both the source of the ID and decisions that a review must never override. */
export function spotifyClaimProblem(album: SQLWrapper, release: SQLWrapper) {
  return sql`case
    when exists (select from provider_reference r where r.media_item_id=${album}
      and ${spotifyAlbumReferenceSql(sql`r.provider`, sql`r.reference_type`, true)}
      and ${spotifyAlbumIdSql(sql`r.external_id`)}=${release}
      and (r.metadata->>'rejected'='true' or r.metadata->>'verified'='false' or r.metadata->>'superseded'='true'))
      then 'This Spotify reference was rejected or replaced.'
    when exists (select from album stored where stored.media_item_id=${album}
      and ${spotifyAlbumIdSql(sql`stored.spotify_url`)}<>${release})
      then 'This album has a different Spotify URL. Review Sources first.'
    when exists (select from media_override o where o.media_item_id=${album}
      and o.field='albumMatchRejection' and (o.value->>'provider'='spotify' or o.value->>'sourceProvider'='spotify'
        or position(${release} in o.value::text)>0))
      then 'Review the rejected Spotify match in Sources first.'
    when exists (select from library_keep_separate k where k.kind='album'
      and (k.low_id=${album} or k.high_id=${album}))
      then 'Review the Keep separate decision in History first.'
    when exists (select from provider_reference r where r.media_item_id=${album}
      and ${spotifyAlbumReferenceSql(sql`r.provider`, sql`r.reference_type`, true)}
      and ${spotifyAlbumIdSql(sql`r.external_id`)}<>${release}
      and r.metadata->>'rejected' is distinct from 'true' and r.metadata->>'verified' is distinct from 'false'
      and r.metadata->>'superseded' is distinct from 'true')
      then 'This album has a different Spotify release reference. Review Sources first.'
    end`
}

/** A decision cannot conceal an unreviewed claimant, a lost target or an archived album. */
export function activeSpotifyReleaseDecisions(scope?: SQL, knownClaims?: SQL) {
  const claims =
    knownClaims ??
    rawSpotifyAlbumReleaseIds(undefined, sql`=d.spotify_album_id`)
  return sql`
    select d.*, m.title as target_title from spotify_release_decision d
    join library_change ch on ch.id=d.change_id and ch.undone_at is null
    join media_item m on m.id=d.target_id and m.metadata->>'legacyHidden' is distinct from 'true'
    where ${scope ? sql`d.spotify_album_id ${scope} and` : sql``}
      exists (select from (${rawSpotifyAlbumReleaseIds(sql`d.target_id`)}) target
      where target.spotify_id=d.spotify_album_id)
      and not exists (select from (${claims}) held
        where held.spotify_id=d.spotify_album_id and held.album_id<>d.target_id
          and held.album_id<>all(d.other_ids))
      and not exists (select from catalog_media_alias a where a.alias_id=d.target_id or a.alias_id=any(d.other_ids))
      and not exists (select from unnest(array_prepend(d.target_id,d.other_ids)) checked(id)
        cross join lateral (${manualSpotifyClaim(sql`checked.id`, sql`d.spotify_album_id`)}) manual
        where manual.agrees is false or (manual.agrees and checked.id<>d.target_id)
          or ${spotifyClaimProblem(sql`checked.id`, sql`d.spotify_album_id`)} is not null)
      and not exists (select from media_item alt where alt.id=any(d.other_ids)
        and (alt.metadata->>'legacyHidden'='true' or (alt.in_library and not m.in_library)))`
}

export function availableSpotifyClaim(album: SQLWrapper, release: SQLWrapper) {
  return sql`not exists (select from (${activeSpotifyReleaseDecisions(sql`=${release}`)}) choice
    where ${album}=any(choice.other_ids))`
}

/** An explicit release choice changes routing alone. Keep the source references intact. */
export function spotifyAlbumReleaseIds(albumId?: string | SQL) {
  return sql`
    select claim.album_id, claim.spotify_id
    from (${rawSpotifyAlbumReleaseIds(albumId)}) claim
    where ${availableSpotifyClaim(sql`claim.album_id`, sql`claim.spotify_id`)}`
}

/** One row per canonical candidate after membership precedence. The write guard checks all owners. */
export function spotifyReleaseMembers(ids?: string[], forAddition = false) {
  const scope = ids ? sql`=any(${sql.param(ids)}::text[])` : undefined
  return sql`
    with claimed as (
      select distinct r.spotify_id, coalesce(a.media_item_id,r.album_id) as album_id
      from (${rawSpotifyAlbumReleaseIds(undefined, scope)}) r
      left join catalog_media_alias a on a.alias_id=r.album_id
      where r.spotify_id is not null
    ), candidates as (
      select r.*, m.in_library, m.metadata->>'legacyHidden' is not distinct from 'true' as hidden,
        d.change_id, d.target_title, bool_or(m.in_library) over (partition by r.spotify_id) as has_member,
        prior.change_id is not null and d.change_id is null as reopened
      from claimed r join media_item m on m.id=r.album_id and m.media_type='album'
      left join spotify_release_decision prior on prior.spotify_album_id=r.spotify_id
      left join (${activeSpotifyReleaseDecisions(scope, sql`select * from claimed`)}) d on d.spotify_album_id=r.spotify_id
      where d.target_id is null or d.target_id=r.album_id
    )
    select spotify_id, case when count(*)=1 then min(album_id) end as library_id,
      min(album_id) as sample_id, count(*)::int as candidate_count,
      bool_or(hidden) as hidden, bool_or(in_library) as in_library,
      min(change_id) as change_id,min(target_title) as target_title
    from candidates ${forAddition ? sql`` : sql`where reopened or in_library=has_member`}
    group by spotify_id`
}
