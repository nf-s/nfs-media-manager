import { and, or, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { PlaylistLookup } from '@repo/schemas/appearances'
import {
  defaultSoundchartsPlacementSort,
  SOUNDCHARTS_PLACEMENTS_TASK,
  SoundchartsPlacementsQuerySchema,
  soundchartsPlacementSortKey,
  SoundchartsPlatformSchema,
  type SoundchartsPlatform,
} from '@repo/schemas/soundcharts'
import { db } from '@/lib/db'
import { scrapeJob } from '@/schemas/db'
import { soundchartsRecordingIds } from './soundcharts-recordings'

const MarkerSchema = z.object({
  id: z.string(),
  recording: z.string().nullable(),
  platform: SoundchartsPlatformSchema,
  version: z.string(),
  offset: z.number().int().nonnegative(),
  next: z.number().int().nonnegative().nullable(),
  total: z.number().int().nonnegative().nullable(),
  checked: z.coerce.date(),
  legacy: z.boolean(),
})
type Marker = z.infer<typeof MarkerSchema>
export type SavedPlacementPages = Map<number, Marker>
type Coverage = {
  pages: Marker[]
  offset: number | null
  state: 'missing' | 'read' | 'partial' | 'stale'
}

const placementOrder = soundchartsPlacementSortKey(
  defaultSoundchartsPlacementSort,
)

/** Marker order matches getSoundchartsPlacements, including saved empty pages. */
function placementPageMarkers(identity: SQL, platform?: SoundchartsPlatform) {
  return sql`
    select subject_id as id, details->>'recordingId' as recording,
      details->>'platform' as platform, details->>'version' as version,
      page as "offset", (details->>'nextOffset')::int as next,
      (details->>'total')::int as total, observed_at as checked,
      details->>'placementSort' is null as legacy
    from catalog_observation
    where provider = 'soundcharts' and operation = 'soundcharts-placement-page'
      and details->>'platform' ${platform ? sql`= ${platform}` : sql`in ('spotify', 'apple-music')`}
      and (details->>'placementSort' = ${placementOrder} or details->>'placementSort' is null)
      and ${identity}
    order by legacy, observed_at desc, job_id desc, catalog_observation.id desc`
}

export async function readPlacementPageMarkers(
  identity: SQL,
  platform: SoundchartsPlatform,
) {
  const result = await db.execute(placementPageMarkers(identity, platform))
  return MarkerSchema.array().parse(result.rows)
}

/** Stop at the first gap. A refresh must not include older trailing pages. */
export function connectedPlacementPages(
  saved: SavedPlacementPages | undefined,
): Coverage {
  const first = saved?.get(0)
  if (!first) return { pages: [], offset: 0, state: 'missing' }
  const pages: Marker[] = []
  let page: Marker | undefined = first
  let offset: number | null = 0
  while (
    page &&
    page.checked >= first.checked &&
    page.legacy === first.legacy
  ) {
    pages.push(page)
    offset = page.next
    if (offset === null) break
    if (offset <= page.offset) return { pages, offset: null, state: 'stale' }
    page = saved?.get(offset)
  }
  // A legacy order can be displayed from the saved pages, but cannot be
  // continued in the current provider order without a deliberate refresh.
  if (first.legacy && offset !== null) return { pages, offset, state: 'stale' }
  return offset === null
    ? { pages, offset, state: 'read' }
    : { pages, offset, state: 'partial' }
}

export type SharedPlacementPage = { subject: string; version: string }

export function placementJobIdentity(
  itemId: string | SQL,
  recordingId: string | SQL | null,
) {
  const sameItem = sql`${scrapeJob.options}->>'itemId' = ${itemId}`
  return recordingId
    ? or(
        sql`${scrapeJob.options}->>'recordingId' = ${recordingId}`,
        and(
          sql`(${scrapeJob.options}->>'recordingId' is null or ${recordingId}::text is null)`,
          sameItem,
        ),
      )
    : sameItem
}

/** Include state in the same bounded read that resolves the canonical track.
 * A library without placements needs no additional database requests. */
export function trackPlacementState(subject: SQL, firstPage: boolean) {
  const recording = sql`matched.recording`
  const markers = placementPageMarkers(sql`(
    (${recording} is not null and details->>'recordingId' = ${recording})
    or (${recording} is null and media_item_id = track.id)
  )`)
  const jobs = sql`select jsonb_build_object('offset', options->'offset', 'platform', options->'platform')
    from ${scrapeJob} where provider = 'soundcharts' and status in ('queued', 'running')
      and options->>'task' = ${SOUNDCHARTS_PLACEMENTS_TASK}
      and options->>'placementSort' = ${placementOrder}
      and ${placementJobIdentity(sql`track.id`, recording)}
    order by created_at desc`
  return sql`with track as (${subject})
    select track.id, array(select row_to_json(marker) from (${markers}) marker) as markers
      ${firstPage ? sql`, array(${jobs}) as active` : sql``}
    from track left join lateral (
      select lower(recording) as recording from (
        ${soundchartsRecordingIds(sql`array[track.id]::text[]`)}
      ) reference where recording ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) matched on true`
}

export const PlacementStateSchema = z.object({
  id: z.string(),
  markers: MarkerSchema.array().optional(),
  active: SoundchartsPlacementsQuerySchema.pick({
    platform: true,
    offset: true,
  })
    .array()
    .default([]),
})

export function playlistLookupProgress({
  id: itemId,
  markers,
  active,
}: z.infer<typeof PlacementStateSchema>) {
  if (!markers) return
  const byPlatform = new Map<SoundchartsPlatform, SavedPlacementPages>()
  for (const marker of markers) {
    const saved = byPlatform.get(marker.platform) ?? new Map<number, Marker>()
    if (!saved.has(marker.offset)) saved.set(marker.offset, marker)
    byPlatform.set(marker.platform, saved)
  }
  const shared: SharedPlacementPage[] = []
  const lookups = SoundchartsPlatformSchema.options.flatMap(
    (platform): PlaylistLookup[] => {
      const { pages, offset } = connectedPlacementPages(
        byPlatform.get(platform),
      )
      const first = pages[0]
      if (!first) return []
      for (const page of pages) {
        if (page.id !== itemId)
          shared.push({ subject: page.id, version: page.version })
      }
      const total = pages.at(-1)?.total ?? first.total
      if (total === null) return []
      return [
        {
          platform,
          observedAt: first.checked.toISOString(),
          total,
          nextOffset: offset,
          ...(first.legacy && { legacyOrder: true }),
        },
      ]
    },
  )
  return { lookups, shared, active }
}
