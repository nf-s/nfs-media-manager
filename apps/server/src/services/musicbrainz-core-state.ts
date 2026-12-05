import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { and, asc, eq, inArray, or, sql, type SQLWrapper } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { ArtistProfileSchema } from '@repo/schemas/artist-profiles'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzCoreStateSchema,
  MusicBrainzIdSchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreState,
  type MusicBrainzCoreRedirect,
} from '@repo/schemas/musicbrainz-core'
import type { db } from '@/lib/db'
import {
  createAlbumMatchRejectionPredicate,
  isAcceptedAlbumReference,
} from '@/lib/album-match-identities'
import { ServerError } from '@/lib/error'
import { checksumJson } from '@/lib/media-utils'
import { spotifyAlbumId } from '@/lib/spotify-api'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import {
  album,
  artist,
  artistProviderCurrentState,
  artistProviderSnapshot,
  libraryTrack,
  musicBrainzCoreMatch,
  providerCurrentState,
  providerReference,
  providerReferenceOverride,
  providerSnapshot,
} from '@/schemas/db'
import { readAlbumMatchRejections } from './album-match-rejections'
import {
  coreSeriesMemberships,
  reconcileCoreSeriesMemberships,
  removeCoreSeriesMemberships,
} from './musicbrainz-core-series'
import {
  coreProvider,
  type CoreIdentity,
  type CoreMatch,
} from './musicbrainz-core-match'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Database = typeof db | Transaction

function publicState(row: typeof musicBrainzCoreMatch.$inferSelect) {
  return MusicBrainzCoreStateSchema.parse({
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  })
}

export async function readMusicBrainzCoreStates(
  database: Database,
  {
    mediaItemIds = [],
    artistIds = [],
  }: { mediaItemIds?: string[]; artistIds?: string[] },
) {
  const media = new Map<string, MusicBrainzCoreState>()
  const artists = new Map<string, MusicBrainzCoreState>()
  if (!mediaItemIds.length && !artistIds.length) return { media, artists }
  const rows = await database
    .select()
    .from(musicBrainzCoreMatch)
    .where(
      or(
        mediaItemIds.length
          ? sql`${musicBrainzCoreMatch.mediaItemId} = any(${sql.param(mediaItemIds)}::text[])`
          : undefined,
        artistIds.length
          ? sql`${musicBrainzCoreMatch.artistId} = any(${sql.param(artistIds)}::text[])`
          : undefined,
      ),
    )
  for (const row of rows) {
    if (row.mediaItemId) media.set(row.mediaItemId, publicState(row))
    if (row.artistId) artists.set(row.artistId, publicState(row))
  }
  return { media, artists }
}

function targetColumn(scope: MusicBrainzCoreScope) {
  return scope.kind === 'artist'
    ? musicBrainzCoreMatch.artistId
    : musicBrainzCoreMatch.mediaItemId
}

