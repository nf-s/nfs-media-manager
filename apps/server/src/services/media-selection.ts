import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  QueueFilmSelectionSchema,
  ProviderScrapeAttemptSchema,
  lastScrapedField,
  legacyImportField,
  type LegacyImportFilter,
  type ProviderFreshnessFilter,
} from '@repo/schemas/film-selection'
import type { AlbumListItem, FilmListItem } from '@repo/schemas/media'
import type { CoverageGap, CoverageQuery } from '@repo/schemas/coverage'
import { canIdentifyMedia } from '@repo/schemas/provider-identification'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { listProviderCatalog } from '@/plugins/registry'
import { mediaItem, providerCurrentState, providerSnapshot } from '@/schemas/db'
import { catalogScopeCondition } from './catalog-scope'
import {
  previewMediaRefresh,
  queueMediaEnrichment,
  requireEnrichmentConfirmation,
  validateMediaProviders,
} from './film-enrichment'
import { albumCoverageGapSelection } from './metadata-coverage'
import { readAlbumSpotifyUrlHints } from './album-spotify-url-hints'

type SelectionFreshnessQuery = {
  provider?: string
  olderThanDays?: number
  freshness: ProviderFreshnessFilter[]
}
type SelectionProvider = Parameters<typeof canIdentifyMedia>[0]

export async function listSelectionProviders(
  query: SelectionFreshnessQuery,
  mediaType: 'album' | 'film',
) {
  const providers = (await listProviderCatalog()).filter(
    (provider) =>
      provider.supportsScrape && provider.mediaTypes.includes(mediaType),
  )
  const requested = [
    ...(query.provider ? [query.provider] : []),
    ...query.freshness.map((filter) => filter.provider),
  ]
  if (requested.some((id) => !providers.some((provider) => provider.id === id)))
    throw new ServerError({
      statusCode: 422,
      message: `Select loaded ${mediaType} scraping providers`,
    })
  return providers
}

function freshnessExpression(provider: string) {
  // Imports and overrides never advance last_scraped_at.
  return sql`(select s.last_scraped_at from provider_current_state s where s.media_item_id = ${mediaItem.id} and s.provider = ${provider})`
}

function legacyImportExpression() {
  return sql<boolean>`(
    coalesce(${mediaItem.metadata}->>'legacyImport' = case when ${mediaItem.mediaType} = 'album' then 'music' else 'film' end, false)
    or exists (
      select 1 from ${providerSnapshot}
      where ${providerSnapshot.mediaItemId} = ${mediaItem.id}
        and (${providerSnapshot.source} = 'legacy-import'
          or ${providerSnapshot.source} like 'legacy-import:%'
          or ${providerSnapshot.source} = 'legacy-clean-import')
    )
  )`
}

const LatestAttemptRowSchema = z.object({
  id: z.string(),
  provider: z.string(),
  status: ProviderScrapeAttemptSchema.shape.status,
  startedAt: z.coerce.date(),
  finishedAt: z.coerce.date().nullable(),
  message: z.string().nullable(),
  jobId: z.string(),
})

