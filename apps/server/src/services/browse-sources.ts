import { and, eq, inArray, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { createStableId } from '@/lib/media-utils'
import { browseSourceQueueChunkSize } from '@repo/schemas/browse-sources'
import { z } from 'zod'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import {
  ARTIST_ENRICHMENT_TASK,
  ArtistProfileProviderSchema,
  type ArtistProfileProvider,
} from '@repo/schemas/artist-profiles'
import type {
  BrowseSourcePreview,
  BrowseSourcePreviewInput,
  BrowseSourceQueue,
  BrowseSourceQueueInput,
} from '@repo/schemas/browse-sources'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import {
  LASTFM_TRACK_STATS_JOB_SIZE,
  LASTFM_TRACK_STATS_TASK,
} from '@repo/schemas/lastfm'
import {
  SONOVAULT_BULK_LIMIT,
  SONOVAULT_TRACK_LOOKUP_TASK,
} from '@repo/schemas/sonovault'
import { SONOVAULT_ALBUM_LOOKUP_TASK } from '@repo/schemas/sonovault-album'
import { SPOTIFY_TRACK_SEARCH_TASK } from '@repo/schemas/spotify-track-search'
import { MIX_METADATA_REFRESH_TASK } from '@repo/schemas/subscriptions'
import { TIDAL_TRACK_MATCH_TASK } from '@repo/schemas/tidal'
import { SPOTIFY_PLAYLIST_IMPORT_TASK } from '@repo/schemas/tracks'
import type { JsonValue, MediaProviderPlugin } from '@repo/media-plugin-sdk'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { normalizeArtistProviderId } from '@/plugins/builtin/artist-providers'
import { getScrapePlugin } from '@/plugins/registry'
import { playlist, scrapeJob } from '@/schemas/db'
import { scopedArtists } from './artist-browse'
import { artistExactIdentityEvidence } from './artist-profiles'
import { browseSourceCatalog } from './browse-source-catalog'
import { browseSourcePlaylistMembers } from './browse-source-members'
import {
  artistSourceInactive,
  eligibleAlbumCollectionSourceIds,
  mixSourceInactive,
} from './browse-source-sql'
import { catalogScopeCondition } from './catalog-scope'
import { collectionMemberStatus } from './collections'
import { requireEnrichmentConfirmation } from './film-enrichment'
import {
  createTaskJob,
  eligibleSelectedMediaSourceIds,
  queueSelectedMediaSourceJobs,
  queueSelectedTrackSourceJobs,
} from './jobs'
import { readLastfmTrackTargets } from './lastfm-track-facts'
import { playlistMember, visiblePlaylists } from './playlist-directory'
import {
  MixMetadataStationSchema,
  stationEpisodeUrl,
} from './refresh-mix-metadata'
import { dueSonovaultAlbumIds } from './sonovault-album-lookup'
import {
  dueForSonovaultLookup,
  readSonovaultTargets,
} from './sonovault-track-lookup'
import {
  resolveSpotifyArtistIdentity,
  spotifyArtistCatalogIdentityList,
} from './spotify-artist-identity'
import {
  latestSpotifyJobs,
  readSpotifyPlaylistListing,
  storedGroupKey,
} from './spotify-playlist-state'
import { storedImportTarget } from './spotify-playlists'
import { browseSpotifyTrackSearchTargets } from './spotify-track-search'
import {
  inSubscriptionLibrary,
  subscriptionItemMembership,
} from './subscription-library'
import { tidalMatchableTracks } from './tidal-track-match'
import { listTracksNeedingSpotifyMatch } from './track-match-diagnostics'

type SourceName = keyof typeof browseSourceCatalog
type SourceDefinition = (typeof browseSourceCatalog)[SourceName][number]
type TaskInput = { targetIds: string[]; options: Record<string, JsonValue> }
type SourcePlan = {
  source: SourceDefinition
  ids: string[]
  work:
    | {
        kind: 'media'
        plugin: MediaProviderPlugin
        mediaType: 'album' | 'film'
      }
    | { kind: 'task'; task: string; inputs: TaskInput[] }
    | {
        kind: 'track'
        task: typeof SPOTIFY_TRACK_SEARCH_TASK | typeof TIDAL_TRACK_MATCH_TASK
      }
    | null
}
type Target = { id: string; title: string }
const Targets = z.array(z.object({ id: z.string(), title: z.string() }))

function idsValue(ids: string[]) {
  return sql`${sql.param(ids)}::text[]`
}

function batches<T>(items: T[], size: number) {
  const result: T[][] = []
  for (let start = 0; start < items.length; start += size)
    result.push(items.slice(start, start + size))
  return result
}

function taskPlan(
  source: SourceDefinition,
  task: string,
  inputs: TaskInput[],
): SourcePlan {
  return {
    source,
    ids: inputs.flatMap(({ targetIds }) => targetIds),
    work: { kind: 'task', task, inputs },
  }
}

function individualTasks(
  ids: string[],
  options: (id: string) => Record<string, JsonValue>,
): TaskInput[] {
  return ids.map((id) => ({ targetIds: [id], options: options(id) }))
}

async function activeTaskTargets(
  provider: string,
  task: string,
  idKey: string,
  ids: string[],
) {
  const key = sql<string>`${scrapeJob.options}->>${idKey}`
  const rows = await db
    .selectDistinct({ id: key })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, provider),
        inArray(scrapeJob.status, ['queued', 'running']),
        sql`${scrapeJob.options}->>'task' = ${task}`,
        sql`${key} = any(${idsValue(ids)})`,
      ),
    )
  return new Set(rows.map(({ id }) => id))
}

