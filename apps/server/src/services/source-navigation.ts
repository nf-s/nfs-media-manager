import {
  and,
  eq,
  exists,
  inArray,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue, MediaProviderPlugin } from '@repo/media-plugin-sdk'
import type { SourceNavigationLink } from '@repo/schemas/tags'
import { db } from '@/lib/db'
import { providerCurrentState, providerSnapshot } from '@/schemas/db'
import { listLoadedScrapePlugins } from '@/plugins/registry'
import {
  collectionSourceLinks,
  expandSourceTemplate,
  sourceLink,
} from '@/lib/source-navigation'

const StoredCollectionsSchema = z.array(
  z.object({ id: z.string().min(1), name: z.string().min(1) }),
)

function discogsTagProjection(payload: SQL, provider: SQL): SQL<unknown> {
  const record = sql`case when ${provider} = 'legacy-record' then ${payload}->'discogs' else ${payload} end`
  return sql<unknown>`jsonb_build_object(
    'genres', ${record}->'genres', 'styles', ${record}->'styles',
    'master', jsonb_build_object('genres', ${record}->'master'->'genres', 'styles', ${record}->'master'->'styles'),
    'release', jsonb_build_object('genres', ${record}->'release'->'genres', 'styles', ${record}->'release'->'styles'),
    'mainRelease', jsonb_build_object('genres', ${record}->'mainRelease'->'genres', 'styles', ${record}->'mainRelease'->'styles')
  )`
}

export async function getStoredDiscogsTagPayloads(mediaIds: string[]) {
  if (!mediaIds.length) return []
  const history = await db
    .select({
      mediaItemId: providerSnapshot.mediaItemId,
      payload: discogsTagProjection(
        sql`${providerSnapshot.payload}`,
        sql`${providerSnapshot.provider}`,
      ),
    })
    .from(providerSnapshot)
    .where(
      and(
        inArray(providerSnapshot.mediaItemId, mediaIds),
        inArray(providerSnapshot.provider, ['discogs', 'legacy-record']),
      ),
    )
  const current = await db
    .select({
      mediaItemId: providerCurrentState.mediaItemId,
      payload: discogsTagProjection(
        sql`${providerCurrentState.payload}`,
        sql`${providerCurrentState.provider}`,
      ),
    })
    .from(providerCurrentState)
    .where(
      and(
        inArray(providerCurrentState.mediaItemId, mediaIds),
        inArray(providerCurrentState.provider, ['discogs', 'legacy-record']),
      ),
    )
  return [...history, ...current]
}

const COLLECTION_PAYLOAD_BATCH = 100
const COLLECTION_PAYLOAD_WINDOW = 1_000
const COLLECTION_PAYLOAD_BYTES = 1_048_576
const legacyCollectionProviders = ['legacy-record', 'legacy-browser']

function collectionPayloadProviders(readers: readonly MediaProviderPlugin[]) {
  return [
    ...legacyCollectionProviders,
    ...readers.map((plugin) => plugin.manifest.id),
  ]
}

/** Test for the same stored evidence the source reader would load. */
export function collectionPayloadEvidence(
  id: SQLWrapper,
  plugins: readonly MediaProviderPlugin[],
  names: readonly string[],
) {
  const readers = plugins.filter((plugin) => plugin.readStoredCollections)
  const providers = collectionPayloadProviders(readers)
  function hasPayload(
    table: typeof providerCurrentState | typeof providerSnapshot,
  ) {
    if (!readers.length) return sql<boolean>`false`
    const query = db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.mediaItemId, id),
          inArray(table.provider, providers),
          matchingCollectionPayload(table.normalizedData, names),
          table === providerSnapshot
            ? distinctCollectionSnapshot(names)
            : undefined,
        ),
      )
    return sql<boolean>`${exists(query)}`
  }
  return {
    current: hasPayload(providerCurrentState),
    history: hasPayload(providerSnapshot),
  }
}

export function matchingCollectionNames(field: SQL, names: readonly string[]) {
  // Membership keys use JavaScript lowercasing. Retain Unicode candidates for
  // exact comparison in JavaScript, independent of the database's locale.
  return sql`(lower(${field} collate "C") = any(${sql.param(names)}::text[])
    or octet_length(${field}) > char_length(${field}))`
}

