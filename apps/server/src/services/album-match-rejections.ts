import { and, count, desc, eq, inArray, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  PluginLinkSchema,
  PluginReferenceSchema,
  type PluginReference,
} from '@repo/media-plugin-sdk'
import {
  type AlbumMatchRejectionHistoryQuerySchema,
  AlbumMatchRejectionInputSchema,
  AlbumMatchRejectionSchema,
  type AlbumMatchRejection,
  type AlbumMatchRejectionInput,
  type AlbumMatchRejectionPage,
} from '@repo/schemas/match-diagnostics'
import {
  albumMatchIdentifierMaxLength,
  AlbumHttpUrlSchema,
} from '@repo/schemas/provider-identification'
import {
  albumMatchUrlHasIdentityQuery,
  createAlbumMatchRejectionPredicate,
} from '@/lib/album-match-identities'
import {
  DiscogsRecordSchema,
  LastFmUrlSchema,
} from '@/lib/album-provider-details'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  AlbumMbidSchema,
  DiscogsReferenceIdSchema,
} from '@/plugins/builtin/album-provider-helpers'
import {
  album,
  externalLink,
  mediaItem,
  mediaOverride,
  providerCurrentState,
  providerReference,
  providerSnapshot,
} from '@/schemas/db'
import {
  legacyAlbumGoogleMatchEvidence,
  mediaMatchEvidence,
  visibleMediaMatches,
} from './media-match-evidence'
import { mediaItemSubject, recordMatchDecision } from './match-decisions'

type MatchDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]

export const albumMatchRejectionField = 'albumMatchRejection'

const IdentityAliasSchema = z.object({
  referenceType: AlbumMatchRejectionInputSchema.shape.referenceType,
  externalId: z.string().min(1).max(albumMatchIdentifierMaxLength),
})
const StoredMatchRejectionSchema = AlbumMatchRejectionInputSchema.safeExtend({
  aliases: z.array(IdentityAliasSchema).default([]),
})
type IdentityAlias = z.infer<typeof IdentityAliasSchema>
type StoredMatchRejection = z.infer<typeof StoredMatchRejectionSchema>
type RecordedMatchRejection = StoredMatchRejection & { rejectedAt: string }

function formatRejection(row: { value: unknown; createdAt: Date }) {
  const value = StoredMatchRejectionSchema.safeParse(row.value)
  if (value.success)
    return { ...value.data, rejectedAt: row.createdAt.toISOString() }
  return null
}

export async function readAlbumMatchRejectionsForItems(
  database: MatchDatabase,
  mediaItemIds: string[],
) {
  const result = new Map<string, RecordedMatchRejection[]>()
  if (!mediaItemIds.length) return result
  const rows = await database
    .select({
      mediaItemId: mediaOverride.mediaItemId,
      value: mediaOverride.value,
      createdAt: mediaOverride.createdAt,
    })
    .from(mediaOverride)
    .where(
      and(
        sql`${mediaOverride.mediaItemId} = any(${sql.param(mediaItemIds)}::text[])`,
        eq(mediaOverride.field, albumMatchRejectionField),
      ),
    )
    .orderBy(desc(mediaOverride.createdAt), desc(mediaOverride.id))
  for (const row of rows) {
    const rejection = formatRejection(row)
    if (!rejection) continue
    const matches = result.get(row.mediaItemId)
    if (matches) matches.push(rejection)
    else result.set(row.mediaItemId, [rejection])
  }
  return result
}

export async function readAlbumMatchRejections(
  database: MatchDatabase,
  mediaItemId: string,
) {
  const matches = await readAlbumMatchRejectionsForItems(database, [
    mediaItemId,
  ])
  return matches.get(mediaItemId) ?? []
}

function albumNotFound() {
  return new ServerError({ statusCode: 404, message: 'Album not found.' })
}

function currentMatchChanged() {
  return new ServerError({
    statusCode: 409,
    message: 'The album match changed. Refresh Matches and try again.',
  })
}

