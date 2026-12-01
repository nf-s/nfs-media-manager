import { asc, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { JsonValueSchema } from '@repo/schemas/common'
import {
  MusicBrainzCoreAlbumPinSchema,
  type CoreAlbumAddress,
  type MusicBrainzCoreState,
} from '@repo/schemas/musicbrainz-core'
import type { SeriesMemberRosterPage } from '@repo/schemas/musicbrainz-series-directory'
import { AlbumHttpUrlSchema } from '@repo/schemas/provider-identification'
import { albumNameKey } from '@/lib/album-import-candidates'
import {
  albumMatchUrl,
  albumMatchUrlHasIdentityQuery,
  albumReferenceAddress,
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
  isAcceptedAlbumReference,
  type RejectedAlbumIdentity,
} from '@/lib/album-match-identities'
import type { db } from '@/lib/db'
import { albumLink } from '@/lib/music-provider-discoveries'
import { coreProvider } from '@/lib/musicbrainz-reference-identities'
import { listProviderCatalog } from '@/plugins/registry'
import { providerReference, providerReferenceOverride } from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { coreAlbumAddresses } from './musicbrainz-core-album-addresses'
import { readMusicBrainzCoreStates } from './musicbrainz-core-state'
import {
  compactAlbumAddressRelationships,
  pinnedEditionUrlAddresses,
} from './pinned-core-album-details'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Entry = {
  member: SeriesMemberRosterPage['members'][number]
  revision: string
  snapshotDate: string
  mirrorCommit: string
}
type SourcePin = Pick<Entry, 'snapshotDate' | 'mirrorCommit'>
export type PinnedSeriesAddressEvidence = Pick<
  CoreAlbumAddress,
  'scope' | 'musicBrainzId' | 'referenceType' | 'externalId' | 'url'
> &
  SourcePin & { provider: 'discogs' | 'lastfm' | 'rym'; revision: string }
type Result = {
  owners: readonly {
    id: string
    evidence: readonly PinnedSeriesAddressEvidence[]
  }[]
  blocked: boolean
}

const sourceSnapshot = z.object({
  snapshotDate: z.iso.date(),
  mirrorCommit: z.string().regex(/^[a-f0-9]{40}$/i),
})
function snapshotKey(pin: SourcePin) {
  const { snapshotDate, mirrorCommit } = sourceSnapshot.parse(pin)
  return `${snapshotDate}-${mirrorCommit.slice(0, 12).toLowerCase()}`
}

function missingProjection() {
  return new Error(
    'The pinned MusicBrainz album address catalogue is unavailable.',
  )
}

export async function verifyPinnedSeriesAddressCatalogues(pin: SourcePin) {
  const snapshot = snapshotKey(pin)
  const editions = musicBrainzCatalogueBatchLookup('album-edition-urls', {
    snapshot,
  })
  const compact = musicBrainzCatalogueBatchLookup('albums', {
    expectedSnapshot: snapshot,
  })
  if (!editions || !compact) throw missingProjection()
  // A negative lookup still validates the complete manifest for this mirror.
  await Promise.all([
    editions(['edition:00000000-0000-4000-8000-000000000000']),
    compact(['group:00000000-0000-4000-8000-000000000000']),
  ])
}

const compactEntity = z.object({
  id: z.uuid(),
  relations: z.unknown(),
})
const compactRecord = z.object({
  kind: z.enum(['group', 'edition']),
  groupId: z.uuid().optional(),
  group: compactEntity.optional(),
  edition: compactEntity.optional(),
})

type AddressedEntry = {
  groupId: string
  evidence: PinnedSeriesAddressEvidence[]
}

/** Read by entity scope before consulting the local library. */
export async function readPinnedSeriesAddresses(entries: readonly Entry[]) {
  const result = new Map<number, AddressedEntry>()
  const pinGroups = new Map<string, Entry[]>()
  for (const entry of entries) {
    if (
      entry.member.ended ||
      !['release', 'release_group'].includes(entry.member.entityType)
    )
      continue
    const snapshot = snapshotKey(entry)
    const group = pinGroups.get(snapshot)
    if (group) group.push(entry)
    else pinGroups.set(snapshot, [entry])
  }

  for (const [snapshot, group] of pinGroups) {
    const compactKeys = group.flatMap(({ member }) => {
      if (member.entityType === 'release_group') return [`group:${member.id}`]
      return member.groupId ? [] : [`edition:${member.id}`]
    })
    const editionKeys = group.flatMap(({ member }) =>
      member.entityType === 'release' ? [`edition:${member.id}`] : [],
    )
    const compact = compactKeys.length
      ? musicBrainzCatalogueBatchLookup('albums', {
          expectedSnapshot: snapshot,
        })
      : undefined
    const editions = editionKeys.length
      ? musicBrainzCatalogueBatchLookup('album-edition-urls', { snapshot })
      : undefined
    if ((compactKeys.length && !compact) || (editionKeys.length && !editions))
      throw missingProjection()
    const [compactRows, editionRows] = await Promise.all([
      compact?.(compactKeys),
      editions?.(editionKeys),
    ])
    for (const entry of group) {
      const { member, revision, snapshotDate, mirrorCommit } = entry
      const kind = member.entityType === 'release' ? 'edition' : 'group'
      const key = `${kind}:${member.id}`
      const needsCompact = kind === 'group' || !member.groupId
      const compactRow = needsCompact ? compactRows?.get(key) : undefined
      const compactValue = compactRecord.safeParse(compactRow?.value).data
      if (
        compactRow &&
        (compactRow.snapshotDate !== snapshotDate ||
          /\d{4}-\d{2}-\d{2}-[a-f0-9]{12}(?=-|$)/.exec(
            compactRow.revision,
          )?.[0] !== snapshot ||
          compactValue?.kind !== kind ||
          compactValue[kind]?.id !== member.id)
      )
        throw missingProjection()

      if (kind === 'edition' && !member.groupId && !compactValue?.groupId)
        throw missingProjection()

      const pin = MusicBrainzCoreAlbumPinSchema.parse({
        groupId:
          kind === 'group'
            ? member.id
            : (member.groupId ?? compactValue?.groupId),
        releaseId: kind === 'edition' ? member.id : undefined,
        revision,
        snapshotDate,
        mirrorCommit,
      })
      const editionRow = editionRows?.get(key)
      const edition = editionRow
        ? pinnedEditionUrlAddresses(pin, editionRow)
        : []
      if (!edition) throw missingProjection()
      const addresses =
        kind === 'edition'
          ? coreAlbumAddresses(pin, {
              group: [],
              edition: edition.map(({ relationship, url }) => ({
                label: relationship,
                url,
              })),
            })
          : coreAlbumAddresses(pin, {
              group: compactAlbumAddressRelationships(
                compactValue?.group?.relations,
              ),
              edition: [],
            })
      const supplyingRevision = editionRow?.revision ?? compactRow?.revision
      const evidence = addresses.flatMap(({ service, ...address }) =>
        supplyingRevision &&
        (service === 'discogs' || service === 'lastfm' || service === 'rym')
          ? [
              {
                ...address,
                provider: service,
                revision: supplyingRevision,
                snapshotDate,
                mirrorCommit,
              },
            ]
          : [],
      )
      result.set(member.relationId, { groupId: pin.groupId, evidence })
    }
  }
  return result
}

function keyFor(address: PinnedSeriesAddressEvidence) {
  return JSON.stringify([
    address.provider,
    address.referenceType,
    normalizedAddress(address, address.externalId),
  ])
}

function normalizedAddress(
  address: PinnedSeriesAddressEvidence,
  value: string,
) {
  if (address.provider === 'discogs' && /^\d+$/.test(value)) return value
  const source = AlbumHttpUrlSchema.safeParse(value).data
  if (!source) return null
  const url = new URL(source)
  if (url.port || albumMatchUrlHasIdentityQuery(url)) return null
  url.protocol = 'https:'
  const album = albumLink(url.href, 0, 'album')
  if (
    album?.provider !== address.provider ||
    album.referenceType !== address.referenceType
  )
    return null
  return address.provider === 'discogs'
    ? album.externalId
    : albumMatchUrl(source)
}

function lastfmNameKey(address: PinnedSeriesAddressEvidence) {
  if (address.provider !== 'lastfm' || address.scope !== 'release-group')
    return null
  const [, artist, album] = new URL(address.url).pathname
    .replace('/music/+noredirect/', '/music/')
    .split('/')
    .filter(Boolean)
  if (!artist || !album) return null
  try {
    return [artist, album].map((name) =>
      albumNameKey(decodeURIComponent(name.replaceAll('+', ' '))),
    )
  } catch {
    return null
  }
}

function urlSpellings(address: PinnedSeriesAddressEvidence) {
  const original = new URL(address.url)
  const host = original.hostname.replace(/^www\./, '')
  const path = original.pathname.replace(/\/$/, '')
  const paths = new Set([path])
  if (address.provider === 'rym') {
    paths.add(path.replace(/\.p$/, ''))
    if (!path.endsWith('.p')) paths.add(`${path}.p`)
  }
  if (address.provider === 'lastfm') {
    const plain = path.replace('/music/+noredirect/', '/music/')
    for (const variant of [
      plain.replaceAll('%20', '+'),
      plain.replaceAll('+', '%20'),
    ]) {
      paths.add(variant)
      paths.add(variant.replace('/music/', '/music/+noredirect/'))
    }
  }
  const urls = new Set([address.url])
  for (const p of paths)
    for (const prefix of [
      'https://',
      'https://www.',
      'http://',
      'http://www.',
    ]) {
      urls.add(`${prefix}${host}${p}`)
      urls.add(`${prefix}${host}${p}/`)
    }
  const identity = normalizedAddress(address, address.externalId)
  return [...urls].filter((url) => normalizedAddress(address, url) === identity)
}

const claimSchema = z.object({
  key: z.string(),
  id: z.string().nullable(),
  provider: z.string(),
  reference_type: z.string(),
  external_id: z.string(),
  metadata: z.record(z.string(), JsonValueSchema).nullable(),
  source: z.enum(['reference', 'override', 'link', 'name']),
  hidden: z.boolean(),
})
type Claim = z.infer<typeof claimSchema>

async function readClaims(
  tx: Transaction,
  addresses: PinnedSeriesAddressEvidence[],
) {
  const catalog = await listProviderCatalog()
  const rymProviders = [
    'rym',
    ...catalog
      .filter(({ identifierTypes }) => identifierTypes?.includes('rym-url'))
      .map(({ id }) => id),
  ]
  const claims = new Map<string, Claim[]>()
  const requests = new Map(
    addresses.map((address) => [keyFor(address), address]),
  )
  const data = [...requests].map(([key, address]) => {
    const discogs = address.provider === 'discogs'
    const urls = discogs ? [] : urlSpellings(address)
    const names = lastfmNameKey(address)
    return {
      key,
      providers: address.provider === 'rym' ? rymProviders : [address.provider],
      types: [...new Set([address.referenceType, 'url'])],
      identifiers: [...urls, address.externalId],
      urls,
      discogs_key: discogs
        ? `${address.referenceType}/${address.externalId}`
        : null,
      artist_key: names?.[0],
      album_key: names?.[1],
    }
  })
  for (let start = 0; start < data.length; start += 250) {
    const rows = await tx.execute(sql`
      with addresses as (
        select * from jsonb_to_recordset(${JSON.stringify(data.slice(start, start + 250))}::jsonb)
          as x(key text, providers text[], types text[], identifiers text[], urls text[], discogs_key text, artist_key text, album_key text)
      ), discogs_addresses as (
        select media_item_id, reference_type, external_id, metadata, 'reference' as source
        from provider_reference where provider='discogs' and external_id ilike 'http%'
        union all
        select media_item_id, reference_type, external_id, null, 'override'
        from provider_reference_override where provider='discogs' and external_id ilike 'http%'
        union all
        select media_item_id, 'url', url, null, 'link' from external_link where provider='discogs'
      ), claims as (
        select x.key, p.media_item_id as id, p.provider, p.reference_type, p.external_id, p.metadata, 'reference' as source
        from addresses x join provider_reference p
          on p.reference_type = any(x.types) and p.external_id = any(x.identifiers) and p.provider = any(x.providers)
        union all
        select x.key, p.media_item_id, p.provider, p.reference_type, p.external_id, null, 'override'
        from addresses x join provider_reference_override p
          on p.reference_type = any(x.types) and p.external_id = any(x.identifiers) and p.provider = any(x.providers)
        union all
        select x.key, p.media_item_id, p.provider, 'url', p.url, null, 'link'
        from addresses x join external_link p on p.url = any(x.urls) and p.provider = any(x.providers)
        union all
        select x.key, p.media_item_id, 'discogs', p.reference_type, p.external_id, p.metadata, p.source
        from addresses x join discogs_addresses p on p.reference_type=any(x.types)
          and x.discogs_key=substring(lower(p.external_id) from '^https?://(?:www[.])?discogs[.]com/((?:master|release)/[0-9]+)(?:[-/?#]|$)')
        union all
        select x.key, p.album_media_item_id, 'lastfm', 'url', '', null, 'name'
        from addresses x join lastfm_album_link p using (artist_key, album_key)
        where p.source = 'manual' or (p.source = 'auto' and p.strategy in ('exact', 'normalized'))
      )
      select c.*, coalesce(m.metadata->>'legacyHidden' = 'true', false) as hidden
      from claims c left join media_item m on m.id = c.id and m.media_type = 'album'
      where m.id is not null or (c.source = 'name' and c.id is null)
    `)
    for (const claim of claimSchema.array().parse(rows.rows)) {
      const previous = claims.get(claim.key)
      if (previous) previous.push(claim)
      else claims.set(claim.key, [claim])
    }
  }
  return claims
}

export async function readPinnedSeriesAddressOwners(
  tx: Transaction,
  entries: readonly Entry[],
): Promise<Map<number, Result>> {
  const pinned = await readPinnedSeriesAddresses(entries)
  const empty = new Map<number, Result>(
    entries.map(({ member }) => [
      member.relationId,
      { owners: [], blocked: false },
    ]),
  )
  const addresses = [...pinned.values()].flatMap(({ evidence }) => evidence)
  if (!addresses.length) return empty
  const claims = await readClaims(tx, addresses)
  const ids = [
    ...new Set(
      [...claims.values()].flat().flatMap(({ id }) => (id ? [id] : [])),
    ),
  ]
  const rejections = await readAlbumMatchRejectionsForItems(tx, ids)
  const states = await readMusicBrainzCoreStates(tx, { mediaItemIds: ids })
  const references = ids.length
    ? await tx
        .select()
        .from(providerReference)
        .where(inArray(providerReference.mediaItemId, ids))
    : []
  const overrides = ids.length
    ? await tx
        .select()
        .from(providerReferenceOverride)
        .where(inArray(providerReferenceOverride.mediaItemId, ids))
        .orderBy(
          asc(providerReferenceOverride.createdAt),
          asc(providerReferenceOverride.id),
        )
    : []
  return new Map([
    ...empty,
    ...decidePinnedSeriesAddressOwners(pinned, claims, {
      rejections,
      states: states.media,
      references: byMediaItem(references),
      overrides: byMediaItem(overrides),
    }),
  ])
}

function byMediaItem<T extends { mediaItemId: string }>(rows: readonly T[]) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const group = groups.get(row.mediaItemId)
    if (group) group.push(row)
    else groups.set(row.mediaItemId, [row])
  }
  return groups
}