function distinctCollectionSnapshot(names: readonly string[]) {
  return notExists(
    db
      .select({ id: providerCurrentState.id })
      .from(providerCurrentState)
      .where(
        and(
          eq(providerCurrentState.mediaItemId, providerSnapshot.mediaItemId),
          eq(providerCurrentState.provider, providerSnapshot.provider),
          or(
            eq(providerCurrentState.latestSnapshotId, providerSnapshot.id),
            // Identical payloads contribute the same links. Keep history
            // whenever the matching current payload will not be read.
            and(
              matchingCollectionPayload(
                providerCurrentState.normalizedData,
                names,
              ),
              eq(providerCurrentState.payload, providerSnapshot.payload),
            ),
          ),
        ),
      ),
  )
}

function matchingCollectionPayload(
  normalized: SQLWrapper,
  names: readonly string[],
) {
  const memberships = sql`from jsonb_array_elements(
    case when jsonb_typeof(${normalized}->'playlists') = 'array'
      then ${normalized}->'playlists' else '[]'::jsonb end
  ) membership where membership->>'kind' = 'collection'`
  // Older payloads can lack normalized memberships and require the plugin reader.
  return sql`(not exists (select 1 ${memberships}) or exists (
    select 1 ${memberships} and ${matchingCollectionNames(sql`membership->>'name'`, names)}
  ))`
}

type CollectionPayload = {
  mediaItemId: string | null
  provider: string
  payload: JsonValue
}

function appendPayloadLinks(
  state: CollectionPayload,
  readers: readonly MediaProviderPlugin[],
  linksByItem: Map<string, SourceNavigationLink[]>,
) {
  const links = state.mediaItemId
    ? linksByItem.get(state.mediaItemId)
    : undefined
  if (!links) return
  for (const plugin of readers) {
    if (
      state.provider !== plugin.manifest.id &&
      !legacyCollectionProviders.includes(state.provider)
    )
      continue
    let stored: unknown
    try {
      stored = plugin.readStoredCollections?.(state.payload)
    } catch {
      // Optional legacy enrichment must not make an otherwise valid detail unavailable.
      continue
    }
    const collections = StoredCollectionsSchema.safeParse(stored)
    if (!collections.success) continue
    for (const collection of collections.data) {
      const link = sourceLink(
        plugin.manifest.id,
        plugin.manifest.displayName,
        collection.name,
        expandSourceTemplate(
          plugin.manifest.sourceNavigation?.collectionUrlTemplate,
          collection,
        ),
      )
      if (
        link &&
        !links.some(
          (existing) =>
            existing.name === link.name && existing.url === link.url,
        )
      )
        links.push(link)
    }
  }
}

type CollectionPayloadRow = CollectionPayload & {
  mediaItemId: string
  phase: number
  sourceKey: string
}

type CollectionPayloadCursor = Pick<
  CollectionPayloadRow,
  'phase' | 'mediaItemId' | 'sourceKey'
>

