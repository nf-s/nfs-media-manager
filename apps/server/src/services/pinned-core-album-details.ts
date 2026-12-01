import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { JsonValueSchema, type JsonValue } from '@repo/schemas/common'
import {
  AlbumProviderDetailUrlSchema,
  AlbumProviderDetailsSchema,
} from '@repo/schemas/album-provider-details'
import type { MusicBrainzCoreAlbumData } from '@repo/schemas/musicbrainz-core-album-data'
import {
  CoreAlbumAddressSchema,
  type MusicBrainzCoreAlbumPin,
} from '@repo/schemas/musicbrainz-core'
import {
  musicBrainzCatalogueBatchLookup,
  musicBrainzCatalogueLookup,
} from './album-catalogue'
import { readAlbumProviderDetails } from '@/lib/album-provider-details'
import { albumLink } from '@/lib/music-provider-discoveries'
import { isJsonRecord } from '@/lib/provider-normalizers'
import { DiscogsReferenceIdSchema } from '@/plugins/builtin/album-provider-helpers'

const indexSchema = z.object({
  kind: z.enum(['edition', 'group']),
  id: z.uuid(),
  groupId: z.uuid().optional(),
  title: z.string(),
  artist: z.string().nullable().optional(),
  editionCount: z.int().nonnegative().optional(),
  sections: z.record(
    z.string().regex(/^[a-z]+$/),
    z.number().int().nonnegative(),
  ),
})
const pageSchema = z.object({
  kind: z.enum(['edition', 'group']),
  id: z.uuid(),
  section: z.string(),
  page: z.number().int(),
  pages: z.number().int(),
  items: z.array(JsonValueSchema),
})
const editionSummary = z.object({
  id: z.uuid(),
  title: z.string(),
  raw: z.object({ comment: z.string().nullable().optional() }).optional(),
})
const absent = () =>
  new HTTPException(404, {
    message:
      'No data for that release in the requested MusicBrainz Core snapshot',
  })
const mismatch = () =>
  new HTTPException(409, {
    message: 'The requested MusicBrainz Core snapshot is unavailable',
  })
function sourcePin(revision: string) {
  return /(\d{4}-\d{2}-\d{2}-[a-f0-9]{12})(?:-|$)/.exec(revision)?.[1]
}
type Options = {
  releaseId?: string
  revision?: string
  snapshotDate?: string
  page: number
}
function matchesPin(
  row: { revision: string; snapshotDate: string },
  options: Options,
) {
  if (options.snapshotDate && row.snapshotDate !== options.snapshotDate)
    return false
  if (!options.revision || options.revision === row.revision) return true
  const original = sourcePin(options.revision)
  return !!original && original === sourcePin(row.revision)
}

function detailLinks(items: JsonValue[], activeOnly = false) {
  return items.flatMap((item) => {
    if (!isJsonRecord(item)) return []
    const target = item.direction === 'backward' ? item.entity0 : item.entity1
    if (
      !isJsonRecord(target) ||
      target.kind !== 'url' ||
      !isJsonRecord(target.raw) ||
      (activeOnly && isJsonRecord(item.link) && item.link.ended === true)
    )
      return []
    const checked = AlbumProviderDetailUrlSchema.safeParse(target.raw.url)
    if (!checked.success) return []
    const relation =
      isJsonRecord(item.type) && typeof item.type.name === 'string'
        ? item.type.name
        : 'Source'
    return [{ label: relation, url: checked.data }]
  })
}

const compactRelations = z.object({
  id: z.uuid(),
  relations: z.array(z.unknown()).optional(),
})
const compactUrl = z.object({
  type: z.string(),
  'target-type': z.literal('url'),
  ended: z.literal(false).optional(),
  url: z.object({ resource: AlbumProviderDetailUrlSchema }),
})

/** Normalize active URL relationships from an already verified compact entity. */
export function compactAlbumAddressRelationships(relations: unknown) {
  if (!Array.isArray(relations)) return []
  return relations.flatMap((raw) => {
    const relation = compactUrl.safeParse(raw).data
    return relation
      ? [{ label: relation.type, url: relation.url.resource }]
      : []
  })
}
const pinnedEditionUrls = z.object({
  kind: z.literal('edition-urls'),
  id: z.uuid(),
  canonicalId: z.uuid(),
  groupId: z.uuid(),
  addresses: z
    .array(
      CoreAlbumAddressSchema.omit({ scope: true, musicBrainzId: true }).extend({
        service: z.enum(['discogs', 'lastfm', 'rym']),
        url: AlbumProviderDetailUrlSchema,
        relationship: z.string().min(1),
      }),
    )
    .min(1)
    .max(100),
})

