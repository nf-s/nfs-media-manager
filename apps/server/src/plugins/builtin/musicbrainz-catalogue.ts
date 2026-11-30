import {
  JsonValueSchema,
  ProviderItemAmbiguousError,
  type JsonValue,
  type MediaPluginScrapeContext,
  type PluginReference,
} from '@repo/media-plugin-sdk'
import { TidalIdSchema } from '@repo/schemas/tidal'
import {
  preferredAlbumBarcode,
  UsableAlbumBarcodeSchema,
} from '@repo/schemas/provider-identification'
import { z } from 'zod'
import {
  isAcceptedAlbumReference,
  isSpotifyAlbumReference,
} from '@/lib/album-match-identities'
import {
  MusicBrainzGroupIdentitySchema,
  MusicBrainzReleaseGroupSchema,
} from '@/lib/album-provider-details'
import { SpotifyIdSchema, spotifyAlbumId } from '@/lib/spotify-api'
import {
  AlbumHttpUrlSchema,
  DiscogsReferenceIdSchema,
  AlbumMbidSchema,
  albumNameSearchKey,
  albumReference,
} from './album-provider-helpers'

const DiscogsMasterRelationSchema = z.object({
  type: z.literal('discogs'),
  'type-id': z.literal('99e550f3-5ab4-3110-b5b9-fe01d970b126'),
  'target-type': z.literal('url'),
  direction: z.literal('forward'),
  ended: z.literal(false),
  end: z.null().optional(),
  url: z.object({ resource: AlbumHttpUrlSchema }),
})
const MusicBrainzRelationsSchema = z.object({ relations: z.array(z.unknown()) })

export function musicBrainzDiscogsMaster(group: JsonValue) {
  const relations =
    MusicBrainzRelationsSchema.safeParse(group).data?.relations ?? []
  const masters = new Map<string, JsonValue>()
  for (const relation of relations) {
    const valid = DiscogsMasterRelationSchema.safeParse(relation).data
    if (!valid) continue
    const url = new URL(valid.url.resource)
    if (
      !['discogs.com', 'www.discogs.com'].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      continue
    const id = DiscogsReferenceIdSchema.safeParse(
      /^\/master\/([1-9]\d*)(?:-[^/]+)?\/?$/.exec(url.pathname)?.[1],
    ).data
    if (id) masters.set(id, JsonValueSchema.parse(relation))
  }
  if (masters.size !== 1) return undefined
  const selected = masters.entries().next()
  if (selected.done) return undefined
  const [id, relation] = selected.value
  return { id, relation }
}

type CatalogueContext = Pick<
  MediaPluginScrapeContext,
  | 'media'
  | 'existingReferences'
  | 'lookupMusicBrainzCatalogue'
  | 'isRejectedMatch'
  | 'isCatalogueMatchRejected'
  | 'albumCatalogue'
>

const candidateLimit = 20
const identifierLimit = 6
const mbid = AlbumMbidSchema.transform((id) => id.toLowerCase())
const ReleaseSchema = MusicBrainzGroupIdentitySchema.extend({
  date: z.string().nullish(),
  barcode: z.string().nullish(),
  'track-count': z.number().int().nonnegative().nullish(),
  relations: z.array(z.unknown()).optional(),
})
const ReleaseRecordSchema = JsonValueSchema.refine(
  (value) => ReleaseSchema.safeParse(value).success,
)
const GroupRowSchema = z.object({
  kind: z.literal('group'),
  group: JsonValueSchema.refine(
    (value) => MusicBrainzReleaseGroupSchema.safeParse(value).success,
  ),
})
const EditionRowSchema = z.object({
  kind: z.literal('edition'),
  groupId: mbid,
  edition: ReleaseRecordSchema,
})
const CandidatesRowSchema = z.object({
  kind: z.literal('candidates'),
  groupIds: z.array(mbid).max(candidateLimit),
  editionIds: z.array(mbid).max(candidateLimit),
  truncated: z.boolean(),
})
const RowSchema = z.discriminatedUnion('kind', [
  GroupRowSchema,
  EditionRowSchema,
  CandidatesRowSchema,
])
const SnapshotSchema = z.object({
  revision: z.string().min(1),
  snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\S+)?$/),
  value: RowSchema,
})
const RelationSchema = z.object({
  type: z.string(),
  'type-id': AlbumMbidSchema,
  'target-type': z.literal('url'),
  direction: z.literal('forward'),
  ended: z.literal(false).optional(),
  end: z.null().optional(),
  attributes: z.array(z.string()).optional(),
  url: z.object({ resource: AlbumHttpUrlSchema }),
})
const StreamingServiceSchema = z.enum(['spotify', 'tidal'])
type StreamingService = z.infer<typeof StreamingServiceSchema>
const streamingRelations = {
  spotify: {
    name: 'free streaming',
    id: '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
    hosts: ['open.spotify.com'],
    path: /^\/album\/([A-Za-z0-9]{22})\/?$/,
    idSchema: SpotifyIdSchema,
  },
  tidal: {
    name: 'streaming',
    id: '320adf26-96fa-4183-9045-1f5f32f833cb',
    hosts: ['tidal.com', 'listen.tidal.com'],
    path: /^\/(?:browse\/)?album\/(\d+)\/?$/,
    idSchema: TidalIdSchema,
  },
}

