import { sql, type SQL } from 'drizzle-orm'
import {
  discoveryOperations,
  type CatalogScopeQuery,
} from '@repo/schemas/catalog'
import type { SeriesMemberRosterPage } from '@repo/schemas/musicbrainz-series-directory'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { albumMatchRejectionField } from './album-match-rejections'
import { catalogScopeCondition } from './catalog-scope'
import type { collectionDirectoryReader } from './collection-directory-query'
import type { SeriesExactOwners } from './musicbrainz-series-rank-matches'
import { resolvePinnedSeriesScopes } from './pinned-series-members'
import { pinnedSeriesRosterReader } from './pinned-series-roster'

const albumKind = z.enum(['release_group', 'release'])
const sourceRow = z.object({
  series_id: z.string(),
  collection_id: z.string().nullable(),
  entity_type: albumKind,
  relation_id: z.number().int().positive(),
  entity_id: z.string(),
  group_id: z.string().nullable(),
  match_title: z.string().nullable(),
  match_artist: z.string().nullable(),
  exact_owned: z.boolean().nullable(),
  exact_visible: z.boolean().nullable(),
  rank_album_ids: z.array(z.string()).nullable(),
})
const fallbackRow = z.object({
  series_id: z.string(),
  collection_id: z.string().nullable(),
  source_count: z.number().int().nonnegative(),
  revision: z.string(),
  snapshot_date: z.string(),
})
type CountInput = {
  id: string
  collectionId: string | null
  members: SeriesMemberRosterPage['members']
  page: number
}

const windowSize = 6_000
const directSeriesOccurrenceLimit = 1_000

function sourceOnlyVisible(scope: CatalogScopeQuery) {
  return (
    scope.libraryScope !== 'library' &&
    (!discoveryOperations(scope).length ||
      scope.discoverySourceMode === 'exclude')
  )
}

/** Prove the ordinary verified reference in SQL. Every competing, changed or
 * unverified claim goes back through the roster resolver. */
