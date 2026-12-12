import { and, eq, gt, inArray, sql, type SQL } from 'drizzle-orm'
import type { MediaProviderPlugin } from '@repo/media-plugin-sdk'
import {
  ARTIST_ENRICHMENT_TASK,
  ArtistProfileProviderSchema,
  type ArtistProfileProvider,
} from '@repo/schemas/artist-profiles'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import type { CatalogScopeQuery } from '@repo/schemas/catalog'
import { spotifyIdPattern } from '@repo/schemas/playback'
import { MIX_METADATA_REFRESH_TASK } from '@repo/schemas/subscriptions'
import { getScrapePlugin } from '@/plugins/registry'
import { env } from '@/env'
import { db } from '@/lib/db'
import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { z } from 'zod'
import { browseSourceCatalog } from './browse-source-catalog'
import { artistExactIdentityEvidence } from './artist-profiles'
import { spotifyArtistCatalogIdentities } from './spotify-artist-identity'
import {
  MixMetadataStationSchema,
  stationEpisodeUrl,
} from './refresh-mix-metadata'
import { mixStationPlugins } from '@/plugins/builtin/mix-stations'
import { playlist } from '@/schemas/db'
import { catalogScopeCondition } from './catalog-scope'

const ExceptionIdRows = z.array(z.object({ id: z.string() }))

/** Keep the candidate payload bounded independently of the catalog size. */
async function normalizeBrowseExceptions<T extends { id: string }>(
  read: (after: string | undefined, size: number) => Promise<T[]>,
  identify: (rows: T[]) => Promise<Iterable<string>>,
) {
  const size = 250
  const accepted: string[] = []
  let after: string | undefined
  do {
    const rows = await read(after, size)
    accepted.push(...(await identify(rows)))
    after = rows.length === size ? rows.at(-1)?.id : undefined
  } while (after !== undefined)
  return accepted
}

export function supportsSelectedMediaJobs(
  plugin: MediaProviderPlugin,
  kind: 'film' | 'album',
) {
  return Boolean(
    plugin.scrapeMediaItem &&
    plugin.manifest.mediaTypes.includes(kind) &&
    (!plugin.manifest.localWorkerRequired ||
      env.RUNTIME_KIND === 'cloudflare') &&
    plugin.manifest.maxItemsPerJob !== 0,
  )
}

function mediaSourceInactive(id: SQL, provider: string) {
  return sql`(not exists (
    select 1 from scrape_job_item i join scrape_job j on j.id = i.job_id
    where i.media_item_id = ${id} and i.provider = ${provider}
      and i.status in ('queued', 'running') and j.status in ('queued', 'running')
  ) and not exists (
    select 1 from match_decision d where d.subject_kind in ('album','film')
      and d.subject_id = ${id} and d.provider = ${provider}
      and d.action = 'no-match' and d.superseded_by_id is null
  ))`
}

/** Match the film branch of canIdentifyMedia, together with the active-item queue fence. */
export function filmSourceEligibility(id: SQL, plugin: MediaProviderPlugin) {
  if (!supportsSelectedMediaJobs(plugin, 'film')) return sql`false`
  const types = plugin.manifest.identifierTypes ?? []
  const identifiable =
    types.length === 0
      ? sql`true`
      : sql`exists (
    select 1 from provider_reference r where r.media_item_id = ${id}
      and r.reference_type = any(${sql.param(types)}::text[]) and case r.reference_type
        when 'imdb' then r.external_id ~ '^tt[0-9]+$'
        when 'tmdb' then r.external_id ~ '^[0-9]+$'
        else r.external_id ~ '[^[:space:]]' end
  )`
  return sql`(${identifiable} and ${mediaSourceInactive(id, plugin.manifest.id)})`
}

export async function filmBrowseSourceEligibility(id: SQL) {
  const plugins = await Promise.all(
    browseSourceCatalog.films.map((source) => getScrapePlugin(source.id)),
  )
  const conditions = plugins.flatMap((plugin) =>
    plugin ? [filmSourceEligibility(id, plugin)] : [],
  )
  return conditions.length
    ? sql`(${sql.join(conditions, sql` or `)})`
    : sql`false`
}

const nonWhitespace =
  '[^ \t\n\r\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'