function editionLinks(edition: z.infer<typeof ReleaseSchema>) {
  const links: { service: StreamingService; id: string; url: string }[] = []
  for (const raw of edition.relations ?? []) {
    const relation = RelationSchema.safeParse(raw).data
    if (!relation || relation.attributes?.includes('video')) continue
    const url = new URL(relation.url.resource)
    if (url.port) continue
    for (const service of StreamingServiceSchema.options) {
      const rule = streamingRelations[service]
      if (
        relation['type-id'].toLowerCase() !== rule.id ||
        relation.type !== rule.name ||
        !rule.hosts.includes(url.hostname)
      )
        continue
      const id = rule.idSchema.safeParse(rule.path.exec(url.pathname)?.[1]).data
      if (id) links.push({ service, id, url: relation.url.resource })
    }
  }
  return links
}

const MatchMethodSchema = z.enum([
  'release-group',
  'release',
  'barcode',
  'streaming-link',
  'title-and-artist',
])
type MatchMethod = z.infer<typeof MatchMethodSchema>
type EditionRow = z.infer<typeof EditionRowSchema>
type GroupRow = z.infer<typeof GroupRowSchema>
type Snapshot = z.infer<typeof SnapshotSchema>
type VerifiedEdition = {
  row: EditionRow
  identity: z.infer<typeof ReleaseSchema>
}
type Edition = VerifiedEdition & { matchedBy: MatchMethod }
type CatalogueMatch = {
  revision: string
  snapshotDate: string
  group: JsonValue
  groupId: string
  matchedBy: MatchMethod
  edition?: Edition
}

function musicBrainzNativeReference(
  context: CatalogueContext,
  referenceType: 'release-group' | 'release',
) {
  const accepted = context.existingReferences.filter(
    (reference) =>
      ['release-group', 'release'].includes(reference.referenceType) &&
      reference.metadata?.['sourceProvider'] === 'musicbrainz' &&
      isAcceptedAlbumReference(reference) &&
      !context.isRejectedMatch?.(reference),
  )
  const manual = accepted.find(
    (reference) => reference.metadata?.['manualOverride'] === true,
  )
  if (manual) return manual.referenceType === referenceType ? manual : undefined
  return albumReference(context, 'musicbrainz', referenceType)
}

export function musicBrainzGroupReference(context: CatalogueContext) {
  return musicBrainzNativeReference(context, 'release-group')
}
export function musicBrainzReleaseReference(context: CatalogueContext) {
  return musicBrainzNativeReference(context, 'release')
}

function legacyMbid(context: CatalogueContext) {
  return albumReference(context, 'musicbrainz', 'mbid')
}