function editionStreamingLink({ label, url }: { label: string; url: string }) {
  const host = new URL(url).hostname
  return (
    (label === 'free streaming' && host === 'open.spotify.com') ||
    (label === 'streaming' && ['tidal.com', 'listen.tidal.com'].includes(host))
  )
}

function albumProjectionSnapshot(pin: MusicBrainzCoreAlbumPin) {
  const revision = sourcePin(pin.revision)
  const mirror = pin.mirrorCommit
    ? `${pin.snapshotDate}-${pin.mirrorCommit.slice(0, 12).toLowerCase()}`
    : undefined
  return revision && mirror && revision !== mirror ? null : (revision ?? mirror)
}

/** Validate an edition URL record from a pin-aligned lookup or batch. */
export function pinnedEditionUrlAddresses(
  pin: MusicBrainzCoreAlbumPin,
  row?: { value: unknown; revision: string; snapshotDate: string },
) {
  const snapshot = albumProjectionSnapshot(pin)
  if (
    !pin.releaseId ||
    !snapshot ||
    row?.snapshotDate !== pin.snapshotDate ||
    sourcePin(row.revision) !== snapshot
  )
    return
  const projection = pinnedEditionUrls.safeParse(row.value).data
  if (projection?.id !== pin.releaseId || projection.groupId !== pin.groupId)
    return
  if (
    projection.addresses.some((address) => {
      const native = albumLink(address.url, 0, address.relationship)
      return (
        native?.provider !== address.service ||
        native.referenceType !== address.referenceType ||
        native.externalId !== address.externalId ||
        (address.service === 'discogs' &&
          (address.referenceType !== 'release' ||
            address.relationship !== 'discogs' ||
            !DiscogsReferenceIdSchema.safeParse(address.externalId).success))
      )
    })
  )
    return
  return projection.addresses
}

/** Only use the selected edition. Group data is addressed separately. */
export async function readPinnedAlbumRelationships(
  pin: MusicBrainzCoreAlbumPin,
) {
  const lookup = musicBrainzCatalogueLookup()
  const snapshot = albumProjectionSnapshot(pin)
  if (snapshot === null) return { group: [], edition: [] }
  const options = { ...pin, revision: snapshot ?? pin.revision, page: 1 }
  const editionLinks = snapshot
    ? musicBrainzCatalogueBatchLookup('album-edition-urls', { snapshot })
    : undefined
  const expanded = musicBrainzCatalogueBatchLookup(
    'album-details',
    snapshot ? { snapshot } : {},
  )
  async function read(kind: 'group' | 'edition', id: string) {
    const key = `${kind}:${id}`
    const [row, savedRows] = await Promise.all([
      lookup?.(key).catch(() => undefined),
      kind === 'edition'
        ? editionLinks?.([key]).catch(() => undefined)
        : undefined,
    ])
    const projected = pinnedEditionUrlAddresses(pin, savedRows?.get(key))?.map(
      ({ relationship, url }) => ({ label: relationship, url }),
    )
    const pack =
      row &&
      matchesPin(row, options) &&
      isJsonRecord(row.value) &&
      row.value.kind === kind
        ? row.value
        : undefined
    const compact =
      pack && (kind === 'group' || pack.groupId === pin.groupId)
        ? compactRelations.safeParse(pack[kind]).data
        : undefined
    const compactLinks =
      compact?.id === id
        ? compactAlbumAddressRelationships(compact.relations)
        : []
    const links = projected
      ? [...projected, ...compactLinks.filter(editionStreamingLink)]
      : compactLinks
    // The compact release-group record includes all its URL relationships.
    // The edition URL lane supplies the other services, so the compact edition completes it.
    if (!expanded || (compact?.id === id && (kind === 'group' || projected)))
      return links
    const entry = (await expanded([key]).catch(() => undefined))?.get(key)
    const index = indexSchema.safeParse(entry?.value).data
    const count = index?.sections.relationships ?? 0
    if (
      !entry ||
      !matchesPin(entry, options) ||
      index?.kind !== kind ||
      index.id !== id ||
      (kind === 'edition' && index.groupId !== pin.groupId) ||
      count < 1 ||
      count > 8
    )
      return links
    const keys = Array.from(
      { length: count },
      (_, i) => `${key}:relationships:${i + 1}`,
    )
    const pages = await expanded(keys).catch(() => undefined)
    const items: JsonValue[] = []
    for (const [i, pageKey] of keys.entries()) {
      const source = pages?.get(pageKey)
      const parsed = pageSchema.safeParse(source?.value).data
      if (
        !source ||
        !matchesPin(source, options) ||
        !parsed ||
        parsed.id !== id ||
        parsed.kind !== kind ||
        parsed.section !== 'relationships' ||
        parsed.page !== i + 1 ||
        parsed.pages !== count
      )
        return links
      items.push(...parsed.items)
    }
    const expandedLinks = detailLinks(items, true)
    return [
      ...links,
      ...(projected
        ? expandedLinks.filter(editionStreamingLink)
        : expandedLinks),
    ]
  }
  const [group, edition] = await Promise.all([
    read('group', pin.groupId),
    pin.releaseId ? read('edition', pin.releaseId) : [],
  ])
  return { group, edition }
}

