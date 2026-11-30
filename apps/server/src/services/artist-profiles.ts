import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  ArtistProfileSchema,
  ArtistProfileProviderSchema,
  ArtistProviderSnapshotSchema,
  type ArtistProfile,
  type ArtistProviderId,
} from '@repo/schemas/artist-profiles'
import type { PluginArtistResult } from '@repo/media-plugin-sdk'
import { JsonValueSchema, type JsonValue } from '@repo/schemas/common'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import {
  EntityRelationshipCandidateSchema,
  EntityRelationshipSchema,
  type EntityRelationship,
} from '@repo/schemas/entity-relationships'
import type { SourceSnapshot } from '@repo/schemas/media'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { normalizeArtistProviderId } from '@/plugins/builtin/artist-providers'
import {
  artist,
  artistProviderCurrentState,
  artistProviderSnapshot,
} from '@/schemas/db'
import {
  resolveEntityRelationships,
  visibleArtist,
} from './entity-relationships'
import {
  resolveSpotifyArtistIdentity,
  spotifyArtistCatalogIdentities,
  spotifyArtistCatalogIdentityList,
} from './spotify-artist-identity'

import { matchStoredCoreItems } from './musicbrainz-core-backfill'
import { discoveryReader } from './catalog-core-discoveries'
import { lockLibraryTrackWrites } from './album-library-tracks'

type ArtistProfileTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0]

function lockArtist(database: ArtistProfileTransaction, id: string) {
  return database
    .select({ id: artist.id })
    .from(artist)
    .where(eq(artist.id, id))
    .for('update')
}

/** Native artist rows and typed identities from the accepted Core match. */
export function artistExactIdentityEvidence(
  artistId: SQL,
  provider: ArtistProviderId,
) {
  const owner = (column: SQL) =>
    provider === 'lastfm' || provider === 'musicbrainz'
      ? sql`${column} in ('musicbrainz', 'lastfm')`
      : sql`${column} = ${provider}`
  const crossProvider =
    provider === 'lastfm'
      ? 'musicbrainz'
      : provider === 'musicbrainz'
        ? 'lastfm'
        : null
  return sql`
    select native.catalog_external_id as external_id, native.catalog_provider as provider,
      native.name, null::text as snapshot_id, null::text as job_id, native.created_at
    from artist native
    where native.id = ${artistId} and native.catalog_external_id is not null
      and ${owner(sql`native.catalog_provider`)} and native.catalog_provider <> 'spotify'
      and (native.catalog_provider = ${provider} or native.catalog_external_id ~* ${musicBrainzIdPattern.source})
    ${
      crossProvider
        ? sql`
      union all
      select snapshot.normalized_data->>'externalId', state.provider, target.name,
        snapshot.id, snapshot.scrape_job_id, snapshot.created_at
      from artist_provider_current_state state
      join artist target on target.id = state.artist_id
      join artist_provider_snapshot snapshot on snapshot.id = state.latest_snapshot_id
        and snapshot.artist_id = state.artist_id and snapshot.provider = state.provider
      where state.artist_id = ${artistId} and state.provider = ${crossProvider}
        and snapshot.normalized_data->>'externalId' ~* ${musicBrainzIdPattern.source}
    `
        : sql``
    }
    union all
    select entry.identity->>'externalId', 'musicbrainz-core', matched.name,
      snapshot.id, snapshot.scrape_job_id, coalesce(snapshot.created_at, core.updated_at)
    from musicbrainz_core_match core
    join artist matched on matched.id = core.artist_id
    left join artist_provider_current_state state on state.artist_id = core.artist_id
      and state.provider = 'musicbrainz-core'
    left join artist_provider_snapshot snapshot on snapshot.id = state.latest_snapshot_id
    cross join lateral jsonb_array_elements(core.evidence->'identities') as entry(identity)
    where core.artist_id = ${artistId} and core.status in ('automatic', 'manual')
      and entry.identity->>'referenceType' = 'artist'
      and ${owner(sql`entry.identity->>'provider'`)}
      and (entry.identity->>'provider' = ${provider} or entry.identity->>'externalId' ~* ${musicBrainzIdPattern.source})
  `
}

const ArtistExactIdentitiesSchema = z.array(
  z.object({ externalId: z.string(), provider: z.string() }),
)