export async function listAlbumMatchRejections(
  mediaItemId: string,
  {
    page,
    size,
    longRym,
  }: z.infer<typeof AlbumMatchRejectionHistoryQuerySchema>,
): Promise<AlbumMatchRejectionPage> {
  const albumRow = await db.query.album.findFirst({
    columns: { mediaItemId: true },
    where: eq(album.mediaItemId, mediaItemId),
  })
  if (!albumRow) throw albumNotFound()

  const identifier = sql`${mediaOverride.value}->>'identifier'`
  const nonSurrogatePairs = String.raw`[^\U00010000-\U0010FFFF]`
  const where = and(
    eq(mediaOverride.mediaItemId, mediaItemId),
    eq(mediaOverride.field, albumMatchRejectionField),
    longRym
      ? undefined
      : sql`length(${identifier}) +
      length(regexp_replace(${identifier}, ${nonSurrogatePairs}, '', 'g')) <= ${albumMatchIdentifierMaxLength}`,
  )
  const [rows, totals] = await Promise.all([
    db
      .select({
        value: mediaOverride.value,
        createdAt: mediaOverride.createdAt,
      })
      .from(mediaOverride)
      .where(where)
      .orderBy(desc(mediaOverride.createdAt), desc(mediaOverride.id))
      .limit(size)
      .offset((page - 1) * size),
    db.select({ count: count() }).from(mediaOverride).where(where),
  ])
  const totalCount = totals[0]?.count ?? 0
  const items = rows.flatMap((row) => {
    const rejection = formatRejection(row)
    return rejection ? [AlbumMatchRejectionSchema.parse(rejection)] : []
  })
  return {
    items,
    totalCount,
    pageCount: Math.ceil(totalCount / size),
    page,
    size,
  }
}

export async function hasCurrentAlbumMatch(
  database: MatchDatabase,
  mediaItemId: string,
  target: AlbumMatchRejectionInput,
) {
  const result = await database.execute(sql`
    with evidence_scope as (select ${mediaItemId}::text as id), evidence as (
      ${mediaMatchEvidence('artist')}
      ${legacyAlbumGoogleMatchEvidence()}
    ), matches as (${visibleMediaMatches('album')})
    select 1 from matches
    where provider = ${target.provider}
      and coalesce(source_provider, provider) = ${target.sourceProvider}
      and snapshot_id = ${target.snapshotId}
      and reference_type = ${target.referenceType}
      and identifier = ${target.identifier}
    limit 1
  `)
  return result.rows.length > 0
}

const LastFmIdentitySchema = z.object({
  mbid: AlbumMbidSchema.optional().catch(undefined),
  url: LastFmUrlSchema.optional().catch(undefined),
})

const PrimaryLinkEvidenceSchema = z.object({
  references: z.array(PluginReferenceSchema),
  links: z.array(PluginLinkSchema),
})

const DiscogsMatchIdSchema = z.union([
  DiscogsRecordSchema.shape.id.transform(String),
  DiscogsReferenceIdSchema,
])

const DiscogsMasterEvidenceSchema = z.object({
  master: z.object({
    id: DiscogsMatchIdSchema,
    main_release: DiscogsMatchIdSchema,
  }),
  mainRelease: z.object({
    id: DiscogsMatchIdSchema,
    master_id: DiscogsMatchIdSchema.optional(),
  }),
})

export function discogsMasterReleaseMatch(
  payload: unknown,
  references: readonly PluginReference[],
) {
  const linked = DiscogsMasterEvidenceSchema.safeParse(payload).data
  const primary = references.filter(
    ({ referenceType, isPrimary }) =>
      isPrimary && (referenceType === 'master' || referenceType === 'release'),
  )
  const [selected] = primary
  if (
    !linked ||
    primary.length !== 1 ||
    selected?.referenceType !== 'master' ||
    selected.externalId !== linked.master.id ||
    linked.master.main_release !== linked.mainRelease.id ||
    (linked.mainRelease.master_id !== undefined &&
      linked.mainRelease.master_id !== linked.master.id)
  )
    return undefined

  return { masterId: linked.master.id, releaseId: linked.mainRelease.id }
}

