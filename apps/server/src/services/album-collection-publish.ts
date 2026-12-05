import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type {
  AlbumCollectionGroup,
  AlbumReleaseHint,
  JsonValue,
  MediaProviderPlugin,
  MediaPluginMediaIdentity,
  PluginNormalizedResult,
} from '@repo/media-plugin-sdk'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { JsonValueSchema } from '@repo/schemas/common'
import {
  coreSeriesAlbumMetadataKey,
  coreSeriesMemberDate,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  albumReferenceAddress,
  confirmedSpotifyAlbumId,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  isMusicBrainzAlbumReference,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { albumNameKey } from '@/lib/album-import-candidates'
import { albumEvidenceTrackNames } from '@/lib/album-release-track-evidence'
import { albumSeriesCreditKey } from '@/lib/album-series-candidate-keys'
import type { db } from '@/lib/db'
import { artistKeys, baseTitleKey, plainKey } from '@/lib/lastfm-album-matching'
import { nativeCollectionId, parseOptionalDate } from '@/lib/media-utils'
import { PinnedSeriesWriteConflict } from '@/lib/pinned-series-write-conflict'
import { expandSourceTemplate } from '@/lib/source-navigation'
import {
  album,
  artist,
  catalogMediaAlias,
  catalogObservation,
  mediaCredit,
  mediaItem,
  mediaItemTag,
  musicBrainzSeriesMatchVeto,
  playlist,
  playlistItem,
  providerReference,
  providerReferenceOverride,
  providerSnapshot,
  scrapeJob,
} from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { orderedCollectionMembers } from './album-collection-members'
import { matchDiscogsListItems } from './discogs-list-matches'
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
  coreReadFailed,
  discoveryCoreBasis,
  discoveryCoreBlocked,
  discoveryCoreEvidence,
  recordDiscoveryCoreMatch,
  resolveCoreDiscoveries,
  withDiscoveryDetails,
} from './catalog-core-discoveries'
import type {
  CollectionScanPage,
  CoreCollectionPage,
} from './pinned-album-collection-scan'
import {
  readSeriesGroupMatchGuard,
  readSeriesRankVetoes,
} from './musicbrainz-series-rank-matches'
import {
  readPinnedSeriesAddressOwners,
  type PinnedSeriesAddressEvidence,
} from './pinned-series-address-owners'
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
  pinnedImportRevision?: string
  pages: { page: CollectionScanPage; responseId: string }[]
  plugin: MediaProviderPlugin
}
type GroupEntry = {
  group: AlbumCollectionGroup
  page: number
  position: number
  responseId: string
  core?: Omit<CoreCollectionPage, 'roster'> & {
    member: CoreCollectionPage['roster']['members'][number]
  }
}

