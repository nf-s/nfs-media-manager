import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { PluginReferenceSchema } from '@repo/media-plugin-sdk'
import { db } from '@/lib/db'
import {
  isRecordingMbidReference,
  recordingMbidCandidates,
} from './effective-recording-mbid'
import { coreReadFailed, discoveryReader } from './catalog-core-discoveries'
import {
  coreProvider,
  matchCoreIdentity,
  type CoreKind,
} from './musicbrainz-core-match'
import { persistAutomaticCoreMatch } from './musicbrainz-core-state'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const refs = PluginReferenceSchema.array()
const rowSchema = z.object({
  id: z.string(),
  title: z.string(),
  names: z.array(z.string()),
  refs,
  duration: z.number().nullable(),
  date: z.string().nullable(),
})

async function readInputs(
  tx: Transaction,
  kind: CoreKind,
  ids: readonly string[],
  gapsOnly: boolean,
) {
  const selected = sql.param([...ids])
  // Stored recording IDs use the same manual choices and trusted sources as
  // Track Sources. Pass conflicting automatic IDs together so Core must
  // corroborate them before it can identify the recording.
  const trackRecordingIds =
    kind === 'track'
      ? sql`
    union all select distinct 'musicbrainz','recording',r.external_id,null::jsonb,false from (
      select c.external_id, dense_rank() over(order by c.manual desc,
        case when c.manual then c.precedence end,
        case when c.manual then c.updated_at end desc,
        case when c.manual then c.provider end,
        case when c.manual then c.external_id end) as choice
      from (${recordingMbidCandidates(sql`m.id`, { includeCore: false })}) c
    ) r where r.choice=1`
      : sql``
  // Select a bounded page of addresses first. Filtering the whole library for
  // the next eligible gap can scan arbitrarily far on a nearly finished run.
  const covered = gapsOnly
    ? sql`or (
    c.evidence @> jsonb_build_object('identities',jsonb_build_array(jsonb_build_object('provider','spotify','referenceType',${kind}::text)))
    and c.evidence @> jsonb_build_object('identities',jsonb_build_array(jsonb_build_object('provider','tidal','referenceType',${kind}::text))))`
    : sql``
  const query =
    kind === 'artist'
      ? sql`
    select a.id,a.name as title,'{}'::text[] as names,null::int duration,null::text date,
      coalesce((select jsonb_agg(jsonb_build_object('referenceType','artist','externalId',p.external,
        'metadata',jsonb_build_object('sourceProvider',p.provider)))
        from (
          select a.catalog_provider as provider,a.catalog_external_id as external
          union select cs.provider,s.normalized_data->>'externalId' from artist_provider_current_state cs
            join artist_provider_snapshot s on cs.latest_snapshot_id=s.id where cs.artist_id=a.id and cs.provider<>${coreProvider}
        ) p where p.external is not null and p.external<>''),'[]') refs
    from artist a where a.id=any(${selected}::text[]) and a.merged_into_id is null
      and not exists(select from musicbrainz_core_match c where c.artist_id=a.id and (c.status in ('dismissed','manual') ${covered}))`
      : sql`
    select m.id,m.title,to_char(m.release_date,'YYYY-MM-DD') as date,t.duration_sec as duration,
      array(select a.name from media_credit c join artist a on a.id=c.artist_id
        where c.media_item_id=m.id and c.role='artist' order by c.billing_order,a.id) as names,
      coalesce((select jsonb_agg(jsonb_build_object('referenceType',r.ref,'externalId',r.value,'isPrimary',r.is_primary,'metadata',
        coalesce(r.metadata,'{}'::jsonb)||jsonb_build_object('sourceProvider',r.provider))) from (
          select r.provider,r.reference_type as ref,r.external_id as value,r.metadata,r.is_primary from provider_reference r
            where r.media_item_id=m.id and r.provider<>${coreProvider}
            and r.metadata->>'superseded' is distinct from 'true'
            ${kind === 'track' ? sql`and not (${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)})` : sql``}
            and not exists (select from provider_reference_override o where o.media_item_id=m.id
              and o.provider=r.provider and (o.reference_type=r.reference_type or
                (o.provider='musicbrainz' and o.reference_type in ('release','release-group') and r.reference_type in ('release','release-group'))))
          union all select o.provider,o.ref,o.external,'{}'::jsonb,false from (
            select distinct on (provider, family) provider,reference_type as ref,external_id as external from (
              select *,case when provider='musicbrainz' and reference_type in ('release','release-group')
                then 'mb-album' else reference_type end as family from provider_reference_override where media_item_id=m.id
            ) choices order by provider,family,created_at desc,id desc
          ) o ${kind === 'track' ? sql`where not (${isRecordingMbidReference(sql`o.provider`, sql`o.ref`)})` : sql``}
          union all select 'spotify','track',t.spotify_track_id,null::jsonb,false
          union all select 'spotify','album',${spotifyAlbumIdSql(sql`al.spotify_url`)},null::jsonb,false
          union all select 'library','isrc',t.isrc,null::jsonb,false
          ${trackRecordingIds}
        ) r where r.value is not null and r.value<>''),'[]') as refs
    from media_item m left join album al on al.media_item_id=m.id left join library_track t on t.media_item_id=m.id
    where m.id=any(${selected}::text[]) and m.media_type=${kind} and m.metadata->>'legacyHidden' is distinct from 'true'
      and not exists(select from musicbrainz_core_match c where c.media_item_id=m.id and (c.status in ('dismissed','manual') ${covered}))`
  return rowSchema.array().parse((await tx.execute(query)).rows)
}

