import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { JsonValueSchema, type JsonValue } from '@repo/schemas/common'
import {
  AlbumProviderDetailUrlSchema,
  AlbumProviderDetailsSchema,
} from '@repo/schemas/album-provider-details'
import type { MusicBrainzCoreAlbumData } from '@repo/schemas/musicbrainz-core-album-data'
import {
  musicBrainzCatalogueBatchLookup,
  musicBrainzCatalogueLookup,
} from './album-catalogue'
import { readAlbumProviderDetails } from '@/lib/album-provider-details'
import { isJsonRecord } from '@/lib/provider-normalizers'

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

function detailLinks(items: JsonValue[]) {
  return items.flatMap((item) => {
    if (!isJsonRecord(item)) return []
    const target = item.direction === 'backward' ? item.entity0 : item.entity1
    if (
      !isJsonRecord(target) ||
      target.kind !== 'url' ||
      !isJsonRecord(target.raw)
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
    pin ? { detailSnapshot: pin } : {},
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