async function archiveDependentDiscogsProjection(
  database: MatchDatabase,
  mediaItemId: string,
  target: AlbumMatchRejectionInput,
) {
  if (
    target.provider !== 'discogs' ||
    target.sourceProvider !== 'discogs' ||
    target.referenceType !== 'release'
  )
    return

  const [current] = await database
    .select({
      id: providerCurrentState.id,
      payload: providerSnapshot.payload,
      normalized: providerSnapshot.normalizedData,
    })
    .from(providerCurrentState)
    .innerJoin(
      providerSnapshot,
      and(
        eq(providerSnapshot.id, providerCurrentState.latestSnapshotId),
        eq(providerSnapshot.mediaItemId, providerCurrentState.mediaItemId),
        eq(providerSnapshot.provider, providerCurrentState.provider),
        eq(providerSnapshot.checksum, providerCurrentState.checksum),
      ),
    )
    .where(
      and(
        eq(providerCurrentState.mediaItemId, mediaItemId),
        eq(providerCurrentState.provider, 'discogs'),
        eq(providerCurrentState.status, 'ready'),
      ),
    )
    .limit(1)
  if (!current) return

  const normalized = PrimaryLinkEvidenceSchema.safeParse(
    current.normalized,
  ).data
  if (!normalized) return
  const match = discogsMasterReleaseMatch(
    current.payload,
    normalized.references,
  )
  if (match?.releaseId !== target.identifier) return

  // Only the active projection used the rejected issue. The snapshot and the
  // owner’s group/edition overrides remain available independently.
  await database
    .delete(providerCurrentState)
    .where(eq(providerCurrentState.id, current.id))
  await database
    .delete(providerReference)
    .where(
      and(
        eq(providerReference.mediaItemId, mediaItemId),
        eq(providerReference.provider, 'discogs'),
        eq(providerReference.referenceType, 'master'),
        eq(providerReference.externalId, match.masterId),
        sql`${providerReference.metadata}->'discogsSearchMatch' = 'true'::jsonb`,
      ),
    )
  const masterLink = `https://www.discogs.com/master/${match.masterId}`
  if (
    normalized.links.some(
      ({ provider, url }) => provider === 'discogs' && url === masterLink,
    )
  )
    await database
      .delete(externalLink)
      .where(
        and(
          eq(externalLink.mediaItemId, mediaItemId),
          eq(externalLink.provider, 'discogs'),
          eq(externalLink.url, masterLink),
        ),
      )
  await database
    .update(mediaItem)
    .set({
      metadata: sql`jsonb_set(${mediaItem.metadata} - array['plugin.discogs.details', 'plugin.discogs.tagEvidence'], '{browse}',
      (${mediaItem.metadata}->'browse') - array['ratingDiscogsValue', 'ratingDiscogsVotes', 'popularityDiscogs',
        'plugin.discogs.ratingScope', 'plugin.discogs.labels', 'plugin.discogs.formats',
        'plugin.discogs.releaseCountry', 'plugin.discogs.have', 'plugin.discogs.want'], false)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(mediaItem.id, mediaItemId),
        sql`${mediaItem.metadata} #>> '{browse,plugin.discogs.ratingScope}' = ${`Main release ${match.releaseId} only`}`,
      ),
    )
}

