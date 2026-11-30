import type {
  JsonValue,
  MediaPluginScrapeContext,
  PluginReference,
} from '@repo/media-plugin-sdk'
import { z } from 'zod'
import {
  MusicBrainzIdSchema,
  type MusicBrainzCoreRedirect,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { TidalIdSchema } from '@repo/schemas/tidal'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { validIsrc } from '@/lib/isrc'
import { MusicBrainzReleaseGroupSchema } from '@/lib/album-provider-details'
import {
  confirmedSonovaultBarcodes,
  coreProvider,
  spotifyTrackReferenceTypes,
  trustedCoreReference,
  typedMusicBrainzReference,
  verifiedSonovaultTrackLink,
} from '@/lib/musicbrainz-reference-identities'
import { albumNameSearchKey } from '@/plugins/builtin/album-provider-helpers'
import {
  matchesMusicBrainzAlbumCredit,
  musicBrainzAlbumServiceReference,
  musicBrainzCatalogueEdition,
  musicBrainzCatalogueEditionLinks,
  musicBrainzDiscogsMaster,
  resolveMusicBrainzCatalogue,
} from '@/plugins/builtin/musicbrainz-catalogue'

export { coreProvider }
export type CoreKind = 'album' | 'track' | 'artist'
type Lookup = NonNullable<
  MediaPluginScrapeContext['lookupMusicBrainzCatalogue']
>
export type CoreIdentity = {
  provider: string
  referenceType: string
  externalId: string
}
export type CoreInput = {
  kind: CoreKind
  title: string
  artists: string[]
  releaseDate?: string
  durationSec?: number
  references: PluginReference[]
}
export type CoreMatch = {
  revision: string
  snapshotDate: string
  matchedBy: string
  identities: CoreIdentity[]
  redirects?: MusicBrainzCoreRedirect[]
  comparison?: {
    title: string
    sourceTitle: string
    artists: string[]
    sourceArtists: string[]
    releaseDate?: string
    sourceDate?: string
    durationSec?: number
    sourceDurationSec?: number
  }
  record: JsonValue
}

const candidateList = z.object({
  kind: z.literal('identities'),
  ids: z.array(MusicBrainzIdSchema).max(20),
  truncated: z.literal(false),
})
const albumCandidateList = z.object({
  kind: z.literal('candidates'),
  groupIds: z.array(MusicBrainzIdSchema),
  editionIds: z.array(MusicBrainzIdSchema),
  truncated: z.literal(false),
})
const serviceIdentity = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('spotify'), id: SpotifyIdSchema }),
  z.object({ provider: z.literal('tidal'), id: TidalIdSchema }),
])
const entity = z.object({
  kind: z.enum(['recording', 'artist']),
  id: MusicBrainzIdSchema,
  name: z.string().min(1),
  aliases: z.array(z.string()),
  artists: z.array(z.string()),
  durationMs: z.number().int().nonnegative().nullable(),
  services: z.array(serviceIdentity),
  isrcs: z.array(z.string()),
})

const identity = z.object({ id: MusicBrainzIdSchema })
const typedPackIdentity = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('group'), group: identity }),
  z.object({ kind: z.literal('edition'), edition: identity }),
  identity.extend({ kind: z.literal('recording') }),
  identity.extend({ kind: z.literal('artist') }),
])

function packEntityType(
  referenceType: MusicBrainzCoreSelection['referenceType'],
) {
  if (referenceType === 'release-group') return 'group'
  if (referenceType === 'release') return 'edition'
  return referenceType
}

function typedPackId(
  value: JsonValue | undefined,
  type: ReturnType<typeof packEntityType>,
) {
  const parsed = typedPackIdentity.safeParse(value).data
  if (parsed?.kind !== type) return
  if (parsed.kind === 'group') return parsed.group.id
  if (parsed.kind === 'edition') return parsed.edition.id
  return parsed.id
}