/** Look up the current profile separately from saved IDs eligible for a refresh. */
export async function loadArtistProviderTarget(
  artistId: string,
  provider: ArtistProviderId,
  transaction?: ArtistProfileTransaction,
  options?: { includeCatalog?: boolean },
) {
  if (transaction) await lockArtist(transaction, artistId)
  const database = transaction ?? db
  const family = spotifyArtistCatalogIdentities(sql`${artist.id}`)
  const current = database
    .select({
      snapshotId: artistProviderSnapshot.id,
      profile: artistProviderSnapshot.normalizedData,
    })
    .from(artistProviderCurrentState)
    .innerJoin(
      artistProviderSnapshot,
      and(
        eq(
          artistProviderSnapshot.id,
          artistProviderCurrentState.latestSnapshotId,
        ),
        eq(artistProviderSnapshot.artistId, artist.id),
        eq(artistProviderSnapshot.provider, provider),
      ),
    )
    .where(
      and(
        eq(artistProviderCurrentState.provider, provider),
        or(
          eq(artistProviderCurrentState.artistId, artist.id),
          provider === 'spotify'
            ? sql`${artistProviderCurrentState.artistId} in (
                select kept.id from artist kept where kept.merged_into_id = ${artist.id}
              )`
            : undefined,
        ),
      ),
    )
    .orderBy(
      desc(eq(artistProviderCurrentState.artistId, artist.id)),
      desc(artistProviderSnapshot.createdAt),
      desc(artistProviderSnapshot.id),
    )
    .limit(1)
    .as('current_profile')
  const [target] = await database
    .select({
      name: artist.name,
      catalogProvider: artist.catalogProvider,
      catalogExternalId: artist.catalogExternalId,
      snapshotId: current.snapshotId,
      profile: current.profile,
      exact: sql`coalesce((
        select jsonb_agg(jsonb_build_object('externalId', evidence.external_id, 'provider', evidence.provider))
        from (${artistExactIdentityEvidence(sql`${artist.id}`, provider)}) evidence
        where evidence.external_id is not null
      ), '[]'::jsonb)`,
      catalog:
        provider === 'spotify'
          ? spotifyArtistCatalogIdentityList(sql`${artist.id}`)
          : sql`'[]'::jsonb`,
    })
    .from(artist)
    .leftJoinLateral(current, sql`true`)
    .where(
      and(
        eq(artist.id, artistId),
        options?.includeCatalog
          ? isNull(artist.mergedIntoId)
          : or(
              visibleArtist,
              and(
                isNull(artist.mergedIntoId),
                eq(artist.catalogProvider, provider),
              ),
              provider === 'spotify'
                ? and(isNull(artist.mergedIntoId), sql`exists (${family})`)
                : undefined,
            ),
      ),
    )
  if (!target) return null
  const builtin = ArtistProfileProviderSchema.safeParse(provider)
  const normalize = (value: string) =>
    builtin.success ? normalizeArtistProviderId(builtin.data, value) : value
  const profileId = target.profile?.externalId
    ? normalize(target.profile.externalId)
    : null
  const spotifyIdentity =
    provider === 'spotify'
      ? resolveSpotifyArtistIdentity(artistId, profileId, target.catalog)
      : null
  const exact = ArtistExactIdentitiesSchema.parse(target.exact).flatMap(
    (entry) => {
      const id = normalize(entry.externalId)
      return id ? [{ ...entry, id }] : []
    },
  )
  const exactIds = [...new Set(exact.map(({ id }) => id))]
  const candidate =
    !spotifyIdentity?.conflictingIds.length && exactIds.length === 1
      ? (exactIds[0] ?? null)
      : null
  const ownId = spotifyIdentity?.externalId ?? profileId
  return {
    name: target.name,
    catalogProvider: target.catalogProvider,
    catalogExternalId: target.catalogExternalId,
    providerArtistId: ownId ?? candidate,
    inferredProviderId:
      !ownId &&
      candidate !== null &&
      !exact.some(
        (entry) => entry.id === candidate && entry.provider === provider,
      ),
    snapshotId: target.snapshotId,
    profile: target.profile,
  }
}

function legacyRelationships(
  entries: NonNullable<ArtistProfile['similarArtists']>,
): EntityRelationship[] {
  return entries.map(({ artistId, ...entry }) => ({
    ...entry,
    kind: 'similar',
    targetType: 'artist',
    ...(artistId ? { targetId: artistId } : {}),
  }))
}

