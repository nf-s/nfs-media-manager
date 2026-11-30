import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { JsonValueSchema } from '@repo/schemas/common'
import type {
  MatchCandidate,
  MatchSearchResult,
} from '@repo/schemas/find-match'
import {
  MusicBrainzIdSchema,
  MusicBrainzCoreSelectionSchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { IN_REQUEST_SLOT_WAIT_MS } from '@/lib/request-policy'
import { MusicBrainzReleaseGroupSchema } from '@/lib/album-provider-details'
import { albumNameSearchKey } from '@/plugins/builtin/album-provider-helpers'
import {
  musicBrainzRequest,
  musicBrainzText,
} from '@/plugins/builtin/musicbrainz'
import { artist, providerReference } from '@/schemas/db'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { providerOperation } from './manual-add'
import { readMediaProviderWithEvidence } from './interactive-media-provider-response'
import {
  coreProvider,
  matchCoreIdentity,
  type CoreMatch,
} from './musicbrainz-core-match'
import {
  dismissCoreMatch,
  persistManualCoreMatch,
  readMusicBrainzCoreStates,
} from './musicbrainz-core-state'

const liveProvider = 'musicbrainz'
type Lookup = NonNullable<ReturnType<typeof musicBrainzCatalogueLookup>>
const entityRow = z.object({
  kind: z.enum(['artist', 'recording']),
  id: MusicBrainzIdSchema,
  name: z.string().min(1),
  artists: z.array(z.string()),
  durationMs: z.number().nonnegative().nullish(),
  disambiguation: z.string().nullish(),
})
const entityCandidateList = z.object({
  kind: z.literal('identities'),
  ids: z.array(MusicBrainzIdSchema).max(20),
})
const albumCandidateList = z.object({
  kind: z.literal('candidates'),
  groupIds: z.array(MusicBrainzIdSchema).max(20),
  editionIds: z.array(MusicBrainzIdSchema).max(20),
})
const albumRow = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('group'), group: JsonValueSchema }),
  z.object({
    kind: z.literal('edition'),
    edition: JsonValueSchema,
    groupId: MusicBrainzIdSchema,
  }),
])
const albumName = MusicBrainzReleaseGroupSchema.extend({
  date: z.string().optional(),
})
const liveRecording = z.object({
  id: MusicBrainzIdSchema,
  title: z.string().min(1),
  disambiguation: z.string().optional(),
  'first-release-date': z.string().optional(),
  'artist-credit': z
    .array(
      z.object({
        name: z.string().optional(),
        artist: z.object({ name: z.string() }),
      }),
    )
    .optional(),
})

function notFound() {
  return new ServerError({ statusCode: 404, message: 'Item not found.' })
}

async function targetNames(scope: MusicBrainzCoreScope) {
  if (scope.kind === 'artist') {
    const target = await db.query.artist.findFirst({
      where: and(eq(artist.id, scope.id), isNull(artist.mergedIntoId)),
    })
    if (!target) throw notFound()
    return { title: target.name, artists: [] }
  }
  const kind = scope.kind
  const target = await db.query.mediaItem.findFirst({
    where: (table, op) =>
      op.and(op.eq(table.id, scope.id), op.eq(table.mediaType, kind)),
    with: {
      credits: {
        with: { artist: true },
        orderBy: (table) => [asc(table.billingOrder)],
      },
    },
  })
  if (!target) throw notFound()
  return {
    title: target.title,
    artists: target.credits
      .filter(({ role }) => role === 'artist')
      .map(({ artist, creditedAs }) => creditedAs ?? artist.name),
  }
}

async function savedCore(scope: MusicBrainzCoreScope) {
  if (scope.kind === 'artist')
    return (
      (
        await readMusicBrainzCoreStates(db, { artistIds: [scope.id] })
      ).artists.get(scope.id) ?? null
    )
  return (
    (
      await readMusicBrainzCoreStates(db, { mediaItemIds: [scope.id] })
    ).media.get(scope.id) ?? null
  )
}

async function savedRecording(mediaItemId: string) {
  return db.query.providerReference.findFirst({
    where: and(
      eq(providerReference.mediaItemId, mediaItemId),
      eq(providerReference.provider, liveProvider),
      eq(providerReference.referenceType, 'recording'),
      sql`${providerReference.metadata}->>'superseded' is distinct from 'true'`,
      sql`${providerReference.metadata}->>'verified' is distinct from 'false'`,
      sql`${providerReference.metadata}->>'rejected' is distinct from 'true'`,
    ),
    orderBy: [
      desc(providerReference.isPrimary),
      desc(providerReference.updatedAt),
      desc(providerReference.id),
    ],
  })
}