function albumSourceDirectId(id: SQL, plugin: MediaProviderPlugin) {
  const { id: provider, identifierTypes = [] } = plugin.manifest
  const albumId = sql`r.external_id`
  const spotifyId = sql`((r.reference_type = 'spotify' or (r.provider = 'spotify' and r.reference_type in ('album', 'spotify_album'))) and ${spotifyAlbumIdSql(albumId)} is not null)`
  const match =
    provider === 'spotify'
      ? spotifyId
      : provider === 'tidal'
        ? sql`(${spotifyId} or (r.provider = 'tidal' and r.reference_type = 'album' and btrim(r.external_id) ~ '^[0-9]{1,20}$'))`
        : provider === 'discogs'
          ? sql`(r.provider = 'discogs' and r.reference_type = any(${sql.param(identifierTypes.filter((type) => type === 'master' || type === 'release'))}::text[])
        and case when r.external_id ~ '^[1-9][0-9]{0,15}$' then r.external_id::numeric <= 9007199254740991 else false end)`
          : sql`false`
  return sql`(${mediaSourceInactive(id, provider)} and exists (
    select 1 from provider_reference r where r.media_item_id = ${id}
      and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
      and r.metadata->>'superseded' is distinct from 'true' and ${match}
  ))`
}

/** Common album names and identifiers are decided in SQL. Normalize only exceptional stored IDs. */
export async function albumBrowseSourceEligibility(
  id: SQL,
  title: SQL,
  scope: CatalogScopeQuery,
) {
  const loaded = await Promise.all(
    browseSourceCatalog.albums.map(({ id }) => getScrapePlugin(id)),
  )
  const media = loaded.flatMap((plugin) =>
    plugin && supportsSelectedMediaJobs(plugin, 'album') ? [plugin] : [],
  )
  const nameProviders = media
    .filter(({ manifest }) => manifest.supportsNameLookup)
    .map(({ manifest }) => manifest.id)
  const direct = media.filter(({ manifest }) =>
    ['spotify', 'tidal', 'discogs'].includes(manifest.id),
  )
  if (!loaded.some(Boolean)) return sql`false`
  const byName = (target: SQL, name: SQL) =>
    nameProviders.length
      ? sql`(${name} ~ ${nonWhitespace} and exists (
    select 1 from media_credit c join artist a on a.id = c.artist_id
    where c.media_item_id = ${target} and c.role = 'artist' and a.name ~ ${nonWhitespace}
  ) and ${either(nameProviders.map((provider) => mediaSourceInactive(target, provider)))})`
      : sql`false`
  const mayHaveIdentity = sql`(a.spotify_url is not null or exists (select 1 from provider_reference r where r.media_item_id = m.id)
    or exists (select 1 from provider_reference_override r where r.media_item_id = m.id)
    ${loaded.some((plugin) => plugin?.manifest.id === 'sonovault') ? sql`or exists (select 1 from track t where t.album_media_item_id = m.id)` : sql``})`
  const common = (target: SQL, name: SQL) =>
    either([
      byName(target, name),
      ...direct.map((plugin) => albumSourceDirectId(target, plugin)),
    ])
  const { eligibleBrowseSourceIds } = await import('./browse-sources')
  const accepted = await normalizeBrowseExceptions(
    async (after, size) =>
      ExceptionIdRows.parse(
        (
          await db.execute(sql`
    select m.id from media_item m left join album a on a.media_item_id = m.id
    where m.media_type = 'album' and m.metadata->>'legacyHidden' is distinct from 'true'
      and ${catalogScopeCondition(sql`m.id`, sql`m.in_library`, scope)} and ${mayHaveIdentity}
      and not (${common(sql`m.id`, sql`m.title`)}) ${after === undefined ? sql`` : sql`and m.id > ${after}`}
    order by m.id limit ${size}
  `)
        ).rows,
      ),
    (rows) =>
      eligibleBrowseSourceIds(
        'albums',
        rows.map(({ id }) => id),
        null,
      ),
  )
  return sql`(${common(id, title)} or ${id} = any(${sql.param(accepted)}::text[]))`
}

export function mixSourceInactive(id: SQL, station: string) {
  return sql`not exists (select 1 from scrape_job j where j.provider = ${station}
    and j.status in ('queued', 'running') and j.options->>'task' = '${sql.raw(MIX_METADATA_REFRESH_TASK)}'
    and j.options->>'mixId' = ${id})`
}