async function removeCoreReferences(
  tx: Transaction,
  mediaItemId: string,
  removeInferred: boolean,
) {
  if (removeInferred) {
    const removed = await tx.execute(sql`
      select m.media_type::text as kind, case m.media_type when 'album' then m.metadata->>'spotifyAlbumIdInferredByCore'
        when 'track' then m.metadata->>'spotifyTrackIdInferredByCore' end as id
      from media_item m where m.id=${mediaItemId} and m.metadata ?| array['spotifyAlbumIdInferredByCore','spotifyTrackIdInferredByCore']`)
    for (const row of removed.rows) {
      const value = row.id
      if (
        typeof value !== 'string' ||
        (row.kind !== 'album' && row.kind !== 'track')
      )
        continue
      const types =
        row.kind === 'album'
          ? ['album', 'spotify_album', 'spotify']
          : ['track', 'spotify_track', 'spotify']
      const independent = sql`(exists (select from provider_reference_override o where o.media_item_id=${mediaItemId}
        and o.provider='spotify' and o.reference_type=any(${sql.param(types)}::text[]) and o.external_id=${value}) or
        exists (select from provider_reference r where r.media_item_id=${mediaItemId} and r.provider='spotify'
          and r.reference_type=any(${sql.param(types)}::text[]) and r.external_id=${value} and
          r.metadata->>'inferredByCore' is distinct from 'true' and r.metadata->>'rejected' is distinct from 'true'
          and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'superseded' is distinct from 'true'))`
      if (row.kind === 'track')
        await tx.execute(sql`update library_track set spotify_track_id=null,spotify_url=case
        when substring(spotify_url from '/track/([A-Za-z0-9]{22})')=${value} then null else spotify_url end
        where media_item_id=${mediaItemId} and spotify_track_id=${value} and not ${independent}`)
      else
        await tx.execute(sql`update album set spotify_url=null where media_item_id=${mediaItemId}
        and ${spotifyAlbumIdSql(sql`spotify_url`)}=${value} and not ${independent}`)
    }
    if (removed.rows.length)
      await tx.execute(sql`update media_item set metadata=metadata-'spotifyTrackIdInferredByCore'-'spotifyAlbumIdInferredByCore'
      where id=${mediaItemId}`)
  }
  return tx.delete(providerReference).where(
    and(
      eq(providerReference.mediaItemId, mediaItemId),
      or(
        eq(providerReference.provider, coreProvider),
        removeInferred
          ? and(
              sql`${providerReference.metadata}->>'inferredByCore' = 'true'`,
              sql`not exists (
          select 1 from ${providerReferenceOverride} o
          where (o.media_item_id, o.provider, o.reference_type, o.external_id) =
          (${providerReference.mediaItemId}, ${providerReference.provider}, ${providerReference.referenceType}, ${providerReference.externalId})
        )`,
            )
          : undefined,
      ),
    ),
  )
}

function matchReferenceType(
  scope: MusicBrainzCoreScope,
  identity: Pick<CoreIdentity, 'provider' | 'referenceType'>,
) {
  if (identity.provider === 'spotify') {
    if (
      scope.kind === 'album' &&
      ['spotify', 'spotify_album'].includes(identity.referenceType)
    )
      return 'album'
    if (
      scope.kind === 'track' &&
      spotifyTrackReferenceTypes.includes(identity.referenceType)
    )
      return 'track'
  }
  return identity.referenceType
}

