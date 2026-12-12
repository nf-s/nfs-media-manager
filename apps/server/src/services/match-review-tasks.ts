import { sql } from 'drizzle-orm'
import {
  isInteractiveSpotifyTrackSearchResponse,
  spotifyInteractiveSearchMetadata,
} from '@/lib/spotify-interactive-search'
import { providerSnapshot } from '@/schemas/db'
import type { NeedsMatchQuery } from '@repo/schemas/find-match'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { TIDAL_TRACK_MATCH_TASK } from '@repo/schemas/tidal'

/** Older scans kept reviewed groups as observations, and unlinked Discogs rows only on the published page. */
export function previousScanReviews() {
  return sql`with members as (
   select o.id key,p.id source_id,p.name,p.catalog_provider provider,o.job_id,o.observed_at,
     o.details#>>'{source,groupId}' source_key,o.details payload,o.position,o.media_item_id previous_id
   from catalog_observation o join playlist p on p.id=o.subject_id
   join playlist_item i on i.playlist_id=p.id and not i.admits_to_library and i.media_item_id=o.media_item_id
   where p.kind='collection' and p.catalog_provider is not null and p.catalog_provider<>'discogs'
     and o.subject_kind='collection' and o.operation='album-collection-scan' and o.relationship_role='collection-member'
     and o.details->>'needsReview'='true' and o.position=i.position
     and not exists(select from catalog_observation newer where newer.subject_kind='collection'
       and newer.subject_id=p.id and newer.operation='album-collection-scan' and newer.media_item_id=o.media_item_id
       and newer.relationship_role='collection-member' and (newer.observed_at,newer.id)>(o.observed_at,o.id))
   union all
   select page.response_id||':'||item.ordinality,p.id,p.name,p.catalog_provider,page.scan_id,p.checked_at,
     item.value->>'externalId',item.value,coalesce((item.value->>'position')::int,item.ordinality::int),null
   from playlist p join album_collection_scan_page page on page.scan_id=p.snapshot_id and page.page=1
   cross join lateral jsonb_array_elements(page.payload->'groups') with ordinality item(value,ordinality)
   where p.kind='collection' and p.catalog_provider='discogs' and page.payload->>'referenceType'='discogs-list-item'
    and not exists(select from catalog_observation o join playlist_item i on i.playlist_id=p.id and i.media_item_id=o.media_item_id
      where o.subject_kind='collection' and o.subject_id=p.id and o.operation='album-collection-scan' and o.response_id=page.response_id
       and o.details->>'sourceItem'=item.value->>'externalId')
 )
 select 'scan:'||md5(key) id,source_id,source_key,name,provider,job_id,observed_at,position,previous_id,
   jsonb_build_object('title',payload->>'title','credits',coalesce(payload->'artists','[]'::jsonb),'year',payload->'year') identity,
   coalesce(payload->>'reason','no-match') reason,coalesce(payload->'candidates','[]'::jsonb) candidates
 from members m where source_key is not null and not exists(select from match_review_item r
   where r.step='collection-member' and r.source_id=m.source_id and r.source_key=m.source_key)`
}