export function rejectedMusicBrainz(
  context: CatalogueContext,
  referenceType: 'release' | 'release-group',
  id: string,
) {
  return (
    rejectedCatalogueReference(context, 'musicbrainz', {
      referenceType,
      externalId: id,
    }) ||
    rejectedCatalogueReference(context, 'musicbrainz', {
      referenceType: 'url',
      externalId: `https://musicbrainz.org/${referenceType}/${id}`,
    })
  )
}

function rejectedCatalogueReference(
  context: CatalogueContext,
  provider: string,
  reference: Pick<PluginReference, 'referenceType' | 'externalId'>,
) {
  return (
    context.isCatalogueMatchRejected?.(provider, reference) ||
    context.isRejectedMatch?.(reference)
  )
}

function eligibleReference(context: CatalogueContext, ref: PluginReference) {
  return isAcceptedAlbumReference(ref) && !context.isRejectedMatch?.(ref)
}

export function matchesMusicBrainzAlbumCredit(
  names: MediaPluginScrapeContext['media'],
  candidate: z.infer<typeof MusicBrainzGroupIdentitySchema>,
) {
  if (
    !names ||
    albumNameSearchKey(names.title) !== albumNameSearchKey(candidate.title)
  )
    return false
  const artists = names.artists.map(albumNameSearchKey).filter(Boolean)
  const credit = candidate['artist-credit']
  return (
    artists.length === credit.length &&
    credit.every(
      (entry, index) =>
        artists[index] ===
          albumNameSearchKey(entry.name ?? entry.artist.name) ||
        artists[index] === albumNameSearchKey(entry.artist.name),
    )
  )
}

export const musicBrainzBarcode = (value: string | null | undefined) =>
  UsableAlbumBarcodeSchema.safeParse(value?.trim()).data?.padStart(14, '0')

export function musicBrainzAlbumServiceReference(ref: PluginReference) {
  const provider = ref.metadata?.['sourceProvider']
  if (
    isSpotifyAlbumReference({
      referenceType: ref.referenceType,
      provider: typeof provider === 'string' ? provider : '',
    })
  ) {
    const id = spotifyAlbumId(ref.externalId)
    if (id) return { service: StreamingServiceSchema.enum.spotify, id }
  }
  if (provider === 'tidal' && ref.referenceType === 'album') {
    const id = TidalIdSchema.safeParse(ref.externalId).data
    if (id) return { service: StreamingServiceSchema.enum.tidal, id }
  }
}

function editionIdentifiers(context: CatalogueContext) {
  const identifiers = new Map<
    string,
    {
      method: 'barcode' | 'streaming-link'
      matches: (edition: z.infer<typeof ReleaseSchema>) => boolean
    }
  >()
  const barcodes: {
    provider: string
    referenceType: string
    externalId: string
  }[] = []
  for (const ref of context.existingReferences) {
    if (!eligibleReference(context, ref)) continue
    if (ref.referenceType === 'upc' || ref.referenceType === 'ean') {
      const barcode = musicBrainzBarcode(ref.externalId)
      if (barcode)
        barcodes.push({
          provider: String(ref.metadata?.sourceProvider ?? ''),
          referenceType: ref.referenceType,
          externalId: barcode,
        })
      continue
    }
    const streaming = musicBrainzAlbumServiceReference(ref)
    if (streaming)
      identifiers.set(`${streaming.service}:${streaming.id}`, {
        method: 'streaming-link',
        matches: (edition) =>
          editionLinks(edition).some(
            (link) =>
              link.service === streaming.service && link.id === streaming.id,
          ),
      })
  }
  const barcode = preferredAlbumBarcode(barcodes)
  if (!barcode && barcodes.length) return null
  if (barcode)
    identifiers.set(`barcode:${barcode}`, {
      method: 'barcode',
      matches: (edition) => musicBrainzBarcode(edition.barcode) === barcode,
    })
  return identifiers
}