export async function musicBrainzSourceMatches(scope: MusicBrainzCoreScope) {
  await targetNames(scope)
  const [core, recording] = await Promise.all([
    savedCore(scope),
    scope.kind === 'track' ? savedRecording(scope.id) : null,
  ])
  return {
    core,
    liveRecording: recording
      ? {
          externalId: recording.externalId,
          manual: recording.metadata?.manualOverride === true,
          updatedAt: recording.updatedAt.toISOString(),
        }
      : null,
  }
}

function catalogueFor(kind: MusicBrainzCoreScope['kind']) {
  const lookup = musicBrainzCatalogueLookup(
    kind === 'album' ? 'albums' : 'core-entities',
  )
  if (!lookup)
    throw new ServerError({
      statusCode: 422,
      message: 'The MusicBrainz Core reference index is unavailable.',
    })
  return lookup
}

function referenceTypes(
  kind: MusicBrainzCoreScope['kind'],
): MusicBrainzCoreSelection['referenceType'][] {
  if (kind === 'album') return ['release-group', 'release']
  if (kind === 'artist') return ['artist']
  return ['recording']
}

function lookupKey({ referenceType, externalId }: MusicBrainzCoreSelection) {
  const type =
    referenceType === 'release-group'
      ? 'group'
      : referenceType === 'release'
        ? 'edition'
        : referenceType
  return `${type}:${externalId}`
}

function referenceFromUrl(q: string) {
  return /^https:\/\/musicbrainz\.org\/(release-group|release|artist|recording)\/([a-f\d-]+)\/?$/i.exec(
    q,
  )
}

function musicBrainzUrl(referenceType: string, externalId: string) {
  return `https://musicbrainz.org/${referenceType}/${externalId}`
}

async function coreSelections(
  scope: MusicBrainzCoreScope,
  lookup: Lookup,
  media: Awaited<ReturnType<typeof targetNames>>,
  q?: string,
): Promise<MusicBrainzCoreSelection[]> {
  const url = q && referenceFromUrl(q)
  const id = MusicBrainzIdSchema.safeParse(
    typeof url === 'object' && url ? url[2] : q,
  ).data
  const types = referenceTypes(scope.kind)
  if (id)
    return [...types]
      .filter((type) => !url || type === url[1])
      .map((referenceType) => ({ referenceType, externalId: id }))
  const title = albumNameSearchKey(q ?? media.title)
  const credit = media.artists.map(albumNameSearchKey).find(Boolean)
  if (!title) return []
  const key =
    scope.kind === 'artist'
      ? `artist-name:${title}`
      : credit
        ? `${scope.kind === 'album' ? 'title' : 'recording-title'}:${title}\t${credit}`
        : null
  const row = key ? await lookup(key) : null
  if (scope.kind === 'album') {
    const index = albumCandidateList.safeParse(row?.value).data
    return index
      ? [
          ...index.groupIds.map<MusicBrainzCoreSelection>((externalId) => ({
            referenceType: 'release-group',
            externalId,
          })),
          ...index.editionIds.map<MusicBrainzCoreSelection>((externalId) => ({
            referenceType: 'release',
            externalId,
          })),
        ].slice(0, 20)
      : []
  }
  const index = entityCandidateList.safeParse(row?.value).data
  const referenceType = scope.kind === 'artist' ? 'artist' : 'recording'
  return index?.ids.map((externalId) => ({ referenceType, externalId })) ?? []
}

async function coreCandidate(
  lookup: Lookup,
  selection: MusicBrainzCoreSelection,
  current?: readonly MusicBrainzCoreSelection[],
): Promise<MatchCandidate[]> {
  const { referenceType, externalId } = selection
  const row = await lookup(lookupKey(selection))
  const releaseRow = albumRow.safeParse(row?.value).data
  const release =
    releaseRow?.kind === 'group' && referenceType === 'release-group'
      ? albumName.safeParse(releaseRow.group).data
      : releaseRow?.kind === 'edition' && referenceType === 'release'
        ? albumName.safeParse(releaseRow.edition).data
        : undefined
  const entity = entityRow.safeParse(row?.value).data
  const title = release?.title ?? entity?.name
  if (
    !title ||
    (release?.id ?? entity?.id)?.toLowerCase() !== externalId ||
    (entity && entity.kind !== referenceType)
  )
    return []
  const artists =
    release?.['artist-credit']
      .map((credit) => credit.name ?? credit.artist.name)
      .join(', ') || entity?.artists.join(', ')
  const details = release?.disambiguation || entity?.disambiguation
  const scope =
    referenceType === 'release'
      ? 'Edition'
      : referenceType === 'release-group'
        ? 'Release group'
        : undefined
  return [
    {
      ...selection,
      title,
      subtitle: [artists, scope, details].filter(Boolean).join(' · ') || null,
      releaseDate: release?.date ?? release?.['first-release-date'] ?? null,
      artworkUrl: null,
      url: musicBrainzUrl(referenceType, externalId),
      current:
        current?.some(
          (match) =>
            match.referenceType === referenceType &&
            match.externalId === externalId,
        ) ?? false,
    },
  ]
}