const operation = 'album-collection-scan'
const coreOperation = 'musicbrainz-core-series-import'
const coreSource = 'MusicBrainz Core dump'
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
type SeriesAddressOwner = {
  id: string
  evidence: readonly PinnedSeriesAddressEvidence[]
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
  pinned?: boolean,
  readOnly = false,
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
          isMusicBrainzAlbumReference({ provider, referenceType: type })
            ? sql<string>`lower(btrim(${providerReferenceOverride.externalId}))`
            : sql<string>`${providerReferenceOverride.externalId}`,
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
  const rows = await (readOnly
    ? scopedCandidates
    : scopedCandidates.for('update', { of: mediaItem }))
  const ids = rows.map(({ id }) => id)
  if (!ids.length) return candidates
  const providers = [
    provider,
    ...releaseSource.options,
    ...(pinned ? ['musicbrainz-core'] : []),
  ]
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

function verifyPinnedAddressOwner(
  plugin: MediaProviderPlugin,
  group: AlbumCollectionGroup,
  candidate: Candidate,
) {
  const result = verify(plugin, group, candidate, true)
  return result.matched
    ? {
        matched: true,
        reason: 'The source address, title and credited artists agree.',
      }
    : result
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
  core?: GroupEntry['core'],
  addressOwner?: SeriesAddressOwner,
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
    const effective =
      isMusicBrainzAlbumReference({ provider, referenceType: type }) &&
      selected.length
        ? selected
        : [...stored.filter(isAcceptedAlbumReference), ...selected]
    if (effective.some((ref) => ref.externalId !== group.externalId)) {
      checked.push({
        id: candidate.id,
        reason: 'The album is assigned to a different group.',
      })
      return false
    }
    const groupId =
      core?.member.entityType === 'release_group'
        ? core.member.id
        : core?.member.groupId
    if (core) {
      const vetoed = ['musicbrainz', 'musicbrainz-core'].some((source) => {
        const rejects = createAlbumMatchRejectionPredicate(
          source,
          candidate.rejected,
        )
        return (
          rejects({ referenceType: type, externalId: group.externalId }) ||
          rejects({
            referenceType: 'url',
            externalId: `https://musicbrainz.org/${type}/${group.externalId}`,
          }) ||
          (groupId &&
            (rejects({ referenceType: 'release-group', externalId: groupId }) ||
              rejects({
                referenceType: 'url',
                externalId: `https://musicbrainz.org/release-group/${groupId}`,
              })))
        )
      })
      if (
        vetoed ||
        (type === 'release-group' &&
          candidate.overrides.some(
            (ref) =>
              ref.provider === 'musicbrainz' && ref.referenceType === 'release',
          ))
      ) {
        checked.push({
          id: candidate.id,
          reason: 'An existing MusicBrainz decision requires review.',
        })
        return false
      }
    }
    if (
      core &&
      groupId &&
      [
        ...candidate.references.filter(isAcceptedAlbumReference),
        ...candidate.overrides,
      ].some(
        (ref) =>
          ['musicbrainz', 'musicbrainz-core'].includes(ref.provider) &&
          ((ref.referenceType === 'release-group' &&
            ref.externalId.trim().toLowerCase() !== groupId) ||
            (type === 'release' &&
              ref.referenceType === type &&
              ref.externalId.trim().toLowerCase() !== group.externalId)),
      )
    ) {
      checked.push({
        id: candidate.id,
        reason: 'The saved release group conflicts with the pinned source.',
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
    const result =
      addressOwner?.id === candidate.id
        ? verifyPinnedAddressOwner(plugin, group, candidate)
        : provider === 'musicbrainz' &&
            exact &&
            (type === 'release-group' || core)
          ? {
              matched: true,
              reason: `The saved MusicBrainz ${type} ID matches.`,
            }
          : verify(plugin, group, candidate, exact)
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
  if (first && input.pinnedImportRevision) {
    const identity = and(
      eq(playlist.kind, 'collection'),
      eq(playlist.catalogProvider, input.provider),
      eq(playlist.catalogExternalId, input.externalId),
    )
    const values = {
      checkedAt: new Date(),
      snapshotId: input.scanId ?? input.jobId,
    }
    const [claimed] =
      input.collectionId ===
      nativeCollectionId(input.provider, input.externalId)
        ? await tx
            .insert(playlist)
            .values({
              id: input.collectionId,
              kind: 'collection',
              name: first.name,
              catalogProvider: input.provider,
              catalogExternalId: input.externalId,
              ...values,
            })
            .onConflictDoUpdate({
              target: playlist.id,
              set: values,
              setWhere: identity,
            })
            .returning({ id: playlist.id })
        : await tx
            .update(playlist)
            .set(values)
            .where(and(eq(playlist.id, input.collectionId), identity))
            .returning({ id: playlist.id })
    if (!claimed)
      throw new Error(
        'The selected collection no longer has the verified source identity.',
      )
    return
  }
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
  const sourceOperation = input.pages[0]?.page.core ? coreOperation : operation
  const publication = and(
    eq(catalogObservation.targetKind, 'collection'),
    eq(catalogObservation.targetId, input.collectionId),
    inArray(catalogObservation.operation, [operation, coreOperation]),
    inArray(catalogObservation.provider, [input.provider, 'musicbrainz-core']),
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
          and(sameJob, eq(catalogObservation.operation, sourceOperation)),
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
  entries: (GroupEntry & { id: string })[],
) {
  const { collectionId, provider, externalId, jobId } = input
  if (input.pages[0]?.page.core) {
    const inserted = new Set<string>()
    const memberships = entries.map(({ id, position }) => ({
      playlistId: collectionId,
      mediaItemId: id,
      position,
      admitsToLibrary: false,
    }))
    for (let offset = 0; offset < memberships.length; offset += batchSize) {
      const rows = await tx
        .insert(playlistItem)
        .values(memberships.slice(offset, offset + batchSize))
        .onConflictDoNothing()
        .returning({ id: playlistItem.mediaItemId })
      for (const { id } of rows) inserted.add(id)
    }
    return inserted
  }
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
  const selected = entries.map(({ id, position }) => ({
    playlistId: collectionId,
    mediaItemId: id,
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
  const seen = new Set<string>()
  const crossRows: (typeof playlistItem.$inferInsert)[] = []
  const crossObservations: CatalogOccurrence[] = []
  async function flushCrossMembers() {
    await tx
      .insert(playlistItem)
      .values(crossRows)
      .onConflictDoUpdate({
        target: [playlistItem.playlistId, playlistItem.mediaItemId],
        set: {
          position: sql`excluded.position`,
          musicBrainzCoreSnapshotId: null,
        },
        setWhere: sql`(not ${playlistItem.admitsToLibrary} and ${playlistItem.position} = 0 and excluded.position > 0)
          or ${playlistItem.musicBrainzCoreSnapshotId} is not null`,
      })
    await observeCatalogOccurrences(tx, crossObservations)
    crossRows.length = 0
    crossObservations.length = 0
  }
  for (const entry of entries)
    for (const cross of entry.group.collections ?? []) {
      const target = crossIds.get(cross.externalId)
      if (!target) continue
      const key = JSON.stringify([target, entry.id])
      if (seen.has(key)) continue
      seen.add(key)
      crossRows.push({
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
            name: cross.name,
            url: sourceUrl(input, cross.externalId, cross.name),
          },
        },
      })
      if (crossRows.length === batchSize) await flushCrossMembers()
    }
  if (crossRows.length) await flushCrossMembers()
  const absent = sql`not exists (select 1 from jsonb_array_elements_text(${JSON.stringify(entries.map(({ id }) => id))}::jsonb) as active(id)
      where active.id = ${playlistItem.mediaItemId})`
  await tx.delete(playlistItem).where(
    and(
      eq(playlistItem.playlistId, collectionId),
      absent,
      provider === 'musicbrainz'
        ? undefined
        : and(
            eq(playlistItem.admitsToLibrary, false),
            sql`
    exists (select 1 from catalog_observation o where o.subject_kind = 'collection'
      and o.subject_id = ${collectionId} and o.provider = ${provider} and o.operation = ${operation}
      and o.relationship_role = 'collection-member' and o.media_item_id = ${playlistItem.mediaItemId})
    and not exists (select 1 from catalog_observation o where o.target_kind = 'collection'
      and o.target_id = ${collectionId} and o.relationship_role = 'cross-listed-album'
      and coalesce((select media_item_id from catalog_media_alias where alias_id = o.details->>'albumId'), o.details->>'albumId') = ${playlistItem.mediaItemId})
  `,
          ),
    ),
  )
}

function albumRepresentation(
  provider: string,
  type: string,
  { group, core }: GroupEntry,
): CatalogMedia {
  return {
    kind: 'album',
    provider,
    referenceType: type,
    externalId: group.externalId,
    title: group.title,
    credits: group.artists.map((name) => ({ name })),
    artworkUrl: group.artworkUrl,
    releaseDate: core
      ? parseOptionalDate(coreSeriesMemberDate(core.member))
      : group.year
        ? parseOptionalDate(String(group.year).padStart(4, '0'))
        : null,
  }
}

function pinnedReference(core: NonNullable<GroupEntry['core']>) {
  return {
    verified: true,
    source: coreSource,
    sourceRevision: core.revision,
    snapshotDate: core.snapshotDate,
    mirrorCommit: core.mirrorCommit,
  }
}

function pinnedObservation(
  core: NonNullable<GroupEntry['core']>,
  seriesId: string,
  outcome: 'matchedLibrary' | 'newShadow' | 'reusedShadow' | 'held',
  albumId?: string,
) {
  const { member, revision, snapshotDate, mirrorCommit } = core
  return {
    source: coreSource,
    revision,
    snapshotDate,
    mirrorCommit,
    seriesId,
    outcome:
      outcome === 'newShadow'
        ? 'shadow'
        : outcome === 'held'
          ? 'held'
          : 'reuse',
    ...(albumId ? { albumId } : {}),
    groupId:
      (member.entityType === 'release_group' ? member.id : member.groupId) ??
      null,
    releaseId: member.entityType === 'release' ? member.id : null,
    releaseDate: member.releaseDate ?? null,
    coverArtReleaseId: member.coverArtReleaseId ?? null,
    rank: member.number,
    relationId: member.relationId,
  }
}

function pinnedShadowEvidence(
  core: GroupEntry['core'],
): Record<string, JsonValue> | undefined {
  if (!core) return
  const { member, revision, snapshotDate, mirrorCommit } = core
  const groupId =
    member.entityType === 'release_group' ? member.id : member.groupId
  if (!groupId || !member.artistCredits?.length) return
  const pin = { revision, snapshotDate, mirrorCommit }
  return {
    [coreSeriesCreditsMetadataKey]: { ...pin, credits: member.artistCredits },
    [coreSeriesAlbumMetadataKey]: {
      ...pin,
      groupId,
      ...(member.entityType === 'release' ? { releaseId: member.id } : {}),
      ...(member.releaseDate ? { releaseDate: member.releaseDate } : {}),
      ...(member.coverArtReleaseId
        ? { coverArtReleaseId: member.coverArtReleaseId }
        : {}),
      appliedReleaseDate: Boolean(coreSeriesMemberDate(member)),
    },
  }
}

async function planAlbums(
  tx: Transaction,
  input: PublishInput,
  type: string,
  releases: GroupEntry[],
  readOnly = false,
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
  const parentGroups = releases.flatMap(({ group, core }) => {
    const representation = representations.get(group)
    return type === 'release' && core?.member.groupId && representation
      ? [
          {
            ...representation,
            referenceType: 'release-group',
            externalId: core.member.groupId,
          },
        ]
      : []
  })
  const savedParents = parentGroups.length
    ? await resolveCatalogReferences(tx, parentGroups)
    : undefined
  const unresolved = [...representations.values()].filter((media) => {
    const owned = media.externalId && native.get(media.externalId)
    return owned && !owned.references.size && !owned.blocked.size
  })
  const core = await resolveCoreDiscoveries(tx, unresolved)
  if (input.pinnedImportRevision && coreReadFailed(tx))
    throw new Error('The pinned album identity catalogue could not be read.')
  const pinnedEntries = releases.flatMap(({ core }) => (core ? [core] : []))
  const addresses = pinnedEntries.length
    ? await readPinnedSeriesAddressOwners(tx, pinnedEntries)
    : new Map<
        number,
        { owners: readonly SeriesAddressOwner[]; blocked: boolean }
      >()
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
    [
      ...exact,
      ...[...core.values()].map((match) => match.id),
      ...[...addresses.values()].flatMap(({ owners }) =>
        owners.map(({ id }) => id),
      ),
    ],
    Boolean(input.pages[0]?.page.core),
    readOnly,
  )
  if (plugin.verifyAlbumCollectionMatch) await loadReleaseHints(tx, candidates)
  const named = new Map<string, Candidate[]>()
  const withoutCredits = new Map<string, Candidate[]>()
  const explicit = new Map<string, string[]>()
  for (const candidate of candidates.values()) {
    if (!candidate.hidden && !candidate.display.artists.length) {
      const key = baseTitleKey(candidate.display.title)
      const possible = withoutCredits.get(key) ?? []
      if (!withoutCredits.has(key)) withoutCredits.set(key, possible)
      possible.push(candidate)
    }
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
    const scopedAddresses = entry.core
      ? addresses.get(entry.core.member.relationId)
      : undefined
    const addressOwner =
      !ids.length && scopedAddresses?.owners.length === 1
        ? scopedAddresses.owners[0]
        : undefined
    const addressConflict =
      !ids.length &&
      Boolean(
        scopedAddresses?.blocked ||
        (scopedAddresses?.owners.length ?? 0) > 1 ||
        (addressOwner && suggested && addressOwner.id !== suggested.id),
      )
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
    const allowCoreInference = type === 'release-group' || !entry.core
    const savedParent = entry.core?.member.groupId
      ? savedParents?.get(entry.core.member.groupId)
      : undefined
    const hasPlausibleParent = Boolean(
      savedParent && (savedParent.references.size || savedParent.blocked.size),
    )
    const unknownCredits = withoutCredits.get(baseTitleKey(group.title)) ?? []
    const allowText =
      !entry.core ||
      (type === 'release-group' &&
        entry.core.member.uniqueCreditTitle === true &&
        namedCandidates.length === 1 &&
        JSON.stringify(
          namedCandidates[0]?.display.artists.map(albumNameKey),
        ) === JSON.stringify(group.artists.map(albumNameKey)))
    const decision = addressConflict
      ? {
          review: true,
          exact: false,
          useReference: false,
          reason: 'The pinned source addresses have conflicting local owners.',
          checked:
            scopedAddresses?.owners.slice(0, 20).map(({ id }) => ({
              id,
              reason: 'The scoped source address needs a decision.',
            })) ?? [],
        }
      : decide(
          plugin,
          provider,
          type,
          group,
          addressOwner
            ? [addressOwner.id]
            : !ids.length && suggested && allowCoreInference
              ? [suggested.id]
              : ids,
          blocked,
          allowText ? namedCandidates : [],
          candidates,
          entry.core,
          addressOwner,
        )
    // A corroborated identity outranks unrelated same-name albums, but stays
    // subject to the check against other rows of the same collection.
    return {
      ...entry,
      addressOwner,
      newPinnedShadow:
        Boolean(entry.core?.member.artistCredits?.length) &&
        (type === 'release-group' || Boolean(entry.core?.member.groupId)) &&
        ids.length === 0 &&
        !suggested &&
        !addressOwner &&
        !addressConflict &&
        !blocked &&
        !hasPlausibleParent &&
        namedCandidates.length === 0 &&
        unknownCredits.length === 0,
      decision: addressConflict
        ? decision
        : hasPlausibleParent && !decision.candidate
          ? {
              ...decision,
              reason: 'The saved release group needs an exact edition match.',
            }
          : entry.core &&
              !decision.candidate &&
              !ids.length &&
              !blocked &&
              (namedCandidates.length > 0 || unknownCredits.length > 0)
            ? {
                ...decision,
                reason: 'A plausible saved album needs an identity decision.',
                checked: [
                  ...decision.checked,
                  ...[...namedCandidates, ...unknownCredits]
                    .filter(
                      ({ id }) =>
                        !decision.checked.some(
                          (candidate) => candidate.id === id,
                        ),
                    )
                    .map(({ id }) => ({
                      id,
                      reason: 'The stored title or credit could match.',
                    })),
                ],
              }
            : !addressOwner && !ids.length && suggested && allowCoreInference
              ? { ...decision, exact: false }
              : decision,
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
    const { decision, group, core } = entry
    const origin = {
      provider: core ? 'musicbrainz-core' : provider,
      operation: core ? coreOperation : operation,
      subjectKind: 'collection',
      subjectId: collectionId,
      relationshipRole: 'collection-member',
      occurrenceKey: core
        ? `${group.externalId}:${core.member.relationId}`
        : group.externalId,
      jobId,
      ...(core ? { importId: jobId } : {}),
      responseId: entry.responseId,
      page: entry.page,
      position: entry.position,
    }
    const representation = representations.get(group)
    if (!representation)
      throw new Error('Missing collection entry representation.')
    const media =
      core && entry.newPinnedShadow
        ? { ...representation, referenceMetadata: pinnedReference(core) }
        : decision.useReference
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

/** Keep a newly claimed native identity vacant through the insert. An ordinary
 * Album edit can assign this identity without taking the catalogue lock. */
async function assertUnclaimedPinnedShadowIdentities(
  tx: Transaction,
  rows: readonly GroupEntry[],
  type: string,
) {
  if (!rows.length) return
  try {
    await tx.execute(
      sql`lock table provider_reference, provider_reference_override in share row exclusive mode nowait`,
    )
  } catch (cause) {
    const unavailable = z.object({ code: z.literal('55P03') })
    if (
      !(cause instanceof Error && unavailable.safeParse(cause.cause).success) &&
      !unavailable.safeParse(cause).success
    )
      throw cause
    throw new PinnedSeriesWriteConflict(
      'An album identity was being updated. Retry the pinned scan.',
      { cause },
    )
  }
  const targets = rows.flatMap(({ group, core }) => [
    { type, id: group.externalId },
    ...(type === 'release' && core?.member.groupId
      ? [{ type: 'release-group', id: core.member.groupId }]
      : []),
  ])
  const result = await tx.execute(sql`
    with requested as (select distinct * from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) as x(type text, id text))
    select exists (
      select from requested k join provider_reference r
        on r.provider = 'musicbrainz' and r.reference_type = k.type and lower(btrim(r.external_id)) = k.id
      join media_item m on m.id = r.media_item_id and m.media_type = 'album'
      union all
      select from requested k join provider_reference_override r
        on r.provider = 'musicbrainz' and r.reference_type = k.type and lower(btrim(r.external_id)) = k.id
      join media_item m on m.id = r.media_item_id and m.media_type = 'album'
      where not exists (select from provider_reference_override newer
        where newer.media_item_id = r.media_item_id and newer.provider = r.provider
          and newer.reference_type in ('release', 'release-group')
          and (newer.created_at, newer.id) > (r.created_at, r.id))
    ) as owned
  `)
  if (z.object({ owned: z.boolean() }).parse(result.rows[0]).owned)
    throw new PinnedSeriesWriteConflict(
      'The catalogue acquired this native album identity. Retry the pinned scan.',
    )
}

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

function pinnedAlbumKey(groupId: string, albumId: string) {
  return JSON.stringify([groupId, albumId])
}

function pinnedSourceRanks(pages: readonly { page: CollectionScanPage }[]) {
  const ranks = new Map<string, Set<number>>()
  for (const { page } of pages)
    for (const member of page.core?.roster.members ?? []) {
      const relations = ranks.get(member.id) ?? new Set<number>()
      relations.add(member.relationId)
      ranks.set(member.id, relations)
    }
  return ranks
}

async function pinnedImportVetoes(
  tx: Transaction,
  seriesId: string,
  ranks: Map<string, Set<number>>,
) {
  const vetoes = await readSeriesRankVetoes(seriesId, [...ranks.keys()], tx)
  return new Set(
    vetoes.flatMap(({ groupId, relationId, albumId }) =>
      ranks.get(groupId)?.has(relationId)
        ? [pinnedAlbumKey(groupId, albumId)]
        : [],
    ),
  )
}

export function pinnedAlbumSeriesPublications(input: {
  collectionId: string
  jobId: string
  responseId: string
  source: { externalId: string; name: string; url: string | null }
  pinned: CoreCollectionPage
  counts: z.infer<typeof countsSchema>
}): CatalogOccurrence[] {
  const { collectionId, pinned, jobId, responseId, source, counts } = input
  return ['published-scan', 'series-import'].map((relationshipRole) => ({
    target: { kind: 'collection', id: collectionId },
    origin: {
      provider: 'musicbrainz-core',
      operation: coreOperation,
      jobId,
      importId: jobId,
      responseId,
      subjectKind: 'collection',
      subjectId: collectionId,
      relationshipRole,
      occurrenceKey: source.externalId,
      details: {
        counts,
        ...source,
        source: coreSource,
        revision: pinned.revision,
        snapshotDate: pinned.snapshotDate,
        mirrorCommit: pinned.mirrorCommit,
      },
    },
  }))
}

export type PinnedSeriesBatchClaim = {
  collectionId: string
  jobId: string
  page: CollectionScanPage
  responseId: string
}

type NewSeriesShadow = {
  media: CatalogMedia
  id: string
  initialMetadata: Record<string, JsonValue> | undefined
  membership: typeof playlistItem.$inferInsert
  reference: NonNullable<ReturnType<typeof catalogReferenceValues>>
  occurrence: CatalogOccurrence
}

/** Use the normal matcher with conservative union evidence. Only the prefix
 * whose albums are all independent and genuinely new may publish in this batch. */
export async function planIndependentPinnedSeriesShadows(
  tx: Transaction,
  claims: readonly PinnedSeriesBatchClaim[],
  plugin: MediaProviderPlugin,
  readOnly = false,
) {
  const output = new Map<string, NewSeriesShadow[]>()
  const scopes = new Map<string, PinnedSeriesBatchClaim>()
  const nativeMedia = new Map<string, PinnedSeriesBatchClaim>()
  const entries = new Map<string, GroupEntry[]>()
  const sources = new Map<AlbumCollectionGroup, PinnedSeriesBatchClaim>()
  const accepted: PinnedSeriesBatchClaim[] = []
  let ranks = 0
  for (const claim of claims) {
    const { core, groups, referenceType } = claim.page
    if (
      !core ||
      claim.page.pages !== 1 ||
      ranks + groups.length > 60 ||
      !groups.length ||
      new Set(groups.map((group) => group.externalId)).size !== groups.length
    )
      break
    const rowEntries: GroupEntry[] = []
    const members = new Set<string>()
    const keys = new Set<string>()
    const native = new Set<string>()
    for (const [index, group] of groups.entries()) {
      const member = core.roster.members[index]
      if (!member || member.id !== group.externalId || !group.title) break
      members.add(`${referenceType}:${member.relationId}`)
      const own = `${referenceType}:${member.id}`
      native.add(own)
      keys.add(own)
      keys.add(`rank:${referenceType}:${member.relationId}`)
      if (member.groupId) keys.add(`release-group:${member.groupId}`)
      keys.add(`title:${albumNameKey(group.title)}`)
      keys.add(`base:${baseTitleKey(group.title)}`)
      rowEntries.push({
        group,
        page: 1,
        position: group.position ?? index + 1,
        responseId: claim.responseId,
        core: {
          member,
          revision: core.revision,
          snapshotDate: core.snapshotDate,
          mirrorCommit: core.mirrorCommit,
        },
      })
    }
    if (
      members.size !== groups.length ||
      rowEntries.length !== groups.length ||
      [...keys].some((key) => scopes.has(key))
    )
      break
    for (const key of keys) scopes.set(key, claim)
    for (const key of native) nativeMedia.set(key, claim)
    const pool = entries.get(referenceType) ?? []
    pool.push(...rowEntries)
    entries.set(referenceType, pool)
    for (const row of rowEntries) sources.set(row.group, claim)
    accepted.push(claim)
    ranks += groups.length
  }
  if (!accepted.length) return output
  const vetoed = await tx
    .selectDistinct({ id: musicBrainzSeriesMatchVeto.seriesId })
    .from(musicBrainzSeriesMatchVeto)
    .where(
      inArray(
        musicBrainzSeriesMatchVeto.seriesId,
        accepted.map(({ page }) => page.externalId),
      ),
    )
  const fallback = new Set(vetoed.map(({ id }) => id))
  const shadowOwners = new Map<string, string>()
  for (const [type, members] of entries) {
    const first = accepted.find(({ page }) => page.referenceType === type)
    if (!first) continue
    const rows = await planAlbums(
      tx,
      {
        ...first,
        externalId: first.page.externalId,
        provider: 'musicbrainz',
        plugin,
        pinnedImportRevision: first.page.core?.revision,
        pages: [{ page: first.page, responseId: first.responseId }],
      },
      type,
      members,
      readOnly,
    )
    const existing = new Set(
      (
        await readExistingAlbums(
          tx,
          rows.map(({ id }) => id),
        )
      ).map(({ id }) => id),
    )
    for (const row of rows) {
      const source = sources.get(row.group)
      if (!source || !row.core)
        throw new Error('A batch album has no source scope.')
      const externalId = source.page.externalId
      const proof = discoveryCoreEvidence(row.representation)
      const closure = [
        ...(proof?.identities
          .filter((identity) => identity.provider === 'musicbrainz')
          .map(
            ({ referenceType, externalId }) => `${referenceType}:${externalId}`,
          ) ?? []),
        ...(proof?.redirects?.flatMap(
          ({ referenceType, externalId, canonicalId }) => [
            `${referenceType}:${externalId}`,
            `${referenceType}:${canonicalId}`,
          ],
        ) ?? []),
      ]
      const related = closure.flatMap((key) => {
        const other = nativeMedia.get(key)
        return other && other !== source ? [other.page.externalId] : []
      })
      if (related.length) {
        fallback.add(externalId)
        for (const id of related) fallback.add(id)
      }
      if (
        !row.newPinnedShadow ||
        row.decision.candidate ||
        row.addressOwner ||
        existing.has(row.id) ||
        !row.media.externalId
      ) {
        fallback.add(externalId)
        continue
      }
      const reference = catalogReferenceValues(row.id, row.media)
      if (!reference) {
        fallback.add(externalId)
        continue
      }
      const previous = shadowOwners.get(row.id)
      if (previous) {
        fallback.add(previous)
        fallback.add(externalId)
        continue
      }
      shadowOwners.set(row.id, externalId)
      const series = output.get(externalId) ?? []
      series.push({
        id: row.id,
        media: row.media,
        initialMetadata: pinnedShadowEvidence(row.core),
        reference,
        membership: {
          playlistId: source.collectionId,
          mediaItemId: row.id,
          position: row.position,
          admitsToLibrary: false,
        },
        occurrence: {
          target: { kind: 'album', id: row.id },
          origin: {
            ...row.origin,
            jobId: source.jobId,
            importId: source.jobId,
            subjectId: source.collectionId,
            details: {
              decision: 'newShadow',
              reason:
                'No plausible saved album owns the pinned MusicBrainz identity.',
              needsReview: false,
              spotifyAlbumId: null,
              candidates: row.decision.checked.slice(0, 20),
              candidateCount: row.decision.checked.length,
              ...pinnedObservation(row.core, externalId, 'newShadow', row.id),
              createdMembership: true,
              ...groupEvidence(row.group),
            },
          },
        },
      })
      output.set(externalId, series)
    }
  }
  let stop = false
  for (const { page } of accepted) {
    if (
      fallback.has(page.externalId) ||
      output.get(page.externalId)?.length !== page.groups.length
    )
      stop = true
    if (stop) output.delete(page.externalId)
  }
  return output
}

export async function saveIndependentPinnedSeriesShadows(
  tx: Transaction,
  rows: NewSeriesShadow[],
) {
  if (!rows.length) return
  await writeOutsideCatalogMedia(tx, rows)
  await tx
    .insert(providerReference)
    .values(rows.map(({ reference }) => reference))
    .onConflictDoNothing()
  const inserted = await tx
    .insert(playlistItem)
    .values(rows.map(({ membership }) => membership))
    .onConflictDoNothing()
    .returning({ id: playlistItem.mediaItemId })
  if (inserted.length !== rows.length)
    throw new Error(
      'A preplanned source album already has a collection membership.',
    )
  await observeCatalogOccurrences(
    tx,
    rows.map(({ occurrence }) => occurrence),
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
    (input.pinnedImportRevision &&
      (provider !== 'musicbrainz' ||
        pages.some(
          ({ page }) => page.core?.revision !== input.pinnedImportRevision,
        ))) ||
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
  const pinned = first.core
  const skipped: CatalogOccurrence[] = []
  const groupIds = new Set<string>()
  const torrentIds = new Set<string>()
  for (const { page, responseId } of pages) {
    for (const [index, group] of orderedCollectionMembers(page).entries()) {
      const member = page.core?.roster.members[index]
      if (pinned && (!member || member.id !== group.externalId))
        throw new Error(
          'Pinned series evidence does not match the published member.',
        )
      if (groupIds.has(group.externalId)) {
        if (pinned) continue
        throw new Error('A release group was repeated in the completed scan.')
      }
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
          ...(page.core && member
            ? {
                core: {
                  revision: page.core.revision,
                  snapshotDate: page.core.snapshotDate,
                  mirrorCommit: page.core.mirrorCommit,
                  member,
                },
              }
            : {}),
        })
      }
    }
  }
  const sourceCounts = {
    groups: pinned?.roster.total ?? groupIds.size,
    torrents: torrentIds.size,
    ...(skipped.length ? { skippedGroups: skipped.length } : {}),
  }

  if (releases.some(({ group }) => group.tags?.length)) await lockTagWrites(tx)
  await lockLibraryTrackWrites(tx)
  const prior = await replayCounts(tx, input)
  if (prior) return prior
  await claimCollection(tx, input)

  if (provider === 'discogs') {
    if (first.referenceType !== 'discogs-list-item')
      throw new Error('Invalid Discogs list entry type.')
    const found = await matchDiscogsListItems(
      tx,
      releases.map(({ group }) => group.externalId),
    )
    const memberships = new Map<string, GroupEntry & { id: string }>()
    const observations = skipped
    let needsReview = 0
    for (const entry of releases) {
      const ids = found.get(entry.group.externalId)
      const id = ids?.size === 1 ? ids.values().next().value : undefined
      if (!id) {
        needsReview++
        continue
      }
      if (!memberships.has(id)) memberships.set(id, { ...entry, id })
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
            reason: 'Matched a saved Discogs identifier.',
            sourceItem: entry.group.externalId,
          },
        },
      })
    }
    const counts = {
      ...sourceCounts,
      matchedLibrary: memberships.size,
      newShadow: 0,
      reusedShadow: 0,
      needsReview,
    }
    await refreshMemberships(tx, input, [...memberships.values()])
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
  if (provider === 'musicbrainz' && !input.pinnedImportRevision) {
    await tx
      .update(playlist)
      .set(
        pinned
          ? { checkedAt: new Date(), snapshotId: input.scanId ?? jobId }
          : { name: first.name, checkedAt: new Date() },
      )
      .where(eq(playlist.id, collectionId))
  }
  const planned = await planAlbums(tx, input, first.referenceType, releases)
  const existing = await readExistingAlbums(
    tx,
    planned.map(({ id }) => id),
  )
  const known = new Map(existing.map((row) => [row.id, row]))
  const held: typeof planned = []
  const ranks = pinned ? pinnedSourceRanks(pages) : undefined
  const vetoes =
    ranks && first.referenceType === 'release-group'
      ? await pinnedImportVetoes(tx, externalId, ranks)
      : undefined
  const mayAttach = pinned
    ? await readSeriesGroupMatchGuard(
        [
          ...new Set(
            planned.flatMap(({ decision }) =>
              decision.candidate ? [decision.candidate.id] : [],
            ),
          ),
        ],
        tx,
      )
    : undefined
  const applicable = pinned
    ? planned.filter((row) => {
        // One playlist membership would associate this local album with every
        // occurrence of its source group, including a rank the owner unlinked.
        if (vetoes?.has(pinnedAlbumKey(row.group.externalId, row.id))) {
          row.decision = {
            ...row.decision,
            review: true,
            reason: 'A pinned rank for this album was previously unlinked.',
          }
          held.push(row)
          return false
        }
        if (row.decision.candidate && !row.decision.review) {
          const groupId =
            first.referenceType === 'release-group'
              ? row.group.externalId
              : row.core?.member.groupId
          const tier =
            first.referenceType === 'release' || row.addressOwner
              ? 'import'
              : row.decision.exact
                ? 'exact'
                : 'credit'
          const releaseId =
            first.referenceType === 'release' ? row.group.externalId : undefined
          if (groupId && mayAttach?.(row.id, groupId, tier, releaseId))
            return true
          row.decision = {
            ...row.decision,
            review: true,
            reason:
              'An existing MusicBrainz identity or decision requires review.',
          }
        }
        if (row.newPinnedShadow && !known.has(row.id)) {
          row.decision = {
            ...row.decision,
            review: false,
            useReference: true,
            reason:
              'No plausible saved album owns the pinned MusicBrainz identity.',
          }
          return true
        }
        held.push(row)
        return false
      })
    : planned
  const separate = applicable.filter(
    (row) =>
      !pinned &&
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
  const newShadows = applicable.filter(({ id }) => !known.has(id))
  if (pinned)
    await assertUnclaimedPinnedShadowIdentities(
      tx,
      newShadows,
      first.referenceType,
    )
  for (let start = 0; start < newShadows.length; start += batchSize)
    await writeOutsideCatalogMedia(
      tx,
      newShadows.slice(start, start + batchSize).map(({ id, media, core }) => ({
        id,
        media,
        initialMetadata: pinnedShadowEvidence(core),
      })),
    )
  if (!pinned) {
    for (const row of applicable)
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
  }
  await writeScanTags(tx, provider, newShadows)
  const references = applicable.flatMap(({ id, media, decision }) => {
    if (pinned && known.has(id)) return []
    if (
      isMusicBrainzAlbumReference(media) &&
      decision.candidate?.references.some(
        (ref) =>
          ref.provider === media.provider &&
          ref.referenceType === media.referenceType &&
          ref.externalId === media.externalId &&
          String(ref.metadata?.inferredByCore) !== 'true' &&
          isAcceptedAlbumReference(ref),
      )
    )
      return []
    return catalogReferenceValues(id, media) ?? []
  })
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
    needsReview: held.length,
  }
  const source = {
    externalId,
    name: first.name,
    url: sourceUrl(input, externalId, first.name),
  }
  const createdMemberships = await refreshMemberships(tx, input, applicable)
  const observations: CatalogOccurrence[] = applicable.map(
    ({ id, origin, group, decision, representation, core, addressOwner }) => {
      const basis = discoveryCoreBasis(representation, id)
      const relationIds = [...(ranks?.get(group.externalId) ?? [])]
      const outcome = known.get(id)?.inLibrary
        ? 'matchedLibrary'
        : known.has(id)
          ? 'reusedShadow'
          : 'newShadow'
      counts[outcome]++
      if (decision.review) counts.needsReview++
      return {
        target: { kind: 'album', id },
        origin: {
          ...origin,
          details: {
            decision: outcome,
            ...(basis && { musicbrainzCore: basis }),
            ...(addressOwner
              ? { pinnedAddressEvidence: [...addressOwner.evidence] }
              : {}),
            reason: decision.reason,
            needsReview: decision.review,
            spotifyAlbumId: decision.candidate?.spotifyId ?? null,
            candidates: decision.checked.slice(0, 20),
            candidateCount: decision.checked.length,
            ...(core
              ? {
                  ...pinnedObservation(core, externalId, outcome, id),
                  createdMembership: createdMemberships?.has(id) ?? false,
                  ...(relationIds.length > 1 ? { relationIds } : {}),
                }
              : {
                  source: {
                    ...source,
                    groupId: group.externalId,
                    referenceType: first.referenceType,
                  },
                }),
            ...groupEvidence(group),
          },
        },
      }
    },
  )
  for (const row of held)
    observations.push({
      target: { kind: 'collection', id: collectionId },
      origin: {
        ...row.origin,
        relationshipRole: 'held-member',
        details: {
          ...(row.core ? pinnedObservation(row.core, externalId, 'held') : {}),
          ...(row.addressOwner
            ? { pinnedAddressEvidence: [...row.addressOwner.evidence] }
            : {}),
          ...groupEvidence(row.group),
          reason: row.decision.reason,
          candidateCount: row.decision.checked.length,
          candidates: row.decision.checked.slice(0, 20),
        },
      },
    })
  for (const observation of skipped) observations.push(observation)
  const firstReceipt = pages[0]?.responseId
  if (pinned && firstReceipt)
    observations.push(
      ...pinnedAlbumSeriesPublications({
        collectionId,
        jobId,
        responseId: firstReceipt,
        source,
        counts,
        pinned,
      }),
    )
  else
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