/** Accept a redirect only when the requested and canonical rows agree on their entity and revision. */
export async function readCoreIdentity(
  lookup: Lookup,
  selection: MusicBrainzCoreSelection,
) {
  const type = packEntityType(selection.referenceType)
  const row = await lookup(`${type}:${selection.externalId}`)
  const externalId = typedPackId(row?.value, type)
  if (!row || !externalId) return null
  if (externalId === selection.externalId)
    return { row, externalId, redirect: undefined }
  const canonical = await lookup(`${type}:${externalId}`)
  if (
    !canonical ||
    canonical.revision !== row.revision ||
    canonical.snapshotDate !== row.snapshotDate ||
    typedPackId(canonical.value, type) !== externalId
  )
    return null
  return {
    row: canonical,
    externalId,
    redirect: { ...selection, canonicalId: externalId },
  }
}

function recordingOrArtistKey(input: CoreInput, reference: PluginReference) {
  const sonovaultLink =
    input.kind === 'track' ? verifiedSonovaultTrackLink(reference) : undefined
  const provider = sonovaultLink ?? reference.metadata?.sourceProvider
  const identity = typedMusicBrainzReference(input.kind, reference)
  const id = reference.externalId.trim()
  if (identity)
    return {
      key: identity.referenceType + ':' + identity.externalId,
      direct: true,
    }
  if (input.kind === 'track' && reference.referenceType === 'isrc') {
    const value = validIsrc(id)
    if (value) return { key: 'isrc:' + value, direct: false }
  }
  const nativeType =
    Boolean(sonovaultLink) || reference.referenceType === input.kind
  if (
    provider === 'spotify' &&
    (nativeType ||
      (input.kind === 'track' &&
        spotifyTrackReferenceTypes.includes(reference.referenceType))) &&
    SpotifyIdSchema.safeParse(id).success
  )
    return { key: 'spotify-' + input.kind + ':' + id, direct: false }
  if (provider === 'tidal' && nativeType && TidalIdSchema.safeParse(id).success)
    return { key: 'tidal-' + input.kind + ':' + id, direct: false }
}