async function readSourceTargets(
  name: SourceName,
  ids: string[],
  scope: CatalogScopeQuery,
  syncLibrary?: 'albums' | 'tracks',
): Promise<Target[]> {
  if (!ids.length) return []
  const selected = idsValue(ids)
  switch (name) {
    case 'tracks':
    case 'albums':
    case 'films': {
      const mediaType =
        name === 'tracks' ? 'track' : name === 'albums' ? 'album' : 'film'
      return Targets.parse(
        (
          await db.execute(sql`select m.id, m.title from media_item m
        where m.id = any(${selected}) and m.media_type = ${mediaType}
          and m.metadata->>'legacyHidden' is distinct from 'true'
          and ${catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope, mediaType === 'track' ? 'track' : undefined)}`)
        ).rows,
      )
    }
    case 'artists':
      return Targets.parse(
        (
          await db.execute(sql`select a.id, a.name as title from artist a
        where a.id = any(${selected}) and ${scopedArtists(scope)}`)
        ).rows,
      )
    case 'mixes':
      return Targets.parse(
        (
          await db.execute(sql`select i.id, i.title from subscription_item i
        join subscription_source s on s.id = i.source_id
        where i.id = any(${selected}) and ${inSubscriptionLibrary(sql`i.type`, 'mixes')}
          and ${catalogScopeCondition(sql`i.id`, subscriptionItemMembership, scope, 'subscription-item')}`)
        ).rows,
      )
    case 'albums/collections':
      return (
        await db
          .select({ id: playlist.id, title: playlist.name })
          .from(playlist)
          .where(
            and(
              sql`${playlist.id} = any(${selected})`,
              eq(playlist.kind, 'collection'),
              catalogScopeCondition(
                sql`${playlist.id}`,
                collectionMemberStatus('album'),
                scope,
                'collection',
              ),
            ),
          )
      ).concat(
        Targets.parse(
          (
            await db.execute(sql`
          select 'core-series:' || s.id as id, s.name as title from musicbrainz_series s
          join series_collection_scope c on c.series_id = s.id and c.mirror_commit = s.revision
          where c.eligible and ('core-series:' || s.id) = any(${selected})
        `)
          ).rows,
        ),
      )
    case 'sync':
      return Targets.parse(
        (
          await db.execute(sql`select p.id, p.name as title from playlist p
        where p.id = any(${selected}) and ${visiblePlaylists}
        and ${catalogScopeCondition(sql`p.id`, playlistMember, scope, 'playlist')}
        union all select lp.id, lp.name as title from library_playlist lp
        where lp.id = any(${selected}) and lp.library = ${syncLibrary ?? null}
          and lp.deleted_at is null and ${catalogScopeCondition(sql`lp.id`, sql`true`, scope, 'playlist')}`)
        ).rows,
      )
  }
}