async function appendMatchingCollectionPayloads(
  currentIds: string[],
  historyIds: string[],
  providers: string[],
  names: readonly string[],
  readers: readonly MediaProviderPlugin[],
  linksByItem: Map<string, SourceNavigationLink[]>,
) {
  let after: CollectionPayloadCursor | undefined
  do {
    const cursor = after
      ? sql`where (phase, media_item_id, source_key) >
          (${after.phase}, ${after.mediaItemId}, ${after.sourceKey})`
      : sql``
    const order = sql`phase, media_item_id, source_key`
    // Size only the prefix that can be sent to the driver, plus the first
    // overflow. A payload larger than the budget advances on its own.
    const { rows } = await db.execute<
      CollectionPayloadRow & { more: boolean }
    >(sql`
      with payload_window as materialized (
        select * from (
          select 0 as phase, media_item_id, provider as source_key, provider, payload
          from ${providerCurrentState}
          where media_item_id = any(${sql.param(currentIds)}::text[])
            and provider = any(${sql.param(providers)}::text[])
            and ${matchingCollectionPayload(providerCurrentState.normalizedData, names)}
          union all
          select 1 as phase, media_item_id, id as source_key, provider, payload
          from ${providerSnapshot}
          where media_item_id = any(${sql.param(historyIds)}::text[])
            and provider = any(${sql.param(providers)}::text[])
            and ${matchingCollectionPayload(providerSnapshot.normalizedData, names)}
            and ${distinctCollectionSnapshot(names)}
        ) candidates
        ${cursor}
        order by ${order}
        limit ${COLLECTION_PAYLOAD_WINDOW + 1}
      ), page_size as (
        select least(${COLLECTION_PAYLOAD_WINDOW}, coalesce((
          select greatest(1, position - 1)
          from (
            select phase, media_item_id, source_key,
              row_number() over payload_order as position,
              sum(octet_length(payload::text)) over payload_order as bytes
            from payload_window
            window payload_order as (order by ${order} rows unbounded preceding)
          ) sized
          where bytes > ${COLLECTION_PAYLOAD_BYTES}
          order by ${order}
          limit 1
        ), ${COLLECTION_PAYLOAD_WINDOW})) as size
      )
      select phase, media_item_id as "mediaItemId", source_key as "sourceKey", provider, payload,
        (select count(*) from payload_window) > (select size from page_size) as more
      from payload_window
      order by ${order}
      limit (select size from page_size)
    `)
    for (const row of rows) appendPayloadLinks(row, readers, linksByItem)
    const last = rows.at(-1)
    after = last?.more
      ? {
          phase: last.phase,
          mediaItemId: last.mediaItemId,
          sourceKey: last.sourceKey,
        }
      : undefined
  } while (after !== undefined)
}

/** Resolve collection provenance with bounded reads of supported legacy payloads. */
export async function getCollectionSourceLinksForItems(
  items: readonly {
    id: string
    metadata: Record<string, unknown>
    currentSource?: boolean
    historicalSource?: boolean
  }[],
  mediaType?: 'album' | 'film',
  collectionNames?: readonly string[],
) {
  const linksByItem = new Map<string, SourceNavigationLink[]>()
  if (!items.length) return linksByItem
  const plugins = (await listLoadedScrapePlugins()).filter(
    (plugin) => !mediaType || plugin.manifest.mediaTypes.includes(mediaType),
  )
  const manifests = plugins.map((plugin) => plugin.manifest)
  for (const item of items)
    linksByItem.set(item.id, collectionSourceLinks(item.metadata, manifests))
  const readers = plugins.filter((plugin) => plugin.readStoredCollections)
  if (readers.length) {
    // Read existing payloads only. Do not normalize/write media or request a scrape.
    const currentIds = [
      ...new Set(
        items
          .filter((item) => item.currentSource !== false)
          .map(({ id }) => id),
      ),
    ]
    const providers = collectionPayloadProviders(readers)
    if (collectionNames) {
      const historyIds = [
        ...new Set(
          items
            .filter((item) => item.historicalSource !== false)
            .map(({ id }) => id),
        ),
      ]
      if (currentIds.length || historyIds.length)
        await appendMatchingCollectionPayloads(
          currentIds,
          historyIds,
          providers,
          collectionNames,
          readers,
          linksByItem,
        )
      return linksByItem
    }
    for (
      let offset = 0;
      offset < currentIds.length;
      offset += COLLECTION_PAYLOAD_BATCH
    ) {
      const batch = currentIds.slice(offset, offset + COLLECTION_PAYLOAD_BATCH)
      const states = await db
        .select({
          mediaItemId: providerCurrentState.mediaItemId,
          provider: providerCurrentState.provider,
          payload: providerCurrentState.payload,
        })
        .from(providerCurrentState)
        .where(
          and(
            inArray(providerCurrentState.mediaItemId, batch),
            inArray(providerCurrentState.provider, providers),
          ),
        )
      for (const state of states)
        appendPayloadLinks(state, readers, linksByItem)
    }
  }
  return linksByItem
}

export async function getCollectionSourceLinks(
  mediaId: string,
  metadata: Record<string, unknown>,
  mediaType?: 'album' | 'film',
) {
  const links = await getCollectionSourceLinksForItems(
    [{ id: mediaId, metadata }],
    mediaType,
  )
  return links.get(mediaId) ?? []
}