/** A name can generate artist candidates, but cannot identify a person on its own. */
export async function matchCoreIdentity(
  input: CoreInput,
  lookup: Lookup,
): Promise<CoreMatch | null> {
  const references = input.references.filter(trustedCoreReference)
  if (input.kind === 'album') {
    const normalized = references.map((ref) => {
      const typed = typedMusicBrainzReference('album', ref)
      return typed
        ? {
            ...ref,
            ...typed,
            metadata: { ...ref.metadata, sourceProvider: 'musicbrainz' },
          }
        : ref
    })
    const distinct = new Map<string, MusicBrainzCoreSelection>()
    for (const ref of normalized) {
      const value = typedMusicBrainzReference('album', ref)
      if (value)
        distinct.set(`${value.referenceType}:${value.externalId}`, value)
    }
    const typedAlbums = [...distinct.values()]
    if (typedAlbums.length > 6) return null
    const pending = new Map<string, ReturnType<Lookup>>()
    const albumLookup: Lookup = (key) => {
      const cached = pending.get(key)
      if (cached) return cached
      const read = lookup(key)
      pending.set(key, read)
      return read
    }
    const resolved = await Promise.all(
      typedAlbums.map(async (selection) => ({
        selection,
        found: await readCoreIdentity(albumLookup, selection),
      })),
    )
    const canonicalIds = new Map<string, string>()
    const redirects: MusicBrainzCoreRedirect[] = []
    for (const { selection, found } of resolved) {
      if (!found) return null
      const knownId = canonicalIds.get(selection.referenceType)
      if (knownId && knownId !== found.externalId) return null
      canonicalIds.set(selection.referenceType, found.externalId)
      if (found.redirect) redirects.push(found.redirect)
    }
    const exactReferences = new Map<string, PluginReference>()
    const otherReferences: PluginReference[] = []
    for (const ref of normalized) {
      const typed = typedMusicBrainzReference('album', ref)
      const externalId = typed && canonicalIds.get(typed.referenceType)
      if (!typed || !externalId) otherReferences.push(ref)
      else if (
        !exactReferences.has(typed.referenceType) ||
        ref.metadata?.manualOverride === true
      )
        exactReferences.set(typed.referenceType, { ...ref, externalId })
    }
    const context = {
      media: {
        title: input.title,
        artists: input.artists,
        releaseDate: input.releaseDate,
      },
      existingReferences: [
        ...exactReferences.values(),
        ...otherReferences,
        ...confirmedSonovaultBarcodes(references),
      ],
      albumCatalogue: { hasArtwork: false, hasDiscogsCommunity: false },
      lookupMusicBrainzCatalogue: albumLookup,
    }
    const match = await resolveMusicBrainzCatalogue(context)
    if (!match) return null
    const group = MusicBrainzReleaseGroupSchema.parse(match.group)
    const edition = musicBrainzCatalogueEdition(match)
    for (const { selection, found } of resolved) {
      const canonical =
        selection.referenceType === 'release'
          ? match.edition?.identity.id
          : group.id
      if (
        !found ||
        found.externalId !== canonical ||
        found.row.revision !== match.revision ||
        found.row.snapshotDate !== match.snapshotDate
      )
        return null
    }
    const services = references.flatMap(
      (ref) => musicBrainzAlbumServiceReference(ref) ?? [],
    )
    const serviceKeys = new Set(
      services.map(({ service, id }) => `${service}:${id}`),
    )
    if (typedAlbums.length && serviceKeys.size) {
      if (serviceKeys.size > 6) return null
      for (const row of await Promise.all([...serviceKeys].map(albumLookup))) {
        if (!row) continue
        const indexed = albumCandidateList.safeParse(row.value).data
        if (
          !indexed ||
          row.revision !== match.revision ||
          row.snapshotDate !== match.snapshotDate ||
          !(match.edition
            ? indexed.editionIds.includes(match.edition.identity.id)
            : indexed.groupIds.includes(match.groupId))
        )
          return null
      }
    }
    const source = match.edition?.identity ?? group
    const sourceDate = match.edition
      ? match.edition.identity.date
      : group['first-release-date']
    if (
      !input.artists.length ||
      !matchesMusicBrainzAlbumCredit(context.media, source)
    )
      return null
    if (
      match.edition &&
      sourceDate &&
      input.releaseDate &&
      sourceDate.slice(0, 4) !== input.releaseDate.slice(0, 4)
    )
      return null
    const identities: CoreIdentity[] = [
      {
        provider: 'musicbrainz',
        referenceType: 'release-group',
        externalId: match.groupId,
      },
    ]
    if (edition && match.edition) {
      identities.push({
        provider: 'musicbrainz',
        referenceType: 'release',
        externalId: match.edition.identity.id,
      })
      const links = musicBrainzCatalogueEditionLinks(context, edition)
      for (const link of links) {
        if (
          services.some(
            ({ service, id }) =>
              service === link.service && id !== link.externalId,
          )
        )
          continue
        identities.push({
          provider: link.service,
          referenceType: 'album',
          externalId: link.externalId,
        })
      }
      if (
        !typedAlbums.length &&
        services.some(
          ({ service, id }) =>
            !links.some(
              (link) => link.service === service && link.externalId === id,
            ),
        )
      )
        return null
    }
    const master = musicBrainzDiscogsMaster(match.group)
    const reportedMasters = references.filter(
      (ref) =>
        ref.metadata?.sourceProvider === 'discogs' &&
        ref.referenceType === 'master',
    )
    if (reportedMasters.some((ref) => master?.id !== ref.externalId))
      return null
    if (master)
      identities.push({
        provider: 'discogs',
        referenceType: 'master',
        externalId: master.id,
      })
    return {
      revision: match.revision,
      snapshotDate: match.snapshotDate,
      matchedBy: match.matchedBy,
      identities,
      ...(redirects.length && { redirects }),
      comparison: {
        title: input.title,
        sourceTitle: source.title,
        artists: input.artists,
        sourceArtists: source['artist-credit'].map(
          (c) => c.name ?? c.artist.name,
        ),
        ...(input.releaseDate && { releaseDate: input.releaseDate }),
        ...(sourceDate && { sourceDate }),
      },
      record: {
        group: match.group,
        ...(edition && { edition: edition.release }),
      },
    }
  }
  const type = input.kind === 'track' ? 'recording' : 'artist'
  const title = albumNameSearchKey(input.title)
  const artist = input.artists.map(albumNameSearchKey).find(Boolean)
  const keys = new Map<string, boolean>()
  for (const reference of references) {
    const entry = recordingOrArtistKey(input, reference)
    if (entry) keys.set(entry.key, entry.direct)
  }
  const directKeys = [...keys].filter(([, direct]) => direct)
  if (
    !keys.size &&
    type === 'recording' &&
    title &&
    artist &&
    input.durationSec != null
  )
    keys.set('recording-title:' + title + '\t' + artist, false)
  if (!keys.size || keys.size > 6) return null
  const records = await Promise.all(
    [...keys].map(async ([key, direct]) => {
      if (direct) {
        const result = await readCoreIdentity(lookup, {
          referenceType: type,
          externalId: key.slice(type.length + 1),
        })
        return result
          ? {
              row: result.row,
              ids: [result.externalId],
              key,
              direct,
              redirect: result.redirect,
            }
          : null
      }
      const row = await lookup(key)
      if (!row) return directKeys.length ? undefined : null
      const list = candidateList.safeParse(row.value).data
      return list
        ? { row, ids: list.ids, key, direct, redirect: undefined }
        : null
    }),
  )
  if (records.includes(null)) return null
  const indexed = records.filter((record) => record != null)
  const first = indexed.find((record) => record.direct) ?? indexed[0]
  if (
    !first ||
    indexed.some(
      (r) =>
        r.row.revision !== first.row.revision ||
        r.row.snapshotDate !== first.row.snapshotDate,
    )
  )
    return null
  const ids = first.ids.filter((id) => indexed.every((r) => r.ids.includes(id)))
  const redirects = indexed.flatMap(({ redirect }) => redirect ?? [])
  const candidates = first.direct
    ? ids.map(() => first.row)
    : await Promise.all(ids.map((id) => lookup(type + ':' + id)))
  if (
    candidates.some(
      (row) =>
        !row ||
        row.revision !== first.row.revision ||
        row.snapshotDate !== first.row.snapshotDate,
    )
  )
    return null
  const matches: CoreMatch[] = []
  for (const row of candidates) {
    if (!row) return null
    const record = entity.safeParse(row.value).data
    if (!record || record.kind !== type || !ids.includes(record.id)) return null
    if (
      ![record.name, ...record.aliases].some(
        (name) => albumNameSearchKey(name) === title,
      )
    )
      continue
    if (
      input.kind === 'track' &&
      (!input.artists.length ||
        input.artists.length !== record.artists.length ||
        !input.artists.every(
          (name, i) =>
            albumNameSearchKey(name) ===
            albumNameSearchKey(record.artists[i] ?? ''),
        ))
    )
      continue
    if (
      input.durationSec != null &&
      record.durationMs != null &&
      Math.abs(input.durationSec * 1000 - record.durationMs) > 2000
    )
      continue
    if (first.key.startsWith('recording-title:') && record.durationMs == null)
      continue
    const identities: CoreIdentity[] = [
      { provider: 'musicbrainz', referenceType: type, externalId: record.id },
    ]
    for (const provider of ['spotify', 'tidal']) {
      const links = new Set(
        record.services
          .filter((service) => service.provider === provider)
          .map((service) => service.id),
      )
      const selected = links.size === 1 ? [...links][0] : undefined
      const prefix = provider + '-' + input.kind + ':'
      if (
        selected &&
        ![...keys.keys()].some(
          (key) => key.startsWith(prefix) && key !== prefix + selected,
        )
      )
        identities.push({
          provider,
          referenceType: input.kind,
          externalId: selected,
        })
    }
    const corroborated = new Set([
      ...record.services.map(
        (service) => service.provider + '-' + input.kind + ':' + service.id,
      ),
      ...record.isrcs.map((code) => 'isrc:' + validIsrc(code)),
    ])
    if (
      indexed.some(
        ({ key, direct }) =>
          !direct &&
          !key.startsWith('recording-title:') &&
          !corroborated.has(key),
      )
    )
      continue
    matches.push({
      revision: row.revision,
      snapshotDate: row.snapshotDate,
      identities,
      matchedBy: first.key.split(':')[0] ?? type,
      ...(redirects.length && { redirects }),
      record: row.value,
      comparison: {
        title: input.title,
        sourceTitle: record.name,
        artists: input.artists,
        sourceArtists: record.artists,
        ...(input.durationSec != null && { durationSec: input.durationSec }),
        ...(record.durationMs != null && {
          sourceDurationSec: record.durationMs / 1000,
        }),
      },
    })
  }
  return matches.length === 1 ? (matches[0] ?? null) : null
}