function catalogueReader(context: CatalogueContext) {
  const cache = new Map<string, Promise<Snapshot | null>>()
  let version: { revision: string; snapshotDate: string } | undefined
  let inconsistent = false

  function read(key: string) {
    const cached = cache.get(key)
    if (cached) return cached
    const value = Promise.resolve(
      context.lookupMusicBrainzCatalogue?.(key),
    ).then((raw) => {
      const result = SnapshotSchema.safeParse(raw).data
      if (!result) return null
      if (
        version &&
        (version.revision !== result.revision ||
          version.snapshotDate !== result.snapshotDate)
      ) {
        inconsistent = true
        return null
      }
      version = { revision: result.revision, snapshotDate: result.snapshotDate }
      return result
    })
    cache.set(key, value)
    return value
  }

  return { read, version: () => (inconsistent ? undefined : version) }
}

async function catalogueIdentity(context: CatalogueContext) {
  const reader = catalogueReader(context)
  async function groupById(id: string) {
    if (rejectedMusicBrainz(context, 'release-group', id)) return null
    const record = await reader.read(`group:${id}`)
    if (record?.value.kind !== 'group') return undefined
    const identity = MusicBrainzGroupIdentitySchema.parse(record.value.group)
    return rejectedMusicBrainz(context, 'release-group', identity.id)
      ? null
      : { row: record.value, identity }
  }
  async function editionById(id: string, explicit = false) {
    if (rejectedMusicBrainz(context, 'release', id)) return null
    const record = await reader.read(`edition:${id}`)
    if (record?.value.kind !== 'edition') return undefined
    const row = record.value
    const identity = ReleaseSchema.parse(row.edition)
    if (
      rejectedMusicBrainz(context, 'release', identity.id) ||
      rejectedMusicBrainz(context, 'release-group', row.groupId) ||
      (!explicit && !matchesMusicBrainzAlbumCredit(context.media, identity))
    )
      return null
    return { row, identity }
  }
  function match(
    group: GroupRow,
    id: string,
    matchedBy: MatchMethod,
    edition?: Edition,
  ) {
    const version = reader.version()
    return version
      ? ({
          ...version,
          group: group.group,
          groupId: id,
          matchedBy,
          ...(edition ? { edition } : {}),
        } satisfies CatalogueMatch)
      : null
  }

  const ownedGroup = musicBrainzGroupReference(context)
  const ownedEdition = musicBrainzReleaseReference(context)
  const oldMbid = legacyMbid(context)
  const typedGroupId = mbid.safeParse(ownedGroup?.externalId).data
  const typedEditionId = mbid.safeParse(ownedEdition?.externalId).data
  const legacyId = mbid.safeParse(oldMbid?.externalId).data
  if ((ownedGroup && !typedGroupId) || (ownedEdition && !typedEditionId))
    return null
  const selectedGroup = typedGroupId ? await groupById(typedGroupId) : null
  if (typedGroupId && !selectedGroup) return null
  if (typedEditionId) {
    const savedEdition = await editionById(typedEditionId, true)
    if (!savedEdition)
      return selectedGroup
        ? match(selectedGroup.row, selectedGroup.identity.id, 'release-group')
        : null
    const group = await groupById(savedEdition.row.groupId)
    if (
      !group ||
      (selectedGroup && selectedGroup.identity.id !== group.identity.id)
    )
      return selectedGroup
        ? match(selectedGroup.row, selectedGroup.identity.id, 'release-group')
        : null
    return match(group.row, group.identity.id, 'release', {
      ...savedEdition,
      matchedBy: 'release',
    })
  }
  if (legacyId && !selectedGroup) {
    const group = await groupById(legacyId)
    if (group && matchesMusicBrainzAlbumCredit(context.media, group.identity))
      return match(group.row, group.identity.id, 'release-group')
    const legacyEdition = await editionById(legacyId)
    if (legacyEdition) {
      const releaseGroup = await groupById(legacyEdition.row.groupId)
      if (releaseGroup)
        return match(releaseGroup.row, releaseGroup.identity.id, 'release', {
          ...legacyEdition,
          matchedBy: 'release',
        })
    }
  }

  const identifiers = editionIdentifiers(context)
  if (!identifiers || identifiers.size > identifierLimit)
    return selectedGroup
      ? match(selectedGroup.row, selectedGroup.identity.id, 'release-group')
      : null
  const evidence = await Promise.all(
    [...identifiers].map(async ([key, expected]) => {
      const record = await reader.read(key)
      if (record?.value.kind !== 'candidates') return null
      if (record.value.truncated)
        return { rows: [], method: expected.method, truncated: true }
      const editions = await Promise.all(
        record.value.editionIds.map((id) => editionById(id)),
      )
      if (editions.includes(undefined))
        return { rows: [], method: expected.method, truncated: true }
      const rows = editions.filter(
        (edition): edition is VerifiedEdition =>
          !!edition &&
          (!selectedGroup ||
            edition.row.groupId === selectedGroup.identity.id) &&
          expected.matches(edition.identity),
      )
      return { rows, method: expected.method, truncated: false }
    }),
  )
  const bounded = evidence
    .filter((entry) => entry !== null)
    .filter(({ rows }) => rows.length > 0)
  const exact =
    bounded[0]?.rows.filter((edition) =>
      bounded.every(({ rows }) =>
        rows.some((candidate) => candidate.identity.id === edition.identity.id),
      ),
    ) ?? []
  const truncated = evidence.some((entry) => entry?.truncated)
  const matchMethod =
    bounded.find(({ method }) => method === 'streaming-link')?.method ??
    'barcode'
  const uniqueEdition = exact.length === 1 ? exact[0] : undefined
  const edition =
    !truncated &&
    uniqueEdition &&
    [...identifiers.values()].every(
      ({ method, matches }) =>
        method !== 'barcode' || matches(uniqueEdition.identity),
    )
      ? { ...uniqueEdition, matchedBy: matchMethod }
      : undefined

  if (selectedGroup)
    return match(
      selectedGroup.row,
      selectedGroup.identity.id,
      'release-group',
      edition,
    )
  if (truncated || (bounded.length && !exact.length)) return null
  const groups = [...new Set(exact.map(({ row }) => row.groupId))]
  if (groups.length > 1) return null
  const knownGroupId = groups[0]
  if (knownGroupId) {
    const group = await groupById(knownGroupId)
    return group
      ? match(group.row, group.identity.id, matchMethod, edition)
      : null
  }

  if (legacyId || identifiers.size) return null
  const title = albumNameSearchKey(context.media?.title ?? '')
  const artist = context.media?.artists.map(albumNameSearchKey).find(Boolean)
  if (!title || !artist) return null
  const record = await reader.read(`title:${title}\t${artist}`)
  if (record?.value.kind !== 'candidates' || record.value.truncated) return null
  const candidates = await Promise.all(record.value.groupIds.map(groupById))
  if (candidates.includes(undefined)) return null
  const matches = candidates.filter((entry) => {
    if (!entry || !matchesMusicBrainzAlbumCredit(context.media, entry.identity))
      return false
    const localYear = context.media?.releaseDate?.match(/^\d{4}/)?.[0]
    const groupYear = MusicBrainzReleaseGroupSchema.parse(entry.row.group)[
      'first-release-date'
    ]?.match(/^\d{4}/)?.[0]
    return !localYear || !groupYear || localYear === groupYear
  })
  const group = matches.length === 1 ? matches[0] : undefined
  return group ? match(group.row, group.identity.id, 'title-and-artist') : null
}

