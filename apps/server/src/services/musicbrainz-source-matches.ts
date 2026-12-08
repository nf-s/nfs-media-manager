import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { JsonValueSchema } from '@repo/schemas/common'
import type {
  MatchCandidate,
  MatchSearchResult,
} from '@repo/schemas/find-match'
import {
  musicBrainzIdPattern,
  MusicBrainzIdSchema,
  MusicBrainzCoreSelectionSchema,
  MusicBrainzRecordingIdentitySchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { DIRECT_PROVIDER_RESPONSE_SOURCE } from '@repo/schemas/provider-response'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { IN_REQUEST_SLOT_WAIT_MS } from '@/lib/request-policy'
import { MusicBrainzReleaseGroupSchema } from '@/lib/album-provider-details'
import {
  createAlbumMatchRejectionPredicate,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { typedMusicBrainzReference } from '@/lib/musicbrainz-reference-identities'
import { albumNameSearchKey } from '@/plugins/builtin/album-provider-helpers'
import {
  musicBrainzRequest,
  musicBrainzText,
} from '@/plugins/builtin/musicbrainz'
import {
  artist,
  musicBrainzCoreMatch,
  providerReference,
  providerSnapshot,
} from '@/schemas/db'
import { musicBrainzCatalogueLookup } from './album-catalogue'
import { readAlbumMatchRejections } from './album-match-rejections'
import {
  artistExactIdentityEvidence,
  loadArtistProviderTarget,
} from './artist-profiles'
import {
  effectiveRecordingIdentity,
  recordingMbidCandidates,
} from './effective-recording-mbid'
import { providerOperation } from './manual-add'
import { readMediaProviderWithEvidence } from './interactive-media-provider-response'
import { listProviderCatalog } from '@/plugins/registry'
import {
  effectiveCoreAlbumAddress,
  readCoreAlbumAddresses,
} from './musicbrainz-core-album-addresses'
import {
  coreProvider,
  matchCoreIdentity,
  readCoreIdentity,
  type CoreMatch,
} from './musicbrainz-core-match'
import {
  dismissCoreMatch,
  persistManualCoreMatch,
  readMusicBrainzCoreStates,
} from './musicbrainz-core-state'
import { listStoredCoreSeries } from './musicbrainz-core-series'
import {
  readCoreSeriesImport,
  savedCoreAlbumPin,
} from './musicbrainz-core-import-evidence'
import {
  artistSubject,
  matchIdentity,
  mediaItemSubject,
  recordMatchDecision,
  type MatchDecisionDatabase,
} from './match-decisions'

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

function coreSubject(
  database: MatchDecisionDatabase,
  scope: MusicBrainzCoreScope,
) {
  return scope.kind === 'artist'
    ? artistSubject(database, scope.id)
    : mediaItemSubject(database, scope.id)
}

async function coreMatchId(
  database: MatchDecisionDatabase,
  scope: MusicBrainzCoreScope,
) {
  const [row] = await database
    .select({ id: musicBrainzCoreMatch.id })
    .from(musicBrainzCoreMatch)
    .where(
      scope.kind === 'artist'
        ? eq(musicBrainzCoreMatch.artistId, scope.id)
        : eq(musicBrainzCoreMatch.mediaItemId, scope.id),
    )
  return row?.id ?? null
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

async function savedRecording(mediaItemId: string, provider?: string) {
  const [row] = (
    await db.execute(sql`
      select external_id as "externalId", provider, manual,
        to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
      from ${effectiveRecordingIdentity(sql`${mediaItemId}`, { provider })} recording
    `)
  ).rows
  return row ? MusicBrainzRecordingIdentitySchema.parse(row) : null
}

async function liveReadDate(mediaItemId: string) {
  const row = await db.query.providerSnapshot.findFirst({
    columns: { createdAt: true },
    where: and(
      eq(providerSnapshot.mediaItemId, mediaItemId),
      eq(providerSnapshot.provider, liveProvider),
      eq(providerSnapshot.source, DIRECT_PROVIDER_RESPONSE_SOURCE),
      sql`(${providerSnapshot.payload}->'response'->>'status') ~ '^2[0-9]{2}$'`,
    ),
    orderBy: [desc(providerSnapshot.createdAt)],
  })
  return row?.createdAt.toISOString() ?? null
}

export async function musicBrainzSourceMatches(scope: MusicBrainzCoreScope) {
  await targetNames(scope)
  const [core, recording, native, liveReadAt, coreSeries] = await Promise.all([
    savedCore(scope),
    scope.kind === 'track' ? savedRecording(scope.id) : null,
    scope.kind === 'track' ? savedRecording(scope.id, liveProvider) : null,
    scope.kind === 'track' ? liveReadDate(scope.id) : null,
    scope.kind === 'album' ? listStoredCoreSeries(scope.id) : undefined,
  ])
  const coreImport =
    scope.kind === 'album' && !core
      ? await readCoreSeriesImport(scope.id)
      : null
  const coreAlbum =
    scope.kind === 'album' && core ? savedCoreAlbumPin(core) : coreImport
  const addresses = coreAlbum
    ? await readCoreAlbumAddresses(scope.id, { core, pin: coreAlbum })
    : undefined
  const providers = addresses?.addresses.length
    ? await listProviderCatalog()
    : []
  return {
    core,
    coreImport,
    coreAlbum,
    ...(addresses && {
      coreAlbumAddresses: addresses.addresses,
      coreProviderAddresses: providers.flatMap((provider) => {
        if (!provider.mediaTypes.includes('album') || !provider.supportsScrape)
          return []
        const address = effectiveCoreAlbumAddress(provider, addresses)
        return address ? [address] : []
      }),
    }),
    ...(core &&
    core.status !== 'dismissed' &&
    coreSeries?.updatedAt === core.updatedAt &&
    coreSeries.memberships.length
      ? { coreSeries: coreSeries.memberships }
      : {}),
    recording,
    liveReadAt,
    liveRecording: native
      ? {
          externalId: native.externalId,
          manual: native.manual,
          updatedAt: native.updatedAt,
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

function referenceFromUrl(q: string) {
  return /^https:\/\/musicbrainz\.org\/(release-group|release|artist|recording)\/([a-f\d-]+)\/?$/i.exec(
    q,
  )
}

function musicBrainzUrl(referenceType: string, externalId: string) {
  return `https://musicbrainz.org/${referenceType}/${externalId}`
}

function keyForSelection({
  referenceType,
  externalId,
}: MusicBrainzCoreSelection) {
  return `${referenceType}:${externalId}`
}

async function storedAlbumSelections(
  id: string,
  lookup: Lookup,
  allowed: (selection: MusicBrainzCoreSelection) => boolean,
): Promise<MusicBrainzCoreSelection[] | null> {
  const [overrides, refs] = await Promise.all([
    db.query.providerReferenceOverride.findMany({
      where: (table, op) =>
        op.and(
          op.eq(table.mediaItemId, id),
          op.eq(table.provider, liveProvider),
          op.inArray(table.referenceType, ['release', 'release-group']),
        ),
      orderBy: (table, op) => [op.desc(table.createdAt), op.desc(table.id)],
      limit: 1,
    }),
    db.query.providerReference.findMany({
      where: (table, op) =>
        op.and(
          op.eq(table.mediaItemId, id),
          op.or(
            op.and(
              op.eq(table.provider, liveProvider),
              op.inArray(table.referenceType, ['release', 'release-group']),
            ),
            op.and(
              op.eq(table.provider, 'sonovault'),
              op.inArray(table.referenceType, [
                'musicbrainz-release',
                'musicbrainz-release-group',
              ]),
            ),
          ),
        ),
      orderBy: (table, op) => [op.desc(table.updatedAt), op.desc(table.id)],
    }),
  ])
  const native = refs.flatMap((ref) => {
    const selection = typedMusicBrainzReference('album', {
      ...ref,
      metadata: { ...ref.metadata, sourceProvider: ref.provider },
    })
    return selection ? [selection] : []
  })
  const explicit = overrides[0]
  const saved = explicit
    ? MusicBrainzCoreSelectionSchema.safeParse({
        referenceType: explicit.referenceType,
        externalId: explicit.externalId.trim(),
      }).data
    : null
  const choices = saved ? [saved] : explicit ? [] : native
  const distinct = [
    ...new Map(
      choices
        .filter(allowed)
        .map((selection) => [keyForSelection(selection), selection]),
    ).values(),
  ]
  // An unavailable authoritative choice and conflicting exact identities
  // are different from an item that has no known MusicBrainz identity.
  if (!distinct.length && (explicit || choices.length)) return null
  if (distinct.length <= 1) return distinct
  if (distinct.length > 6) return null
  const checked = await Promise.all(
    distinct.map(async (selection) => ({
      selection,
      found: await readCoreIdentity(lookup, selection),
    })),
  )
  const first = checked[0]?.found
  if (!first) return null
  const ids = new Map<string, MusicBrainzCoreSelection>()
  let parent: string | undefined
  for (const { selection, found } of checked) {
    if (
      !found ||
      found.row.revision !== first.row.revision ||
      found.row.snapshotDate !== first.row.snapshotDate
    )
      return null
    const canonical = { ...selection, externalId: found.externalId }
    if (!allowed(canonical)) return null
    const existing = ids.get(selection.referenceType)
    if (existing && existing.externalId !== canonical.externalId) return null
    ids.set(selection.referenceType, canonical)
    const edition = albumRow.safeParse(found.row.value).data
    if (edition?.kind === 'edition') parent = edition.groupId
  }
  const group = ids.get('release-group')?.externalId
  return parent && group && parent !== group ? null : [...ids.values()]
}

async function unresolvedRecordingEvidence(mediaItemId: string) {
  const [row] = (
    await db.execute(sql`
    select exists (select from (${recordingMbidCandidates(sql`${mediaItemId}`)}) evidence)
      or exists (select from ${musicBrainzCoreMatch} where ${musicBrainzCoreMatch.mediaItemId}=${mediaItemId}
        and ${musicBrainzCoreMatch.status}='dismissed') as blocked
  `)
  ).rows
  return z.object({ blocked: z.boolean() }).parse(row).blocked
}

async function conflictingArtistEvidence(id: string) {
  const [row] = (
    await db.execute(sql`
    select count(distinct lower(btrim(external_id))) > 1 as blocked
    from (${artistExactIdentityEvidence(sql`${id}`, liveProvider)}) evidence
    where btrim(external_id) ~* ${musicBrainzIdPattern.source}
  `)
  ).rows
  return z.object({ blocked: z.boolean() }).parse(row).blocked
}

function allowCoreAlbumSelection(
  rejections: readonly RejectedAlbumIdentity[],
  equivalent: readonly MusicBrainzCoreSelection[],
) {
  const coreRejected = createAlbumMatchRejectionPredicate(
    coreProvider,
    rejections,
  )
  const liveRejected = createAlbumMatchRejectionPredicate(
    liveProvider,
    rejections,
  )
  return (selection: MusicBrainzCoreSelection) =>
    [
      selection,
      ...equivalent.filter(
        ({ referenceType }) => referenceType === selection.referenceType,
      ),
    ].every((candidate) => {
      const url = {
        referenceType: 'url',
        externalId: musicBrainzUrl(
          candidate.referenceType,
          candidate.externalId,
        ),
      }
      return (
        !coreRejected(candidate) &&
        !liveRejected(candidate) &&
        !coreRejected(url) &&
        !liveRejected(url)
      )
    })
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
  const { referenceType } = selection
  const found = await readCoreIdentity(lookup, selection)
  if (!found) return []
  const { row, externalId } = found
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
      externalId,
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
  if (scope.kind === 'track') {
    const [current, known] = await Promise.all([
      savedRecording(scope.id, coreProvider),
      q ? null : savedRecording(scope.id),
    ])
    const currentRecording: MusicBrainzCoreSelection[] = current?.manual
      ? [{ referenceType: 'recording', externalId: current.externalId }]
      : []
    const knownId = current?.manual ? current.externalId : known?.externalId
    if (!q && knownId) {
      const items = await coreCandidate(
        lookup,
        { referenceType: 'recording', externalId: knownId },
        currentRecording,
      )
      return { provider: coreProvider, query: knownId, items }
    }
    if (!q && (await unresolvedRecordingEvidence(scope.id)))
      return { provider: coreProvider, query: media.title, items: [] }
    const selections = await coreSelections(scope, lookup, media, q)
    const candidates = await Promise.all(
      selections.map((selection) =>
        coreCandidate(lookup, selection, currentRecording),
      ),
    )
    return {
      provider: coreProvider,
      query: q ?? media.title,
      items: candidates.flat(),
    }
  }
  const [current, rejections] = await Promise.all([
    savedCore(scope),
    scope.kind === 'album' ? readAlbumMatchRejections(db, scope.id) : [],
  ])
  const currentIds = current
    ? current.evidence.identities.flatMap((identity) => {
        const parsed = MusicBrainzCoreSelectionSchema.safeParse({
          referenceType: identity.referenceType,
          externalId: identity.externalId,
        })
        return identity.provider === liveProvider &&
          parsed.success &&
          referenceTypes(scope.kind).includes(parsed.data.referenceType)
          ? [parsed.data]
          : []
      })
    : []
  const redirects = current?.evidence.redirects ?? []
  const dismissed =
    current?.status === 'dismissed'
      ? new Set([...currentIds, ...redirects].map(keyForSelection))
      : new Set<string>()
  const allowed = (selection: MusicBrainzCoreSelection) => {
    if (!q && dismissed.has(keyForSelection(selection))) return false
    if (scope.kind !== 'album' || !rejections.length) return true
    const equivalent = redirects.filter(
      ({ referenceType, canonicalId }) =>
        referenceType === selection.referenceType &&
        canonicalId === selection.externalId,
    )
    return allowCoreAlbumSelection(rejections, equivalent)(selection)
  }
  const active =
    current?.status !== 'dismissed' ? currentIds.filter(allowed) : []
  let ids: MusicBrainzCoreSelection[] | null =
    currentIds.length && !active.length ? null : active
  if (!q && (!currentIds.length || current?.status === 'dismissed')) {
    if (scope.kind === 'album') {
      const native = await storedAlbumSelections(scope.id, lookup, allowed)
      ids = current?.status === 'dismissed' && !native?.length ? null : native
    } else {
      const target = await loadArtistProviderTarget(
        scope.id,
        liveProvider,
        undefined,
        { includeCatalog: true },
      )
      const externalId = MusicBrainzIdSchema.safeParse(
        target?.providerArtistId,
      ).data
      const selection = externalId
        ? { referenceType: 'artist' as const, externalId }
        : null
      if (selection && allowed(selection)) ids = [selection]
      else if (await conflictingArtistEvidence(scope.id)) ids = null
    }
  }
  const selections =
    !q && (ids === null || ids.length)
      ? (ids ?? [])
      : await coreSelections(scope, lookup, media, q)
  const candidates = await Promise.all(
    selections
      .filter(allowed)
      .map((selection) =>
        coreCandidate(
          lookup,
          selection,
          current?.status === 'manual' ? active : [],
        ),
      ),
  )
  return {
    provider: coreProvider,
    query: q ?? ids?.[0]?.externalId ?? media.title,
    items: candidates.flat().filter((candidate) => {
      const selection = MusicBrainzCoreSelectionSchema.safeParse({
        referenceType: candidate.referenceType,
        externalId: candidate.externalId,
      }).data
      return selection && allowed(selection)
    }),
  }
}

export async function chooseCoreMatch(
  scope: MusicBrainzCoreScope,
  selection: MusicBrainzCoreSelection,
  userId: string | null,
) {
  const media = await targetNames(scope)
  if (![...referenceTypes(scope.kind)].includes(selection.referenceType))
    throw new ServerError({
      statusCode: 422,
      message: 'Choose a MusicBrainz ID for this kind of item.',
    })
  const lookup = catalogueFor(scope.kind)
  const found = await readCoreIdentity(lookup, selection)
  const candidate = (await coreCandidate(lookup, selection))[0]
  if (!found || !candidate)
    throw new ServerError({
      statusCode: 404,
      message: 'This ID is absent from MusicBrainz Core.',
    })
  const { row, externalId, redirect } = found
  const { referenceType } = selection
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
      { provider: liveProvider, referenceType, externalId },
      ...(verified?.identities.filter(
        (identity) =>
          !(
            identity.provider === liveProvider &&
            identity.referenceType === referenceType &&
            identity.externalId === externalId
          ),
      ) ?? []),
    ],
    ...(redirect && { redirects: [redirect] }),
    comparison: {
      title: media.title,
      artists: media.artists,
      sourceTitle: candidate.title,
      sourceArtists,
    },
    record: verified?.record ?? row.value,
  }
  await db.transaction(async (tx) => {
    const subject = await coreSubject(tx, scope)
    if (!(await persistManualCoreMatch(tx, scope, match)) || !subject) return
    await recordMatchDecision(tx, {
      subject,
      provider: coreProvider,
      step: 'core-match',
      action: 'choose-candidate',
      chosen: {
        referenceType,
        externalId,
        identity: matchIdentity({
          title: candidate.title,
          credits: sourceArtists,
          year: candidate.releaseDate,
        }),
      },
      origin: 'search',
      details: {
        coreMatchId: await coreMatchId(tx, scope),
        ...(redirect && { requestedExternalId: selection.externalId }),
      },
      userId,
    })
  })
  return musicBrainzSourceMatches(scope)
}

export async function removeCoreMatch(
  scope: MusicBrainzCoreScope,
  updatedAt: string,
  userId: string | null,
) {
  await targetNames(scope)
  await db.transaction(async (tx) => {
    const subject = await coreSubject(tx, scope)
    const dismissed = await dismissCoreMatch(tx, scope, updatedAt)
    if (!subject) return
    const { evidence } = dismissed
    const primary = evidence.identities.find(
      ({ provider }) => provider === liveProvider,
    )
    await recordMatchDecision(tx, {
      subject,
      provider: coreProvider,
      step: 'core-match',
      action: 'reject-match',
      chosen: primary
        ? {
            referenceType: primary.referenceType,
            externalId: primary.externalId,
            identity: evidence.comparison
              ? matchIdentity({
                  title: evidence.comparison.sourceTitle,
                  credits: evidence.comparison.sourceArtists,
                  year: evidence.comparison.sourceDate,
                })
              : null,
          }
        : null,
      origin: 'current-match',
      details: {
        coreMatchId: await coreMatchId(tx, scope),
        matchedBy: evidence.matchedBy,
      },
      userId,
    })
  })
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
  const [current, known] = await Promise.all([
    savedRecording(scope.id, liveProvider),
    q ? null : savedRecording(scope.id),
  ])
  const id = q
    ? MusicBrainzIdSchema.safeParse((typedUrl && typedUrl[2]) || q).data
    : known?.externalId
  const query = q
    ? musicBrainzText(q)
    : [
        `recording:"${musicBrainzText(media.title)}"`,
        media.artists[0] && `artist:"${musicBrainzText(media.artists[0])}"`,
      ]
        .filter(Boolean)
        .join(' AND ')
  const { result } = await readLiveRecording(scope, async (context) =>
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
  )
  return {
    provider: liveProvider,
    query: q ?? id ?? media.title,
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
  userId: string | null,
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
    await lockLibraryTrackWrites(tx)
    const subject = await mediaItemSubject(tx, scope.id)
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
    const [reference] = await tx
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
      .returning({ id: providerReference.id })
    if (!subject) return
    await recordMatchDecision(tx, {
      subject,
      provider: liveProvider,
      step: 'recording-lookup',
      action: 'choose-candidate',
      chosen: {
        referenceType: 'recording',
        externalId,
        identity: matchIdentity({
          title: result.title,
          credits:
            result['artist-credit']?.map(
              (credit) => credit.name ?? credit.artist.name,
            ) ?? [],
          year: result['first-release-date'],
        }),
      },
      origin: 'search',
      details: { providerReferenceId: reference?.id ?? null },
      userId,
    })
  })
  return musicBrainzSourceMatches(scope)
}