/** Project each feature's current state before applying the common search, ordering and limit. */
export function taskLookups(
  kind: NeedsMatchQuery['kind'],
  userId: string | null,
) {
  const saved = sql`
 select r.id, r.identity->>'title' title, r.job_id, r.provider, r.observed_at created_at,
 r.reason, jsonb_array_length(r.candidates) candidate_count, r.step,
 r.source_id, r.revision, r.identity, r.candidates, coalesce(p.name,i.title,m.title) source_name
 from match_review_item r
 left join playlist p on p.id=r.source_id and r.step='collection-member'
 left join subscription_item i on i.id=r.source_id and r.step='mix-billing'
 left join media_item m on m.id=r.source_id and m.in_library and r.step in ('film-person','film-collection')
 where r.library=${kind} and r.target_id is null and
   (case when r.step='id-pass' then
      (case when r.library='artist' then exists(select from artist a where a.id=r.source_id and a.merged_into_id is null)
       else exists(select from media_item m where m.id=r.source_id and m.in_library) end)
      and not exists(select from musicbrainz_core_match core where core.status in ('manual','dismissed') and
        (case when r.library='artist' then core.artist_id else core.media_item_id end)=r.source_id)
    when r.step='mix-billing' then i.id is not null
    when r.step in ('film-person','film-collection') then m.id is not null
    when r.step='collection-member' then p.id is not null else true end)`
  if (kind === 'album')
    return sql`${saved}
 union all
 select id,identity->>'title',job_id,provider,observed_at,reason,jsonb_array_length(candidates),'collection-member',source_id,id,identity,candidates,name
 from (${previousScanReviews()}) prior
 union all
 select 'series:'||s.id||':'||m.relation_id,m.title,null,'musicbrainz',null,'unlinked-member',0,'series-member',
 s.id,s.revision||':'||m.entity_id,jsonb_build_object('title',m.title,'credits',case when m.artist_credit is null then '[]'::jsonb else jsonb_build_array(m.artist_credit) end,'year',null),
 '[]'::jsonb,s.name
 from typed_series_member m join musicbrainz_series s on s.id=m.series_id
 where m.entity_type in ('release','release_group') and m.album_id is null
 union all
 select 'tie:'||md5(jsonb_build_array(l.artist_key,l.album_key)::text),n.album_name,null,'lastfm',l.updated_at,
 'several-exact-albums',jsonb_array_length(l.candidate_ids),'scrobble-album-link','', '',
 jsonb_build_object('title',n.album_name,'credits',jsonb_build_array(n.artist_name),'year',null),
 (select jsonb_agg(jsonb_build_object('id',id) order by ord) from jsonb_array_elements_text(l.candidate_ids) with ordinality items(id,ord) where ord<=50),null
 from lastfm_album_link l join lateral (
   select artist_name,album_name from lastfm_scrobble s where s.username=l.username and s.artist_key=l.artist_key
   and s.album_key=l.album_key and s.album_name is not null order by s.listened_at desc limit 1
 ) n on true where l.source='auto' and l.album_media_item_id is null and jsonb_array_length(l.candidate_ids)>1`
  if (kind !== 'track') return saved
  const interactive =
    userId === null
      ? sql``
      : sql`
    union all select media_item_id,'spotify',null,id,created_at,created_at,
      case when jsonb_typeof(normalized_data->'candidates')='array' then 'succeeded' else 'failed' end,
      jsonb_build_object('task',${SPOTIFY_TRACK_SEARCH_TASK}::text,
         'resultCount',case when jsonb_typeof(normalized_data->'candidates')='array' then jsonb_array_length(normalized_data->'candidates') end,
         'acceptedTrackId',normalized_data->>'acceptedTrackId','acceptedSpotifyTrackId',normalized_data->>'acceptedSpotifyTrackId')
      from ${providerSnapshot} where ${isInteractiveSpotifyTrackSearchResponse}
      and normalized_data->>'ownerKey'=${spotifyInteractiveSearchMetadata(userId).ownerKey} and media_item_id is not null`
  return sql`${saved}
 union all
 select m.id,m.title,j.id,j.provider,coalesce(j.finished_at,j.created_at),
 case when j.provider='tidal' then 'several-matches'
   when j.options->>'resultCount'='0' then 'no-results' else 'not-linked' end,
 case when coalesce(j.options->>'candidateCount',j.options->>'resultCount') ~ '^[0-9]{1,6}$'
   then coalesce(j.options->>'candidateCount',j.options->>'resultCount')::integer else 0 end,
 j.options->>'task',m.id,j.receipt_id,null,null,null
 from (select distinct on (track_id,provider) * from (
   select options->>'trackId' track_id,provider,id,id receipt_id,created_at,finished_at,status::text,options
   from scrape_job where (provider='spotify' and options->>'task'=${SPOTIFY_TRACK_SEARCH_TASK}
     and requested_by_user_id is not distinct from ${userId})
     or (provider='tidal' and options->>'task'=${TIDAL_TRACK_MATCH_TASK})
   ${interactive}
   ) attempts order by track_id,provider,created_at desc,receipt_id desc) j
 join media_item m on m.id=j.track_id
 join library_track t on t.media_item_id=m.id
 where m.in_library and m.metadata->>'legacyHidden' is distinct from 'true' and j.status='succeeded'
 and ((j.provider='spotify' and t.spotify_track_id is null and j.options->>'acceptedTrackId' is null and j.options->>'acceptedSpotifyTrackId' is null)
 or (j.provider='tidal' and j.options->>'reason'='ambiguous' and j.options->>'acceptedTidalTrackId' is null
 and not exists(select from provider_reference ref where ref.media_item_id=m.id and ref.provider='tidal' and ref.reference_type='track')))
 union all
 select m.id,m.title,max(c.scrape_job_id),'sonovault',max(c.found_at),'pending',count(*)::int,'sonovault-track',m.id,'',null,null,null
 from sonovault_track_candidate c join media_item m on m.id=c.media_item_id
 where c.status='pending' and m.in_library group by m.id
 union all
 select m.id,m.title,null,'lastfm',null,'several-exact-tracks',cardinality(s.candidate_ids),'scrobble-track-match',m.id,jsonb_build_object('artistKey',s.artist_key,'trackKey',s.track_key)::text,null,
 (select jsonb_agg(jsonb_build_object('id',candidate_id) order by ord)
    from unnest(s.candidate_ids[1:50]) with ordinality ids(candidate_id,ord)),s.artist_key||' · '||s.track_key
 from lastfm_track_source s join media_item m on m.id=s.track_media_item_id
 where cardinality(s.candidate_ids)>1 and not s.manually_matched and m.in_library`
}