export async function matchStoredCoreItems(
  tx: Transaction,
  kind: CoreKind,
  ids: readonly string[],
  options: {
    apply: boolean
    jobId?: string
    requireReader?: boolean
    lookup?: NonNullable<ReturnType<typeof discoveryReader>>
  },
) {
  const lookup = options.lookup ?? discoveryReader(tx, kind)
  if (!ids.length || !lookup) {
    if (ids.length && options.requireReader)
      throw new Error('The MusicBrainz Core catalogue is not configured.')
    return 0
  }
  const rows = await readInputs(tx, kind, ids, options.requireReader === true)
  const results = await Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      match: await matchCoreIdentity(
        {
          kind,
          title: row.title,
          artists: row.names,
          references: row.refs,
          durationSec: row.duration ?? undefined,
          releaseDate: row.date ?? undefined,
        },
        lookup,
      ),
    })),
  )
  if (options.requireReader && coreReadFailed(tx))
    throw new Error('The Core catalogue range is unavailable. Retry this page.')
  const persist = async (writer: Transaction) => {
    let count = 0
    for (const { id, match } of results) {
      if (
        match &&
        (await persistAutomaticCoreMatch(
          writer,
          { kind, id },
          match,
          options.jobId,
        ))
      )
        count++
    }
    return count
  }
  if (options.apply) return persist(tx)
  // Exercise the same conflict and idempotency checks as apply. Roll the page
  // back to a savepoint before returning its count.
  const dryRunComplete = new Error('Core backfill dry run complete')
  let matched = 0
  try {
    await tx.transaction(async (preview) => {
      matched = await persist(preview)
      throw dryRunComplete
    })
  } catch (error) {
    if (error !== dryRunComplete) throw error
  }
  return matched
}

export const CoreBackfillPageSchema = z.object({
  kind: z.enum(['album', 'track', 'artist']),
  limit: z.number().int().min(1).max(100),
  after: z.string().optional(),
  apply: z.boolean().default(false),
})
/** One page per invocation. Restart with the last successfully committed cursor. */
export async function backfillCorePage(
  input: z.infer<typeof CoreBackfillPageSchema>,
) {
  const { kind, limit, after, apply } = CoreBackfillPageSchema.parse(input)
  return db.transaction(async (tx) => {
    const page =
      kind === 'artist'
        ? sql`
      select a.id from artist a where a.id>${after ?? ''} and a.merged_into_id is null
      and (a.catalog_provider in ('musicbrainz','tidal','spotify') or exists(select from media_credit c
        join media_item m on m.id=c.media_item_id where c.artist_id=a.id and c.role='artist' and m.media_type in ('album','track'))
        or exists(select from catalog_observation o where o.target_kind='artist' and o.target_id=a.id))
      order by a.id limit ${limit}`
        : sql`
      select m.id from media_item m where m.id>${after ?? ''} and m.media_type=${kind}
      and m.metadata->>'legacyHidden' is distinct from 'true' order by m.id limit ${limit}`
    const ids = z
      .array(z.object({ id: z.string() }))
      .parse((await tx.execute(page)).rows)
      .map((row) => row.id)
    const matched = await matchStoredCoreItems(tx, kind, ids, {
      apply,
      requireReader: true,
    })
    return {
      kind,
      inspected: ids.length,
      matched,
      apply,
      next: ids.length === limit ? ids.at(-1) : null,
    }
  })
}
