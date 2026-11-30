import type {
  JsonValue,
  MediaPluginScrapeContext,
  PluginReference,
} from '@repo/media-plugin-sdk'
import { z } from 'zod'
import { TidalIdSchema } from '@repo/schemas/tidal'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import { validIsrc } from '@/lib/isrc'
import { MusicBrainzReleaseGroupSchema } from '@/lib/album-provider-details'
import {
  isAcceptedAlbumReference,
  isSpotifyAlbumReference,
} from '@/lib/album-match-identities'
import {
  albumNameSearchKey,
  AlbumMbidSchema,
} from '@/plugins/builtin/album-provider-helpers'
import {
  matchesMusicBrainzAlbumCredit,
  musicBrainzCatalogueEdition,
  musicBrainzCatalogueEditionLinks,
  musicBrainzDiscogsMaster,
  resolveMusicBrainzCatalogue,
} from '@/plugins/builtin/musicbrainz-catalogue'

export const coreProvider = 'musicbrainz-core'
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

const mbid = AlbumMbidSchema.transform((id) => id.toLowerCase())
const candidateList = z.object({
  kind: z.literal('identities'),
  ids: z.array(mbid).max(20),
  truncated: z.literal(false),
})
const serviceIdentity = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('spotify'), id: SpotifyIdSchema }),
  z.object({ provider: z.literal('tidal'), id: TidalIdSchema }),
])
const entity = z.object({
  kind: z.enum(['recording', 'artist']),
  id: mbid,
  name: z.string().min(1),
  aliases: z.array(z.string()),
  artists: z.array(z.string()),
  durationMs: z.number().int().nonnegative().nullable(),
  services: z.array(serviceIdentity),
  isrcs: z.array(z.string()),
})

function recordingOrArtistKey(input: CoreInput, reference: PluginReference) {
  const provider = reference.metadata?.sourceProvider
  const type = input.kind === 'track' ? 'recording' : 'artist'
  const id = reference.externalId
  const lastfmMbid =
    provider === 'lastfm' &&
    ((type === 'recording' && reference.referenceType === 'recording-mbid') ||
      (type === 'artist' && reference.referenceType === 'artist'))
  if (
    lastfmMbid ||
    ((provider === coreProvider || provider === 'musicbrainz') &&
      reference.referenceType === type)
  ) {
    const value = mbid.safeParse(id).data
    if (value) return { key: type + ':' + value, direct: true }
  }
  if (input.kind === 'track' && reference.referenceType === 'isrc') {
    const value = validIsrc(id)
    if (value) return { key: 'isrc:' + value, direct: false }
  }
  if (reference.referenceType !== input.kind) return
  if (provider === 'spotify' && SpotifyIdSchema.safeParse(id).success)
    return { key: 'spotify-' + input.kind + ':' + id, direct: false }
  if (provider === 'tidal' && TidalIdSchema.safeParse(id).success)
    return { key: 'tidal-' + input.kind + ':' + id, direct: false }
}

/** A name can generate artist candidates, but cannot identify a person on its own. */
export async function matchCoreIdentity(
  input: CoreInput,
  lookup: Lookup,
): Promise<CoreMatch | null> {
  const references = input.references.filter(isAcceptedAlbumReference)
  if (input.kind === 'album') {
    for (const kind of ['release-group', 'release']) {
      const ids = new Set(
        references
          .filter(
            (ref) =>
              [coreProvider, 'musicbrainz'].includes(
                String(ref.metadata?.sourceProvider),
              ) && ref.referenceType === kind,
          )
          .map((ref) => ref.externalId.toLowerCase()),
      )
      if (ids.size > 1) return null
    }
    const context = {
      media: {
        title: input.title,
        artists: input.artists,
        releaseDate: input.releaseDate,
      },
      existingReferences: references.map((ref) =>
        ref.metadata?.sourceProvider === coreProvider
          ? {
              ...ref,
              metadata: { ...ref.metadata, sourceProvider: 'musicbrainz' },
            }
          : ref,
      ),
      albumCatalogue: { hasArtwork: false, hasDiscogsCommunity: false },
      lookupMusicBrainzCatalogue: lookup,
    }
    const match = await resolveMusicBrainzCatalogue(context)
    if (!match) return null
    const group = MusicBrainzReleaseGroupSchema.parse(match.group)
    const edition = musicBrainzCatalogueEdition(match)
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
      for (const link of musicBrainzCatalogueEditionLinks(context, edition))
        identities.push({
          provider: link.service,
          referenceType: 'album',
          externalId: link.externalId,
        })
      for (const ref of references) {
        const source = ref.metadata?.sourceProvider
        const provider =
          typeof source === 'string' &&
          isSpotifyAlbumReference({
            provider: source,
            referenceType: ref.referenceType,
          })
            ? 'spotify'
            : source === 'tidal' && ref.referenceType === 'album'
              ? 'tidal'
              : null
        if (
          provider &&
          !identities.some(
            (id) =>
              id.provider === provider && id.externalId === ref.externalId,
          )
        )
          return null
      }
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
      const row = await lookup(key)
      if (!row) return null
      if (direct) {
        const value = entity.safeParse(row.value).data
        return value?.kind === type ? { row, ids: [value.id], key } : null
      }
      const list = candidateList.safeParse(row.value).data
      return list ? { row, ids: list.ids, key } : null
    }),
  )
  const first = records[0]
  if (
    !first ||
    records.some(
      (r) =>
        !r ||
        r.row.revision !== first.row.revision ||
        r.row.snapshotDate !== first.row.snapshotDate,
    )
  )
    return null
  const ids = first.ids.filter((id) =>
    records.every((r) => r?.ids.includes(id)),
  )
  const candidates = await Promise.all(ids.map((id) => lookup(type + ':' + id)))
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
      if (selected)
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
      [...keys].some(
        ([key, direct]) =>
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