type DetailIdentity = {
  kind: 'group' | 'edition'
  id: string
  groupId?: string
  title?: string
  artist?: string | null
  editionCount?: number
}

const referenceCreditSchema = z.array(
  z.object({
    name: z.string().nullish(),
    joinphrase: z.string().nullish(),
    artist: z.object({ name: z.string().nullish() }).nullish(),
  }),
)

function referenceArtist(row: Record<string, JsonValue> | undefined) {
  const credits = referenceCreditSchema.safeParse(row?.['artist-credit']).data
  return credits
    ?.map(({ name, joinphrase, artist }, index) => {
      const creditedName = name?.trim() ? name : artist?.name
      if (!creditedName) return ''
      return (
        creditedName + (joinphrase ?? (index < credits.length - 1 ? ', ' : ''))
      )
    })
    .join('')
    .trim()
}

function displayDetails(
  group: JsonValue | undefined,
  links: { label: string; url: string }[],
  identity: DetailIdentity,
) {
  const native = readAlbumProviderDetails('musicbrainz', group)
  const merged = new Map<string, { label: string; url: string }>()
  const edition = identity.kind === 'edition'
  const facts = edition ? [] : (native?.facts ?? [])
  const title =
    identity.title?.trim() ||
    facts.find(({ label }) => label === 'Source title')?.value
  const artist =
    identity.artist?.trim() ||
    (!edition
      ? referenceArtist(isJsonRecord(group) ? group : undefined)
      : undefined) ||
    facts.find(({ label }) => label === 'Source artists')?.value
  const inherited = (native?.links ?? []).map((link) =>
    edition ? { ...link, label: 'Release group · ' + link.label } : link,
  )
  for (const link of [...inherited, ...links]) {
    merged.set(JSON.stringify([link.label, link.url]), {
      ...link,
      label: link.label + ' · ' + new URL(link.url).hostname,
    })
  }
  return AlbumProviderDetailsSchema.parse({
    ...(edition ? {} : native),
    provider: 'musicbrainz-core',
    url:
      'https://musicbrainz.org/' +
      (edition ? 'release/' : 'release-group/') +
      identity.id,
    links: [...merged.values()],
    facts: [
      ...(title ? [{ label: 'Source title', value: title }] : []),
      ...(artist ? [{ label: 'Source artists', value: artist }] : []),
      ...facts.filter(
        ({ label }) => label !== 'Source title' && label !== 'Source artists',
      ),
      ...(edition ? [{ label: 'Edition ID', value: identity.id }] : []),
      { label: 'Release group ID', value: identity.groupId ?? identity.id },
      ...(identity.editionCount !== undefined
        ? [{ label: 'Edition count', value: String(identity.editionCount) }]
        : []),
    ],
  })
}