export async function artistSourceIds(
  provider: ArtistProfileProvider,
  ids: string[],
) {
  if (!ids.length) return []
  const rows = await db.execute(sql`select a.id,
      coalesce((select array_agg(distinct e.external_id) from (${artistExactIdentityEvidence(sql`a.id`, provider)}) e where e.external_id is not null), '{}') as exact,
      (select snap.normalized_data->>'externalId' from artist_provider_current_state state
        join artist_provider_snapshot snap on snap.id = state.latest_snapshot_id
        where state.artist_id = a.id and state.provider = ${provider}) as saved,
      ${provider === 'spotify' ? spotifyArtistCatalogIdentityList(sql`a.id`) : sql`'[]'::jsonb`} as catalog
      from artist a where a.id = any(${idsValue(ids)}) and ${artistSourceInactive(sql`a.id`, provider)}`)
  return z
    .array(
      z.object({
        id: z.string(),
        exact: z.array(z.string()),
        saved: z.string().nullable(),
        catalog: z.unknown(),
      }),
    )
    .parse(rows.rows)
    .filter((row) => {
      if (provider === 'spotify')
        return !resolveSpotifyArtistIdentity(row.id, row.saved, row.catalog)
          .conflictingIds.length
      if (row.saved && normalizeArtistProviderId(provider, row.saved))
        return true
      return (
        new Set(
          row.exact
            .map((value) => normalizeArtistProviderId(provider, value))
            .filter(Boolean),
        ).size <= 1
      )
    })
    .map(({ id }) => id)
}

async function syncPlan(
  source: SourceDefinition,
  ids: string[] | undefined,
  userId: string,
) {
  const rows = await db
    .select()
    .from(playlist)
    .where(
      and(
        eq(playlist.kind, 'playlist'),
        inArray(playlist.source, ['spotify', 'spotify-liked']),
        ids ? inArray(playlist.id, ids) : undefined,
      ),
    )
  const keys = rows.flatMap((row) => {
    const key = storedGroupKey(row)
    return key ? [key] : []
  })
  const [latest, listing] = await Promise.all([
    latestSpotifyJobs(SPOTIFY_PLAYLIST_IMPORT_TASK, keys),
    readSpotifyPlaylistListing(userId),
  ])
  const allowed = new Set(
    (listing?.playlists ?? [])
      .filter(({ importable }) => importable)
      .map(({ spotifyId }) => spotifyId),
  )
  return taskPlan(
    source,
    SPOTIFY_PLAYLIST_IMPORT_TASK,
    rows.flatMap((row) => {
      const key = storedGroupKey(row)
      const status = key ? latest.get(key)?.job.status : undefined
      const target = storedImportTarget(row)
      if (
        !target ||
        status === 'queued' ||
        status === 'running' ||
        (target.source === 'spotify' && !allowed.has(target.spotifyId))
      )
        return []
      return [{ targetIds: [row.id], options: { ...target } }]
    }),
  )
}

export async function eligibleSpotifyPlaylistSyncIds(userId: string | null) {
  const source = browseSourceCatalog.sync[0]
  if (!userId || !source || !(await getScrapePlugin(source.id))) return []
  return (await syncPlan(source, undefined, userId)).ids
}

