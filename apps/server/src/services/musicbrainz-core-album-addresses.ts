import type { MediaPluginManifest } from '@repo/media-plugin-sdk'
import { eq } from 'drizzle-orm'
import type {
  CoreAlbumAddress,
  MusicBrainzCoreAlbumPin,
  MusicBrainzCoreState,
} from '@repo/schemas/musicbrainz-core'
import {
  AlbumHttpUrlSchema,
  AlbumRymUrlSchema,
  spotifyAlbumReferenceTypes,
} from '@repo/schemas/provider-identification'
import {
  albumMatchUrlHasIdentityQuery,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import { db } from '@/lib/db'
import { albumLink } from '@/lib/music-provider-discoveries'
import { coreProvider } from '@/lib/musicbrainz-reference-identities'
import { DiscogsReferenceIdSchema } from '@/plugins/builtin/album-provider-helpers'
import { providerReference, providerReferenceOverride } from '@/schemas/db'
import { readAlbumMatchRejections } from './album-match-rejections'
import {
  readCoreSeriesImport,
  savedCoreAlbumPin,
} from './musicbrainz-core-import-evidence'
import { readMusicBrainzCoreStates } from './musicbrainz-core-state'
import { readPinnedAlbumRelationships } from './pinned-core-album-details'

type Link = { label: string; url: string }
type Provider = Pick<MediaPluginManifest, 'id' | 'identifierTypes'>
type StoredRef = Pick<
  typeof providerReference.$inferSelect,
  'provider' | 'referenceType' | 'externalId' | 'metadata'
>
type Override = Pick<
  typeof providerReferenceOverride.$inferSelect,
  'provider' | 'referenceType' | 'externalId'
>

/** Normalize only album-shaped URLs from a pinned relationship, preserving its entity. */
export function coreAlbumAddresses(
  pin: MusicBrainzCoreAlbumPin,
  relations: { group: Link[]; edition: Link[] },
) {
  const result = new Map<string, CoreAlbumAddress>()
  function add(
    links: Link[],
    scope: CoreAlbumAddress['scope'],
    musicBrainzId: string,
  ) {
    for (const { label, url } of links) {
      const checked = AlbumHttpUrlSchema.safeParse(url).data
      if (!checked) continue
      const address = new URL(checked)
      if (address.port || albumMatchUrlHasIdentityQuery(address)) continue
      address.protocol = 'https:'
      const linked = albumLink(address.href, 0, label)
      if (!linked?.url || !linked.externalId) continue
      let identity:
        | Pick<CoreAlbumAddress, 'service' | 'referenceType' | 'externalId'>
        | undefined
      if (
        linked.provider === 'discogs' &&
        label === 'discogs' &&
        linked.referenceType === (scope === 'release' ? 'release' : 'master') &&
        DiscogsReferenceIdSchema.safeParse(linked.externalId).success
      )
        identity = {
          service: 'discogs',
          referenceType: linked.referenceType,
          externalId: linked.externalId,
        }
      else if (linked.provider === 'lastfm' && linked.referenceType === 'url')
        identity = {
          service: 'lastfm',
          referenceType: 'url',
          externalId: linked.externalId,
        }
      else if (
        linked.provider === 'rym' &&
        address.pathname.startsWith('/release/') &&
        AlbumRymUrlSchema.safeParse(linked.url).success
      )
        identity = {
          service: 'rym',
          referenceType: 'rym-url',
          externalId: linked.externalId,
        }
      else if (
        scope === 'release' &&
        ((linked.provider === 'spotify' && label === 'free streaming') ||
          (linked.provider === 'tidal' && label === 'streaming'))
      )
        identity = {
          service: linked.provider,
          referenceType: 'album',
          externalId: linked.externalId,
        }
      if (identity)
        result.set(
          JSON.stringify([
            scope,
            identity.service,
            identity.referenceType,
            identity.externalId,
          ]),
          {
            ...identity,
            url: linked.url,
            scope,
            musicBrainzId,
          },
        )
    }
  }
  add(relations.group, 'release-group', pin.groupId)
  if (pin.releaseId) add(relations.edition, 'release', pin.releaseId)
  return [...result.values()]
}

function nativeTypes(provider: Provider) {
  if (provider.id === 'spotify') return spotifyAlbumReferenceTypes
  if (provider.id === 'lastfm') return ['url', 'mbid']
  if (provider.id === 'discogs') return ['master', 'release']
  if (provider.id === 'tidal') return ['album']
  return provider.identifierTypes?.includes('rym-url') ? ['rym-url'] : []
}

export function supportsCoreAlbumAddress(provider: Provider) {
  return nativeTypes(provider).length > 0
}

export function ownsCoreAlbumAddress(
  provider: Provider,
  ref: {
    provider?: string
    referenceType: string
    metadata?: { sourceProvider?: unknown } | null
  },
) {
  return (
    (ref.provider ?? ref.metadata?.sourceProvider) === provider.id &&
    nativeTypes(provider).includes(ref.referenceType)
  )
}

export function effectiveCoreAlbumAddress(
  provider: Provider,
  read: {
    addresses: CoreAlbumAddress[]
    references: StoredRef[]
    overrides: Override[]
    rejected: RejectedAlbumIdentity[]
  },
) {
  const types = nativeTypes(provider)
  const rejects = createAlbumMatchRejectionPredicate(provider.id, read.rejected)
  const owns = (ref: { provider: string; referenceType: string }) =>
    ownsCoreAlbumAddress(provider, ref)
  if (
    read.overrides.some(owns) ||
    read.references.some(
      (ref) => owns(ref) && isAcceptedAlbumReference(ref) && !rejects(ref),
    )
  )
    return
  const possible = read.addresses.filter(
    (ref) =>
      (ref.service === provider.id ||
        (ref.service === 'rym' && types.includes('rym-url'))) &&
      types.includes(ref.referenceType),
  )
  const edition = possible.filter(({ scope }) => scope === 'release')
  const best = edition.length ? edition : possible
  const [address] = best
  if (
    best.length !== 1 ||
    !address ||
    rejects(address) ||
    rejects({ referenceType: 'url', externalId: address.url })
  )
    return
  if (
    read.references.some(
      (ref) =>
        owns(ref) &&
        ref.referenceType === address.referenceType &&
        ref.externalId === address.externalId &&
        !isAcceptedAlbumReference(ref),
    )
  )
    return
  return { ...address, provider: provider.id }
}

export async function readCoreAlbumAddresses(
  id: string,
  saved?: {
    core: MusicBrainzCoreState | null
    pin: MusicBrainzCoreAlbumPin | null
  },
) {
  const core = saved
    ? saved.core
    : (await readMusicBrainzCoreStates(db, { mediaItemIds: [id] })).media.get(
        id,
      )
  if (core?.status === 'dismissed') return
  const pin = saved
    ? saved.pin
    : core
      ? savedCoreAlbumPin(core)
      : await readCoreSeriesImport(id)
  if (!pin) return
  const [references, overrides, rejected] = await Promise.all([
    db.query.providerReference.findMany({
      where: eq(providerReference.mediaItemId, id),
    }),
    db.query.providerReferenceOverride.findMany({
      where: eq(providerReferenceOverride.mediaItemId, id),
      orderBy: (table, op) => [op.asc(table.createdAt), op.asc(table.id)],
    }),
    readAlbumMatchRejections(db, id),
  ])
  const mbSelection = effectiveReferenceOverrides(
    overrides.filter((ref) => ref.provider === 'musicbrainz'),
  ).active.find(
    ({ referenceType }) =>
      referenceType === 'release-group' || referenceType === 'release',
  )
  if (
    mbSelection &&
    mbSelection.externalId.toLowerCase() !==
      (mbSelection.referenceType === 'release' ? pin.releaseId : pin.groupId)
  )
    return
  function blocked(
    referenceType: 'release-group' | 'release',
    externalId: string,
  ) {
    const url = `https://musicbrainz.org/${referenceType}/${externalId}`
    return ['musicbrainz', coreProvider].some((provider) => {
      const rejects = createAlbumMatchRejectionPredicate(provider, rejected)
      return (
        rejects({ referenceType, externalId }) ||
        rejects({ referenceType: 'url', externalId: url })
      )
    })
  }
  if (blocked('release-group', pin.groupId)) return
  const effectivePin =
    pin.releaseId && blocked('release', pin.releaseId)
      ? { ...pin, releaseId: undefined }
      : pin
  const relations = await readPinnedAlbumRelationships(effectivePin)
  return {
    addresses: coreAlbumAddresses(effectivePin, relations),
    references,
    overrides,
    rejected,
    pin: effectivePin,
  }
}
