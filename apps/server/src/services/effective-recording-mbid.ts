import { sql, type SQLWrapper } from 'drizzle-orm'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import { coreProvider } from '@/lib/musicbrainz-reference-identities'

type RecordingOptions = { includeCore?: boolean }

function validMbid(value: SQLWrapper) {
  return sql`btrim(${value}) ~* ${musicBrainzIdPattern.source}`
}

export function isRecordingMbidReference(
  provider: SQLWrapper,
  type: SQLWrapper,
) {
  return sql`((${provider} = 'musicbrainz' and ${type} = 'recording')
    or (${provider} = 'lastfm' and ${type} = 'recording-mbid')
    or (${provider} <> ${coreProvider} and ${type} = 'musicbrainz-recording'))`
}

export function acceptedRecordingReference(
  metadata: SQLWrapper,
  provider: SQLWrapper,
) {
  return sql`(${metadata}->>'verified' is distinct from 'false'
    and (${provider} <> 'sonovault' or ${metadata}->'verified' = 'true'::jsonb)
    and ${metadata}->>'rejected' is distinct from 'true'
    and ${metadata}->>'superseded' is distinct from 'true'
    and ${metadata}->>'inferredByCore' is distinct from 'true')`
}

/** A stored Core reference is evidence only while its recorded match is accepted. */
export function recordingMbidCandidates(
  mediaItemId: SQLWrapper,
  { includeCore = true }: RecordingOptions = {},
) {
  const provider = sql`r.provider`
  const referenceType = sql`r.reference_type`
  const externalId = sql`r.external_id`
  const metadata = sql`r.metadata`
  const coreId = sql`i.value->>'externalId'`
  return sql`
    select lower(btrim(o.external_id)) as external_id, 'musicbrainz' as provider,
      true as manual, o.updated_at, 0 as precedence
    from (
      select external_id, updated_at from provider_reference_override
      where media_item_id = ${mediaItemId} and provider = 'musicbrainz' and reference_type = 'recording'
      order by created_at desc, id desc limit 1
    ) o
    where ${validMbid(sql`o.external_id`)}
    union all
    select lower(btrim(r.external_id)), r.provider,
      r.provider = 'musicbrainz' and coalesce(r.metadata->>'manualOverride' = 'true', false),
      r.updated_at,
      case when r.provider = 'musicbrainz' and r.metadata->>'manualOverride' = 'true' then 0
        when r.provider = 'musicbrainz' then 2 else 3 end
    from provider_reference r
    where r.media_item_id = ${mediaItemId} and ${isRecordingMbidReference(provider, referenceType)}
      and ${validMbid(externalId)} and ${acceptedRecordingReference(metadata, provider)}
    ${
      includeCore
        ? sql`union all
    select min(lower(btrim(${coreId}))), ${coreProvider}, c.status = 'manual', c.updated_at,
      case when c.status = 'manual' then 1 else 4 end
    from musicbrainz_core_match c
    cross join lateral jsonb_array_elements(c.evidence->'identities') i(value)
    where c.media_item_id = ${mediaItemId} and c.status in ('automatic', 'manual')
      and i.value->>'provider' = 'musicbrainz' and i.value->>'referenceType' = 'recording'
      and ${validMbid(coreId)}
      and not exists (
        select from provider_reference r
        where r.media_item_id = c.media_item_id and r.provider = ${coreProvider}
          and r.reference_type = 'recording' and lower(btrim(r.external_id)) = lower(btrim(${coreId}))
          and not ${acceptedRecordingReference(metadata, provider)}
      )
    group by c.status, c.updated_at
    having count(distinct lower(btrim(${coreId}))) = 1`
        : sql``
    }
    union all
    select s.external_id, 'lastfm', false, s.updated_at, 5
    from (
      select min(lower(btrim(s.track_mbid))) as external_id, max(s.created_at) as updated_at
      from lastfm_track_source l
      join lastfm_scrobble s using (username, artist_key, track_key)
      where l.track_media_item_id = ${mediaItemId} and ${validMbid(sql`s.track_mbid`)}
      having count(distinct lower(btrim(s.track_mbid))) = 1
    ) s
    where not exists (
      select from provider_reference r
      where r.media_item_id = ${mediaItemId} and r.provider = 'lastfm'
        and r.reference_type = 'recording-mbid' and lower(btrim(r.external_id)) = s.external_id
        and not ${acceptedRecordingReference(metadata, provider)}
    )`
}

/** A current explicit choice takes precedence; automatic evidence must agree. */
export function effectiveRecordingIdentity(
  mediaItemId: SQLWrapper,
  { provider, ...options }: RecordingOptions & { provider?: string } = {},
) {
  const candidates = recordingMbidCandidates(mediaItemId, options)
  const redirects =
    options.includeCore === false
      ? sql``
      : sql`, redirects as (
      select distinct proof.value->>'externalId' as alias, proof.value->>'canonicalId' as canonical
      from musicbrainz_core_match c
      cross join lateral jsonb_array_elements(c.evidence->'redirects') proof(value)
      where c.media_item_id=${mediaItemId} and c.status in ('automatic','manual')
        and proof.value->>'referenceType'='recording'
        and exists (select from candidates known where known.provider=${coreProvider}
          and known.external_id=proof.value->>'canonicalId')
    )`
  const canonical =
    options.includeCore === false
      ? sql`external_id`
      : sql`coalesce(redirects.canonical, evidence.external_id)`
  return sql`(
    with candidates as (${candidates})${redirects}, effective as (
      select ${canonical} as external_id, evidence.provider, manual, updated_at, precedence
      from candidates evidence
      ${options.includeCore === false ? sql`` : sql`left join redirects on redirects.alias=evidence.external_id`}
      ${provider ? sql`where evidence.provider=${provider}` : sql``}
    )
    select external_id, provider, manual, updated_at from effective
    where manual or (select count(distinct external_id) from effective) = 1
    order by precedence, updated_at desc, provider, external_id
    limit 1
  )`
}

export function effectiveRecordingMbid(
  mediaItemId: SQLWrapper,
  options: RecordingOptions = {},
) {
  return sql`(select external_id from ${effectiveRecordingIdentity(mediaItemId, options)} recording)`
}

/** Prefilter for whole-library queries before checking per-track consensus. */
export function recordingMbidCandidateMediaIds() {
  return sql`
    select r.media_item_id as id from provider_reference r
    where ${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)}
      and ${acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)} and ${validMbid(sql`r.external_id`)}
    union
    select media_item_id from provider_reference_override
    where provider = 'musicbrainz' and reference_type = 'recording'
    union
    select media_item_id from musicbrainz_core_match
    where media_item_id is not null and status in ('automatic', 'manual')
    union
    select l.track_media_item_id from lastfm_track_source l
    where exists (
      select from lastfm_scrobble s
      where (s.username, s.artist_key, s.track_key) = (l.username, l.artist_key, l.track_key)
        and ${validMbid(sql`s.track_mbid`)}
    )`
}