function singlePrimaryLinkAlias(
  target: AlbumMatchRejectionInput,
  normalizedData: unknown,
): IdentityAlias[] {
  const recorded = PrimaryLinkEvidenceSchema.safeParse(normalizedData)
  if (!recorded.success) return []
  const primary = recorded.data.references.filter(
    (reference) =>
      reference.isPrimary && !['upc', 'ean'].includes(reference.referenceType),
  )
  const links = recorded.data.links.filter(
    (link) => link.provider === target.sourceProvider,
  )
  const [reference] = primary
  const [link] = links
  if (
    primary.length !== 1 ||
    !reference ||
    reference.referenceType !== target.referenceType ||
    reference.externalId.split(/[?#]/, 1)[0] !== target.identifier ||
    links.length !== 1 ||
    !link ||
    !AlbumHttpUrlSchema.safeParse(link.url).success
  )
    return []
  const url = new URL(link.url)
  if (url.hash || albumMatchUrlHasIdentityQuery(url)) return []
  const [externalId] = link.url.split(/[?#]/, 1)
  if (
    !externalId ||
    externalId.length > 500 ||
    externalId === target.identifier
  )
    return []
  return [{ referenceType: 'url', externalId }]
}

function aliasesFromSnapshot(
  target: AlbumMatchRejectionInput,
  snapshot: { payload: unknown; normalizedData: unknown },
): IdentityAlias[] {
  const { sourceProvider, referenceType, identifier } = target
  if (
    target.provider !== sourceProvider ||
    sourceProvider === 'google-custom-search'
  )
    return []
  if (sourceProvider === 'lastfm') {
    const { payload } = snapshot
    const wrapped = z.object({ album: z.unknown() }).safeParse(payload)
    const raw = LastFmIdentitySchema.safeParse(
      wrapped.success ? (wrapped.data.album ?? payload) : payload,
    )
    const mbid = raw.success ? raw.data.mbid : undefined
    const url = raw.success ? raw.data.url?.split(/[?#]/, 1)[0] : undefined
    if (
      referenceType === 'mbid' &&
      mbid === identifier &&
      url &&
      url.length <= 500
    )
      return [{ referenceType: 'url', externalId: url }]
    if (referenceType === 'url' && url === identifier && mbid)
      return [{ referenceType: 'mbid', externalId: mbid }]
  }
  if (
    sourceProvider === 'discogs' &&
    /^(master|release)$/.test(referenceType) &&
    /^\d+$/.test(identifier)
  )
    return [
      {
        referenceType: 'url',
        externalId: `https://www.discogs.com/${referenceType}/${identifier}`,
      },
    ]
  if (
    sourceProvider === 'musicbrainz' &&
    referenceType === 'release-group' &&
    AlbumMbidSchema.safeParse(identifier).success
  )
    return [
      {
        referenceType: 'url',
        externalId: `https://musicbrainz.org/release-group/${identifier}`,
      },
    ]
  if (
    sourceProvider === 'spotify' &&
    /^(album|spotify)$/.test(referenceType) &&
    /^[A-Za-z0-9]{22}$/.test(identifier)
  )
    return [
      {
        referenceType: 'url',
        externalId: `https://open.spotify.com/album/${identifier}`,
      },
    ]
  return singlePrimaryLinkAlias(target, snapshot.normalizedData)
}

export function isSameAlbumMatch(
  previous: AlbumMatchRejectionInput,
  target: AlbumMatchRejectionInput,
) {
  return (
    previous.provider === target.provider &&
    previous.sourceProvider === target.sourceProvider &&
    previous.snapshotId === target.snapshotId &&
    previous.referenceType === target.referenceType &&
    previous.identifier === target.identifier
  )
}

export async function lockAlbumMatch(
  database: MatchDatabase,
  mediaItemId: string,
) {
  const [locked] = await database
    .select({ id: mediaItem.id })
    .from(mediaItem)
    .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
    .where(and(eq(mediaItem.id, mediaItemId), eq(mediaItem.mediaType, 'album')))
    .for('update', { of: mediaItem })
  if (!locked) throw albumNotFound()
}

/** Records the owner decision without rewriting the provider's recorded evidence. */
export async function rejectAlbumMatch(
  mediaItemId: string,
  target: AlbumMatchRejectionInput,
  userId: string | null,
): Promise<AlbumMatchRejection> {
  return db.transaction(async (tx) => {
    await lockAlbumMatch(tx, mediaItemId)

    const previous = await readAlbumMatchRejections(tx, mediaItemId)
    const replay = previous.find((row) => isSameAlbumMatch(row, target))
    if (replay) {
      await archiveDependentDiscogsProjection(tx, mediaItemId, replay)
      return AlbumMatchRejectionSchema.parse(replay)
    }
    if (!(await hasCurrentAlbumMatch(tx, mediaItemId, target)))
      throw currentMatchChanged()

    const matching = previous.find((row) =>
      createAlbumMatchRejectionPredicate(target.provider, [row])({
        referenceType: target.referenceType,
        externalId: target.identifier,
      }),
    )
    if (matching) return AlbumMatchRejectionSchema.parse(matching)

    const snapshot = await tx.query.providerSnapshot.findFirst({
      columns: { payload: true, normalizedData: true },
      where: and(
        eq(providerSnapshot.id, target.snapshotId),
        eq(providerSnapshot.mediaItemId, mediaItemId),
        eq(providerSnapshot.provider, target.sourceProvider),
      ),
    })
    if (!snapshot) throw currentMatchChanged()

    const subject = await mediaItemSubject(tx, mediaItemId)
    const value = { ...target, aliases: aliasesFromSnapshot(target, snapshot) }
    const [saved] = await tx
      .insert(mediaOverride)
      .values({
        id: nanoid(),
        mediaItemId,
        field: albumMatchRejectionField,
        value,
        createdByUserId: userId,
      })
      .returning({ id: mediaOverride.id, createdAt: mediaOverride.createdAt })
    if (!saved) throw new Error('Could not save album match rejection.')
    if (subject)
      await recordMatchDecision(tx, {
        subject,
        provider: target.provider,
        step: 'album-lookup',
        action: 'reject-match',
        origin: 'current-match',
        chosen: {
          referenceType: target.referenceType,
          externalId: target.identifier,
        },
        details: {
          mediaOverrideId: saved.id,
          sourceProvider: target.sourceProvider,
          snapshotId: target.snapshotId,
        },
        userId,
      })
    return { ...target, rejectedAt: saved.createdAt.toISOString() }
  })
}
