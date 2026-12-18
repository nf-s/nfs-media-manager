import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { libraryChange, similarMatchDecision } from '@/schemas/db'

type Decision = typeof similarMatchDecision.$inferInsert
type Identity = Pick<Decision, 'source' | 'seedTrackId' | 'suggestionKey'>

export type SimilarMatchDecision = Pick<
  Decision,
  'targetId' | 'trackIds' | 'basis' | 'value'
> & {
  changeId: string
  mergeChangeId: string | null
  scrobbles: number | null
  listeningTimes?: number[]
}

export function similarMatchIdentity({
  source,
  seedTrackId,
  suggestionKey,
}: Identity) {
  return and(
    eq(similarMatchDecision.source, source),
    eq(similarMatchDecision.seedTrackId, seedTrackId),
    eq(similarMatchDecision.suggestionKey, suggestionKey),
  )
}

/** A removed single target no longer holds a choice. A merge still has its journal. */
export function activeSimilarMatchDecision() {
  return and(
    isNull(libraryChange.undoneAt),
    or(
      isNotNull(similarMatchDecision.mergeChangeId),
      sql`exists (
        select from library_track lt join media_item m on m.id = lt.media_item_id
        where lt.media_item_id = ${similarMatchDecision.targetId}
          and m.media_type = 'track' and m.in_library
          and m.metadata->>'legacyHidden' is distinct from 'true'
      )`,
    ),
  )
}

/** The current, active decisions for a page of stored recommendations. */
export async function readSimilarMatchDecisions(
  reader: Pick<typeof db, 'select'>,
  source: Identity['source'],
  seedTrackId: string,
  keys: readonly string[],
  browse = false,
): Promise<Map<string, SimilarMatchDecision>> {
  if (!keys.length) return new Map()
  const rows = await reader
    .select({
      key: similarMatchDecision.suggestionKey,
      targetId: similarMatchDecision.targetId,
      trackIds: similarMatchDecision.trackIds,
      basis: similarMatchDecision.basis,
      value: similarMatchDecision.value,
      changeId: similarMatchDecision.revision,
      mergeChangeId: similarMatchDecision.mergeChangeId,
      listening: sql`case
        when cardinality(${similarMatchDecision.trackIds}) > 1
        then (${selectedListening(similarMatchDecision.trackIds, listeningSummary(browse))})
      end`,
    })
    .from(similarMatchDecision)
    .leftJoin(
      libraryChange,
      eq(libraryChange.id, similarMatchDecision.mergeChangeId),
    )
    .where(
      and(
        eq(similarMatchDecision.source, source),
        eq(similarMatchDecision.seedTrackId, seedTrackId),
        inArray(similarMatchDecision.suggestionKey, keys),
        activeSimilarMatchDecision(),
      ),
    )
  const decisions = new Map<string, SimilarMatchDecision>()
  for (const { key, listening, ...decision } of rows) {
    decisions.set(key, {
      ...decision,
      ...(listening === null
        ? { scrobbles: null }
        : ListeningSummarySchema.parse(listening)),
    })
  }
  return decisions
}

const ListeningSummarySchema = z.object({
  scrobbles: z.number().int().nonnegative(),
  listeningTimes: z.array(z.number().finite()).optional(),
})

function listeningSummary(browse: boolean) {
  const times = browse
    ? sql`, 'listeningTimes', coalesce(
        jsonb_agg(floor(extract(epoch from listened_at) * 1000)::bigint order by listened_at),
        '[]'::jsonb)`
    : sql``
  return sql`jsonb_build_object('scrobbles', count(*)::int ${times})`
}

/** Each event has one name. Record links from an unselected owner add no events. */
export function selectedListening(ids: SQLWrapper, projection: SQLWrapper) {
  return sql`
    with names as (
      select username, artist_key, track_key
      from lastfm_track_source where track_media_item_id = any(${ids}::text[])
      union
      select username, artist_key, track_key
      from lastfm_track_link where track_media_item_id = any(${ids}::text[])
        and strategy <> 'record'
    )
    select ${projection}
    from names join lastfm_scrobble using (username, artist_key, track_key)`
}

export async function readSimilarMatchScrobbles(
  reader: Pick<typeof db, 'execute'>,
  trackIds: readonly string[],
) {
  const { rows } = await reader.execute(
    selectedListening(
      sql`${sql.param([...trackIds])}`,
      sql`count(*)::int as scrobbles`,
    ),
  )
  return ListeningSummarySchema.parse(rows[0]).scrobbles
}