export async function resolveMusicBrainzCatalogue(context: CatalogueContext) {
  if (!context.albumCatalogue || !context.lookupMusicBrainzCatalogue)
    return null
  try {
    return await catalogueIdentity(context)
  } catch (error) {
    if (error instanceof ProviderItemAmbiguousError) throw error
    // An unavailable or invalid snapshot falls through to the provider's live lookup.
    return null
  }
}

export function musicBrainzCatalogueEdition(match: CatalogueMatch) {
  if (!match.edition) return null
  const { revision, snapshotDate, edition } = match
  return {
    provider: 'musicbrainz',
    revision,
    snapshotDate,
    matchedBy: edition.matchedBy,
    releaseGroupId: match.groupId,
    release: edition.row.edition,
  } satisfies JsonValue
}

export function musicBrainzCatalogueEditionLinks(
  context: CatalogueContext,
  edition: NonNullable<ReturnType<typeof musicBrainzCatalogueEdition>>,
) {
  const links = []
  for (const service of StreamingServiceSchema.options) {
    const selected = streamingHint(context, service, edition)
    if (selected)
      links.push({
        service,
        externalId: selected.id,
        url: selected.evidence.url,
        label: service === 'spotify' ? 'Spotify' : 'TIDAL',
      })
  }
  return links
}