function exactOccurrences(scope: CatalogScopeQuery) {
  const visible = catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope)
  // Keep the reference lookup anchored to the candidate IDs, including
  // competing claims on shadow albums.
  return sql`
    , wanted as materialized (
      select distinct entity_type,entity_id,native_album_id,
        case when entity_type='release_group' then 'release-group' else 'release' end reference_type
      from candidate_rows
    ), claims as materialized (
      select w.entity_type,w.entity_id,r.media_item_id,
        r.provider in ('musicbrainz','musicbrainz-core') and r.reference_type=w.reference_type
          and r.metadata @> '{"verified":true}' and not (r.metadata ?| array['rejected','superseded','inferredByCore','collectionScanProvisional']) verified,
        ((r.provider in ('musicbrainz','musicbrainz-core') and r.reference_type='release-group')
          or (r.provider='sonovault' and r.reference_type='musicbrainz-release-group' and r.metadata->>'matchedEdition'='true')) rank_claim
      from wanted w join lateral (
        select r.media_item_id,r.provider,r.reference_type,r.metadata
        from provider_reference r where lower(btrim(r.external_id))=w.entity_id
          and r.reference_type in ('release','release-group','musicbrainz-release','musicbrainz-release-group')
          and r.reference_type=any(array[w.reference_type,'musicbrainz-'||w.reference_type])
          and r.provider in ('musicbrainz','musicbrainz-core','sonovault')
        offset 0
      ) r on true
      union all
      select w.entity_type,w.entity_id,o.media_item_id,false,
        o.reference_type='release-group' and not exists (
          select from provider_reference_override n where n.media_item_id=o.media_item_id and n.provider=o.provider
          and n.reference_type in ('release-group','release') and (n.created_at,n.id)>(o.created_at,o.id)
        )
      from wanted w
      join provider_reference_override o on o.provider='musicbrainz' and o.reference_type=w.reference_type and lower(btrim(o.external_id))=w.entity_id
      union all
      select w.entity_type,w.entity_id,c.media_item_id,false,i->>'externalId'=w.entity_id from musicbrainz_core_match c
      cross join lateral jsonb_array_elements(case when jsonb_typeof(c.evidence->'identities')='array' then c.evidence->'identities' else '[]'::jsonb end) i
      join wanted w on i->>'referenceType'=w.reference_type and lower(btrim(i->>'externalId'))=w.entity_id
      where i->>'provider'='musicbrainz'
      union all
      select w.entity_type,w.entity_id,s.media_item_id,false,false from provider_current_state s
      join wanted w on w.entity_type='release_group' and w.entity_id=lower(btrim(case when s.provider='musicbrainz' then s.payload#>>'{releaseGroup,id}' else s.payload#>>'{record,group,id}' end))
      where s.provider in ('musicbrainz','musicbrainz-core') and s.status='ready'
      union all
      select w.entity_type,w.entity_id,a.media_item_id,false,true from wanted w
      join album a on a.media_item_id=w.native_album_id
    ), rank_owners as materialized (
      select c.entity_id,array_agg(distinct c.media_item_id) album_ids
      from claims c join album a on a.media_item_id=c.media_item_id
      where c.entity_type='release_group' and c.rank_claim
        and not exists (select from catalog_media_alias r where r.alias_id=c.media_item_id)
      group by c.entity_id
    ), single_claim as materialized (
      select entity_type,entity_id,min(media_item_id) media_item_id
      from claims group by entity_type,entity_id
      having min(media_item_id)=max(media_item_id) and bool_or(verified)
    ), exact as materialized (
      select c.entity_type,c.entity_id,c.media_item_id,m.in_library owned,(${visible}) visible
      from single_claim c join media_item m on m.id=c.media_item_id join album a on a.media_item_id=m.id
      where m.media_type='album' and m.metadata->>'legacyHidden' is distinct from 'true'
        and not exists (select from catalog_media_alias r where r.alias_id=m.id)
        and not exists (select from provider_reference_override o where o.media_item_id=m.id and o.provider='musicbrainz' and o.reference_type in ('release','release-group')
          and (lower(btrim(o.external_id))<>c.entity_id or o.reference_type<>(case when c.entity_type='release_group' then 'release-group' else 'release' end)))
        and not exists (select from musicbrainz_core_match b where b.media_item_id=m.id and not coalesce((
          c.entity_type='release_group' and b.status in ('automatic','manual')
          and coalesce(b.evidence->'redirects','[]'::jsonb)='[]'::jsonb
          and b.evidence->'identities' @> jsonb_build_array(jsonb_build_object('provider','musicbrainz','referenceType','release-group','externalId',c.entity_id))
          and not exists (select from jsonb_array_elements(case when jsonb_typeof(b.evidence->'identities')='array' then b.evidence->'identities' else '[]'::jsonb end) i
            where i->>'provider'='musicbrainz' and i->>'referenceType'='release-group' and lower(btrim(i->>'externalId')) is distinct from c.entity_id)
        ),false))
        and not exists (select from provider_current_state s where s.media_item_id=m.id and s.provider in ('musicbrainz','musicbrainz-core') and s.status='ready'
          and (c.entity_type<>'release_group' or lower(btrim(case when s.provider='musicbrainz' then s.payload#>>'{releaseGroup,id}' else s.payload#>>'{record,group,id}' end)) is distinct from c.entity_id))
        and not exists (select from media_override o where o.media_item_id=m.id and o.field=${albumMatchRejectionField})
        and (c.entity_type='release_group' or not exists (select from catalog_observation o where o.media_item_id=m.id and o.operation in ('musicbrainz-core-series-import','musicbrainz-core-series-credit-recovery')))
        and not exists (
          select from provider_reference r where r.media_item_id=m.id and r.provider in ('musicbrainz','musicbrainz-core','sonovault')
            and r.reference_type in ('release','release-group','musicbrainz-release','musicbrainz-release-group')
            and (c.entity_type='release' or r.reference_type in ('release-group','musicbrainz-release-group'))
            and (lower(btrim(r.external_id))<>c.entity_id
              or (c.entity_type='release' and r.reference_type<>'release')
              or r.metadata ?| array['rejected','superseded','inferredByCore','collectionScanProvisional']
              or r.metadata->>'verified'='false')
        )
    )
    select r.series_id,r.collection_id,r.entity_type,r.relation_id,r.entity_id,r.group_id,r.match_title,r.match_artist,
      e.owned exact_owned,e.visible exact_visible,coalesce(owners.album_ids,array[]::text[]) rank_album_ids
    from candidate_rows r left join exact e on e.entity_type=r.entity_type and e.entity_id=r.entity_id
      and not exists (select from musicbrainz_series_match_veto v where v.series_id=r.series_id and v.relation_id=r.relation_id and v.group_id=r.entity_id and v.album_id=e.media_item_id)
    left join rank_owners owners on r.entity_type='release_group' and owners.entity_id=r.entity_id
  `
}

