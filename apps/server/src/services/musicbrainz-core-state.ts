import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { ArtistProfileSchema } from '@repo/schemas/artist-profiles'
import {
  MusicBrainzCoreEvidenceSchema,
  MusicBrainzCoreStateSchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreState,
} from '@repo/schemas/musicbrainz-core'
import type { db } from '@/lib/db'
import {
  createAlbumMatchRejectionPredicate,
  isAcceptedAlbumReference,
} from '@/lib/album-match-identities'
import { ServerError } from '@/lib/error'
import { checksumJson } from '@/lib/media-utils'
import { spotifyAlbumId } from '@/lib/spotify-api'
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
        and substring(spotify_url from '/album/([A-Za-z0-9]{22})')=${value} and not ${independent}`)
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
      ['spotify', 'spotify_track'].includes(identity.referenceType)
    )
      return 'track'
  }
  return identity.referenceType
}

async function conflictsWithNativeIdentities(
  tx: Transaction,
  scope: MusicBrainzCoreScope,
  identities: CoreIdentity[],
) {
  const providers = [...new Set(identities.map(({ provider }) => provider))]
  const conflicts = (ref: CoreIdentity) =>
    identities.some(
      (identity) =>
        identity.provider === ref.provider &&
        identity.referenceType === matchReferenceType(scope, ref) &&
        identity.externalId !== ref.externalId,
    )
  const contains = (ref: CoreIdentity) =>
    identities.some(
      (identity) =>
        identity.provider === ref.provider &&
        identity.referenceType === matchReferenceType(scope, ref) &&
        identity.externalId === ref.externalId,
    )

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
    identities.some(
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
  const target = targetColumn(scope)
  await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
  if (
    status === 'automatic' &&
    (await conflictsWithNativeIdentities(tx, scope, evidence.identities))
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
  // Inference can refresh the same identity but never replace a different
  // accepted association or a person’s decision. The upsert arbitrates races
  // with dismissals and explicit selections before any references are written.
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
              sql`${musicBrainzCoreMatch.evidence}->'identities'->0 = ${JSON.stringify(primary)}::jsonb`,
              // An existing album group does not make two distinct editions equivalent.
              sql`not exists (
          select 1 from jsonb_array_elements(${musicBrainzCoreMatch.evidence}->'identities') a
          join jsonb_array_elements(${JSON.stringify(evidence.identities)}::jsonb) b
            on a->>'provider'=b->>'provider' and a->>'referenceType'=b->>'referenceType'
          where a->>'externalId'<>b->>'externalId'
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
  await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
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
