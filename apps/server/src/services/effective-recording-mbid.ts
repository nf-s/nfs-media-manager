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
  return sql`${type} in ('recording', 'recording-mbid', 'musicbrainz-recording')
    and ((${provider} = 'musicbrainz' and ${type} = 'recording')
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
  mediaItemId: SQLWrapper | undefined,
  { includeCore = true }: RecordingOptions = {},
) {
  const provider = sql`r.provider`
  const referenceType = sql`r.reference_type`
  const externalId = sql`r.external_id`
  const metadata = sql`r.metadata`
  const coreId = sql`i.value->>'externalId'`
  const scoped = (column: SQLWrapper) =>
    mediaItemId ? sql`and ${column} = ${mediaItemId}` : sql``
  const overrides = mediaItemId
    ? sql`select media_item_id, external_id, updated_at from provider_reference_override
      where media_item_id = ${mediaItemId} and provider = 'musicbrainz' and reference_type = 'recording'
      order by created_at desc, id desc limit 1`
    : sql`select distinct on (media_item_id) media_item_id, external_id, updated_at
      from provider_reference_override where provider = 'musicbrainz' and reference_type = 'recording'
      order by media_item_id, created_at desc, id desc`
  // Collapse repeated plays before the whole-library join. Keep each distinct
  // MBID for a name so conflicting scrobble evidence still reaches the track.
  const listening = mediaItemId
    ? sql`select l.track_media_item_id as media_item_id, min(lower(btrim(s.track_mbid))) as external_id,
        max(s.created_at) as updated_at
      from lastfm_track_source l
      join lastfm_scrobble s using (username, artist_key, track_key)
      where s.track_mbid is not null and ${validMbid(sql`s.track_mbid`)}
        and l.track_media_item_id = ${mediaItemId}
      group by l.track_media_item_id
      having count(distinct lower(btrim(s.track_mbid))) = 1`
    : sql`with recordings as materialized (
        select username, artist_key, track_key, lower(btrim(track_mbid)) as external_id,
          max(created_at) as updated_at, ${validMbid(sql`track_mbid`)} as valid
        from lastfm_scrobble
        where track_mbid is not null
        group by username, artist_key, track_key, track_mbid
      )
      select l.track_media_item_id as media_item_id,
        min(s.external_id) filter (where s.valid) as external_id,
        max(s.updated_at) filter (where s.valid) as updated_at
      from recordings s join lastfm_track_source l using (username, artist_key, track_key)
      group by l.track_media_item_id
      having min(s.external_id) filter (where s.valid) = max(s.external_id) filter (where s.valid)`
  const rejectedListening = sql`select r.media_item_id, lower(btrim(r.external_id)) as external_id
    from provider_reference r where r.provider = 'lastfm' and r.reference_type = 'recording-mbid'
      and not ${acceptedRecordingReference(metadata, provider)} ${scoped(sql`r.media_item_id`)}`
  const acceptedListening = sql`
    ${mediaItemId ? sql`` : sql`with rejected_listening as materialized (${rejectedListening})`}
    select s.media_item_id, s.external_id, s.updated_at from (${listening}) s
    where not exists (
      select from ${mediaItemId ? sql`(${rejectedListening})` : sql`rejected_listening`} r
      where r.media_item_id = s.media_item_id and r.external_id = s.external_id
    )`
  return sql`
    select o.media_item_id, lower(btrim(o.external_id)) as external_id, 'musicbrainz' as provider,
      true as manual, o.updated_at, 0 as precedence
    from (${overrides}) o
    where ${validMbid(sql`o.external_id`)}
    union all
    select r.media_item_id, lower(btrim(r.external_id)), r.provider,
      r.provider = 'musicbrainz' and coalesce(r.metadata->>'manualOverride' = 'true', false),
      r.updated_at,
      case when r.provider = 'musicbrainz' and r.metadata->>'manualOverride' = 'true' then 0
        when r.provider = 'musicbrainz' then 2 else 3 end
    from provider_reference r
    where ${isRecordingMbidReference(provider, referenceType)} ${scoped(sql`r.media_item_id`)}
      and ${validMbid(externalId)} and ${acceptedRecordingReference(metadata, provider)}
    ${
      includeCore
        ? sql`union all
    select c.media_item_id, min(lower(btrim(${coreId}))), ${coreProvider}, c.status = 'manual', c.updated_at,
      case when c.status = 'manual' then 1 else 4 end
    from musicbrainz_core_match c
    cross join lateral jsonb_array_elements(c.evidence->'identities') i(value)
    where c.media_item_id is not null and c.status in ('automatic', 'manual') ${scoped(sql`c.media_item_id`)}
      and i.value->>'provider' = 'musicbrainz' and i.value->>'referenceType' = 'recording'
      and ${validMbid(coreId)}
      and not exists (
        select from provider_reference r
        where r.media_item_id = c.media_item_id and r.provider = ${coreProvider}
          and r.reference_type = 'recording' and lower(btrim(r.external_id)) = lower(btrim(${coreId}))
          and not ${acceptedRecordingReference(metadata, provider)}
      )
    group by c.media_item_id, c.status, c.updated_at
    having count(distinct lower(btrim(${coreId}))) = 1`
        : sql``
    }
    union all
    select s.media_item_id, s.external_id, 'lastfm', false, s.updated_at, 5
    from (${acceptedListening}) s`
}

function effectiveRecordingEvidence(
  mediaItemId: SQLWrapper | undefined,
  { provider, ...options }: RecordingOptions & { provider?: string },
) {
  const candidates = recordingMbidCandidates(mediaItemId, options)
  const redirects =
    options.includeCore === false
      ? sql``
      : sql`, redirects as (
      select distinct c.media_item_id, proof.value->>'externalId' as alias, proof.value->>'canonicalId' as canonical
      from musicbrainz_core_match c
      cross join lateral jsonb_array_elements(c.evidence->'redirects') proof(value)
      where c.status in ('automatic','manual')
        ${mediaItemId ? sql`and c.media_item_id=${mediaItemId}` : sql``}
        and proof.value->>'referenceType'='recording'
        and exists (select from candidates known where known.provider=${coreProvider}
          and known.media_item_id=c.media_item_id
          and known.external_id=proof.value->>'canonicalId')
    )`
  const canonical =
    options.includeCore === false
      ? sql`external_id`
      : sql`coalesce(redirects.canonical, evidence.external_id)`
  return sql`with candidates as (${candidates})${redirects}, effective as (
      select evidence.media_item_id, ${canonical} as external_id, evidence.provider, manual, updated_at, precedence
      from candidates evidence
      ${
        options.includeCore === false
          ? sql``
          : sql`left join redirects on redirects.media_item_id=evidence.media_item_id
        and redirects.alias=evidence.external_id`
      }
      ${provider ? sql`where evidence.provider=${provider}` : sql``}
    )`
}

/** A current explicit choice takes precedence; automatic evidence must agree. */
export function effectiveRecordingIdentity(
  mediaItemId: SQLWrapper,
  options: RecordingOptions & { provider?: string } = {},
) {
  return sql`(
    ${effectiveRecordingEvidence(mediaItemId, options)}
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

/** Keep conflicting automatic IDs for the local resolver to check for redirects. */
export function effectiveRecordingLookupIds(mediaItemId: SQLWrapper) {
  return sql`array(
    ${effectiveRecordingEvidence(mediaItemId, {})}, preferred as (
      select external_id from effective where manual
      order by precedence, updated_at desc, provider, external_id limit 1
    )
    select external_id from preferred
    union select external_id from effective where not exists (select from preferred)
    order by external_id limit 10
  )`
}

/** Resolve the same effective recording identity for each item in one pass. */
export function mediaIdsByEffectiveRecording() {
  return sql`${effectiveRecordingEvidence(undefined, {})}, agreeing as (
    select media_item_id from effective group by media_item_id
    having min(external_id) = max(external_id)
  ) select distinct on (e.media_item_id) e.media_item_id as id, e.external_id, e.manual
  from effective e left join agreeing a using (media_item_id)
  where e.manual or a.media_item_id is not null
  order by e.media_item_id,e.precedence,e.updated_at desc,e.provider,e.external_id`
}

/** Evaluate whole-library membership together, using the same evidence as point lookups. */
export function mediaIdsWithEffectiveRecording() {
  return sql`${effectiveRecordingEvidence(undefined, {})}
    select media_item_id as id from effective
    group by media_item_id
    having bool_or(manual) or min(external_id) = max(external_id)`
}