async function latestAttempts(
  ids: string[],
  providers: string[],
): Promise<Map<string, z.infer<typeof ProviderScrapeAttemptSchema>>> {
  if (!ids.length || !providers.length) return new Map()
  // One index probe per requested pair, rather than sorting all their history.
  // UTC instants preserve Drizzle's timestamp-without-time-zone mapping.
  const result = await db.execute(sql`
    select requested.media_item_id as id, requested_provider.provider,
      latest.status, latest.started_at at time zone 'UTC' as "startedAt",
      latest.finished_at at time zone 'UTC' as "finishedAt", latest.message, latest.job_id as "jobId"
    from unnest(${sql.param([...new Set(ids)])}::text[]) requested(media_item_id)
    cross join unnest(${sql.param([...new Set(providers)])}::text[]) requested_provider(provider)
    cross join lateral (
      select i.status, i.started_at, i.finished_at, i.message, i.job_id
      from scrape_job_item i
      where i.media_item_id = requested.media_item_id
        and i.provider = requested_provider.provider
        and i.started_at is not null and i.status <> 'queued'
      order by i.started_at desc nulls last, i.created_at desc nulls last, i.id desc nulls last
      limit 1
    ) latest
  `)
  const attempts = z.array(LatestAttemptRowSchema).parse(result.rows)
  return new Map(
    attempts.map((attempt) => [
      JSON.stringify([attempt.id, attempt.provider]),
      ProviderScrapeAttemptSchema.parse({
        ...attempt,
        startedAt: attempt.startedAt.toISOString(),
        finishedAt: attempt.finishedAt?.toISOString() ?? null,
        error:
          attempt.status === 'failed' || attempt.status === 'cancelled'
            ? attempt.message
            : null,
      }),
    ]),
  )
}

function groupProviderFreshness(filters: ProviderFreshnessFilter[]) {
  const grouped = new Map<string, ProviderFreshnessFilter[]>()
  for (const filter of filters) {
    const existing = grouped.get(filter.provider) ?? []
    grouped.set(filter.provider, [...existing, filter])
  }
  return grouped
}

export function selectionBrowseOptions(
  query: SelectionFreshnessQuery & {
    direction: 'asc' | 'desc'
    sortBy?: string
    legacyImport: LegacyImportFilter
  },
) {
  const filters: ProviderFreshnessFilter[] = [...query.freshness]
  if (query.provider && query.olderThanDays !== undefined)
    filters.push({
      provider: query.provider,
      mode: 'older',
      olderThanDays: query.olderThanDays,
    })
  const grouped = groupProviderFreshness(filters)
  const conditions = [...grouped.values()].flatMap((providerFilters) => {
    if (providerFilters.some((filter) => filter.mode === 'all')) return []
    const condition = or(
      ...providerFilters.flatMap((filter) => {
        if (filter.mode === 'all') return []
        if (filter.mode === 'failed')
          return [
            sql`(
          select i.status
          from scrape_job_item i
          where i.media_item_id = ${mediaItem.id} and i.provider = ${filter.provider}
            and i.started_at is not null and i.status <> 'queued'
          order by i.started_at desc nulls last, i.created_at desc nulls last, i.id desc nulls last
          limit 1
        ) = 'failed'`,
          ]
        const scraped =
          filter.mode === 'older'
            ? sql`s.last_scraped_at >= ${new Date(Date.now() - filter.olderThanDays * 86400000).toISOString()}::timestamp`
            : sql`s.last_scraped_at is not null`
        const missingScrape = sql`not exists (
          select 1 from provider_current_state s
          where s.media_item_id = ${mediaItem.id} and s.provider = ${filter.provider} and ${scraped}
        )`
        if (filter.mode === 'never')
          return [
            sql`${missingScrape} and not exists (
        select 1 from scrape_job_item i
        where i.media_item_id = ${mediaItem.id} and i.provider = ${filter.provider}
          and i.started_at is not null and i.status <> 'queued'
      )`,
          ]
        return [missingScrape]
      }),
    )
    return condition ? [condition] : []
  })
  if (query.legacyImport !== 'all')
    conditions.push(
      sql`${legacyImportExpression()} = ${query.legacyImport === 'yes'}`,
    )
  return {
    sort:
      query.sortBy === 'legacyImport'
        ? {
            field: legacyImportField,
            expression: sql`(${legacyImportExpression()})::integer`,
            missingFirst: false,
          }
        : query.provider
          ? {
              field: lastScrapedField,
              expression: freshnessExpression(query.provider),
              missingFirst: query.direction === 'asc',
            }
          : undefined,
    conditions,
  }
}