async function conflictsWithNativeIdentities(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  identities: CoreIdentity[],
  redirects: readonly MusicBrainzCoreRedirect[],
) {
  const providers = [...new Set(identities.map(({ provider }) => provider))]
  if (scope.kind === 'artist' && providers.includes('musicbrainz'))
    providers.push('lastfm')
  const normalized = (reference: CoreIdentity) => {
    const referenceType = matchReferenceType(scope, reference)
    if (
      reference.provider === 'musicbrainz' ||
      (reference.provider === 'lastfm' && scope.kind === 'artist')
    ) {
      const externalId = MusicBrainzIdSchema.safeParse(
        reference.externalId.trim(),
      ).data
      if (externalId)
        return {
          ...reference,
          referenceType,
          provider: 'musicbrainz',
          externalId:
            redirects.find(
              (alias) =>
                alias.referenceType === referenceType &&
                alias.externalId === externalId,
            )?.canonicalId ?? externalId,
        }
    }
    if (reference.provider === 'spotify' && referenceType === 'album')
      return {
        ...reference,
        referenceType,
        externalId:
          spotifyAlbumId(reference.externalId) ?? reference.externalId,
      }
    return { ...reference, referenceType }
  }
  const current = identities.map(normalized)
  function matchingFamily(reference: CoreIdentity) {
    const ref = normalized(reference)
    return {
      ref,
      known: current.filter(
        (identity) =>
          identity.provider === ref.provider &&
          identity.referenceType === ref.referenceType,
      ),
    }
  }
  const conflicts = (reference: CoreIdentity) => {
    const { ref, known } = matchingFamily(reference)
    return known.some((identity) => identity.externalId !== ref.externalId)
  }
  const contains = (reference: CoreIdentity) => {
    const { ref, known } = matchingFamily(reference)
    return known.some((identity) => identity.externalId === ref.externalId)
  }

  if (scope.kind === 'artist') {
    const catalog = await tx.query.artist.findFirst({
      columns: { catalogProvider: true, catalogExternalId: true },
      where: eq(artist.id, scope.id),
    })
    if (
      catalog?.catalogProvider &&
      catalog.catalogExternalId &&
      conflicts({
        provider: catalog.catalogProvider,
        referenceType: 'artist',
        externalId: catalog.catalogExternalId,
      })
    )
      return true
    const profiles = await tx
      .select({
        provider: artistProviderCurrentState.provider,
        profile: artistProviderSnapshot.normalizedData,
      })
      .from(artistProviderCurrentState)
      .innerJoin(
        artistProviderSnapshot,
        eq(
          artistProviderCurrentState.latestSnapshotId,
          artistProviderSnapshot.id,
        ),
      )
      .where(
        and(
          eq(artistProviderCurrentState.artistId, scope.id),
          inArray(artistProviderCurrentState.provider, providers),
        ),
      )
    return profiles.some(
      ({ provider, profile }) =>
        profile.externalId &&
        conflicts({
          provider,
          referenceType: 'artist',
          externalId: profile.externalId,
        }),
    )
  }

  const references = await tx
    .select()
    .from(providerReference)
    .where(
      and(
        eq(providerReference.mediaItemId, scope.id),
        inArray(providerReference.provider, providers),
      ),
    )
  const overrides = await tx
    .select()
    .from(providerReferenceOverride)
    .where(
      and(
        eq(providerReferenceOverride.mediaItemId, scope.id),
        inArray(providerReferenceOverride.provider, providers),
      ),
    )
    .orderBy(
      asc(providerReferenceOverride.createdAt),
      asc(providerReferenceOverride.id),
    )
  const rejections =
    scope.kind === 'album' ? await readAlbumMatchRejections(tx, scope.id) : []
  if (
    [
      ...identities,
      ...redirects.map(({ referenceType, externalId }) => ({
        provider: 'musicbrainz',
        referenceType,
        externalId,
      })),
    ].some(
      (ref) =>
        createAlbumMatchRejectionPredicate(ref.provider, rejections)(ref) ||
        createAlbumMatchRejectionPredicate(coreProvider, rejections)(ref),
    )
  )
    return true

  const isMusicBrainzAlbumChoice = (ref: CoreIdentity) =>
    ref.provider === 'musicbrainz' &&
    ['release', 'release-group'].includes(ref.referenceType)
  const lastMusicBrainzAlbumChoice = overrides
    .filter(isMusicBrainzAlbumChoice)
    .at(-1)
  const latest = new Map(
    overrides
      .filter(
        (ref) =>
          !isMusicBrainzAlbumChoice(ref) || ref === lastMusicBrainzAlbumChoice,
      )
      .map((ref) => [
        JSON.stringify([ref.provider, matchReferenceType(scope, ref)]),
        ref,
      ]),
  )
  if (providers.includes('spotify')) {
    const release =
      scope.kind === 'album'
        ? await tx.query.album.findFirst({
            columns: { spotifyUrl: true },
            where: eq(album.mediaItemId, scope.id),
          })
        : null
    const recording =
      scope.kind === 'track'
        ? await tx.query.libraryTrack.findFirst({
            columns: { spotifyTrackId: true },
            where: eq(libraryTrack.mediaItemId, scope.id),
          })
        : null
    const nativeSpotify = release?.spotifyUrl
      ? spotifyAlbumId(release.spotifyUrl)
      : recording?.spotifyTrackId
    if (
      nativeSpotify &&
      conflicts({
        provider: 'spotify',
        referenceType: scope.kind,
        externalId: nativeSpotify,
      })
    )
      return true
  }

  return (
    [...latest.values()].some(conflicts) ||
    references.some((ref) => {
      if (ref.metadata?.superseded === true) return false
      if (!isAcceptedAlbumReference(ref)) return contains(ref)
      return (
        !latest.has(
          JSON.stringify([ref.provider, matchReferenceType(scope, ref)]),
        ) && conflicts(ref)
      )
    })
  )
}