export async function searchCoreMatches(
  scope: MusicBrainzCoreScope,
  q?: string,
): Promise<MatchSearchResult> {
  const media = await targetNames(scope)
  const lookup = catalogueFor(scope.kind)
  const [selections, current] = await Promise.all([
    coreSelections(scope, lookup, media, q),
    savedCore(scope),
  ])
  const ids =
    current?.status === 'manual'
      ? current.evidence.identities.slice(0, 1).flatMap((identity) => {
          const parsed = MusicBrainzCoreSelectionSchema.safeParse({
            referenceType: identity.referenceType,
            externalId: identity.externalId,
          })
          return identity.provider === liveProvider && parsed.success
            ? [parsed.data]
            : []
        })
      : []
  const candidates = await Promise.all(
    selections.map((selection) => coreCandidate(lookup, selection, ids)),
  )
  return {
    provider: coreProvider,
    query: q ?? media.title,
    items: candidates.flat(),
  }
}

export async function chooseCoreMatch(
  scope: MusicBrainzCoreScope,
  selection: MusicBrainzCoreSelection,
) {
  const media = await targetNames(scope)
  if (![...referenceTypes(scope.kind)].includes(selection.referenceType))
    throw new ServerError({
      statusCode: 422,
      message: 'Choose a MusicBrainz ID for this kind of item.',
    })
  const lookup = catalogueFor(scope.kind)
  const row = await lookup(lookupKey(selection))
  const candidate = (await coreCandidate(lookup, selection))[0]
  if (!row || !candidate)
    throw new ServerError({
      statusCode: 404,
      message: 'This ID is absent from MusicBrainz Core.',
    })
  const { referenceType, externalId } = selection
  const selectedAlbum = albumRow.safeParse(row.value).data
  const selectedRelease =
    selectedAlbum &&
    albumName.parse(
      selectedAlbum.kind === 'group'
        ? selectedAlbum.group
        : selectedAlbum.edition,
    )
  const selectedEntity = entityRow.safeParse(row.value).data
  const sourceArtists =
    selectedRelease?.['artist-credit'].map(
      (credit) => credit.name ?? credit.artist.name,
    ) ??
    selectedEntity?.artists ??
    []
  // The owner can correct the local title or credits. Validate the selected
  // catalogue record and its typed relationships against its own source text.
  const verified =
    scope.kind === 'album' && selectedRelease
      ? await matchCoreIdentity(
          {
            title: selectedRelease.title,
            artists: sourceArtists,
            kind: scope.kind,
            references: [
              {
                referenceType,
                externalId,
                isPrimary: true,
                metadata: {
                  sourceProvider: coreProvider,
                  manualOverride: true,
                },
              },
            ],
          },
          lookup,
        )
      : null
  if (
    scope.kind === 'album' &&
    (!verified ||
      verified.revision !== row.revision ||
      verified.snapshotDate !== row.snapshotDate ||
      !verified.identities.some(
        (identity) =>
          identity.referenceType === referenceType &&
          identity.externalId === externalId,
      ))
  )
    throw new ServerError({
      statusCode: 422,
      message:
        'MusicBrainz Core could not verify this release and its group in one revision.',
    })
  const match: CoreMatch = {
    revision: row.revision,
    snapshotDate: row.snapshotDate,
    matchedBy: 'manual',
    identities: [
      { provider: liveProvider, ...selection },
      ...(verified?.identities.filter(
        (identity) =>
          !(
            identity.provider === liveProvider &&
            identity.referenceType === referenceType &&
            identity.externalId === externalId
          ),
      ) ?? []),
    ],
    comparison: {
      title: media.title,
      artists: media.artists,
      sourceTitle: candidate.title,
      sourceArtists,
    },
    record: verified?.record ?? row.value,
  }
  await db.transaction((tx) => persistManualCoreMatch(tx, scope, match))
  return musicBrainzSourceMatches(scope)
}