export async function annotateSelection<T extends AlbumListItem | FilmListItem>(
  result: { items: T[]; totalCount: number; pageCount: number },
  query: { provider?: string; page: number; size: number },
  providers: SelectionProvider[],
) {
  const legacyImports = result.items.length
    ? await db
        .select({
          id: mediaItem.id,
          // Keep correlated column qualifiers in this single-table selection.
          hasLegacyImport: sql<boolean>`${legacyImportExpression()}`,
        })
        .from(mediaItem)
        .where(
          inArray(
            mediaItem.id,
            result.items.map((item) => item.id),
          ),
        )
    : []
  const legacyById = new Map(
    legacyImports.map((item) => [item.id, item.hasLegacyImport]),
  )
  const states =
    result.items.length && providers.length
      ? await db
          .select({
            id: providerCurrentState.mediaItemId,
            provider: providerCurrentState.provider,
            date: providerCurrentState.lastScrapedAt,
          })
          .from(providerCurrentState)
          .where(
            and(
              inArray(
                providerCurrentState.provider,
                providers.map((provider) => provider.id),
              ),
              inArray(
                providerCurrentState.mediaItemId,
                result.items.map((item) => item.id),
              ),
            ),
          )
      : []
  const byId = new Map(
    states.map((state) => [
      JSON.stringify([state.id, state.provider]),
      state.date?.toISOString() ?? null,
    ]),
  )
  const attempts = await latestAttempts(
    result.items.map((item) => item.id),
    providers.map((provider) => provider.id),
  )
  const spotifyHints = await readAlbumSpotifyUrlHints(
    providers.some(({ id }) => id === 'spotify' || id === 'tidal')
      ? result.items.flatMap((item) =>
          item.mediaType === 'album' && item.spotifyUrl
            ? [
                {
                  id: item.id,
                  spotifyUrl: item.spotifyUrl,
                  references: item.providerReferences,
                },
              ]
            : [],
        )
      : [],
  )
  return {
    ...result,
    page: query.page,
    size: query.size,
    items: result.items.map((item) => {
      const hint = spotifyHints.get(item.id)
      const identity = {
        ...item,
        artists: item.credits
          .filter((credit) => credit.role === 'artist')
          .map((credit) => credit.name),
        providerReferences: hint
          ? [...item.providerReferences, hint]
          : item.providerReferences,
      }
      const providerFreshness = Object.fromEntries(
        providers.map((provider) => [
          provider.id,
          {
            lastScrapedAt:
              byId.get(JSON.stringify([item.id, provider.id])) ?? null,
            hasProviderIdentifier: canIdentifyMedia(provider, identity),
            lastAttempt:
              attempts.get(JSON.stringify([item.id, provider.id])) ?? null,
          },
        ]),
      )
      const legacy = query.provider
        ? providerFreshness[query.provider]
        : undefined
      return {
        ...item,
        hasLegacyImport: legacyById.get(item.id) ?? false,
        lastScrapedAt: legacy?.lastScrapedAt ?? null,
        hasProviderIdentifier: legacy?.hasProviderIdentifier ?? false,
        providerFreshness,
      }
    }),
  }
}