async function projectedCandidateOccurrences(
  selected: SQL,
  scope: CatalogScopeQuery,
  useDirectLookup: boolean,
) {
  const sourceVisible = sourceOnlyVisible(scope)
  const inScope = catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope)
  // Resolve small selections directly. This keeps the All page and selective
  // searches from scanning the complete local catalogue for candidate IDs.
  const direct = sql`
    select q.series_id,q.collection_id,q.entity_type,o.relation_id,o.entity_id,i.group_id,i.match_title,i.match_artist,i.native_album_id
    from requested q
    join series_album_occurrence o on q.series_id=o.series_id
    join series_album_identity i on i.entity_id=o.entity_id and i.entity_type=q.entity_type and i.mirror_commit=q.revision
    where q.occurrence_revision is not null`
  if (useDirectLookup) {
    const { rows } = await db.execute(sql`
      with requested as materialized (${selected}),
      candidate_rows as (${direct})
      select series_id,collection_id,entity_type,relation_id,entity_id,group_id,match_title,match_artist,
        null::boolean exact_owned,null::boolean exact_visible,null::text[] rank_album_ids from candidate_rows
    `)
    return z.array(sourceRow).parse(rows)
  }
  const statement = sql`
    with requested as materialized (${selected}),
    small as materialized (
      select coalesce(sum(source_count),0)<=${directSeriesOccurrenceLimit} as use_direct
      from requested where occurrence_revision is not null
    ),
    relevant as materialized (
      select m.id,m.title from media_item m join album a on a.media_item_id=m.id
      where m.media_type='album' and m.metadata->>'legacyHidden' is distinct from 'true'
        and (m.in_library or (${inScope}) is distinct from ${sourceVisible})
        and not (select use_direct from small)
    ), ids as (
      select r.reference_type in ('release-group','musicbrainz-release-group') as is_group, lower(btrim(r.external_id)) entity_id
      from relevant m join provider_reference r on r.media_item_id=m.id
      where r.reference_type in ('release','release-group','musicbrainz-release','musicbrainz-release-group')
      union all
      select o.reference_type='release-group',lower(btrim(o.external_id)) from relevant m
      join provider_reference_override o on o.media_item_id=m.id
      where o.provider='musicbrainz' and o.reference_type in ('release','release-group')
      union all
      select i->>'referenceType'='release-group',lower(btrim(i->>'externalId')) from relevant m
      join musicbrainz_core_match c on c.media_item_id=m.id
      cross join lateral jsonb_array_elements(case when jsonb_typeof(c.evidence->'identities')='array' then c.evidence->'identities' else '[]'::jsonb end) i
      where i->>'provider'='musicbrainz' and i->>'referenceType' in ('release','release-group')
      union all
      select true, lower(btrim(case when s.provider='musicbrainz' then s.payload#>>'{releaseGroup,id}' else s.payload#>>'{record,group,id}' end))
      from relevant m join provider_current_state s on s.media_item_id=m.id
      where s.provider in ('musicbrainz','musicbrainz-core') and s.status='ready'
      union all
      select true, lower(btrim(o.details->>'groupId')) from relevant m
      join catalog_observation o on o.media_item_id=m.id
      where o.operation in ('musicbrainz-core-series-import','musicbrainz-core-series-credit-recovery') and o.relationship_role='collection-member'
    ), candidate_keys as materialized (
      select distinct (case when is_group then 'release_group' else 'release' end) entity_type,entity_id
      from ids where entity_id is not null
      union
      select s.entity_type,s.entity_id from relevant m join series_album_identity s on s.native_album_id=m.id
      union
      select s.entity_type,s.entity_id from relevant m cross join lateral (
        select s.entity_type,s.entity_id from series_album_identity s
        where s.match_title is not null
          and lower(trim(regexp_replace(s.match_title,'[[:space:]]+',' ','g')))
           = lower(trim(regexp_replace(m.title,'[[:space:]]+',' ','g')))
        offset 0
      ) s
    ), candidate_rows as materialized (
      select q.series_id,q.collection_id,q.entity_type,o.relation_id,k.entity_id,i.group_id,i.match_title,i.match_artist,i.native_album_id
      from candidate_keys k
      join series_album_occurrence o on o.entity_id=k.entity_id
      join requested q on q.series_id=o.series_id and q.entity_type=k.entity_type and q.occurrence_revision is not null
      join series_album_identity i on i.entity_id=k.entity_id and i.entity_type=k.entity_type and i.mirror_commit=q.revision
      union all ${direct} and (select use_direct from small)
    ) ${exactOccurrences(scope)}
  `
  // PostgreSQL otherwise compiles the broad branch even when the cheap
  // branch handles the selection. Keep this setting local to the query.
  const { rows } = await db.transaction(
    async (tx) => {
      await tx.execute(
        sql`select set_config('jit','off',true),set_config('work_mem','16MB',true)`,
      )
      return tx.execute(statement)
    },
    { accessMode: 'read only' },
  )
  return z.array(sourceRow).parse(rows)
}