async function saveMatch(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  match: CoreMatch,
  status: 'automatic' | 'manual',
  scrapeJobId?: string,
) {
  const evidence = MusicBrainzCoreEvidenceSchema.parse(match)
  const primary = evidence.identities.find(
    ({ provider }) => provider === 'musicbrainz',
  )
  if (!primary) return false
  const redirects = evidence.redirects ?? []
  if (
    redirects.some(({ referenceType, externalId, canonicalId }) => {
      const inScope =
        scope.kind === 'album'
          ? referenceType === 'release' || referenceType === 'release-group'
          : referenceType === (scope.kind === 'track' ? 'recording' : 'artist')
      return (
        !inScope ||
        externalId === canonicalId ||
        !evidence.identities.some(
          (ref) =>
            ref.provider === 'musicbrainz' &&
            ref.referenceType === referenceType &&
            ref.externalId === canonicalId,
        )
      )
    })
  )
    return false
  const target = targetColumn(scope)
  await lockLibraryTrackWrites(tx)
  if (
    status === 'automatic' &&
    (await conflictsWithNativeIdentities(
      tx,
      scope,
      evidence.identities,
      redirects,
    ))
  )
    return false
  const now = new Date()
  const [prior] =
    status === 'manual' && scope.kind !== 'artist'
      ? await tx
          .select({
            evidence: musicBrainzCoreMatch.evidence,
          })
          .from(musicBrainzCoreMatch)
          .where(eq(target, scope.id))
      : []
  const provesRedirect = (previous: SQLWrapper, next: SQLWrapper) =>
    redirects.length
      ? sql`(
    ${musicBrainzCoreMatch.evidence}->>'revision' is distinct from ${evidence.revision}
    and (${previous})->>'provider'='musicbrainz' and (${next})->>'provider'='musicbrainz'
    and (${previous})->>'referenceType'=(${next})->>'referenceType'
    and exists (
      select from jsonb_to_recordset(${JSON.stringify(redirects)}::jsonb)
        proof("referenceType" text,"externalId" text,"canonicalId" text)
      where proof."referenceType"=(${previous})->>'referenceType'
        and proof."externalId"=lower(btrim((${previous})->>'externalId'))
        and proof."canonicalId"=(${next})->>'externalId'
    )
  )`
      : sql`false`
  const previousPrimary = sql`${musicBrainzCoreMatch.evidence}->'identities'->0`
  const nextPrimary = sql`${JSON.stringify(primary)}::jsonb`
  // The upsert protects manual and dismissed decisions. A new revision can
  // refresh an automatic identity when it corroborates a typed redirect.
  const [changed] = await tx
    .insert(musicBrainzCoreMatch)
    .values({
      id: nanoid(),
      artistId: scope.kind === 'artist' ? scope.id : null,
      mediaItemId: scope.kind === 'artist' ? null : scope.id,
      status,
      evidence,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target,
      set: {
        status,
        evidence,
        updatedAt: sql`greatest(${now.toISOString()}::timestamp, ${musicBrainzCoreMatch.updatedAt} + interval '1 millisecond')`,
      },
      setWhere: and(
        status === 'automatic'
          ? and(
              eq(musicBrainzCoreMatch.status, 'automatic'),
              sql`(${previousPrimary} = ${nextPrimary} or ${provesRedirect(previousPrimary, nextPrimary)})`,
              // An existing album group does not make two distinct editions equivalent.
              sql`not exists (
          select 1 from jsonb_array_elements(${musicBrainzCoreMatch.evidence}->'identities') a
          join jsonb_array_elements(${JSON.stringify(evidence.identities)}::jsonb) b
            on a->>'provider'=b->>'provider' and a->>'referenceType'=b->>'referenceType'
          where a->>'externalId'<>b->>'externalId' and not ${provesRedirect(sql`a`, sql`b`)}
        )`,
            )
          : undefined,
        sql`(${musicBrainzCoreMatch.status} <> ${status} or ${musicBrainzCoreMatch.evidence} <> ${JSON.stringify(evidence)}::jsonb)`,
      ),
    })
    .returning({ id: musicBrainzCoreMatch.id })
  if (!changed) return false

  const snapshotId = nanoid()
  const payload = { ...evidence, record: match.record }
  if (scope.kind === 'artist') {
    await tx.insert(artistProviderSnapshot).values({
      id: snapshotId,
      artistId: scope.id,
      provider: coreProvider,
      payload,
      normalizedData: ArtistProfileSchema.parse({
        externalId: primary.externalId,
        url: `https://musicbrainz.org/artist/${primary.externalId}`,
      }),
      scrapeJobId,
    })
    await tx
      .insert(artistProviderCurrentState)
      .values({
        artistId: scope.id,
        provider: coreProvider,
        latestSnapshotId: snapshotId,
      })
      .onConflictDoUpdate({
        target: [
          artistProviderCurrentState.artistId,
          artistProviderCurrentState.provider,
        ],
        set: { latestSnapshotId: snapshotId, updatedAt: now },
      })
    return true
  }

  const checksum = checksumJson(payload)
  await tx.insert(providerSnapshot).values({
    id: snapshotId,
    mediaItemId: scope.id,
    provider: coreProvider,
    payload,
    normalizedData: evidence,
    checksum,
    source: 'reference-index',
    scrapeJobId,
  })
  const projection = {
    latestSnapshotId: snapshotId,
    checksum,
    payload,
    normalizedData: evidence,
    status: 'ready',
    lastSuccessfulAt: now,
    lastScrapedAt: now,
  }
  await tx
    .insert(providerCurrentState)
    .values({
      id: nanoid(),
      mediaItemId: scope.id,
      provider: coreProvider,
      ...projection,
    })
    .onConflictDoUpdate({
      target: [providerCurrentState.mediaItemId, providerCurrentState.provider],
      set: projection,
    })
  const previous = MusicBrainzCoreEvidenceSchema.safeParse(prior?.evidence).data
  const replaced = previous?.identities.some(
    (old) =>
      old.provider === 'musicbrainz' &&
      !evidence.identities.some(
        (identity) =>
          identity.provider === old.provider &&
          identity.referenceType === old.referenceType &&
          identity.externalId === old.externalId,
      ),
  )
  await removeCoreReferences(tx, scope.id, Boolean(replaced))
  await tx.insert(providerReference).values(
    evidence.identities.map((identity) => ({
      id: nanoid(),
      mediaItemId: scope.id,
      provider: coreProvider,
      referenceType:
        identity.provider === 'musicbrainz'
          ? identity.referenceType
          : `${identity.provider}-${identity.referenceType}`,
      externalId: identity.externalId,
      isPrimary: identity === primary,
      metadata: {
        sourceSnapshotId: snapshotId,
        revision: evidence.revision,
        matchedBy: evidence.matchedBy,
      },
    })),
  )
  if (scope.kind === 'album')
    await reconcileCoreSeriesMemberships(
      tx,
      scope.id,
      snapshotId,
      coreSeriesMemberships(match.record, evidence),
    )
  return true
}