export async function resolveLegacyArtistRelationships(
  artistId: string,
  provider: ArtistProviderId,
  result: PluginArtistResult,
) {
  if (!result.profile.similarArtists?.length) return result
  const resolved = await resolveEntityRelationships(
    { type: 'artist', id: artistId },
    provider,
    legacyRelationships(result.profile.similarArtists),
  )
  return {
    ...result,
    profile: {
      ...result.profile,
      similarArtists: resolved.map(({ name, externalId, targetId }) => ({
        name,
        ...(externalId ? { externalId } : {}),
        ...(targetId ? { artistId: targetId } : {}),
      })),
    },
  }
}

export async function loadCurrentArtistPayloads(
  provider: ArtistProviderId,
  artistIds: string[],
) {
  if (!artistIds.length) return []
  return db
    .select({
      artistId: artist.id,
      name: artist.name,
      payload: artistProviderSnapshot.payload,
    })
    .from(artistProviderCurrentState)
    .innerJoin(artist, eq(artist.id, artistProviderCurrentState.artistId))
    .innerJoin(
      artistProviderSnapshot,
      and(
        eq(
          artistProviderSnapshot.id,
          artistProviderCurrentState.latestSnapshotId,
        ),
        eq(artistProviderSnapshot.artistId, artist.id),
        eq(artistProviderSnapshot.provider, provider),
      ),
    )
    .where(
      and(
        inArray(artist.id, artistIds),
        eq(artistProviderCurrentState.provider, provider),
      ),
    )
}

export async function saveArtistProviderResult(
  artistId: string,
  provider: ArtistProviderId,
  result: { profile: ArtistProfile; payload: JsonValue; scrapeJobId: string },
  transaction?: ArtistProfileTransaction,
  options?: { onlyIfMissing: true },
) {
  const id = nanoid()
  const normalizedData = ArtistProfileSchema.parse(result.profile)
  const payload = JsonValueSchema.parse(result.payload)
  const save = async (database: ArtistProfileTransaction) => {
    if (discoveryReader(database, 'artist'))
      await lockLibraryTrackWrites(database)
    // Serialize the first album's write with explicit artist refreshes.
    await lockArtist(database, artistId)
    if (options?.onlyIfMissing) {
      const existing =
        await database.query.artistProviderCurrentState.findFirst({
          where: (table, operators) =>
            operators.and(
              operators.eq(table.artistId, artistId),
              operators.eq(table.provider, provider),
            ),
        })
      if (existing) return
    }
    await database.insert(artistProviderSnapshot).values({
      id,
      artistId,
      provider,
      normalizedData,
      payload,
      scrapeJobId: result.scrapeJobId,
    })
    await database
      .insert(artistProviderCurrentState)
      .values({ artistId, provider, latestSnapshotId: id })
      .onConflictDoUpdate({
        target: [
          artistProviderCurrentState.artistId,
          artistProviderCurrentState.provider,
        ],
        set: { latestSnapshotId: id, updatedAt: sql`now()` },
      })
    await matchStoredCoreItems(database, 'artist', [artistId], {
      apply: true,
      jobId: result.scrapeJobId,
    })
  }
  await (transaction ? save(transaction) : db.transaction(save))
}

const snapshotColumns = {
  id: artistProviderSnapshot.id,
  provider: artistProviderSnapshot.provider,
  profile: artistProviderSnapshot.normalizedData,
  scrapeJobId: artistProviderSnapshot.scrapeJobId,
  createdAt: artistProviderSnapshot.createdAt,
}
const snapshotSummaryColumns = {
  id: artistProviderSnapshot.id,
  provider: artistProviderSnapshot.provider,
  jobId: artistProviderSnapshot.scrapeJobId,
  createdAt: artistProviderSnapshot.createdAt,
}
function formatSnapshotSummary(
  row: Pick<
    typeof artistProviderSnapshot.$inferSelect,
    'id' | 'provider' | 'createdAt'
  > & { jobId: string | null },
) {
  return { ...row, createdAt: row.createdAt.toISOString(), source: null }
}
const formatSnapshot = (
  row: Pick<
    typeof artistProviderSnapshot.$inferSelect,
    'id' | 'provider' | 'scrapeJobId' | 'createdAt'
  > & { profile: ArtistProfile },
) => {
  const profile = row.profile
  const relationships =
    profile.relationships ??
    (profile.similarArtists &&
      legacyRelationships(profile.similarArtists).filter(
        (relationship) =>
          EntityRelationshipSchema.safeParse(relationship).success,
      ))
  return ArtistProviderSnapshotSchema.parse({
    ...row,
    profile: relationships ? { ...profile, relationships } : profile,
    createdAt: row.createdAt.toISOString(),
  })
}

