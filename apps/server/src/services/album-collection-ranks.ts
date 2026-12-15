import { sql, type SQL } from 'drizzle-orm'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import { playlistItem } from '@/schemas/db'
import { catalogScopeCondition } from './catalog-scope'

/** Zero marks a saved cross-list occurrence without a source position. */
export function crossListedCollectionRank(
  collectionId: SQL,
  albumId: SQL,
  provider: SQL,
) {
  return sql<number | null>`(
    select coalesce(min(o.position) filter (where o.position > 0),
      case when count(*) > 0 then 0 end)
    from catalog_observation o
    left join catalog_media_alias alias on alias.alias_id = o.details->>'albumId'
    where o.target_kind = 'collection'
      and o.target_id = ${collectionId}
      and o.provider = ${provider}
      and o.operation = 'album-collection-scan'
      and o.relationship_role = 'cross-listed-album'
      and coalesce(alias.media_item_id, o.details->>'albumId') = ${albumId}
  )`
}

/**
 * A directly ranked group takes precedence over an unranked occurrence of the
 * same typed provider group. Keep both stored memberships and their evidence.
 */
export function visibleRankedCollectionMember(
  scope: CatalogScopeQuery,
  collectionId?: SQL,
) {
  const visibleRankedAlbum = catalogScopeCondition(
    sql`ranked_album.id`,
    sql`ranked_album.in_library`,
    scope,
  )
  return sql<boolean>`(
    ${playlistItem.position} <> 0
    or ${playlistItem.musicBrainzCoreSnapshotId} is not null
    or ${playlistItem.musicBrainzSeriesRunId} is not null
    or (${playlistItem.playlistId}, ${playlistItem.mediaItemId}) not in (
      with ranked_groups as (
        select ranked.playlist_id, direct.provider,
          direct.details#>>'{source,referenceType}' reference_type,
          direct.details#>>'{source,groupId}' group_id
        from catalog_observation direct
        join playlist_item ranked on ranked.playlist_id = direct.subject_id
          and ranked.media_item_id = direct.media_item_id
          and ranked.position = direct.position
        join media_item ranked_album on ranked_album.id = ranked.media_item_id
        where direct.subject_kind = 'collection'
          ${collectionId ? sql`and direct.subject_id = ${collectionId}` : sql``}
          and direct.operation = 'album-collection-scan'
          and direct.relationship_role = 'collection-member'
          and direct.position > 0
          and direct.details#>>'{source,referenceType}' is not null
          and direct.details#>>'{source,groupId}' is not null
          and ranked_album.media_type = 'album'
          and ranked_album.metadata->>'legacyHidden' is distinct from 'true'
          and ${visibleRankedAlbum}
      ), ranked_keys as (
        -- Build the typed keys once so a large collection does not compare every ranked and cross-listed row.
        select jsonb_object_agg(
          jsonb_build_array(playlist_id, provider, reference_type, group_id)::text,
          true
        ) keys
        from ranked_groups
      ), cross_listed_groups as (
        select member.playlist_id, member.media_item_id, cross_listed.provider,
          cross_group.reference_type, cross_group.group_id
        from catalog_observation cross_listed
        left join catalog_media_alias alias
          on alias.alias_id = cross_listed.details->>'albumId'
        join playlist_item member on member.playlist_id = cross_listed.target_id
          and member.media_item_id = coalesce(alias.media_item_id, cross_listed.details->>'albumId')
        join lateral (
          select cross_listed.details->>'referenceType' reference_type,
            cross_listed.details->>'groupId' group_id
          union all
          -- Old cross-list records can recover the type from the same saved source response.
          select origin.details#>>'{source,referenceType}', origin.details#>>'{source,groupId}'
          from catalog_observation origin
          where cross_listed.details->>'referenceType' is null
            and cross_listed.details->>'groupId' is null
            and origin.subject_kind = cross_listed.subject_kind
            and origin.subject_id = cross_listed.subject_id
            and origin.operation = cross_listed.operation
            and origin.provider = cross_listed.provider
            and origin.job_id = cross_listed.job_id
            and origin.response_id = cross_listed.response_id
            and origin.relationship_role = 'collection-member'
            and origin.media_item_id = member.media_item_id
            and origin.details->'collections' @> jsonb_build_array(
              jsonb_build_object('externalId', cross_listed.details->>'externalId'))
        ) cross_group on true
        where member.position = 0
          and cross_listed.target_kind = 'collection'
          ${collectionId ? sql`and cross_listed.target_id = ${collectionId}` : sql``}
          and cross_listed.target_id in (select playlist_id from ranked_groups)
          and cross_listed.operation = 'album-collection-scan'
          and cross_listed.relationship_role = 'cross-listed-album'
          and coalesce(cross_listed.position, 0) = 0
      )
      select member.playlist_id, member.media_item_id
      from playlist_item member
      join provider_reference reference on reference.media_item_id = member.media_item_id
      where member.position = 0
        ${collectionId ? sql`and member.playlist_id = ${collectionId}` : sql``}
        and member.playlist_id in (select playlist_id from ranked_groups)
        and (select keys from ranked_keys) ? jsonb_build_array(
          member.playlist_id, reference.provider, reference.reference_type, reference.external_id
        )::text
        and reference.metadata->>'rejected' is distinct from 'true'
        and reference.metadata->>'superseded' is distinct from 'true'
        and reference.metadata->>'verified' is distinct from 'false'
      union all
      select cross_listed.playlist_id, cross_listed.media_item_id
      from cross_listed_groups cross_listed
      where (select keys from ranked_keys) ? jsonb_build_array(
        cross_listed.playlist_id, cross_listed.provider, cross_listed.reference_type, cross_listed.group_id
      )::text
        and not exists (
          select 1 from provider_reference rejected
          where rejected.media_item_id = cross_listed.media_item_id
            and rejected.provider = cross_listed.provider
            and rejected.reference_type = cross_listed.reference_type
            and rejected.external_id = cross_listed.group_id
            and (rejected.metadata->>'rejected' = 'true'
              or rejected.metadata->>'superseded' = 'true'
              or rejected.metadata->>'verified' = 'false')
        )
    )
  )`
}