export function persistAutomaticCoreMatch(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  match: CoreMatch,
  scrapeJobId?: string,
) {
  return saveMatch(tx, scope, match, 'automatic', scrapeJobId)
}

export function persistManualCoreMatch(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  match: CoreMatch,
) {
  return saveMatch(tx, scope, match, 'manual')
}

export async function dismissCoreMatch(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  updatedAt: string,
) {
  await lockLibraryTrackWrites(tx)
  const [changed] = await tx
    .update(musicBrainzCoreMatch)
    .set({
      status: 'dismissed',
      updatedAt: sql`greatest(${new Date().toISOString()}::timestamp, ${musicBrainzCoreMatch.updatedAt} + interval '1 millisecond')`,
    })
    .where(
      and(
        eq(targetColumn(scope), scope.id),
        eq(musicBrainzCoreMatch.updatedAt, new Date(updatedAt)),
        sql`${musicBrainzCoreMatch.status} <> 'dismissed'`,
      ),
    )
    .returning()
  if (!changed)
    throw new ServerError({
      statusCode: 409,
      message:
        'The MusicBrainz Core match changed. Reopen the source and try again.',
    })
  if (scope.kind === 'artist') {
    await tx
      .delete(artistProviderCurrentState)
      .where(
        and(
          eq(artistProviderCurrentState.artistId, scope.id),
          eq(artistProviderCurrentState.provider, coreProvider),
        ),
      )
  } else {
    await removeCoreReferences(tx, scope.id, true)
    if (scope.kind === 'album') await removeCoreSeriesMemberships(tx, scope.id)
    await tx
      .delete(providerCurrentState)
      .where(
        and(
          eq(providerCurrentState.mediaItemId, scope.id),
          eq(providerCurrentState.provider, coreProvider),
        ),
      )
  }
  return publicState(changed)
}
