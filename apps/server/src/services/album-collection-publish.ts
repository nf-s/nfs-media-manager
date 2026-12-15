import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type {
  AlbumCollectionGroup,
  AlbumCollectionProviderPage,
  AlbumReleaseHint,
  JsonValue,
  MediaProviderPlugin,
  MediaPluginMediaIdentity,
  PluginNormalizedResult,
} from '@repo/media-plugin-sdk'
import { JsonValueSchema } from '@repo/schemas/common'
import {
  albumReferenceAddress,
  confirmedSpotifyAlbumId,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { albumNameKey } from '@/lib/album-import-candidates'
import { albumEvidenceTrackNames } from '@/lib/album-release-track-evidence'
import { albumSeriesCreditKey } from '@/lib/album-series-candidate-keys'
import type { db } from '@/lib/db'
import { artistKeys, baseTitleKey, plainKey } from '@/lib/lastfm-album-matching'
import { nativeCollectionId, parseOptionalDate } from '@/lib/media-utils'
import { expandSourceTemplate } from '@/lib/source-navigation'
import {
  album,
  artist,
  catalogMediaAlias,
  catalogObservation,
  matchReviewItem,
  mediaCredit,
  mediaItem,
  mediaItemTag,
  playlist,
  playlistItem,
  providerReference,
  providerReferenceOverride,
  providerSnapshot,
  scrapeJob,
} from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { orderedCollectionMembers } from './album-collection-members'
import { crossListedCollectionRank } from './album-collection-ranks'
import { matchDiscogsListItems } from './discogs-list-matches'
import { matchIdentity, matchCandidate } from './match-decisions'
import {
  reviewItemId,
  storeReviewItems,
  type ReviewItem,
} from './match-review-items'
import {
  matchesAlbumReleaseReference,
  readAlbumReleaseHint,
} from './album-release-hints'
import { writeArtistCredits } from './artist-names'
import {
  catalogReferenceValues,
  newCatalogMediaId,
  observeCatalogOccurrences,
  resolveCatalogReferences,
  writeOutsideCatalogMedia,
  type CatalogMedia,
  type CatalogOccurrence,
} from './catalog-discoveries'
import {
  discoveryCoreBasis,
  discoveryCoreBlocked,
  recordDiscoveryCoreMatch,
  resolveCoreDiscoveries,
  withDiscoveryDetails,
} from './catalog-core-discoveries'
import {
  lockTagWrites,
  providerTagOccurrence,
  resolveProviderTagNames,
  upsertTagOccurrences,
} from './tag-state'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type PublishInput = {
  collectionId: string
  scanId?: string
  provider: string
  externalId: string
  jobId: string
  pages: { page: AlbumCollectionProviderPage; responseId: string }[]
  plugin: MediaProviderPlugin
}
type GroupEntry = {
  group: AlbumCollectionGroup
  page: number
  position: number
  responseId: string
}

const operation = 'album-collection-scan'
const releaseSource = z.enum(['spotify', 'musicbrainz', 'discogs'])
const batchSize = 500
const snapshotBatchSize = 16
const countsSchema = z.object({
  groups: z.number().int().nonnegative(),
  skippedGroups: z.number().int().nonnegative().optional(),
  torrents: z.number().int().nonnegative(),
  matchedLibrary: z.number().int().nonnegative(),
  newShadow: z.number().int().nonnegative(),
  reusedShadow: z.number().int().nonnegative(),
  needsReview: z.number().int().nonnegative(),
})

type Reference = Pick<
  typeof providerReference.$inferSelect,
  'provider' | 'referenceType' | 'externalId'
>
type StoredReference = Reference &
  Pick<typeof providerReference.$inferSelect, 'metadata' | 'isPrimary'>
type Candidate = {
  id: string
  inLibrary: boolean
  editionOfId: string | null
  spotifyUrl: string | null
  display: MediaPluginMediaIdentity
  references: StoredReference[]
  overrides: Reference[]
  rejected: RejectedAlbumIdentity[]
  spotifyId: string | null
  hidden: boolean
}
type Decision = {
  candidate?: Candidate
  reason: string
  review: boolean
  useReference: boolean
  exact: boolean
  checked: { id: string; reason: string }[]
}

const candidateReferenceSchema = z.object({
  mediaItemId: z.string(),
  provider: z.string(),
  referenceType: z.string(),
  externalId: z.string(),
})
const candidateEvidenceSchema = z.object({
  credits: z.array(z.object({ id: z.string(), name: z.string() })),
  references: z.array(
    candidateReferenceSchema.extend({
      metadata: z.record(z.string(), JsonValueSchema).nullable(),
      isPrimary: z.boolean(),
    }),
  ),
  overrides: z.array(candidateReferenceSchema),
})

function matchKey(title: string, names: readonly string[]) {
  return JSON.stringify([
    albumNameKey(title),
    [...new Set(names.map(albumNameKey))].sort(),
  ])
}

function searchKeys(title: string, names: readonly string[]) {
  const titleKey = baseTitleKey(title)
  return [...new Set(names.flatMap(artistKeys))].map((artist) =>
    JSON.stringify([titleKey, artist]),
  )
}

function hintReference(
  candidate: Candidate,
  source: AlbumReleaseHint['source'],
) {
  const rejected = createAlbumMatchRejectionPredicate(
    source,
    candidate.rejected,
  )
  if (source === 'spotify') return candidate.spotifyId
  const overrides = candidate.overrides.filter((ref) =>
    matchesAlbumReleaseReference(source, ref),
  )
  const references = candidate.references.filter(
    (ref) =>
      matchesAlbumReleaseReference(source, ref) &&
      isAcceptedAlbumReference(ref) &&
      !rejected(ref),
  )
  const primary = references.filter((ref) => ref.isPrimary)
  const active = overrides.length
    ? overrides
    : primary.length
      ? primary
      : references
  if (
    source === 'discogs' &&
    active.some((ref) => ref.referenceType !== 'master')
  )
    return
  const ids = new Set(
    active.filter((ref) => !rejected(ref)).map((ref) => ref.externalId),
  )
  if (ids.size === 1) return [...ids][0]
}

const hintReferences = z.array(
  z.object({
    id: z.string(),
    source: releaseSource,
    external_id: z.string(),
    snapshots: z.array(z.string()),
    tracks: z.array(z.string()),
  }),
)

async function loadReleaseHints(
  tx: Transaction,
  candidates: Map<string, Candidate>,
) {
  const input = [...candidates.values()].flatMap((candidate) =>
    releaseSource.options.flatMap((source) => {
      const externalId = hintReference(candidate, source)
      return externalId
        ? [{ id: candidate.id, source, external_id: externalId }]
        : []
    }),
  )
  if (!input.length) return
  // Pin the newest eight IDs together. Later inserts must not shift the fallback order.
  const pinned = hintReferences.parse(
    (
      await tx.execute(sql`
    select r.id, r.source, r.external_id,
      array(select s.id from provider_snapshot s
        where s.media_item_id = r.id and s.provider in (r.source, 'legacy-record')
          and case r.source
            when 'discogs' then r.external_id in (s.payload #>> '{discogs,master,id}', s.payload #>> '{master,id}')
            when 'musicbrainz' then r.external_id in (s.payload->>'id', s.payload #>> '{releaseGroup,id}', s.payload #>> '{mb,releaseGroup,id}')
            else r.external_id in (s.payload->>'id', s.payload #>> '{data,id}', s.payload #>> '{spotify,id}')
          end
        order by s.created_at desc, s.id desc limit 8) as snapshots,
      array(select title from track where album_media_item_id = r.id order by position limit 501) as tracks
    from jsonb_to_recordset(${JSON.stringify(input)}::jsonb) as r(id text, source text, external_id text)
  `)
    ).rows,
  )
  // Preserve source order even when the usable snapshots have different ranks.
  for (const source of [...releaseSource.options].sort()) {
    let pending = pinned.filter(
      (ref) => ref.source === source && ref.snapshots.length,
    )
    for (let rank = 0; pending.length; rank++) {
      const older: typeof pending = []
      for (let start = 0; start < pending.length; start += snapshotBatchSize) {
        const batch = pending.slice(start, start + snapshotBatchSize)
        const ids = batch.flatMap((ref) => ref.snapshots.slice(rank, rank + 1))
        const snapshots = await tx
          .select({
            id: providerSnapshot.id,
            provider: providerSnapshot.provider,
            payload: providerSnapshot.payload,
          })
          .from(providerSnapshot)
          .where(inArray(providerSnapshot.id, ids))
        const byId = new Map(
          snapshots.map((snapshot) => [snapshot.id, snapshot]),
        )
        for (const ref of batch) {
          const target = candidates.get(ref.id)?.display
          if (!target) continue
          const snapshotId = ref.snapshots[rank]
          const snapshot = snapshotId && byId.get(snapshotId)
          const hint =
            snapshot &&
            readAlbumReleaseHint(
              source,
              ref.external_id,
              snapshot.provider,
              snapshot.payload,
              albumEvidenceTrackNames(ref.tracks),
              true,
            )
          if (hint) target.releaseHints = [...(target.releaseHints ?? []), hint]
          else if (rank + 1 < ref.snapshots.length) older.push(ref)
        }
      }
      pending = older
    }
  }
}

async function readCandidates(
  tx: Transaction,
  provider: string,
  type: string,
  groups: AlbumCollectionGroup[],
  exactIds: string[],
) {
  const candidates = new Map<string, Candidate>()
  if (!groups.length) return candidates
  const titles = [...new Set(groups.map((group) => albumNameKey(group.title)))]
  const baseTitles = new Set(groups.map(({ title }) => baseTitleKey(title)))
  const selectable = sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`
  const names = [
    ...new Set(
      groups.flatMap(({ artists }) =>
        artists.flatMap((name) => [plainKey(name), ...artistKeys(name)]),
      ),
    ),
  ]
  const albumCredit = and(
    eq(mediaItem.mediaType, 'album'),
    sql`${mediaCredit.role} = 'artist'`,
    selectable,
  )
  // Separate indexed credit branches before applying the shared edition title key.
  const plausible = names.length
    ? await tx
        .selectDistinct({ id: mediaItem.id, title: mediaItem.title })
        .from(artist)
        .innerJoin(mediaCredit, eq(mediaCredit.artistId, artist.id))
        .innerJoin(mediaItem, eq(mediaItem.id, mediaCredit.mediaItemId))
        .where(
          and(
            albumCredit,
            sql`${albumSeriesCreditKey(artist.name)} = any(${sql.param(names)}::text[])`,
          ),
        )
        .union(
          tx
            .select({ id: mediaItem.id, title: mediaItem.title })
            .from(mediaCredit)
            .innerJoin(mediaItem, eq(mediaItem.id, mediaCredit.mediaItemId))
            .where(
              and(
                albumCredit,
                sql`${mediaCredit.creditedAs} is not null`,
                sql`${albumSeriesCreditKey(mediaCredit.creditedAs)} = any(${sql.param(names)}::text[])`,
              ),
            ),
        )
    : []
  const plausibleIds = plausible
    .filter(({ title }) => baseTitles.has(baseTitleKey(title)))
    .map(({ id }) => id)
  const explicit = tx
    .select({ id: providerReferenceOverride.mediaItemId })
    .from(providerReferenceOverride)
    .where(
      and(
        eq(providerReferenceOverride.provider, provider),
        eq(providerReferenceOverride.referenceType, type),
        inArray(
          providerReferenceOverride.externalId,
          groups.map(({ externalId }) => externalId),
        ),
      ),
    )
  const byTitle = tx
    .select({ id: mediaItem.id })
    .from(mediaItem)
    .where(
      and(
        eq(mediaItem.mediaType, 'album'),
        selectable,
        inArray(
          sql`lower(trim(regexp_replace(${mediaItem.title}, '[[:space:]]+', ' ', 'g')))`,
          titles,
        ),
      ),
    )
  const candidateIds = tx.$with('collection_scan_candidates').as(
    tx
      .select({ id: mediaItem.id })
      .from(mediaItem)
      .where(
        inArray(mediaItem.id, [...new Set([...exactIds, ...plausibleIds])]),
      )
      .union(explicit)
      .union(byTitle),
  )
  const scopedCandidates = tx
    .with(candidateIds)
    .select({
      id: mediaItem.id,
      title: mediaItem.title,
      inLibrary: mediaItem.inLibrary,
      releaseDate: mediaItem.releaseDate,
      spotifyUrl: album.spotifyUrl,
      editionOfId: album.editionOfId,
      visible: sql<boolean>`${selectable}`,
    })
    .from(candidateIds)
    .innerJoin(mediaItem, eq(mediaItem.id, candidateIds.id))
    .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
    .leftJoin(catalogMediaAlias, eq(catalogMediaAlias.aliasId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.mediaType, 'album'),
        sql`${catalogMediaAlias.aliasId} is null`,
      ),
    )
    .orderBy(asc(mediaItem.id))
  const rows = await scopedCandidates.for('update', { of: mediaItem })
  const ids = rows.map(({ id }) => id)
  if (!ids.length) return candidates
  const providers = [provider, ...releaseSource.options]
  const evidence = await tx.execute(sql`
    with requested as (select unnest(${sql.param(ids)}::text[]) as id)
    select
      coalesce((select jsonb_agg(jsonb_build_object('id', c.media_item_id, 'name', coalesce(c.credited_as, a.name))
        order by c.billing_order, a.name)
        from requested join media_credit c on c.media_item_id = requested.id and c.role = 'artist'
        join artist a on a.id = c.artist_id), '[]'::jsonb) as credits,
      coalesce((select jsonb_agg(jsonb_build_object('mediaItemId', r.media_item_id, 'provider', r.provider,
        'referenceType', r.reference_type, 'externalId', r.external_id, 'metadata', r.metadata, 'isPrimary', r.is_primary))
        from requested join provider_reference r on r.media_item_id = requested.id
        where r.provider = any(${sql.param(providers)}::text[]) or r.reference_type = 'spotify'), '[]'::jsonb) as references,
      coalesce((select jsonb_agg(jsonb_build_object('mediaItemId', o.media_item_id, 'provider', o.provider,
        'referenceType', o.reference_type, 'externalId', o.external_id) order by o.created_at, o.id)
        from requested join provider_reference_override o on o.media_item_id = requested.id
        where o.provider = any(${sql.param(providers)}::text[])), '[]'::jsonb) as overrides
  `)
  const { credits, references, overrides } = candidateEvidenceSchema.parse(
    evidence.rows[0],
  )
  const rejections = await readAlbumMatchRejectionsForItems(tx, ids)
  for (const row of rows)
    candidates.set(row.id, {
      id: row.id,
      inLibrary: row.inLibrary,
      editionOfId: row.editionOfId,
      spotifyUrl: row.spotifyUrl,
      hidden: !row.visible,
      display: {
        title: row.title,
        artists: [],
        releaseDate: row.releaseDate?.toISOString(),
      },
      references: [],
      overrides: [],
      rejected: rejections.get(row.id) ?? [],
      spotifyId: null,
    })
  for (const credit of credits)
    candidates.get(credit.id)?.display.artists.push(credit.name)
  for (const ref of references) {
    const externalId = albumReferenceAddress(ref)
    if (externalId)
      candidates.get(ref.mediaItemId)?.references.push({ ...ref, externalId })
  }
  const histories = new Map<string, typeof overrides>()
  for (const ref of overrides) {
    const key = JSON.stringify([ref.mediaItemId, ref.provider])
    const history = histories.get(key) ?? []
    if (!histories.has(key)) histories.set(key, history)
    history.push(ref)
  }
  for (const history of histories.values()) {
    const first = history[0]
    if (first)
      candidates.get(first.mediaItemId)?.overrides.push(
        ...effectiveReferenceOverrides(history).active.flatMap((ref) => {
          const externalId = albumReferenceAddress(ref)
          return externalId ? [{ ...ref, externalId }] : []
        }),
      )
  }
  for (const candidate of candidates.values())
    candidate.spotifyId = confirmedSpotifyAlbumId(candidate)
  return candidates
}

function verify(
  plugin: MediaProviderPlugin,
  group: AlbumCollectionGroup,
  candidate: Candidate,
  exact: boolean,
) {
  if (plugin.verifyAlbumCollectionMatch)
    return plugin.verifyAlbumCollectionMatch(group, candidate.display)
  if (
    !group.artists.length ||
    matchKey(group.title, group.artists) !==
      matchKey(candidate.display.title, candidate.display.artists)
  )
    return { matched: false, reason: 'Title or credited artists differ.' }
  const year = candidate.display.releaseDate?.slice(0, 4)
  if (year && group.year && Number(year) !== group.year)
    return { matched: false, reason: 'Release years differ.' }
  if (
    !exact &&
    (!group.year || !year || candidate.editionOfId || group.releaseType)
  )
    return {
      matched: false,
      reason: 'There is insufficient evidence to identify the release edition.',
    }
  return {
    matched: true,
    reason: exact
      ? 'Stored group ID, title and credited artists agree.'
      : 'Title, credited artists and year agree uniquely.',
  }
}

function decide(
  plugin: MediaProviderPlugin,
  provider: string,
  type: string,
  group: AlbumCollectionGroup,
  ids: readonly string[],
  blocked: boolean,
  named: readonly Candidate[],
  candidates: Map<string, Candidate>,
): Decision {
  const checked: Decision['checked'] = []
  const review = (reason: string, useReference: boolean): Decision => ({
    reason,
    review: true,
    useReference,
    exact: false,
    checked,
  })
  const exact = ids.length > 0
  const possible = exact ? ids.flatMap((id) => candidates.get(id) ?? []) : named
  const matched = possible.filter((candidate) => {
    if (candidate.hidden) return false
    const matchRef = (ref: Reference) =>
      ref.provider === provider && ref.referenceType === type
    const stored = candidate.references.filter(matchRef)
    const selected = candidate.overrides.filter(matchRef)
    const rejected = createAlbumMatchRejectionPredicate(
      provider,
      candidate.rejected,
    )({ referenceType: type, externalId: group.externalId })
    if (
      rejected ||
      stored.some(
        (ref) =>
          ref.externalId === group.externalId && !isAcceptedAlbumReference(ref),
      )
    ) {
      checked.push({
        id: candidate.id,
        reason: 'The group reference was rejected or is unverified.',
      })
      return false
    }
    const effective = [...stored.filter(isAcceptedAlbumReference), ...selected]
    if (effective.some((ref) => ref.externalId !== group.externalId)) {
      checked.push({
        id: candidate.id,
        reason: 'The album is assigned to a different group.',
      })
      return false
    }
    if (!exact && candidate.editionOfId) {
      checked.push({
        id: candidate.id,
        reason: 'A saved edition requires a matching provider identity.',
      })
      return false
    }
    const result = verify(plugin, group, candidate, exact)
    checked.push({ id: candidate.id, reason: result.reason })
    const knownDiscovery =
      exact &&
      !candidate.inLibrary &&
      stored.some((ref) => ref.metadata?.collectionScanProvisional === true) &&
      matchKey(group.title, group.artists) ===
        matchKey(candidate.display.title, candidate.display.artists) &&
      (!group.year ||
        !candidate.display.releaseDate ||
        Number(candidate.display.releaseDate.slice(0, 4)) === group.year)
    return result.matched || knownDiscovery
  })
  if (blocked)
    return review(
      'The existing group reference was rejected or is unverified.',
      false,
    )
  if (ids.length > 1)
    return review('The group ID is assigned to more than one album.', false)
  if (matched.length > 1)
    return review(
      'More than one saved album matches the available release evidence.',
      true,
    )
  const [candidate] = matched
  if (!candidate)
    return review(
      checked[0]?.reason ?? 'No matching album was found in the saved catalog.',
      !exact,
    )
  const provisional =
    !candidate.inLibrary &&
    candidate.references.some(
      (ref) =>
        ref.provider === provider &&
        ref.referenceType === type &&
        ref.externalId === group.externalId &&
        ref.metadata?.collectionScanProvisional === true,
    )
  return {
    candidate,
    reason: provisional
      ? 'Reused the outside-library discovery. A matching saved release is still unconfirmed.'
      : (checked.find((check) => check.id === candidate.id)?.reason ??
        'The release matches.'),
    review: provisional,
    useReference: true,
    exact,
    checked,
  }
}

function sourceUrl(input: PublishInput, id: string, name: string) {
  return (
    expandSourceTemplate(
      input.plugin.manifest.sourceNavigation?.collectionUrlTemplate,
      { id, name },
    ) ?? null
  )
}

async function claimCollection(tx: Transaction, input: PublishInput) {
  const first = input.pages[0]?.page
  if (
    first &&
    input.provider === 'discogs' &&
    input.collectionId === nativeCollectionId(input.provider, input.externalId)
  ) {
    await tx
      .insert(playlist)
      .values({
        id: input.collectionId,
        kind: 'collection',
        name: first.name,
        catalogProvider: input.provider,
        catalogExternalId: input.externalId,
        addedToLibrary: true,
      })
      .onConflictDoNothing()
  }
  const [row] = await tx
    .select()
    .from(playlist)
    .where(
      and(eq(playlist.id, input.collectionId), eq(playlist.kind, 'collection')),
    )
    .for('update')
  if (
    !row ||
    (row.catalogProvider !== null &&
      (row.catalogProvider !== input.provider ||
        row.catalogExternalId !== input.externalId))
  )
    throw new Error(
      'The selected collection no longer has the verified source identity.',
    )
  if (row.catalogProvider === null) {
    const [native] = await tx
      .select({ id: playlist.id, saved: playlist.addedToLibrary })
      .from(playlist)
      .where(
        and(
          eq(playlist.kind, 'collection'),
          eq(playlist.catalogProvider, input.provider),
          eq(playlist.catalogExternalId, input.externalId),
        ),
      )
      .for('update')
    if (native) {
      const [published] = await tx
        .select({ id: catalogObservation.id })
        .from(catalogObservation)
        .where(
          and(
            eq(catalogObservation.targetKind, 'collection'),
            eq(catalogObservation.targetId, native.id),
            eq(catalogObservation.relationshipRole, 'published-scan'),
          ),
        )
        .limit(1)
      if (
        native.saved ||
        published ||
        native.id !== nativeCollectionId(input.provider, input.externalId)
      )
        throw new Error(
          'The verified source belongs to a separately saved or scanned collection.',
        )
      // A cross-listing can appear before a verified legacy collection is scanned.
      await tx.execute(sql`
        insert into playlist_item (playlist_id, media_item_id, position, admits_to_library, added_at, musicbrainz_core_snapshot_id)
        select ${row.id}, media_item_id, position, admits_to_library, added_at, musicbrainz_core_snapshot_id
        from playlist_item where playlist_id = ${native.id}
        on conflict do nothing
      `)
      await tx
        .update(catalogObservation)
        .set({ targetId: row.id })
        .where(
          and(
            eq(catalogObservation.targetKind, 'collection'),
            eq(catalogObservation.targetId, native.id),
          ),
        )
      await tx.delete(playlist).where(eq(playlist.id, native.id))
    }
    await tx
      .update(playlist)
      .set({
        catalogProvider: input.provider,
        catalogExternalId: input.externalId,
        // Name-based collections with visible library members were already shown as saved.
        addedToLibrary: sql`${playlist.addedToLibrary} or exists (
      select 1 from playlist_item m join media_item a on a.id = m.media_item_id
      where m.playlist_id = ${row.id} and a.media_type = 'album' and a.in_library
        and a.metadata->>'legacyHidden' is distinct from 'true')`,
      })
      .where(eq(playlist.id, row.id))
  }
}

async function replayCounts(tx: Transaction, input: PublishInput) {
  const publication = and(
    eq(catalogObservation.targetKind, 'collection'),
    eq(catalogObservation.targetId, input.collectionId),
    eq(catalogObservation.operation, operation),
    eq(catalogObservation.provider, input.provider),
    eq(catalogObservation.relationshipRole, 'published-scan'),
  )
  const sameJob = sql<boolean>`${catalogObservation.jobId} = ${input.jobId}`
  const [previous] = await tx
    .select({ details: catalogObservation.details, sameJob })
    .from(catalogObservation)
    .innerJoin(scrapeJob, eq(scrapeJob.id, catalogObservation.jobId))
    .where(
      and(
        publication,
        or(
          sameJob,
          sql`(${scrapeJob.createdAt}, ${scrapeJob.id}) > (
            select j.created_at, j.id from scrape_job j where j.id = ${input.jobId})`,
        ),
      ),
    )
    .orderBy(desc(sameJob))
    .limit(1)
  if (previous?.sameJob) return countsSchema.parse(previous.details?.counts)
  if (previous)
    throw new Error(
      'A newer scan for this collection has already been published.',
    )
}

function groupEvidence(group: AlbumCollectionGroup): Record<string, JsonValue> {
  return {
    title: group.title,
    artists: group.artists,
    year: group.year ?? null,
    releaseType: group.releaseType ?? null,
    label: group.label ?? null,
    catalogueNumber: group.catalogueNumber ?? null,
    tags: group.tags ?? null,
    torrents: group.torrents.map((torrent) => ({
      externalId: torrent.externalId,
      media: torrent.media ?? null,
      format: torrent.format ?? null,
      encoding: torrent.encoding ?? null,
      edition: torrent.edition ?? null,
      year: torrent.year ?? null,
      label: torrent.label ?? null,
      catalogueNumber: torrent.catalogueNumber ?? null,
    })),
    collections:
      group.collections?.map((item) => ({
        externalId: item.externalId,
        name: item.name,
        position: item.position ?? null,
      })) ?? null,
  }
}

async function writeScanTags(
  tx: Transaction,
  provider: string,
  items: { id: string; group: AlbumCollectionGroup }[],
) {
  const entries = items.flatMap(({ id, group }) =>
    (group.tags ?? []).map((name) => {
      const item: PluginNormalizedResult['tags'][number] = {
        name,
        kind: 'general',
        source: operation,
        sourceId: group.externalId,
      }
      return { id, item }
    }),
  )
  for (let start = 0; start < entries.length; start += batchSize) {
    const batch = entries.slice(start, start + batchSize)
    const { tagIds } = await resolveProviderTagNames(
      tx,
      'album',
      batch.map(({ item }) => item),
    )
    const memberships = batch.flatMap(({ id, item }, position) => {
      const tagId = tagIds[position]
      return tagId ? [{ id, item, tagId }] : []
    })
    if (!memberships.length) continue
    await tx
      .insert(mediaItemTag)
      .values(memberships.map(({ id, tagId }) => ({ mediaItemId: id, tagId })))
      .onConflictDoNothing()
    await upsertTagOccurrences(
      tx,
      memberships.map(({ id, item, tagId }) =>
        providerTagOccurrence(id, tagId, provider, item),
      ),
    )
  }
}

async function refreshMemberships(
  tx: Transaction,
  input: PublishInput,
  referenceType: string,
  entries: (GroupEntry & { id: string })[],
) {
  const { collectionId, provider, externalId, jobId } = input
  const crossLists = new Map<string, string>()
  for (const { group } of entries)
    for (const cross of group.collections ?? []) {
      if (cross.externalId !== externalId && !crossLists.has(cross.externalId))
        crossLists.set(cross.externalId, cross.name)
    }
  const crossIds = new Map<string, string>()
  if (crossLists.size) {
    const values = [...crossLists].map(
      ([sourceId, name]): typeof playlist.$inferInsert => ({
        id: nativeCollectionId(provider, sourceId),
        name,
        kind: 'collection',
        catalogProvider: provider,
        catalogExternalId: sourceId,
      }),
    )
    for (let offset = 0; offset < values.length; offset += batchSize)
      await tx
        .insert(playlist)
        .values(values.slice(offset, offset + batchSize))
        .onConflictDoNothing()
    const rows = await tx
      .select({ id: playlist.id, sourceId: playlist.catalogExternalId })
      .from(playlist)
      .where(
        and(
          eq(playlist.kind, 'collection'),
          eq(playlist.catalogProvider, provider),
          inArray(playlist.catalogExternalId, [...crossLists.keys()]),
        ),
      )
    for (const row of rows) if (row.sourceId) crossIds.set(row.sourceId, row.id)
  }
  const positions = new Map<string, number>()
  for (const { id, position } of entries)
    if (!positions.has(id)) positions.set(id, position)
  const selected = [...positions].map(([mediaItemId, position]) => ({
    playlistId: collectionId,
    mediaItemId,
    position,
    admitsToLibrary: false,
  }))
  for (let offset = 0; offset < selected.length; offset += batchSize)
    await tx
      .insert(playlistItem)
      .values(selected.slice(offset, offset + batchSize))
      .onConflictDoUpdate({
        target: [playlistItem.playlistId, playlistItem.mediaItemId],
        set: {
          position: sql`excluded.position`,
          musicBrainzCoreSnapshotId: null,
        },
        setWhere: sql`${playlistItem.position} is distinct from excluded.position
          or ${playlistItem.musicBrainzCoreSnapshotId} is not null`,
      })
  const crossRows = new Map<string, typeof playlistItem.$inferInsert>()
  const crossObservations: CatalogOccurrence[] = []
  async function flushCrossMembers() {
    await tx
      .insert(playlistItem)
      .values([...crossRows.values()])
      .onConflictDoUpdate({
        target: [playlistItem.playlistId, playlistItem.mediaItemId],
        set: {
          position: sql`case when ${playlistItem.position} = 0 then excluded.position
            else ${playlistItem.position} end`,
          musicBrainzCoreSnapshotId: null,
        },
        setWhere: sql`(not ${playlistItem.admitsToLibrary} and ${playlistItem.position} = 0 and excluded.position > 0)
          or ${playlistItem.musicBrainzCoreSnapshotId} is not null`,
      })
    await observeCatalogOccurrences(tx, crossObservations)
    crossRows.clear()
    crossObservations.length = 0
  }
  for (const entry of entries)
    for (const cross of entry.group.collections ?? []) {
      const target = crossIds.get(cross.externalId)
      if (!target) continue
      const key = JSON.stringify([target, entry.id])
      const existing = crossRows.get(key)
      if (!existing?.position)
        crossRows.set(key, {
          playlistId: target,
          mediaItemId: entry.id,
          position: cross.position,
          admitsToLibrary: false,
        })
      crossObservations.push({
        target: { kind: 'collection', id: target },
        origin: {
          provider,
          operation,
          jobId,
          subjectKind: 'collection',
          subjectId: collectionId,
          relationshipRole: 'cross-listed-album',
          occurrenceKey: entry.group.externalId,
          page: entry.page,
          position: cross.position,
          responseId: entry.responseId,
          details: {
            albumId: entry.id,
            externalId: cross.externalId,
            groupId: entry.group.externalId,
            name: cross.name,
            referenceType,
            url: sourceUrl(input, cross.externalId, cross.name),
          },
        },
      })
      if (crossObservations.length === batchSize) await flushCrossMembers()
    }
  if (crossRows.size) await flushCrossMembers()
  const absent = sql`not exists (select 1 from jsonb_array_elements_text(${JSON.stringify([...positions.keys()])}::jsonb) as active(id)
      where active.id = ${playlistItem.mediaItemId})`
  const previouslyRanked = and(
    eq(playlistItem.playlistId, collectionId),
    absent,
    sql`${playlistItem.musicBrainzCoreSnapshotId} is null and ${playlistItem.musicBrainzSeriesRunId} is null`,
    sql`exists (select 1 from catalog_observation o where o.subject_kind = 'collection'
      and o.subject_id = ${collectionId} and o.provider = ${provider} and o.operation = ${operation}
      and o.relationship_role = 'collection-member' and o.media_item_id = ${playlistItem.mediaItemId}
      and o.position = ${playlistItem.position})`,
  )
  const crossRank = crossListedCollectionRank(
    sql`${playlistItem.playlistId}`,
    sql`${playlistItem.mediaItemId}`,
    sql`${provider}`,
  )
  await tx
    .delete(playlistItem)
    .where(
      and(
        previouslyRanked,
        eq(playlistItem.admitsToLibrary, false),
        sql`${crossRank} is null`,
      ),
    )
  await tx
    .update(playlistItem)
    .set({ position: sql`coalesce(${crossRank}, 0)` })
    .where(
      and(
        previouslyRanked,
        sql`${playlistItem.position} is distinct from coalesce(${crossRank}, 0)`,
      ),
    )
}

function albumRepresentation(
  provider: string,
  type: string,
  { group }: GroupEntry,
): CatalogMedia {
  return {
    kind: 'album',
    provider,
    referenceType: type,
    externalId: group.externalId,
    title: group.title,
    credits: group.artists.map((name) => ({ name })),
    artworkUrl: group.artworkUrl,
    releaseDate: group.year
      ? parseOptionalDate(String(group.year).padStart(4, '0'))
      : null,
  }
}

async function planAlbums(
  tx: Transaction,
  input: PublishInput,
  type: string,
  releases: GroupEntry[],
) {
  const { provider, collectionId, jobId, plugin } = input
  const representations = new Map(
    releases.map((entry) => [
      entry.group,
      albumRepresentation(provider, type, entry),
    ]),
  )
  const native = await resolveCatalogReferences(tx, [
    ...representations.values(),
  ])
  const unresolved = [...representations.values()].filter((media) => {
    const owned = media.externalId && native.get(media.externalId)
    return owned && !owned.references.size && !owned.blocked.size
  })
  const core = await resolveCoreDiscoveries(tx, unresolved)
  const exact = [
    ...new Set(
      [...native.values()].flatMap((match) => [
        ...match.references,
        ...match.blocked,
      ]),
    ),
  ]
  const candidates = await readCandidates(
    tx,
    provider,
    type,
    releases.map(({ group }) => group),
    [...exact, ...[...core.values()].map((match) => match.id)],
  )
  if (plugin.verifyAlbumCollectionMatch) await loadReleaseHints(tx, candidates)
  const named = new Map<string, Candidate[]>()
  const explicit = new Map<string, string[]>()
  for (const candidate of candidates.values()) {
    for (const key of searchKeys(
      candidate.display.title,
      candidate.display.artists,
    )) {
      const names = named.get(key) ?? []
      if (!named.has(key)) named.set(key, names)
      names.push(candidate)
    }
    for (const ref of candidate.overrides)
      if (ref.provider === provider && ref.referenceType === type) {
        const ids = explicit.get(ref.externalId) ?? []
        if (!explicit.has(ref.externalId)) explicit.set(ref.externalId, ids)
        ids.push(candidate.id)
      }
  }
  const plans = releases.map((entry) => {
    const { group } = entry
    const saved = native.get(group.externalId)
    const representation = representations.get(group)
    const suggested = representation && core.get(representation)
    const ids = [
      ...new Set([
        ...(saved?.references ?? []),
        ...(explicit.get(group.externalId) ?? []),
      ]),
    ]
    const namedCandidates = [
      ...new Set(
        searchKeys(group.title, group.artists).flatMap(
          (key) => named.get(key) ?? [],
        ),
      ),
    ]
    const blocked =
      !ids.length &&
      (Boolean(saved?.blocked.size) ||
        Boolean(representation && discoveryCoreBlocked(representation)))
    const decision = decide(
      plugin,
      provider,
      type,
      group,
      !ids.length && suggested ? [suggested.id] : ids,
      blocked,
      namedCandidates,
      candidates,
    )
    // A corroborated identity outranks unrelated same-name albums, but stays
    // subject to the check against other rows of the same collection.
    return {
      ...entry,
      decision:
        !ids.length && suggested ? { ...decision, exact: false } : decision,
    }
  })
  const competing = new Map<string, number>()
  for (const { decision } of plans)
    if (decision.candidate && !decision.exact) {
      const id = decision.candidate.id
      competing.set(id, (competing.get(id) ?? 0) + 1)
    }
  const exactTargets = new Set(
    plans.flatMap(({ decision }) =>
      decision.exact && decision.candidate ? [decision.candidate.id] : [],
    ),
  )
  for (const row of plans) {
    const { decision } = row
    if (
      decision.candidate &&
      !decision.exact &&
      (exactTargets.has(decision.candidate.id) ||
        (competing.get(decision.candidate.id) ?? 0) > 1)
    )
      row.decision = {
        review: true,
        useReference: true,
        exact: false,
        reason: 'Multiple groups would claim the same saved album.',
        checked: decision.checked,
      }
  }
  return plans.map((entry) => {
    const { decision, group } = entry
    const origin = {
      provider,
      operation,
      subjectKind: 'collection',
      subjectId: collectionId,
      relationshipRole: 'collection-member',
      occurrenceKey: group.externalId,
      jobId,
      responseId: entry.responseId,
      page: entry.page,
      position: entry.position,
    }
    const representation = representations.get(group)
    if (!representation)
      throw new Error('Missing collection entry representation.')
    const media = decision.useReference
      ? {
          ...representation,
          referenceMetadata: {
            collectionScanProvisional: !decision.candidate,
          },
        }
      : {
          ...representation,
          externalId: null,
          provisionalKey: JSON.stringify([operation, group.externalId]),
        }
    return {
      ...entry,
      media: withDiscoveryDetails(representation, media),
      representation,
      origin,
      id: decision.candidate?.id ?? newCatalogMediaId(media, origin),
    }
  })
}

const existingAlbumRows = z.array(
  z.object({
    id: z.string(),
    inLibrary: z.boolean(),
    aliasId: z.string().nullable(),
  }),
)

async function readExistingAlbums(tx: Transaction, ids: string[]) {
  if (!ids.length) return []
  return existingAlbumRows.parse(
    (
      await tx.execute(sql`
    select r.id, coalesce(m.in_library, false) as "inLibrary", a.alias_id as "aliasId"
    from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) as r(id)
    left join media_item m on m.id = r.id
    left join catalog_media_alias a on a.alias_id = r.id
    where m.id is not null or a.alias_id is not null
  `)
    ).rows,
  )
}

/** Publish a complete scan in the same transaction as its task result. */
export async function publishAlbumCollectionScan(
  tx: Transaction,
  input: PublishInput,
) {
  const { provider, collectionId, externalId, jobId, plugin } = input
  const pages = [...input.pages].sort(
    (left, right) => left.page.page - right.page.page,
  )
  const first = pages[0]?.page
  if (
    !first ||
    provider !== plugin.manifest.id ||
    pages.some(
      ({ page }) =>
        page.externalId !== externalId ||
        page.referenceType !== first.referenceType,
    )
  )
    throw new Error(
      'The scan pages no longer match the selected collection identity.',
    )
  const releases: GroupEntry[] = []
  const skipped: CatalogOccurrence[] = []
  const groupIds = new Set<string>()
  const torrentIds = new Set<string>()
  for (const { page, responseId } of pages) {
    for (const group of orderedCollectionMembers(page)) {
      if (groupIds.has(group.externalId))
        throw new Error('A release group was repeated in the completed scan.')
      groupIds.add(group.externalId)
      for (const torrent of group.torrents) torrentIds.add(torrent.externalId)
      const position = groupIds.size
      if ('pagePosition' in group) {
        skipped.push({
          target: { kind: 'collection', id: collectionId },
          origin: {
            provider,
            operation,
            jobId,
            subjectKind: 'collection',
            subjectId: collectionId,
            relationshipRole: 'skipped-member',
            occurrenceKey: group.externalId,
            page: page.page,
            position,
            responseId,
            details: {
              groupId: group.externalId,
              reason: group.reason,
              categoryId: group.categoryId,
            },
          },
        })
      } else {
        releases.push({
          group,
          page: page.page,
          position: group.position ?? position,
          responseId,
        })
      }
    }
  }
  const sourceCounts = {
    groups: groupIds.size,
    torrents: torrentIds.size,
    ...(skipped.length ? { skippedGroups: skipped.length } : {}),
  }

  if (releases.some(({ group }) => group.tags?.length)) await lockTagWrites(tx)
  await lockLibraryTrackWrites(tx)
  const prior = await replayCounts(tx, input)
  if (prior) return prior
  await claimCollection(tx, input)

  const step = 'collection-member'
  const scope = and(
    eq(matchReviewItem.step, step),
    eq(matchReviewItem.sourceId, collectionId),
  )
  const choices = await tx
    .select({ key: matchReviewItem.sourceKey, id: mediaItem.id })
    .from(matchReviewItem)
    .innerJoin(mediaItem, eq(mediaItem.id, matchReviewItem.targetId))
    .where(
      and(
        scope,
        eq(mediaItem.mediaType, 'album'),
        eq(mediaItem.inLibrary, true),
      ),
    )
  const manual = new Map(choices.map((row) => [row.key, row.id]))
  await tx
    .delete(matchReviewItem)
    .where(
      and(
        scope,
        sql`(${matchReviewItem.targetId} is null or not exists (select from media_item m where m.id=${matchReviewItem.targetId} and m.in_library))`,
      ),
    )
  const reviews: ReviewItem[] = []
  function retain(
    entry: GroupEntry,
    previousId: string | null,
    reason: string,
    checked: { id: string; reason: string }[],
  ) {
    const { group, position } = entry
    reviews.push({
      id: reviewItemId(step, collectionId, group.externalId),
      library: 'album',
      provider,
      step,
      sourceId: collectionId,
      sourceKey: group.externalId,
      identity: matchIdentity({
        title: group.title,
        credits: group.artists,
        year: group.year,
      }),
      reason,
      previousId,
      position,
      jobId,
      revision: jobId,
      candidates: checked.slice(0, 20).map((candidate, index) =>
        matchCandidate(index + 1, {
          referenceType: 'library-album',
          externalId: candidate.id,
          reason: candidate.reason,
        }),
      ),
    })
  }

  if (provider === 'discogs') {
    if (first.referenceType !== 'discogs-list-item')
      throw new Error('Invalid Discogs list entry type.')
    const found = await matchDiscogsListItems(
      tx,
      releases.map(({ group }) => group.externalId),
    )
    const memberships: (GroupEntry & { id: string })[] = []
    const observations = skipped
    let needsReview = 0
    for (const entry of releases) {
      const ids = found.get(entry.group.externalId)
      const chosen = manual.get(entry.group.externalId)
      const id =
        chosen ?? (ids?.size === 1 ? ids.values().next().value : undefined)
      if (!id) {
        retain(
          entry,
          null,
          ids?.size ? 'several-matches' : 'no-match',
          [...(ids ?? [])].map((id) => ({ id, reason: 'several-matches' })),
        )
        needsReview++
        continue
      }
      memberships.push({ ...entry, id })
      observations.push({
        target: { kind: 'album', id },
        origin: {
          provider,
          operation,
          jobId,
          subjectKind: 'collection',
          subjectId: collectionId,
          relationshipRole: 'collection-member',
          occurrenceKey: entry.group.externalId,
          responseId: entry.responseId,
          page: entry.page,
          position: entry.position,
          details: {
            reason: chosen
              ? 'Chosen manually.'
              : 'Matched a saved Discogs identifier.',
            sourceItem: entry.group.externalId,
          },
        },
      })
    }
    const counts = {
      ...sourceCounts,
      matchedLibrary: new Set(memberships.map(({ id }) => id)).size,
      newShadow: 0,
      reusedShadow: 0,
      needsReview,
    }
    await storeReviewItems(tx, reviews)
    await refreshMemberships(tx, input, first.referenceType, memberships)
    await tx
      .update(playlist)
      .set({
        name: first.name,
        snapshotId: input.scanId ?? jobId,
        checkedAt: new Date(),
      })
      .where(eq(playlist.id, collectionId))
    observations.push({
      target: { kind: 'collection', id: collectionId },
      origin: {
        provider,
        operation,
        jobId,
        subjectKind: 'collection',
        subjectId: collectionId,
        relationshipRole: 'published-scan',
        occurrenceKey: externalId,
        responseId: pages[0]?.responseId,
        details: {
          counts,
          externalId,
          name: first.name,
          url: first.sourceUrl ?? sourceUrl(input, externalId, first.name),
        },
      },
    })
    await observeCatalogOccurrences(tx, observations)
    return counts
  }
  const planned = await planAlbums(tx, input, first.referenceType, releases)
  // Manual membership does not confer the scan’s provider identifiers on an album.
  const automatic = planned.filter(({ group }) => !manual.has(group.externalId))
  const existing = await readExistingAlbums(
    tx,
    automatic.map(({ id }) => id),
  )
  const known = new Map(existing.map((row) => [row.id, row]))
  const separate = automatic.filter(
    (row) =>
      !row.decision.candidate &&
      (known.get(row.id)?.inLibrary || known.get(row.id)?.aliasId),
  )
  for (const row of separate) {
    // A once-provisional address may now refer to a library album or a merge alias.
    row.media = {
      ...row.media,
      externalId: null,
      provisionalKey: JSON.stringify([
        operation,
        row.group.externalId,
        'review',
      ]),
    }
    row.id = newCatalogMediaId(row.media, row.origin)
  }
  if (separate.length)
    for (const row of await readExistingAlbums(
      tx,
      separate.map(({ id }) => id),
    )) {
      if (row.inLibrary || row.aliasId)
        throw new Error(
          'An unverified group review identity is already in use.',
        )
      known.set(row.id, row)
    }
  const newShadows = automatic.filter(({ id }) => !known.has(id))
  for (let start = 0; start < newShadows.length; start += batchSize)
    await writeOutsideCatalogMedia(
      tx,
      newShadows
        .slice(start, start + batchSize)
        .map(({ id, media }) => ({ id, media })),
    )
  for (const row of automatic)
    if (row.decision.useReference)
      await recordDiscoveryCoreMatch(tx, row.representation, row.id, jobId)
  await writeArtistCredits(
    tx,
    newShadows.flatMap(({ id, group }) =>
      group.artists.map((name, billingOrder) => ({
        mediaItemId: id,
        name,
        role: 'artist',
        billingOrder,
      })),
    ),
  )
  await writeScanTags(tx, provider, newShadows)
  const references = automatic.flatMap(
    ({ id, media }) => catalogReferenceValues(id, media) ?? [],
  )
  for (let start = 0; start < references.length; start += batchSize)
    await tx
      .insert(providerReference)
      .values(references.slice(start, start + batchSize))
      .onConflictDoNothing()

  const counts = {
    ...sourceCounts,
    matchedLibrary: 0,
    newShadow: 0,
    reusedShadow: 0,
    needsReview: 0,
  }
  const source = {
    externalId,
    name: first.name,
    url: sourceUrl(input, externalId, first.name),
  }
  const selected: (GroupEntry & { id: string })[] = []
  for (const entry of planned) {
    const chosen = manual.get(entry.group.externalId)
    if (!chosen && entry.decision.review)
      retain(entry, entry.id, entry.decision.reason, entry.decision.checked)
    const id = chosen ?? entry.id
    selected.push({ ...entry, id })
  }
  await storeReviewItems(tx, reviews)
  await refreshMemberships(tx, input, first.referenceType, selected)
  const observations: CatalogOccurrence[] = planned.map(
    ({ id, origin, group, decision, representation }) => {
      const basis = discoveryCoreBasis(representation, id)
      const chosen = manual.get(group.externalId)
      const outcome =
        chosen || known.get(id)?.inLibrary
          ? 'matchedLibrary'
          : known.has(id)
            ? 'reusedShadow'
            : 'newShadow'
      counts[outcome]++
      if (!chosen && decision.review) counts.needsReview++
      return {
        target: { kind: 'album', id: chosen ?? id },
        origin: {
          ...origin,
          details: {
            decision: outcome,
            ...(!chosen && basis && { musicbrainzCore: basis }),
            reason: chosen ? 'Chosen manually.' : decision.reason,
            needsReview: !chosen && decision.review,
            spotifyAlbumId: chosen
              ? null
              : (decision.candidate?.spotifyId ?? null),
            candidates: decision.checked.slice(0, 20),
            candidateCount: decision.checked.length,
            source: {
              ...source,
              groupId: group.externalId,
              referenceType: first.referenceType,
            },
            ...groupEvidence(group),
          },
        },
      }
    },
  )
  for (const observation of skipped) observations.push(observation)
  observations.push({
    target: { kind: 'collection', id: collectionId },
    origin: {
      provider,
      operation,
      jobId,
      subjectKind: 'collection',
      subjectId: collectionId,
      relationshipRole: 'published-scan',
      occurrenceKey: externalId,
      details: {
        counts,
        ...source,
      },
    },
  })
  await observeCatalogOccurrences(tx, observations)
  return counts
}