export async function listCurrentArtistProfiles(artistId: string) {
  const rows = await db
    .select(snapshotColumns)
    .from(artistProviderCurrentState)
    .innerJoin(
      artistProviderSnapshot,
      eq(
        artistProviderSnapshot.id,
        artistProviderCurrentState.latestSnapshotId,
      ),
    )
    .where(
      or(
        eq(artistProviderCurrentState.artistId, artistId),
        inArray(artistProviderCurrentState.artistId, mergedArtistIds(artistId)),
      ),
    )
    .orderBy(
      desc(eq(artistProviderCurrentState.artistId, artistId)),
      desc(artistProviderSnapshot.createdAt),
      desc(artistProviderSnapshot.id),
    )
  return Promise.all(
    rows
      .filter(
        (row, index) =>
          rows.findIndex((other) => other.provider === row.provider) === index,
      )
      .map(async (row) => {
        const snapshot = formatSnapshot(row)
        if (!snapshot.profile.relationships?.length) return snapshot
        const candidates = snapshot.profile.relationships.map((relationship) =>
          EntityRelationshipCandidateSchema.parse(relationship),
        )
        return {
          ...snapshot,
          profile: {
            ...snapshot.profile,
            relationships: await resolveEntityRelationships(
              { type: 'artist', id: artistId },
              snapshot.provider,
              candidates,
            ),
          },
        }
      }),
  )
}

function mergedArtistIds(id: string) {
  return db
    .select({ id: artist.id })
    .from(artist)
    .where(eq(artist.mergedIntoId, id))
}

function profileHistoryFilter(
  artistId: string,
  provider: ArtistProviderId | undefined,
) {
  return and(
    or(
      eq(artistProviderSnapshot.artistId, artistId),
      inArray(artistProviderSnapshot.artistId, mergedArtistIds(artistId)),
    ),
    provider === undefined
      ? undefined
      : eq(artistProviderSnapshot.provider, provider),
  )
}

export async function countArtistProfileHistory(
  artistId: string,
  provider?: ArtistProviderId,
) {
  const [row] = await db
    .select({ value: count() })
    .from(artistProviderSnapshot)
    .where(profileHistoryFilter(artistId, provider))
  return row?.value ?? 0
}

export async function listArtistProfileHistory(
  artistId: string,
  size: number,
  offset = 0,
  provider?: ArtistProviderId,
) {
  const rows = await db
    .select(snapshotColumns)
    .from(artistProviderSnapshot)
    .where(profileHistoryFilter(artistId, provider))
    .orderBy(
      desc(artistProviderSnapshot.createdAt),
      desc(artistProviderSnapshot.id),
    )
    .limit(size)
    .offset(offset)
  return rows.map(formatSnapshot)
}

export async function listArtistSourceSnapshots(
  id: string,
  provider: ArtistProviderId,
  { page, size }: { page: number; size: number },
) {
  const [totalCount, rows] = await Promise.all([
    countArtistProfileHistory(id, provider),
    db
      .select(snapshotSummaryColumns)
      .from(artistProviderSnapshot)
      .where(profileHistoryFilter(id, provider))
      .orderBy(
        desc(artistProviderSnapshot.createdAt),
        desc(artistProviderSnapshot.id),
      )
      .limit(size)
      .offset((page - 1) * size),
  ])
  return {
    page,
    size,
    totalCount,
    pageCount: Math.ceil(totalCount / size),
    items: rows.map(formatSnapshotSummary),
  }
}

export async function getArtistSourceSnapshot(
  id: string,
  provider: ArtistProviderId,
  snapshotId: string,
): Promise<SourceSnapshot> {
  const [row] = await db
    .select({
      ...snapshotSummaryColumns,
      data: artistProviderSnapshot.payload,
      normalizedData: artistProviderSnapshot.normalizedData,
    })
    .from(artistProviderSnapshot)
    .where(
      and(
        profileHistoryFilter(id, provider),
        eq(artistProviderSnapshot.id, snapshotId),
      ),
    )
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Snapshot not found.' })
  const { data, normalizedData, ...summary } = row
  return { ...formatSnapshotSummary(summary), data, normalizedData }
}