async function mixStationBrowseSourceEligibility(
  station: z.infer<typeof MixMetadataStationSchema>,
  id: SQL,
  url: SQL,
  type: SQL,
) {
  const site = mixStationPlugins[station].manifest.siteUrl
  if (!site) return sql`false`
  const origin = site.replaceAll('.', '[.]')
  const slug = '[a-zA-Z0-9_~-]+'
  const path =
    station === 'rinse' ? `/episodes/${slug}` : `/shows/${slug}/${slug}`
  const canonical = `^${origin}${path}/?$`
  const candidate = sql`(candidate.type = ${station} and candidate.id like ${`${station}.%`}
    and ${mixSourceInactive(sql`candidate.id`, station)})`
  const rows = z.array(z.object({ id: z.string(), url: z.string() }))
  const unusual = await normalizeBrowseExceptions(
    async (after, size) =>
      rows.parse(
        (
          await db.execute(sql`
    select candidate.id, candidate.url from subscription_item candidate
    where ${candidate} and candidate.url is not null and candidate.url !~ ${canonical}
      ${after === undefined ? sql`` : sql`and candidate.id > ${after}`}
    order by candidate.id limit ${size}
  `)
        ).rows,
      ),
    async (rows) =>
      rows
        .filter(({ url }) => stationEpisodeUrl(url, station))
        .map(({ id }) => id),
  )
  return sql`(${type} = ${station} and ${id} like ${`${station}.%`} and ${mixSourceInactive(id, station)}
    and (${url} ~ ${canonical} or ${id} = any(${sql.param(unusual)}::text[])))`
}

export async function mixBrowseSourceEligibility(id: SQL, url: SQL, type: SQL) {
  const loaded = await Promise.all(
    MixMetadataStationSchema.options.map(async (station) =>
      (await getScrapePlugin(station))
        ? mixStationBrowseSourceEligibility(station, id, url, type)
        : null,
    ),
  )
  return either(loaded.flatMap((condition) => (condition ? [condition] : [])))
}

export function albumCollectionSourceInactive(id: SQL, provider: string) {
  return sql`not exists (select 1 from scrape_job j where j.provider = ${provider}
    and j.status in ('queued', 'running') and j.options->>'task' = '${sql.raw(ALBUM_COLLECTION_SCAN_TASK)}'
    and j.options->>'collectionId' = ${id})`
}

async function legacyCollectionSourceIds(
  plugin: MediaProviderPlugin,
  ids?: string[],
) {
  if (!plugin.manifest.sourceNavigation?.collectionUrlTemplate) return []
  const { verifiedLegacyAlbumCollectionIds } =
    await import('./album-collection-scan')
  const { possibleLegacyAlbumCollectionSource } = await import('./collections')
  const candidates = ids
    ? inArray(playlist.id, ids)
    : possibleLegacyAlbumCollectionSource(plugin)
  return normalizeBrowseExceptions(
    (after, size) =>
      db
        .select({
          id: playlist.id,
          name: playlist.name,
          catalogProvider: playlist.catalogProvider,
          catalogExternalId: playlist.catalogExternalId,
        })
        .from(playlist)
        .where(
          and(
            eq(playlist.kind, 'collection'),
            candidates,
            after === undefined ? undefined : gt(playlist.id, after),
            sql`(nullif(${playlist.catalogProvider}, '') is null or nullif(${playlist.catalogExternalId}, '') is null)`,
            albumCollectionSourceInactive(
              sql`${playlist.id}`,
              plugin.manifest.id,
            ),
          ),
        )
        .orderBy(playlist.id)
        .limit(size),
    (rows) => verifiedLegacyAlbumCollectionIds(plugin, rows),
  )
}

function nativeAlbumCollectionSource(
  id: SQL,
  providerColumn: SQL,
  externalId: SQL,
  provider: string,
) {
  return sql`(${providerColumn} = ${provider} and nullif(${externalId}, '') is not null and ${albumCollectionSourceInactive(id, provider)})`
}

export async function eligibleAlbumCollectionSourceIds(
  plugin: MediaProviderPlugin,
  ids: string[],
) {
  if (
    !plugin.fetchAlbumCollectionPage ||
    !plugin.manifest.mediaTypes.includes('album')
  )
    return []
  const [native, legacy] = await Promise.all([
    db
      .select({ id: playlist.id })
      .from(playlist)
      .where(
        and(
          eq(playlist.kind, 'collection'),
          inArray(playlist.id, ids),
          nativeAlbumCollectionSource(
            sql`${playlist.id}`,
            sql`${playlist.catalogProvider}`,
            sql`${playlist.catalogExternalId}`,
            plugin.manifest.id,
          ),
        ),
      ),
    legacyCollectionSourceIds(plugin, ids),
  ])
  return [...native.map(({ id }) => id), ...legacy]
}

