import { sql, type SQL } from 'drizzle-orm'
import {
  album,
  film,
  mediaItem,
  playlist,
  playlistItem,
  providerCurrentState,
  providerSnapshot,
} from '@/schemas/db'

function sourceEntries(value: SQL) {
  return sql`jsonb_array_elements(case when jsonb_typeof(${value}) = 'array'
    then ${value} else '[]'::jsonb end)`
}

/** Read each provider's saved claims once, then match them to visible memberships. */
export function memberCollectionSource(
  mediaType: 'album' | 'film',
  provider: string,
  collectionIds?: readonly string[],
) {
  const detail = mediaType === 'album' ? album : film
  const key = `plugin.${provider}.details`
  const metadata = sql`coalesce(item.metadata->${key}, detail.metadata->${key})->'collections'`
  const visible = sql`item.media_type = ${mediaType}
    and item.metadata->>'legacyHidden' is distinct from 'true'`
  const scope = collectionIds
    ? sql`target.id = any(${sql.param(collectionIds)}::text[])`
    : sql`true`
  const scopeMemberships = collectionIds
    ? sql`selected_media as materialized (
        select distinct media_item_id from ${playlistItem}
        where playlist_id = any(${sql.param(collectionIds)}::text[])
      ),`
    : sql``
  const selectedMedia = (owner: SQL) =>
    collectionIds
      ? sql`inner join selected_media on selected_media.media_item_id = ${owner}`
      : sql``
  const memberships =
    mediaType === 'film'
      ? sql`inner join lateral (
          select playlist_id from ${playlistItem}
          where media_item_id = claims.media_item_id offset 0
        ) membership on true`
      : sql`inner join ${playlistItem} membership on membership.media_item_id = claims.media_item_id`
  const savedClaims = [providerCurrentState, providerSnapshot].map(
    (table) => sql`
      select stored.media_item_id, lower(entry.value->>'name'),
        entry.value->>'externalId', true
      from ${table} stored
      ${selectedMedia(sql`stored.media_item_id`)}
      cross join lateral ${sourceEntries(sql`stored.normalized_data->'playlists'`)} entry
      where stored.provider = ${provider} and entry.value->>'kind' = 'collection'
    `,
  )
  return sql`${playlist.id} in (
    with ${scopeMemberships} claims(media_item_id, name, provider_id, saved) as materialized (
      select item.id, lower(entry.value->>'name'), entry.value->>'id', false
      from ${mediaItem} item
      inner join ${detail} detail on detail.media_item_id = item.id
      ${selectedMedia(sql`item.id`)}
      cross join lateral ${sourceEntries(metadata)} entry
      where ${visible}
      union all
      ${sql.join(savedClaims, sql` union all `)}
    )
    select distinct membership.playlist_id
    from claims
    ${memberships}
    inner join ${playlist} target on target.id = membership.playlist_id
    inner join ${mediaItem} item on item.id = claims.media_item_id
    inner join ${detail} detail on detail.media_item_id = item.id
    where target.kind = 'collection' and ${scope} and ${visible}
      and (claims.name = lower(target.name)
        or (claims.saved and target.catalog_provider = ${provider}
          and claims.provider_id = target.catalog_external_id))
      and (target.catalog_provider is distinct from ${provider} or target.catalog_external_id is null
        or (claims.saved and claims.provider_id is null)
        or claims.provider_id = target.catalog_external_id)
  )`
}