export async function readPinnedCoreAlbumDetails(
  groupId: string,
  options: Options,
): Promise<MusicBrainzCoreAlbumData> {
  const { releaseId, page } = options
  const lookup = musicBrainzCatalogueLookup()
  const pin = options.revision && sourcePin(options.revision)
  const read = musicBrainzCatalogueBatchLookup(
    'album-details',
    pin ? { snapshot: pin } : {},
  )
  const groupKey = 'group:' + groupId,
    selectedKey = releaseId ? 'edition:' + releaseId : groupKey
  // A missing optional rich pack still leaves the matching record available. A
  // missing page of a published pack is an error rather than partial evidence.
  const [native, records] = await Promise.all([
    lookup?.(groupKey),
    read?.([groupKey, selectedKey]).catch(() => undefined),
  ])
  const groupRow =
    native &&
    matchesPin(native, options) &&
    isJsonRecord(native.value) &&
    native.value.kind === 'group' &&
    isJsonRecord(native.value.group)
      ? native.value.group
      : undefined
  const raw = records?.get(selectedKey),
    rawGroup = records?.get(groupKey)
  const selected = indexSchema.safeParse(raw?.value).data,
    group = indexSchema.safeParse(rawGroup?.value).data
  if (
    !read ||
    !raw ||
    !rawGroup ||
    !selected ||
    !group ||
    !matchesPin(raw, options)
  ) {
    if (!native || !groupRow) throw native ? mismatch() : absent()
    const edition = releaseId ? await lookup?.('edition:' + releaseId) : null
    if (
      releaseId &&
      (!edition ||
        !matchesPin(edition, options) ||
        !isJsonRecord(edition.value) ||
        edition.value.kind !== 'edition' ||
        edition.value.groupId !== groupRow.id)
    )
      throw absent()
    if (page !== 1) throw absent()
    const editionRow =
      edition &&
      isJsonRecord(edition.value) &&
      isJsonRecord(edition.value.edition)
        ? edition.value.edition
        : undefined
    const identity: DetailIdentity =
      releaseId && editionRow
        ? {
            kind: 'edition',
            id: typeof editionRow.id === 'string' ? editionRow.id : releaseId,
            groupId: typeof groupRow.id === 'string' ? groupRow.id : groupId,
            title:
              typeof editionRow.title === 'string'
                ? editionRow.title
                : undefined,
            artist: referenceArtist(editionRow),
          }
        : {
            kind: 'group',
            id: typeof groupRow.id === 'string' ? groupRow.id : groupId,
            title:
              typeof groupRow.title === 'string' ? groupRow.title : undefined,
          }
    return {
      groupId,
      releaseId,
      revision: native.revision,
      snapshotDate: native.snapshotDate,
      record: edition ? { group: groupRow, edition: edition.value } : groupRow,
      details: displayDetails(groupRow, [], identity),
      editions: [],
      nextPage: null,
      detailCoverage: 'reference-record',
    }
  }
  if (
    group.kind !== 'group' ||
    (releaseId
      ? selected.kind !== 'edition' || selected.groupId !== group.id
      : selected.kind !== 'group')
  )
    throw absent()
  const sections = Object.entries(selected.sections)
  const total = Math.max(
    1,
    sections.reduce((n, [, count]) => n + count, 0),
  )
  if (page > total) throw absent()
  let position = page
  const section = sections.find(([, count]) => {
    if (position <= count) return true
    position -= count
    return false
  })?.[0]
  const key = (
    owner: z.infer<typeof indexSchema>,
    section: string,
    n: number,
  ) => [owner.kind, owner.id, section, n].join(':')
  const currentKey = section ? key(selected, section, position) : undefined
  const editionsKey =
    !releaseId && group.sections.editions
      ? key(group, 'editions', 1)
      : undefined
  const relationshipsKey = selected.sections.relationships
    ? key(selected, 'relationships', 1)
    : undefined
  const wanted = [
    ...new Set(
      [currentKey, editionsKey, relationshipsKey].filter(
        (v): v is string => !!v,
      ),
    ),
  ]
  const pages = await read(wanted)
  const values = new Map(
    wanted.map((k) => {
      const result = pageSchema.safeParse(pages.get(k)?.value)
      if (
        !result.success ||
        [
          result.data.kind,
          result.data.id,
          result.data.section,
          result.data.page,
        ].join(':') !== k
      )
        throw new HTTPException(503, {
          message: 'Album data page unavailable in the pinned catalogue',
        })
      return [k, result.data]
    }),
  )
  const current = currentKey ? values.get(currentKey) : undefined
  const editionItems =
    current?.section === 'editions'
      ? current.items
      : editionsKey
        ? values.get(editionsKey)?.items
        : []
  const editions = (editionItems ?? []).flatMap((item) => {
    const entry = editionSummary.safeParse(item).data
    return entry
      ? [
          {
            id: entry.id,
            title: entry.title,
            disambiguation: entry.raw?.comment ?? undefined,
          },
        ]
      : []
  })
  const links = detailLinks([
    ...(relationshipsKey ? (values.get(relationshipsKey)?.items ?? []) : []),
    ...(current?.section === 'relationships' ? current.items : []),
  ])
  const aligned =
    native &&
    matchesPin(native, {
      revision: raw.revision,
      snapshotDate: raw.snapshotDate,
      page: 1,
    })
      ? groupRow
      : undefined
  const items = current?.items.map((item) => {
    if (
      !isJsonRecord(item) ||
      !isJsonRecord(item.fragment) ||
      typeof item.fragment.base64 !== 'string'
    )
      return item
    return {
      ...item,
      text: Buffer.from(item.fragment.base64, 'base64').toString('utf8'),
    }
  })
  return {
    groupId: group.id,
    releaseId: releaseId ? selected.id : undefined,
    revision: raw.revision,
    snapshotDate: raw.snapshotDate,
    details: displayDetails(aligned, links, selected),
    record: {
      index: raw.value,
      ...(current && items
        ? {
            section: current.section,
            page: current.page,
            pages: current.pages,
            items,
          }
        : {}),
    },
    editions,
    nextPage: page < total ? page + 1 : null,
    detailCoverage: 'expanded',
  }
}