export async function browseAlbumCollectionSourceEligibility() {
  const loaded = await Promise.all(
    browseSourceCatalog['albums/collections'].map(({ id }) =>
      getScrapePlugin(id),
    ),
  )
  const sources = await Promise.all(
    loaded
      .flatMap((plugin) =>
        plugin?.fetchAlbumCollectionPage &&
        plugin.manifest.mediaTypes.includes('album')
          ? [plugin]
          : [],
      )
      .map(async (plugin) => ({
        provider: plugin.manifest.id,
        legacy: await legacyCollectionSourceIds(plugin),
      })),
  )
  return (id: SQL, provider: SQL, externalId: SQL) =>
    either(
      sources.map(
        (source) => sql`(
    ${nativeAlbumCollectionSource(id, provider, externalId, source.provider)} or ${id} = any(${sql.param(source.legacy)}::text[])
  )`,
      ),
    )
}

export function artistSourceInactive(id: SQL, provider: ArtistProfileProvider) {
  return sql`(not exists (select 1 from scrape_job j where j.provider = ${provider}
    and j.status in ('queued', 'running') and j.options->>'task' = '${sql.raw(ARTIST_ENRICHMENT_TASK)}'
    and j.options->>'artistId' = ${id})
    and not exists (select 1 from match_decision d where d.subject_kind = 'artist'
      and d.subject_id = ${id} and d.provider = ${provider}
      and d.action = 'no-match' and d.superseded_by_id is null))`
}

function artistHasUnambiguousStoredEvidence(
  id: SQL,
  provider: ArtistProfileProvider,
) {
  if (provider === 'spotify')
    return sql`(exists (select 1 from artist_provider_current_state state
      join artist_provider_snapshot snap on snap.id = state.latest_snapshot_id
      where state.artist_id = ${id} and state.provider = 'spotify'
        and (snap.normalized_data->>'externalId') collate "C" ~ ${spotifyIdPattern.source}) or (
      select count(*) <= 1 or coalesce(bool_or(source.id = ${id}), false)
      from (${spotifyArtistCatalogIdentities(id)}) source))`
  return sql`(select count(distinct e.external_id) <= 1
    from (${artistExactIdentityEvidence(id, provider)}) e)`
}

function either(conditions: SQL[]) {
  return conditions.length
    ? sql`(${sql.join(conditions, sql` or `)})`
    : sql`false`
}

/** Queue-free profiles qualify in SQL. Only conflicting raw spellings need provider URL normalization. */
export async function artistBrowseSourceEligibility(id: SQL) {
  const loaded = await Promise.all(
    browseSourceCatalog.artists.map(async ({ id }) =>
      (await getScrapePlugin(id))
        ? ArtistProfileProviderSchema.parse(id)
        : null,
    ),
  )
  const providers = loaded.flatMap((provider) => (provider ? [provider] : []))
  const named = (target: SQL) =>
    either(
      providers.map(
        (provider) =>
          sql`(${artistSourceInactive(target, provider)} and ${artistHasUnambiguousStoredEvidence(target, provider)})`,
      ),
    )
  const normalize = providers.filter((provider) => provider !== 'spotify')
  if (!normalize.length) return named(id)

  // An artist without any native, cross-profile or Core identity always
  // qualifies when a provider is idle. Its name never needs normalization here.
  const candidate = sql`a.id`
  const possible = either(
    normalize.map(
      (provider) => sql`(${artistSourceInactive(candidate, provider)} and
    not (${artistHasUnambiguousStoredEvidence(candidate, provider)}))`,
    ),
  )
  const { artistSourceIds } = await import('./browse-sources')
  const eligible = await normalizeBrowseExceptions(
    async (after, size) =>
      ExceptionIdRows.parse(
        (
          await db.execute(sql`
    with known as (
      select id from artist where catalog_external_id is not null
      union select artist_id as id from artist_provider_current_state where provider in ('lastfm', 'musicbrainz')
      union select artist_id as id from musicbrainz_core_match where status in ('automatic', 'manual')
    )
    select a.id from known join artist a using (id)
    where a.merged_into_id is null and not (${named(candidate)}) and ${possible}
      ${after === undefined ? sql`` : sql`and a.id > ${after}`} order by a.id limit ${size}
  `)
        ).rows,
      ),
    async (rows) => {
      const accepted = new Set<string>()
      for (const provider of normalize) {
        const pending = rows
          .map(({ id }) => id)
          .filter((id) => !accepted.has(id))
        for (const id of await artistSourceIds(provider, pending))
          accepted.add(id)
      }
      return accepted
    },
  )
  return sql`(${named(id)} or ${id} = any(${sql.param(eligible)}::text[]))`
}