export async function removeCoreMatch(
  scope: MusicBrainzCoreScope,
  updatedAt: string,
) {
  await targetNames(scope)
  await db.transaction((tx) => dismissCoreMatch(tx, scope, updatedAt))
  return musicBrainzSourceMatches(scope)
}

function readLiveRecording<T>(
  scope: MusicBrainzCoreScope,
  action: (request: Parameters<typeof musicBrainzRequest>[0]) => Promise<T>,
) {
  return providerOperation(liveProvider, async (context, plugin) =>
    readMediaProviderWithEvidence(
      {
        mediaItemId: scope.id,
        plugin,
        secrets: context.secrets,
        maxSlotWaitMs: IN_REQUEST_SLOT_WAIT_MS,
      },
      (request) => action({ ...context, request }),
    ),
  )
}

export async function searchLiveRecordings(
  scope: MusicBrainzCoreScope,
  q?: string,
): Promise<MatchSearchResult> {
  const media = await targetNames(scope)
  const typedUrl = q && referenceFromUrl(q)
  if (typedUrl && typedUrl[1] !== 'recording')
    return { provider: liveProvider, query: q, items: [] }
  const id = MusicBrainzIdSchema.safeParse((typedUrl && typedUrl[2]) || q).data
  const query = q
    ? musicBrainzText(q)
    : [
        `recording:"${musicBrainzText(media.title)}"`,
        media.artists[0] && `artist:"${musicBrainzText(media.artists[0])}"`,
      ]
        .filter(Boolean)
        .join(' AND ')
  const [current, { result }] = await Promise.all([
    savedRecording(scope.id),
    readLiveRecording(scope, async (context) =>
      id
        ? [
            liveRecording.parse(
              await musicBrainzRequest(context, `recording/${id}`, {
                inc: 'artist-credits',
              }),
            ),
          ]
        : z.object({ recordings: z.array(liveRecording).max(20) }).parse(
            await musicBrainzRequest(context, 'recording', {
              query,
              limit: '10',
            }),
          ).recordings,
    ),
  ])
  return {
    provider: liveProvider,
    query: q ?? media.title,
    items: result.map((record) => ({
      referenceType: 'recording',
      externalId: record.id,
      title: record.title,
      subtitle:
        [
          record['artist-credit']
            ?.map((credit) => credit.name ?? credit.artist.name)
            .join(', '),
          record.disambiguation,
        ]
          .filter(Boolean)
          .join(' · ') || null,
      releaseDate: record['first-release-date'] ?? null,
      artworkUrl: null,
      url: musicBrainzUrl('recording', record.id),
      current: current?.externalId === record.id,
    })),
  }
}

export async function chooseLiveRecording(
  scope: MusicBrainzCoreScope,
  externalId: string,
) {
  await targetNames(scope)
  const { result, responses } = await readLiveRecording(
    scope,
    async (context) =>
      liveRecording.parse(
        await musicBrainzRequest(context, `recording/${externalId}`, {
          inc: 'artist-credits',
        }),
      ),
  )
  if (result.id !== externalId)
    throw new ServerError({
      statusCode: 409,
      message:
        'The MusicBrainz recording ID changed. Search and choose it again.',
    })
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
    await tx
      .update(providerReference)
      .set({
        isPrimary: false,
        metadata: sql`coalesce(${providerReference.metadata}, '{}'::jsonb) || '{"superseded":true,"verified":false}'::jsonb`,
      })
      .where(
        and(
          eq(providerReference.mediaItemId, scope.id),
          eq(providerReference.provider, liveProvider),
          eq(providerReference.referenceType, 'recording'),
        ),
      )
    const metadata = {
      manualOverride: true,
      sourceSnapshotId: responses[0]?.snapshotId ?? null,
    }
    await tx
      .insert(providerReference)
      .values({
        id: nanoid(),
        mediaItemId: scope.id,
        provider: liveProvider,
        referenceType: 'recording',
        externalId,
        isPrimary: true,
        metadata,
      })
      .onConflictDoUpdate({
        target: [
          providerReference.mediaItemId,
          providerReference.provider,
          providerReference.referenceType,
          providerReference.externalId,
        ],
        set: { isPrimary: true, metadata },
      })
  })
  return musicBrainzSourceMatches(scope)
}