export async function musicBrainzStreamingHint(
  context: CatalogueContext,
  service: StreamingService,
) {
  if (!context.albumCatalogue) return null
  const savedGroup = musicBrainzGroupReference(context)
  const saved = z
    .object({
      provider: z.literal('musicbrainz'),
      revision: z.string().min(1),
      snapshotDate: z.string().min(1),
      matchedBy: MatchMethodSchema,
      releaseGroupId: mbid,
      release: ReleaseRecordSchema,
    })
    .safeParse(savedGroup?.metadata?.['catalogueEdition']).data
  const savedRelease = saved && ReleaseSchema.parse(saved.release)
  const identifiers = editionIdentifiers(context)
  if (!identifiers) return null
  if (
    saved &&
    savedRelease &&
    saved.releaseGroupId === savedGroup?.externalId.toLowerCase() &&
    !rejectedMusicBrainz(context, 'release-group', saved.releaseGroupId) &&
    !rejectedMusicBrainz(context, 'release', savedRelease.id) &&
    matchesMusicBrainzAlbumCredit(context.media, savedRelease) &&
    identifiers.size > 0 &&
    [...identifiers.values()].every((identifier) =>
      identifier.matches(savedRelease),
    )
  ) {
    return streamingHint(context, service, saved)
  }
  if (
    !identifiers.size &&
    !musicBrainzReleaseReference(context) &&
    !legacyMbid(context)
  )
    return null
  const result = await resolveMusicBrainzCatalogue(context)
  const evidence = result && musicBrainzCatalogueEdition(result)
  if (!evidence) return null
  return streamingHint(context, service, evidence)
}

function streamingHint(
  context: CatalogueContext,
  service: StreamingService,
  entry: {
    revision: string
    snapshotDate: string
    releaseGroupId: string
    matchedBy: MatchMethod
    release: JsonValue
  },
) {
  const release = ReleaseSchema.parse(entry.release)
  const matches = editionLinks(release).filter(
    (link) => link.service === service,
  )
  if (new Set(matches.map(({ id }) => id)).size !== 1) return null
  const link = matches[0]
  if (
    !link ||
    rejectedCatalogueReference(context, service, {
      referenceType: 'album',
      externalId: link.id,
    }) ||
    rejectedCatalogueReference(context, service, {
      referenceType: 'url',
      externalId: link.url,
    })
  )
    return null
  for (const reference of context.existingReferences) {
    const stored = musicBrainzAlbumServiceReference(reference)
    if (stored?.service !== service) continue
    if (
      eligibleReference(context, reference)
        ? stored.id !== link.id
        : stored.id === link.id
    )
      return null
  }
  return {
    id: link.id,
    title: release.title,
    barcode: musicBrainzBarcode(release.barcode),
    trackCount: release['track-count'] || undefined,
    evidence: {
      provider: 'musicbrainz',
      mode: 'mixed',
      missingFields: ['current-album', 'current-tracks'],
      revision: entry.revision,
      snapshotDate: entry.snapshotDate,
      releaseGroupId: entry.releaseGroupId,
      releaseId: release.id,
      matchedBy: entry.matchedBy,
      url: link.url,
      externalId: link.id,
      release: entry.release,
    } satisfies JsonValue,
  }
}