async function trackPlan(
  source: SourceDefinition,
  ids: string[],
): Promise<SourcePlan> {
  switch (source.id) {
    case 'spotify': {
      const [needed, active] = await Promise.all([
        listTracksNeedingSpotifyMatch(db, ids),
        activeTaskTargets(source.id, SPOTIFY_TRACK_SEARCH_TASK, 'trackId', ids),
      ])
      const targets = await browseSpotifyTrackSearchTargets(
        db,
        needed.filter((id) => !active.has(id)),
      )
      return {
        source,
        ids: targets.map(({ trackId }) => trackId),
        work: { kind: 'track', task: SPOTIFY_TRACK_SEARCH_TASK },
      }
    }
    case 'tidal':
      return {
        source,
        ids: (await tidalMatchableTracks(ids)).map(({ id }) => id),
        work: { kind: 'track', task: TIDAL_TRACK_MATCH_TASK },
      }
    case 'lastfm': {
      const eligible = new Set(
        (await readLastfmTrackTargets(db, ids))
          .filter(({ active }) => !active)
          .map(({ id }) => id),
      )
      return taskPlan(
        source,
        LASTFM_TRACK_STATS_TASK,
        batches(
          ids.filter((id) => eligible.has(id)),
          LASTFM_TRACK_STATS_JOB_SIZE,
        ).map((trackIds) => ({
          targetIds: trackIds,
          options: { trackIds, refresh: true },
        })),
      )
    }
    case 'sonovault': {
      const groups = new Map<'spotify_id' | 'isrc', string[]>()
      const now = new Date()
      for (const target of await readSonovaultTargets(db, ids, true)) {
        const lookup = target.ordinaryLookup
        if (
          !lookup ||
          target.active ||
          (lookup.inputType !== 'spotify_id' && lookup.inputType !== 'isrc') ||
          !dueForSonovaultLookup(target, lookup, true, now)
        )
          continue
        const group = groups.get(lookup.inputType) ?? []
        group.push(target.id)
        groups.set(lookup.inputType, group)
      }
      return taskPlan(
        source,
        SONOVAULT_TRACK_LOOKUP_TASK,
        [...groups].flatMap(([inputType, group]) =>
          batches(group, SONOVAULT_BULK_LIMIT).map((trackIds) => ({
            targetIds: trackIds,
            options: { trackIds, inputType, refresh: true },
          })),
        ),
      )
    }
    default:
      return { source, ids: [], work: null }
  }
}

async function planSource(
  name: SourceName,
  source: SourceDefinition,
  ids: string[],
  userId: string | null,
): Promise<SourcePlan> {
  const empty = { source, ids: [], work: null }
  if (!ids.length) return empty
  const plugin = await getScrapePlugin(source.id)
  if (!plugin) return empty
  switch (name) {
    case 'tracks':
      return trackPlan(source, ids)
    case 'albums':
    case 'films': {
      if (name === 'albums' && source.id === 'sonovault')
        return taskPlan(
          source,
          SONOVAULT_ALBUM_LOOKUP_TASK,
          individualTasks(
            await dueSonovaultAlbumIds(ids, new Date()),
            (albumId) => ({ albumId, refresh: true }),
          ),
        )
      const mediaType = name === 'albums' ? 'album' : 'film'
      return {
        source,
        ids: await eligibleSelectedMediaSourceIds(plugin, mediaType, ids),
        work: { kind: 'media', plugin, mediaType },
      }
    }
    case 'artists': {
      const provider = ArtistProfileProviderSchema.parse(source.id)
      return taskPlan(
        source,
        ARTIST_ENRICHMENT_TASK,
        individualTasks(await artistSourceIds(provider, ids), (artistId) => ({
          artistId,
          provider,
        })),
      )
    }
    case 'mixes': {
      const station = MixMetadataStationSchema.parse(source.id)
      const rows = z
        .array(z.object({ id: z.string(), url: z.string().nullable() }))
        .parse(
          (
            await db.execute(sql`
        select id, url from subscription_item where id = any(${idsValue(ids)}) and type = ${station}
          and ${mixSourceInactive(sql`subscription_item.id`, station)}`)
          ).rows,
        )
      return taskPlan(
        source,
        MIX_METADATA_REFRESH_TASK,
        individualTasks(
          rows
            .filter(
              ({ id, url }) =>
                id.startsWith(`${station}.`) && stationEpisodeUrl(url, station),
            )
            .map(({ id }) => id),
          (mixId) => ({ station, mixId }),
        ),
      )
    }
    case 'albums/collections': {
      const provider = source.id
      const eligible = await eligibleAlbumCollectionSourceIds(plugin, ids)
      return taskPlan(
        source,
        ALBUM_COLLECTION_SCAN_TASK,
        individualTasks(eligible, (collectionId) => ({
          collectionId,
          provider,
        })),
      )
    }
    case 'sync':
      return userId ? syncPlan(source, ids, userId) : empty
  }
}

