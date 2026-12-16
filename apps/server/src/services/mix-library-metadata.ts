import { sql, type SQL } from 'drizzle-orm'
import { albumSeriesCreditKey } from '@/lib/album-series-candidate-keys'
import { visibleArtist } from './entity-relationships'
import { artistTagLabels } from './music-tags'
import { normalizedTagSql } from './tag-state'

/** Read the same billing and displayed tag sources for a page or a genre filter. */
function mixMetadataCtes(rows: SQL, lookup: 'page' | 'all' = 'page') {
  const artistTags = artistTagLabels(
    sql`select state.artist_id, state.latest_snapshot_id
    from artist_provider_current_state state
    where state.artist_id in (select artist_id from fallback_artists)`,
    lookup,
  )
  return sql`mix_rows as materialized (${rows}),
    names as materialized (
      select distinct m.id, lower(btrim(n.name)) as key from mix_rows m
      cross join lateral jsonb_array_elements_text(m.artists || to_jsonb(m.show_title)) n(name)
      where btrim(n.name) <> ''
    ), billed_keys as materialized (
      select distinct key from names
    ), identities as materialized (
      select distinct lower(btrim(billed.name)) as key, artist.id as artist_id, artist.name
      from artist billed join artist on artist.id = coalesce(billed.merged_into_id, billed.id)
      where ${albumSeriesCreditKey(sql`billed.name`)} = any(array(
        select distinct ${albumSeriesCreditKey(sql`key`)} from billed_keys))
        and lower(btrim(billed.name)) in (select key from billed_keys) and ${visibleArtist}
    ), aliases as materialized (
      select n.id,n.key,artist.id artist_id,artist.name from names n
      join match_review_item r on r.step='mix-billing' and r.source_id=n.id and r.source_key=n.key
      join artist chosen on chosen.id=r.target_id
      join artist on artist.id=coalesce(chosen.merged_into_id,chosen.id)
      where ${visibleArtist}
    ), matches as materialized (
      select * from aliases union all
      select n.id, n.key, a.artist_id, a.name
      from names n join identities a using (key)
      where not exists(select from aliases x where x.id=n.id and x.key=n.key)
    ), tracklist as (
      select distinct on (o.subject_id, o.position) o.subject_id as id, t.id as track_id
      from mix_rows m join catalog_observation o on o.subject_kind = 'subscription-item'
        and o.subject_id = m.id and o.relationship_role = 'mix-track' and o.position > 0
      join media_item t on t.id = o.media_item_id and t.media_type = 'track'
        and t.metadata->>'legacyHidden' is distinct from 'true'
      where m.tags = '[]'::jsonb
      order by o.subject_id, o.position, o.observed_at desc, o.id
    ), track_tags as materialized (
      select l.id, min(t.name) as name from tracklist l
      join track_tag tt on tt.media_item_id = l.track_id and tt.in_browse
      join tag t on t.id = tt.tag_id and not t.hidden
      group by l.id, ${normalizedTagSql(sql`t.name`)}
    ), fallback_artists as materialized (
      select distinct m.id, a.artist_id from mix_rows m
      join (select id,key,min(artist_id) as artist_id from matches
        group by id,key having count(*) = 1) a using (id)
      where m.tags = '[]'::jsonb
        and not exists (select 1 from track_tags t where t.id = m.id)
    ), inherited as (
      select id, name, 'track'::text as source from track_tags
      union all
      select f.id, min(t.name), 'artist'::text from fallback_artists f
      join (${artistTags}) t using (artist_id)
      group by f.id, t.name_key
    )`
}

/** `ids` is the already limited page, shared with the display query. */
export function mixPageMetadata(ids: SQL) {
  return sql`with ${mixMetadataCtes(sql`
      select i.id, i.tags, i.artists, s.title as show_title
      from ${ids} p join subscription_item i on i.id = p.id
      join subscription_source s on s.id = i.source_id
      where i.type in ('rinse','nts','lotradio')`)},
    credits as (
      select id, jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', artist_id, 'name', name,
        'matchedName', case when key <> lower(btrim(name)) then key end))
        order by lower(name), artist_id, key) as artists
      from matches group by id
    ), tags as (
      select id, jsonb_agg(name order by lower(name), name) as labels, min(source) as source
      from inherited group by id
    )
    select m.id, c.artists, t.labels, t.source from mix_rows m
    left join credits c using (id) left join tags t using (id)`
}

/** Only station-untagged rows need library evidence for filters and facets. */
export function inheritedMixTags(visibility?: SQL, lookup?: 'page' | 'all') {
  return sql`with ${mixMetadataCtes(
    sql`
    select i.id, i.tags, i.artists, s.title as show_title
    from subscription_item i join subscription_source s on s.id = i.source_id
    where i.type in ('rinse','nts','lotradio') and i.tags = '[]'::jsonb
    ${visibility ? sql`and (${visibility})` : sql``}`,
    lookup,
  )}
    select id, name from inherited`
}
