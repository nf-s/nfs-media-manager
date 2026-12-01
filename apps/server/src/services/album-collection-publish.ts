import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'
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
import type { db } from '@/lib/db'
import { artistKeys, baseTitleKey, plainKey } from '@/lib/lastfm-album-matching'
import { nativeCollectionId, parseOptionalDate } from '@/lib/media-utils'
import { expandSourceTemplate } from '@/lib/source-navigation'
import {
  album,
  artist,
  catalogMediaAlias,
  catalogObservation,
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
  discoveryCoreBasis,
  discoveryCoreBlocked,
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
  // SQL scopes the candidate read to the credited artists. The shared JS title
  // key handles edition text and diacritics before any album rows are locked.
  const nameKey = (
    name: typeof artist.name | typeof mediaCredit.creditedAs,
  ) => sql`
    regexp_replace(trim(regexp_replace(replace(regexp_replace(
      lower(regexp_replace(normalize(${name}, NFKD), ${'[\u0300-\u036f]+'}, '', 'g')),
      ${"['’‘´\u0060]"}, '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), '^the ', '')`
  const plausible = names.length
    ? await tx
        .selectDistinct({ id: mediaItem.id, title: mediaItem.title })
        .from(artist)
        .innerJoin(mediaCredit, eq(mediaCredit.artistId, artist.id))
        .innerJoin(mediaItem, eq(mediaItem.id, mediaCredit.mediaItemId))
        .where(
          and(
            eq(mediaItem.mediaType, 'album'),
            eq(mediaCredit.role, 'artist'),
            selectable,
            or(
              sql`${nameKey(artist.name)} = any(${sql.param(names)}::text[])`,
              sql`${nameKey(mediaCredit.creditedAs)} = any(${sql.param(names)}::text[])`,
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
  const rows = await tx
    .select({
      id: mediaItem.id,
      title: mediaItem.title,
      inLibrary: mediaItem.inLibrary,
      releaseDate: mediaItem.releaseDate,
      spotifyUrl: album.spotifyUrl,
      editionOfId: album.editionOfId,
      visible: sql<boolean>`${selectable}`,
    })
    .from(mediaItem)
    .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
    .leftJoin(catalogMediaAlias, eq(catalogMediaAlias.aliasId, mediaItem.id))
    .where(
      and(
        eq(mediaItem.mediaType, 'album'),
        sql`${catalogMediaAlias.aliasId} is null`,
        or(
          inArray(mediaItem.id, [...new Set([...exactIds, ...plausibleIds])]),
          inArray(mediaItem.id, explicit),
          and(
            selectable,
            inArray(
              sql`lower(trim(regexp_replace(${mediaItem.title}, '[[:space:]]+', ' ', 'g')))`,
              titles,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(mediaItem.id))
    .for('update', { of: mediaItem })
  const ids = rows.map(({ id }) => id)
  if (!ids.length) return candidates
  const credits = await tx
    .select({
      id: mediaCredit.mediaItemId,
      name: sql<string>`coalesce(${mediaCredit.creditedAs}, ${artist.name})`,
    })
    .from(mediaCredit)
    .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
    .where(
      and(
        inArray(mediaCredit.mediaItemId, ids),
        eq(mediaCredit.role, 'artist'),
      ),
    )
    .orderBy(asc(mediaCredit.billingOrder), asc(artist.name))
  const providers = [
    provider,
    ...releaseSource.options,
    ...(pinned ? ['musicbrainz-core'] : []),
  ]
  const references = await tx
    .select()
    .from(providerReference)
    .where(
      and(
        inArray(providerReference.mediaItemId, ids),
        or(
          inArray(providerReference.provider, providers),
          eq(providerReference.referenceType, 'spotify'),
        ),
      ),
    )
  const overrides = await tx
    .select()
    .from(providerReferenceOverride)
    .where(
      and(
        inArray(providerReferenceOverride.mediaItemId, ids),
        inArray(providerReferenceOverride.provider, providers),
      ),
    )
    .orderBy(
      asc(providerReferenceOverride.createdAt),
      asc(providerReferenceOverride.id),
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
  core?: GroupEntry['core'],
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
      provider === 'musicbrainz' && exact && (type === 'release-group' || core)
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
  if (
    first &&
    input.provider === 'discogs' &&
    input.collectionId === nativeCollectionId('discogs', input.externalId)
  ) {
    await tx
      .insert(playlist)
      .values({
        id: input.collectionId,
        kind: 'collection',
        name: first.name,
        catalogProvider: 'discogs',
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
  const [prior] = await tx
    .select({ details: catalogObservation.details })
    .from(catalogObservation)
    .where(
      and(
        publication,
        eq(catalogObservation.jobId, input.jobId),
        eq(catalogObservation.operation, sourceOperation),
      ),
    )
    .limit(1)
  if (prior) return countsSchema.parse(prior.details?.counts)
  const [later] = await tx
    .select({ id: catalogObservation.id })
    .from(catalogObservation)
    .innerJoin(scrapeJob, eq(scrapeJob.id, catalogObservation.jobId))
    .where(
      and(
        publication,
        sql`(${scrapeJob.createdAt}, ${scrapeJob.id}) > (
      select j.created_at, j.id from scrape_job j where j.id = ${input.jobId})`,
      ),
    )
    .limit(1)
  if (later)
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

async function retainPinnedShadowEvidence(
  tx: Transaction,
  entries: (GroupEntry & { id: string })[],
) {
  const evidence = entries.flatMap(({ id, core }) => {
    if (!core) return []
    const { member, revision, snapshotDate, mirrorCommit } = core
    const groupId =
      member.entityType === 'release_group' ? member.id : member.groupId
    if (!groupId || !member.artistCredits?.length) return []
    const pin = { revision, snapshotDate, mirrorCommit }
    return [
      {
        id,
        data: {
          [coreSeriesCreditsMetadataKey]: {
            ...pin,
            credits: member.artistCredits,
          },
          [coreSeriesAlbumMetadataKey]: {
            ...pin,
            groupId,
            ...(member.entityType === 'release'
              ? { releaseId: member.id }
              : {}),
            releaseDate: member.releaseDate,
            coverArtReleaseId: member.coverArtReleaseId,
            appliedReleaseDate: Boolean(coreSeriesMemberDate(member)),
          },
        },
      },
    ]
  })
  for (let start = 0; start < evidence.length; start += batchSize)
    await tx.execute(sql`
      update media_item as item
      set metadata = coalesce(item.metadata, '{}'::jsonb) || source.data
      from jsonb_to_recordset(${JSON.stringify(evidence.slice(start, start + batchSize))}::jsonb)
        as source(id text, data jsonb)
      where source.id = item.id and not item.in_library
    `)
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
    Boolean(input.pages[0]?.page.core),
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
    const decision = decide(
      plugin,
      provider,
      type,
      group,
      !ids.length && suggested && allowCoreInference ? [suggested.id] : ids,
      blocked,
      allowText ? namedCandidates : [],
      candidates,
      entry.core,
    )
    // A corroborated identity outranks unrelated same-name albums, but stays
    // subject to the check against other rows of the same collection.
    return {
      ...entry,
      newPinnedShadow:
        Boolean(entry.core?.member.artistCredits?.length) &&
        (type === 'release-group' || Boolean(entry.core?.member.groupId)) &&
        ids.length === 0 &&
        !suggested &&
        !blocked &&
        !hasPlausibleParent &&
        namedCandidates.length === 0 &&
        unknownCredits.length === 0,
      decision:
        hasPlausibleParent && !decision.candidate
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
            : !ids.length && suggested && allowCoreInference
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
  await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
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
  if (provider === 'musicbrainz') {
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
            first.referenceType === 'release'
              ? 'import'
              : row.decision.exact
                ? 'exact'
                : 'credit'
          if (groupId && mayAttach?.(row.id, groupId, tier)) return true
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
  for (let start = 0; start < newShadows.length; start += batchSize)
    await writeOutsideCatalogMedia(
      tx,
      newShadows.slice(start, start + batchSize),
    )
  if (pinned) await retainPinnedShadowEvidence(tx, newShadows)
  else {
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
  for (let start = 0; start < applicable.length; start += batchSize) {
    const observations: CatalogOccurrence[] = applicable
      .slice(start, start + batchSize)
      .map(({ id, origin, group, decision, representation, core }) => {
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
      })
    await observeCatalogOccurrences(tx, observations)
  }
  for (let start = 0; start < held.length; start += batchSize)
    await observeCatalogOccurrences(
      tx,
      held.slice(start, start + batchSize).map((row) => ({
        target: { kind: 'collection', id: collectionId },
        origin: {
          ...row.origin,
          relationshipRole: 'held-member',
          details: {
            ...(row.core
              ? pinnedObservation(row.core, externalId, 'held')
              : {}),
            ...groupEvidence(row.group),
            reason: row.decision.reason,
            candidateCount: row.decision.checked.length,
            candidates: row.decision.checked.slice(0, 20),
          },
        },
      })),
    )
  const observations = skipped
  const publication: CatalogOccurrence = {
    target: { kind: 'collection', id: collectionId },
    origin: {
      provider: pinned ? 'musicbrainz-core' : provider,
      operation: pinned ? coreOperation : operation,
      jobId,
      ...(pinned ? { importId: jobId, responseId: pages[0]?.responseId } : {}),
      subjectKind: 'collection',
      subjectId: collectionId,
      relationshipRole: 'published-scan',
      occurrenceKey: externalId,
      details: {
        counts,
        ...source,
        ...(pinned
          ? {
              source: coreSource,
              revision: pinned.revision,
              snapshotDate: pinned.snapshotDate,
              mirrorCommit: pinned.mirrorCommit,
            }
          : {}),
      },
    },
  }
  observations.push(publication)
  if (pinned)
    observations.push({
      ...publication,
      origin: { ...publication.origin, relationshipRole: 'series-import' },
    })
  await observeCatalogOccurrences(tx, observations)
  return counts
}