export type BrowseEligibilityTarget = SourceName

/** The picker and Browse use the same source plans. A row only needs one. */
export async function eligibleBrowseSourceIds(
  name: BrowseEligibilityTarget,
  ids: string[],
  userId: string | null,
) {
  const eligible = new Set<string>()
  const sources = browseSourceCatalog[name]
  const ordered =
    name === 'tracks'
      ? [
          ...sources.filter(({ id }) => id === 'lastfm'),
          ...sources.filter(({ id }) => id !== 'lastfm'),
        ]
      : sources
  for (const source of ordered) {
    const pending = ids.filter((id) => !eligible.has(id))
    if (!pending.length) break
    const plan = await planSource(name, source, pending, userId)
    for (const id of plan.ids) eligible.add(id)
  }
  return eligible
}

async function prepare(
  input: BrowseSourcePreviewInput,
  userId: string,
  providers?: Set<string>,
  reviewedIds?: Set<string>,
) {
  const selected = [...new Set(input.ids)]
  const scope = {
    ...input.catalogScope,
    libraryScope: input.libraryScope ?? input.catalogScope?.libraryScope,
  }
  const action = input.action ?? 'scrape'
  const library =
    input.target === 'tracks/playlists'
      ? 'tracks'
      : input.target === 'albums/playlists'
        ? 'albums'
        : input.target === 'films/playlists'
          ? 'films'
          : input.target === 'mixes/playlists'
            ? 'mixes'
            : null
  let name: SourceName
  let candidates: string[]
  let targetScope = scope
  if (action === 'members' && library) {
    name = library
    candidates = await browseSourcePlaylistMembers(library, selected, scope)
    targetScope = { libraryScope: 'all' }
  } else if (
    action === 'sync' &&
    (library === 'tracks' || library === 'albums')
  ) {
    name = 'sync'
    candidates = selected
  } else if (
    action === 'scrape' &&
    !library &&
    input.target in browseSourceCatalog
  ) {
    name = z
      .enum([
        'tracks',
        'albums',
        'artists',
        'films',
        'mixes',
        'albums/collections',
      ])
      .parse(input.target)
    candidates = selected
  } else
    throw new ServerError({
      statusCode: 422,
      message: 'This source action is unavailable for this table.',
    })

  if (reviewedIds) candidates = candidates.filter((id) => reviewedIds.has(id))
  const targets = await readSourceTargets(
    name,
    candidates,
    targetScope,
    library === 'tracks' || library === 'albums' ? library : undefined,
  )
  const titles = Object.fromEntries(targets.map(({ id, title }) => [id, title]))
  const ids = candidates.filter((id) => Object.hasOwn(titles, id))
  const plans: SourcePlan[] = []
  for (const source of browseSourceCatalog[name])
    if (!providers || providers.has(source.id))
      plans.push(await planSource(name, source, ids, userId))
  return { ids, titles, plans }
}