async function fallbackOccurrences(
  selected: SQL,
  read: ReturnType<typeof collectionDirectoryReader>,
) {
  const { rows } = await read((database) =>
    database.execute(sql`select series_id,collection_id,source_count,revision,snapshot_date::text
    from (${selected}) requested where occurrence_revision is null and source_count>0`),
  )
  return z.array(fallbackRow).parse(rows)
}

async function localVisibility(ids: string[], scope: CatalogScopeQuery) {
  if (!ids.length)
    return new Map<string, { owned: boolean; visible: boolean }>()
  const visible = catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope)
  const { rows } =
    await db.execute(sql`select m.id,m.in_library owned,(${visible}) visible
    from media_item m join album a on a.media_item_id=m.id
    where m.id=any(${sql.param(ids)}::text[]) and m.media_type='album' and m.metadata->>'legacyHidden' is distinct from 'true'`)
  return new Map(
    z
      .array(
        z.object({ id: z.string(), owned: z.boolean(), visible: z.boolean() }),
      )
      .parse(rows)
      .map((row) => [row.id, row]),
  )
}

/** Consider every occurrence, using the roster's accepted owner and Undo rules. */
export async function readSeriesAlbumDirectoryCounts(
  selected: SQL,
  query: CatalogScopeQuery,
  options: {
    knownSourceCount?: number
    read: ReturnType<typeof collectionDirectoryReader>
  },
) {
  const { knownSourceCount, read } = options
  const scope = { ...query, libraryScope: query.libraryScope ?? 'library' }
  const sourceVisible = sourceOnlyVisible(scope)
  const [projected, fallback] = await Promise.all([
    projectedCandidateOccurrences(
      selected,
      scope,
      knownSourceCount !== undefined &&
        knownSourceCount <= directSeriesOccurrenceLimit,
    ),
    fallbackOccurrences(selected, read),
  ])
  const counts = new Map<string, { owned: number; adjustment: number }>()
  function count(
    seriesId: string,
    album: { owned: boolean; visible: boolean },
  ) {
    const row = counts.get(seriesId) ?? { owned: 0, adjustment: 0 }
    row.owned += Number(album.owned)
    row.adjustment += Number(album.visible) - Number(sourceVisible)
    counts.set(seriesId, row)
  }
  async function add(inputs: CountInput[], exactOwners?: SeriesExactOwners) {
    const matched = await resolvePinnedSeriesScopes(inputs, false, exactOwners)
    const local = await localVisibility(
      [
        ...new Set(
          matched.flatMap((members) =>
            members.flatMap(({ savedAlbumId }) =>
              savedAlbumId ? [savedAlbumId] : [],
            ),
          ),
        ),
      ],
      scope,
    )
    for (const [index, input] of inputs.entries()) {
      for (const member of matched[index] ?? []) {
        const album = member.savedAlbumId
          ? local.get(member.savedAlbumId)
          : undefined
        if (album) count(input.id, album)
      }
    }
  }
  const unresolved = projected.filter((row) => {
    if (row.exact_owned === null || row.exact_visible === null) return true
    count(row.series_id, { owned: row.exact_owned, visible: row.exact_visible })
    return false
  })
  const rankOwners = unresolved.every(
    ({ rank_album_ids }) => rank_album_ids !== null,
  )
    ? new Map<string, { albumId: string }[]>()
    : undefined
  if (rankOwners) {
    for (const { entity_type, entity_id, rank_album_ids } of unresolved)
      if (entity_type === 'release_group' && rank_album_ids?.length)
        rankOwners.set(
          entity_id,
          rank_album_ids.map((albumId) => ({ albumId })),
        )
  }
  for (let start = 0; start < unresolved.length; start += windowSize) {
    const inputs = new Map<string, CountInput>()
    for (const row of unresolved.slice(start, start + windowSize)) {
      const input = inputs.get(row.series_id) ?? {
        id: row.series_id,
        collectionId: row.collection_id,
        page: 1,
        members: [],
      }
      input.members.push({
        relationId: row.relation_id,
        entityType: row.entity_type,
        id: row.entity_id,
        groupId: row.group_id ?? undefined,
        title: row.match_title ?? '',
        artist: row.match_artist,
        uniqueCreditTitle: row.match_title !== null,
        number: null,
        sourceOrder: 0,
        ended: false,
      })
      inputs.set(input.id, input)
    }
    await add([...inputs.values()], rankOwners)
  }
  // Header registration can precede the occurrence projection. Read the pinned
  // roster for those series and apply the same matching and scope rules.
  for (const row of fallback) {
    const read = pinnedSeriesRosterReader({
      id: row.series_id,
      revision: row.revision,
      snapshotDate: row.snapshot_date,
    })
    const inputs: CountInput[] = []
    for (let page = 1; page <= Math.ceil(row.source_count / 50); page++) {
      const { roster } = await read(page).catch((error: unknown) => {
        if (
          error instanceof HTTPException &&
          [404, 409, 503].includes(error.status)
        )
          return { roster: null }
        throw error
      })
      if (!roster) {
        inputs.length = 0
        break
      }
      if (roster.total !== row.source_count)
        throw new ServerError({
          statusCode: 503,
          message: 'The pinned collection count changed',
        })
      inputs.push({
        id: row.series_id,
        collectionId: row.collection_id,
        page,
        members: roster.members,
      })
    }
    for (const input of inputs) await add([input])
  }
  return {
    sourceVisible,
    counts: [...counts].map(([seriesId, count]) => ({ seriesId, ...count })),
  }
}