type AddressReference = {
  provider: string
  referenceType: string
  externalId: string
  metadata?: Record<string, unknown> | null
}

export function decidePinnedSeriesAddressOwners(
  pinned: ReadonlyMap<number, AddressedEntry>,
  claims: ReadonlyMap<string, Claim[]>,
  context: {
    rejections: ReadonlyMap<string, readonly RejectedAlbumIdentity[]>
    states: ReadonlyMap<string, MusicBrainzCoreState>
    references: ReadonlyMap<string, readonly AddressReference[]>
    overrides: ReadonlyMap<string, readonly AddressReference[]>
  },
) {
  const results = new Map<number, Result>()

  for (const [relationId, { evidence, groupId }] of pinned) {
    const owners = new Map<string, PinnedSeriesAddressEvidence[]>()
    let blocked = false
    for (const address of evidence) {
      const expected = normalizedAddress(address, address.externalId)
      if (expected === null) continue
      const storedAddress = (reference: {
        referenceType: string
        externalId: string
      }) =>
        (reference.referenceType === address.referenceType ||
          (reference.referenceType === 'url' &&
            /^https?:\/\//i.test(reference.externalId))) &&
        normalizedAddress(address, reference.externalId) === expected
      for (const claim of claims.get(keyFor(address)) ?? []) {
        if (
          claim.source !== 'name' &&
          !storedAddress({
            referenceType: claim.reference_type,
            externalId: claim.external_id,
          })
        )
          continue
        const id = claim.id
        if (!id) {
          blocked = true
          continue
        }
        const subjectRejections = context.rejections.get(id) ?? []
        const rejected = createAlbumMatchRejectionPredicate(
          claim.provider,
          subjectRejections,
        )
        const rejectedMb = createAlbumMatchRejectionPredicate(
          'musicbrainz',
          subjectRejections,
        )
        const rejectedCore = createAlbumMatchRejectionPredicate(
          coreProvider,
          subjectRejections,
        )
        const selected = context.overrides.get(id) ?? []
        const references = context.references.get(id) ?? []
        const accepted = references.filter(isAcceptedAlbumReference)
        const state = context.states.get(id)
        const providerChoices = effectiveReferenceOverrides(
          selected.filter(({ provider }) => provider === claim.provider),
        ).active
        // An older override cannot regain authority through its URL.
        if (claim.source === 'override' && !providerChoices.some(storedAddress))
          continue

        const scopedChoices = providerChoices.filter(
          ({ referenceType }) =>
            referenceType === address.referenceType ||
            referenceType === 'url' ||
            (address.provider === 'discogs' &&
              (referenceType === 'master' || referenceType === 'release')),
        )
        const mbChoices = effectiveReferenceOverrides(
          selected.filter(({ provider }) => provider === 'musicbrainz'),
        ).active
        const mbReferences = [
          ...accepted,
          ...(state?.evidence.identities ?? []),
        ].filter(
          ({ provider }) =>
            provider === 'musicbrainz' || provider === coreProvider,
        )
        const group = { referenceType: 'release-group', externalId: groupId }
        if (
          claim.hidden ||
          state?.status === 'dismissed' ||
          (claim.source === 'reference' &&
            !isAcceptedAlbumReference({ metadata: claim.metadata })) ||
          rejected(address) ||
          rejected({ referenceType: 'url', externalId: address.url }) ||
          rejectedMb(addressIdentity(address)) ||
          rejectedCore(addressIdentity(address)) ||
          rejectedMb(group) ||
          rejectedCore(group) ||
          (scopedChoices.length > 0 && !scopedChoices.some(storedAddress)) ||
          references.some(
            (reference) =>
              reference.provider === claim.provider &&
              storedAddress(reference) &&
              !isAcceptedAlbumReference(reference),
          ) ||
          (!scopedChoices.length &&
            accepted.some(
              (reference) =>
                reference.provider === claim.provider &&
                reference.referenceType === address.referenceType &&
                !storedAddress(reference),
            )) ||
          [group, addressIdentity(address)].some(
            ({ referenceType, externalId }) => {
              const matchingChoices = mbChoices.filter(
                (ref) => ref.referenceType === referenceType,
              )
              const candidates = matchingChoices.length
                ? matchingChoices
                : mbReferences.filter(
                    (ref) => ref.referenceType === referenceType,
                  )
              return candidates.some((ref) => {
                const mbid = albumReferenceAddress({
                  ...ref,
                  provider: 'musicbrainz',
                })
                return mbid !== null && mbid !== externalId
              })
            },
          )
        ) {
          blocked = true
          continue
        }
        const proof = owners.get(id)
        if (!proof) owners.set(id, [address])
        else if (!proof.includes(address)) proof.push(address)
      }
    }
    results.set(relationId, {
      owners: [...owners].map(([id, evidence]) => ({ id, evidence })),
      blocked: blocked || owners.size > 1,
    })
  }
  return results
}

function addressIdentity({
  scope,
  musicBrainzId,
}: PinnedSeriesAddressEvidence) {
  return { referenceType: scope, externalId: musicBrainzId }
}