export async function previewBrowseSources(
  input: BrowseSourcePreviewInput,
  userId: string,
): Promise<BrowseSourcePreview> {
  const { ids, titles, plans } = await prepare(input, userId)
  return {
    ids,
    titles,
    sources: plans.map((plan) => {
      const eligible = new Set(plan.ids)
      return { ...plan.source, ids: ids.filter((id) => eligible.has(id)) }
    }),
  }
}

export async function queueBrowseSources(
  input: BrowseSourceQueueInput,
  userId: string,
): Promise<BrowseSourceQueue> {
  const reviewed = new Map(
    input.sources.map(({ id, ids }) => [id, new Set(ids)]),
  )
  if (reviewed.size !== input.sources.length)
    throw new ServerError({
      statusCode: 422,
      message: 'Select each source once.',
    })
  requireEnrichmentConfirmation(
    [...reviewed.values()].reduce((total, ids) => total + ids.size, 0),
    true,
  )
  for (const [sourceId, items] of reviewed) {
    if (items.size > browseSourceQueueChunkSize(input, sourceId))
      throw new ServerError({
        statusCode: 422,
        message: 'Submit this source in smaller batches.',
      })
  }
  const reviewedIds = new Set(input.sources.flatMap((source) => source.ids))
  const { ids, plans } = await prepare(
    input,
    userId,
    new Set(reviewed.keys()),
    reviewedIds,
  )
  if (
    plans.length !== reviewed.size ||
    plans.some((plan) => {
      const eligible = new Set(plan.ids)
      return [...(reviewed.get(plan.source.id) ?? [])].some(
        (id) => !eligible.has(id),
      )
    })
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'Source eligibility changed. Review the current selection before retrying.',
    })

  const batchId = input.submission
    ? createStableId('browse', JSON.stringify([userId, input.submission]))
    : nanoid()
  const warnings = new Set<string>()
  const results: BrowseSourceQueue['sources'] = []
  for (const plan of plans) {
    const chosen = reviewed.get(plan.source.id)
    if (!chosen || !plan.work) continue
    const accepted = new Set<string>()
    const jobIds: string[] = []
    const refused = (error: unknown) => {
      if (!(error instanceof ServerError)) throw error
      warnings.add(`${plan.source.label}: ${error.response.message}`)
      return error.response.statusCode
    }
    if (plan.work.kind !== 'task') {
      try {
        const reviewedIds = ids.filter((id) => chosen.has(id))
        const jobs =
          plan.work.kind === 'media'
            ? await queueSelectedMediaSourceJobs(
                plan.work.plugin,
                plan.work.mediaType,
                reviewedIds,
                userId,
                batchId,
              )
            : await queueSelectedTrackSourceJobs(
                plan.work.task,
                reviewedIds,
                userId,
                batchId,
              )
        for (const job of jobs) {
          jobIds.push(job.id)
          for (const id of job.targetIds) accepted.add(id)
        }
      } catch (error) {
        refused(error)
      }
    } else {
      for (const { targetIds, options } of plan.work.inputs) {
        const targets = targetIds.filter((id) => chosen.has(id))
        if (!targets.length) continue
        try {
          const job = await createTaskJob(plan.work.task, userId, {
            taskOptions: {
              ...options,
              ...(Array.isArray(options.trackIds) && { trackIds: targets }),
              batchId,
            },
            queueForBrowse: true,
            skipActive: true,
          })
          jobIds.push(job.id)
          for (const id of targets) accepted.add(id)
        } catch (error) {
          const status = refused(error)
          if (status === 429 || status === 403) break
        }
      }
    }
    if (accepted.size < chosen.size)
      warnings.add(
        `${plan.source.label}: ${chosen.size - accepted.size} selected items could not be queued.`,
      )
    results.push({
      id: plan.source.id,
      ids: ids.filter((id) => accepted.has(id)),
      jobIds,
    })
  }
  return { batchId, sources: results, warnings: [...warnings] }
}