export async function queueMediaSelection(
  input: z.infer<typeof QueueFilmSelectionSchema>,
  mediaType: 'album' | 'film',
  userId: string | null,
  coverageGap?: CoverageQuery & { gap: CoverageGap },
) {
  const options = QueueFilmSelectionSchema.parse(input)
  const ids = [...new Set(options.mediaItemIds)]
  const providers = [...new Set(options.providers)]
  requireEnrichmentConfirmation(
    ids.length * providers.length,
    options.confirmBroadRun,
  )
  const selectedProviders = await validateMediaProviders(providers, mediaType)
  const items = await db
    .select({ id: mediaItem.id })
    .from(mediaItem)
    .where(
      and(
        inArray(mediaItem.id, ids),
        eq(mediaItem.mediaType, mediaType),
        sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
        catalogScopeCondition(
          sql`${mediaItem.id}`,
          sql`${mediaItem.inLibrary}`,
          options,
        ),
      ),
    )
  if (items.length !== ids.length)
    throw new ServerError({
      statusCode: 422,
      message: `Some selected ${mediaType}s are outside the current scope. Reload and select again.`,
    })
  let pairs = coverageGap
    ? await albumCoverageGapSelection(
        ids,
        selectedProviders,
        coverageGap.gap,
        coverageGap.olderThanDays,
      )
    : options.olderThanDays === undefined
      ? ids.flatMap((mediaItemId) =>
          providers.map((provider) => ({ mediaItemId, provider })),
        )
      : (
          await previewMediaRefresh(
            {
              providers,
              olderThanDays: options.olderThanDays,
              limit: ids.length,
              libraryScope: options.libraryScope,
              discoverySources: options.discoverySources,
              discoverySourceMode: options.discoverySourceMode,
              discoverySourceScope: options.discoverySourceScope,
            },
            mediaType,
            ids,
          )
        ).items.flatMap((item) =>
          item.providers.map((provider) => ({
            mediaItemId: item.id,
            provider: provider.provider,
          })),
        )
  const freshness = [
    ...groupProviderFreshness(options.freshness ?? []).values(),
  ].flatMap((filters) =>
    filters.some((filter) => filter.mode === 'all') ? [] : filters,
  )
  if (freshness.length) {
    if (freshness.some((filter) => !providers.includes(filter.provider)))
      throw new ServerError({
        statusCode: 422,
        message: 'Queue freshness filters must match selected providers',
      })
    const states = await db
      .select({
        id: providerCurrentState.mediaItemId,
        provider: providerCurrentState.provider,
        date: providerCurrentState.lastScrapedAt,
      })
      .from(providerCurrentState)
      .where(
        and(
          inArray(providerCurrentState.mediaItemId, ids),
          inArray(
            providerCurrentState.provider,
            freshness.map((filter) => filter.provider),
          ),
        ),
      )
    const dates = new Map(
      states.map((state) => [
        JSON.stringify([state.id, state.provider]),
        state.date,
      ]),
    )
    const byProvider = groupProviderFreshness(freshness)
    const attempts = await latestAttempts(
      ids,
      freshness.map((filter) => filter.provider),
    )
    const now = Date.now()
    pairs = pairs.filter((pair) => {
      const providerFilters = byProvider.get(pair.provider)
      const date = dates.get(JSON.stringify([pair.mediaItemId, pair.provider]))
      const attempt = attempts.get(
        JSON.stringify([pair.mediaItemId, pair.provider]),
      )
      if (!providerFilters) return true
      return providerFilters.some((filter) => {
        if (filter.mode === 'all') return true
        if (filter.mode === 'failed') return attempt?.status === 'failed'
        if (filter.mode === 'never') return !date && !attempt
        if (filter.mode === 'unscraped') return !date
        if (!date) return true
        return (
          filter.mode === 'older' &&
          date.getTime() < now - filter.olderThanDays * 86400000
        )
      })
    })
  }
  if (!pairs.length)
    return {
      batchId: options.batchId,
      queued: 0,
      skipped: ids.length * providers.length,
      warnings: [
        'No matching, identified, unqueued provider work remains in this selection.',
      ],
    }
  const liveProviders =
    options.olderThanDays !== undefined
      ? providers
      : (options.freshness ?? [])
          .filter((filter) => filter.mode === 'all' || filter.mode === 'older')
          .map((filter) => filter.provider)
  const result = await queueMediaEnrichment(pairs, userId, {
    batchId: options.batchId,
    missingOnly: false,
    confirmBroadRun: options.confirmBroadRun,
    mediaType,
    ...(mediaType === 'album' && liveProviders.length ? { liveProviders } : {}),
  })
  return {
    ...result,
    skipped: result.skipped + ids.length * providers.length - pairs.length,
  }
}
