import { JsonValueSchema, type JsonValue } from '@repo/media-plugin-sdk'
import { decompress } from 'fzstd'
import {
  parquetMetadataAsync,
  parquetReadObjects,
  type AsyncBuffer,
  type Compressors,
  type FileMetaData,
} from 'hyparquet/src/index.js'
import { z } from 'zod'
import { DiscogsRecordSchema } from '@/lib/album-provider-details'

export const discogsCatalogueSnapshot = {
  provider: 'discogs',
  snapshotDate: '2026-11-01',
  revision: '5089b90a286d618013773dfde0b82a5235760a2a',
}

const origin = `https://huggingface.co/datasets/tompipe/discogs/resolve/${discogsCatalogueSnapshot.revision}/`
const codeRevision = '0a69e566fc754c821b9f8d6eebb9a33e2b4355fe'
const codeOrigin = `https://huggingface.co/datasets/tompipe/discogs-tagindex/resolve/${codeRevision}/tagindex/codes`
const codeIndexBytes = 66_708
const codeIndexDigest =
  'cf5c1e8300b302a3433ad5876409fadcb02ff50519ccf88cf2f4f8c106dab5fb'
const codeStoreBytes = 115_092_948
const codePageLimit = 20 * 1024
const codeIndexedPageLimit = 48 * 1024
const indexLimit = 32 * 1024
const footerLimit = 4 * 1024 * 1024
const rowGroupLimit = 4 * 1024 * 1024
const rawRecordLimit = 256 * 1024
const compressors: Compressors = {
  ZSTD(input, size) {
    if (size > rowGroupLimit)
      throw new Error('Discogs catalogue page is too large.')
    return decompress(input, new Uint8Array(size))
  },
}

const idSchema = z.number().int().positive().safe()
const integerSchema = z.number().int().nonnegative().safe()
const text = z.string().nullish()
const artistSchema = z.object({ artist_id: idSchema, name: z.string().min(1) })
const creditSchema = z.object({
  artist_id: integerSchema.nullish(),
  name: z.string().min(1),
  role: text,
  tracks: text,
})
const trackSchema = z.object({
  track_idx: integerSchema,
  parent_idx: integerSchema.nullish(),
  title: z.string(),
  position: text,
  duration: text,
  extraartists: z.array(creditSchema),
})
const commonSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  artists: z.array(artistSchema).min(1),
  notes: text,
  genres: z.array(z.string()).nullish(),
  styles: z.array(z.string()).nullish(),
})
const masterSchema = commonSchema.extend({
  main_release: idSchema,
  year: integerSchema.nullish(),
})
const releaseSchema = commonSchema.extend({
  country: text,
  released: text,
  master_id: integerSchema.nullish(),
  labels: z.array(
    z.object({
      label_id: integerSchema.nullish(),
      name: z.string().min(1),
      catno: text,
    }),
  ),
  formats: z.array(
    z.object({
      name: z.string().min(1),
      qty: text,
      text,
      descriptions: z.array(z.string()).nullish(),
    }),
  ),
  companies: z.array(
    z.object({
      company_id: integerSchema.nullish(),
      name: z.string().min(1),
      catno: text,
      entity_type_name: text,
    }),
  ),
  extraartists: z.array(creditSchema),
  tracks: z.array(trackSchema),
})
const shardSchema = z.object({
  shard: z.string().regex(/^data\/(?:masters|releases)\/full-\d{5}\.parquet$/),
  min_id: idSchema,
  max_id: idSchema,
  rows: z.bigint().positive().max(100_000n),
  row_groups: z.number().int().positive().max(1000),
  bytes: z.bigint().positive().max(32_000_000n),
})

type DiscogsCatalogueKind = 'master' | 'release'
type Shard = z.infer<typeof shardSchema>
type Track = z.infer<typeof trackSchema>
type DiscogsRecord = z.infer<typeof DiscogsRecordSchema>

export interface DiscogsCatalogueRecord {
  kind: DiscogsCatalogueKind
  id: string
  sourceUrl: string
  rowGroup: number
  raw: JsonValue
  record: DiscogsRecord
}

const shardIndexes = new Map<DiscogsCatalogueKind, Shard[]>()
const fileMetadata = new Map<string, FileMetaData>()
const cachedRecords = new Map<string, DiscogsCatalogueRecord>()
type CodePage = { firstKey: number; offset: number; size: number }
let codePages: CodePage[] | undefined

function remember<K, V>(cache: Map<K, V>, key: K, value: V, max: number) {
  cache.delete(key)
  const oldest = cache.keys().next()
  if (cache.size >= max && !oldest.done) cache.delete(oldest.value)
  cache.set(key, value)
  return value
}

async function readBounded(response: Response, limit: number) {
  const buffer = new Uint8Array(limit)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Discogs catalogue returned an empty body.')
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return buffer.buffer.slice(0, size)
      if (size + next.value.byteLength > limit) {
        await reader.cancel()
        throw new Error('Discogs catalogue exceeded the read limit.')
      }
      buffer.set(next.value, size)
      size += next.value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
}

async function readRange(
  url: string,
  start: number,
  end: number,
  total: number,
  signal: AbortSignal,
) {
  const length = end - start
  // Hugging Face signs Xet CDN redirects for a specific byte range.
  const interval = `${start}-${end - 1}`
  const response = await fetch(`${url}?download=true&range=${interval}`, {
    credentials: 'omit',
    signal,
    headers: { Range: `bytes=${interval}` },
  })
  if (
    response.status !== 206 ||
    response.headers.get('content-range') !== `bytes ${interval}/${total}`
  ) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Discogs catalogue returned an unexpected range.')
  }
  const result = await readBounded(response, length)
  if (result.byteLength !== length)
    throw new Error('Discogs catalogue returned a truncated range.')
  return result
}

async function readCodePages(signal: AbortSignal) {
  if (codePages) return codePages
  const response = await fetch(`${codeOrigin}.idx`, {
    signal,
    credentials: 'omit',
  })
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Discogs barcode index is unavailable.')
  }
  const data = await readBounded(response, codeIndexBytes)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  if (
    data.byteLength !== codeIndexBytes ||
    [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') !==
      codeIndexDigest
  )
    throw new Error('Discogs barcode index does not match the pinned revision.')
  const view = new DataView(data)
  if (view.getUint32(0, false) !== 0x44544958 || view.getUint32(4, true) !== 1)
    throw new Error('Discogs barcode index format is unexpected.')
  const count = view.getUint32(8, true)
  const firstKeyOffset = 20
  const lengthsOffset = firstKeyOffset + count * 4
  if (lengthsOffset + count * 4 !== data.byteLength)
    throw new Error('Discogs barcode index is truncated.')

  const pages: CodePage[] = []
  let offset = 0
  let previousKey = 0
  for (let i = 0; i < count; i += 1) {
    const firstKey = view.getUint32(firstKeyOffset + i * 4, true)
    const size = view.getUint32(lengthsOffset + i * 4, true)
    if (firstKey < previousKey || size < 1 || size > codeIndexedPageLimit)
      throw new Error('Discogs barcode index has invalid page boundaries.')
    pages.push({ firstKey, offset, size })
    previousKey = firstKey
    offset += size
  }
  if (offset !== codeStoreBytes)
    throw new Error('Discogs barcode index points outside the catalogue.')
  codePages = pages
  return pages
}

function codePageIds(
  compressed: ArrayBuffer,
  firstKey: number,
  wantedKey: number,
) {
  const view = new DataView(compressed)
  // The pinned pages use one Zstandard frame with a two-byte content size.
  if (view.getUint32(0, true) !== 0xfd2fb528 || view.getUint8(4) !== 0x60)
    throw new Error('Discogs barcode page format is unexpected.')
  const size = view.getUint16(5, true) + 256
  if (size > codePageLimit)
    throw new Error('Discogs barcode page is too large.')
  const data = decompress(new Uint8Array(compressed), new Uint8Array(size))
  let cursor = 0
  function readInteger(limit: number) {
    let value = 0
    for (let octet = 0; octet < 5 && cursor < limit; octet += 1) {
      const byte = data[cursor]
      if (byte === undefined) break
      cursor += 1
      value += (byte & 0x7f) * 128 ** octet
      if (byte < 0x80 && value <= 0xffffffff) return value
    }
    throw new Error('Discogs barcode page contains an invalid integer.')
  }
  const ids: number[] = []
  let key = firstKey
  while (cursor < data.byteLength) {
    key += readInteger(data.byteLength)
    const length = readInteger(data.byteLength)
    const end = cursor + length
    if (end > data.byteLength || key > 0xffffffff)
      throw new Error('Discogs barcode page has an invalid record.')
    if (key > wantedKey) break
    if (key === wantedKey) {
      const count = readInteger(end)
      let id = 0
      for (let i = 0; i < count; i += 1) {
        const distance = readInteger(end)
        id += distance
        if (!distance || id > 0xffffffff)
          throw new Error('Discogs barcode page has invalid release IDs.')
        ids.push(id)
      }
      if (cursor !== end)
        throw new Error('Discogs barcode page has an invalid posting length.')
    }
    cursor = end
  }
  return ids
}

export async function readDiscogsBarcodeCatalogue(
  barcode: string,
  signal: AbortSignal,
) {
  if (!/^\d{8,14}$/.test(barcode) || signal.aborted) return undefined
  const key = [...barcode].reduce(
    (hash, char) => Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0,
    0x811c9dc5,
  )
  try {
    const pages = await readCodePages(signal)
    // A posting may start inside the previous page and continue across equal first keys.
    const boundary = pages.findIndex((page) => page.firstKey >= key)
    const start = boundary < 0 ? pages.length - 1 : Math.max(0, boundary - 1)
    const selected = pages
      .slice(start, start + 4)
      .filter((page) => page.firstKey <= key)
    if (
      !selected.length ||
      selected.length > 3 ||
      selected.some((page) => page.size > codePageLimit)
    )
      return undefined
    const sourceUrl = `${codeOrigin}.bin`
    const ids = new Set<number>()
    for (const page of selected) {
      const data = await readRange(
        sourceUrl,
        page.offset,
        page.offset + page.size,
        codeStoreBytes,
        signal,
      )
      for (const id of codePageIds(data, page.firstKey, key)) ids.add(id)
    }
    return {
      provider: 'discogs',
      snapshotDate: discogsCatalogueSnapshot.snapshotDate,
      revision: codeRevision,
      sourceUrl,
      releaseIds: [...ids].map(String),
    }
  } catch {
    return undefined
  }
}

async function readShardIndex(kind: DiscogsCatalogueKind, signal: AbortSignal) {
  const cached = shardIndexes.get(kind)
  if (cached) return cached
  const url = `${origin}index/${kind}s_full.parquet`
  const response = await fetch(url, { signal, credentials: 'omit' })
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Discogs catalogue index is unavailable.')
  }
  const file = await readBounded(response, indexLimit)
  const metadata = await parquetMetadataAsync(file)
  if (
    metadata.num_rows > 1000n ||
    metadata.row_groups.length !== 1 ||
    metadata.row_groups.some(
      (group) => group.total_byte_size > BigInt(indexLimit * 4),
    )
  )
    throw new Error('Discogs catalogue index exceeds its layout limits.')
  const rows: unknown = await parquetReadObjects({
    file,
    metadata,
    compressors,
  })
  const shards = z.array(shardSchema).parse(rows)
  let previousId = 0
  for (const shard of shards) {
    if (
      !shard.shard.startsWith(`data/${kind}s/`) ||
      shard.min_id <= previousId ||
      shard.min_id > shard.max_id
    )
      throw new Error('Discogs catalogue index has invalid shard boundaries.')
    previousId = shard.max_id
  }
  return remember(shardIndexes, kind, shards, 2)
}

function remoteShard(shard: Shard, signal: AbortSignal): AsyncBuffer {
  const byteLength = Number(shard.bytes)
  let requests = 0
  let transferred = 0
  return {
    byteLength,
    async slice(start, end = byteLength) {
      const length = end - start
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end > byteLength ||
        length <= 0 ||
        ++requests > 8 ||
        (transferred += length) > footerLimit + rowGroupLimit
      )
        throw new Error('Discogs catalogue exceeded its range budget.')

      return readRange(
        `${origin}${shard.shard}`,
        start,
        end,
        byteLength,
        signal,
      )
    },
  }
}

function selectGroup(metadata: FileMetaData, id: number) {
  let rowStart = 0
  for (const [rowGroup, group] of metadata.row_groups.entries()) {
    const stats = group.columns.find(
      (column) => column.meta_data?.path_in_schema.join('.') === 'id',
    )?.meta_data?.statistics
    const rowEnd = rowStart + Number(group.num_rows)
    if (
      typeof stats?.min !== 'number' ||
      typeof stats.max !== 'number' ||
      stats.is_min_value_exact !== true ||
      stats.is_max_value_exact !== true ||
      group.num_rows < 1n ||
      group.num_rows > 120n
    )
      throw new Error('Discogs catalogue row group has invalid boundaries.')
    if (stats.min <= id && id <= stats.max) {
      if (group.total_byte_size > BigInt(rowGroupLimit))
        throw new Error('Discogs catalogue row group is too large.')
      return { rowGroup, rowStart, rowEnd }
    }
    rowStart = rowEnd
  }
}

function credit(artist: z.infer<typeof creditSchema>) {
  return {
    id: artist.artist_id ?? undefined,
    name: artist.name,
    role: artist.role ?? undefined,
    tracks: artist.tracks ?? undefined,
  }
}

function releaseTracks(tracks: Track[]) {
  const children = new Map<number, Track[]>()
  for (const track of tracks) {
    if (track.parent_idx == null) continue
    const siblings = children.get(track.parent_idx) ?? []
    siblings.push(track)
    children.set(track.parent_idx, siblings)
  }
  function trackFields(track: Track) {
    return {
      title: track.title.trim(),
      position: track.position ?? '',
      duration: track.duration ?? undefined,
      extraartists: track.extraartists.map(credit),
    }
  }
  return tracks
    .filter((track) => track.parent_idx == null)
    .map((track) => {
      const subtracks = children.get(track.track_idx)
      return {
        ...trackFields(track),
        type_: subtracks
          ? 'index'
          : track.position?.trim()
            ? 'track'
            : 'heading',
        sub_tracks: subtracks?.map((child) => ({
          ...trackFields(child),
          type_: 'track',
        })),
      }
    })
}

function mapRecord(kind: DiscogsCatalogueKind, raw: JsonValue) {
  const common = commonSchema.parse(raw)
  const record = {
    id: common.id,
    title: common.title,
    notes: common.notes ?? undefined,
    artists: common.artists.map(({ artist_id, name }) => ({
      id: artist_id,
      name,
    })),
    genres: common.genres?.filter(Boolean) ?? undefined,
    styles: common.styles?.filter(Boolean) ?? undefined,
  }
  if (kind === 'master') {
    const master = masterSchema.parse(raw)
    return DiscogsRecordSchema.parse({
      ...record,
      main_release: master.main_release,
      year: master.year ?? undefined,
    })
  }
  const release = releaseSchema.parse(raw)
  const year = /^([1-9]\d{3})(?:-|$)/.exec(release.released ?? '')?.[1]
  return DiscogsRecordSchema.parse({
    ...record,
    country: release.country ?? undefined,
    released: release.released ?? undefined,
    year: year ? Number(year) : undefined,
    master_id: release.master_id ?? undefined,
    labels: release.labels.map(({ label_id, name, catno }) => ({
      id: label_id || undefined,
      name,
      catno: catno ?? undefined,
    })),
    formats: release.formats.map((format) => ({
      name: format.name,
      qty: format.qty || undefined,
      descriptions: format.descriptions ?? undefined,
      text: format.text ?? undefined,
    })),
    companies: release.companies.map(
      ({ company_id, name, catno, entity_type_name }) => ({
        id: company_id || undefined,
        name,
        catno: catno ?? undefined,
        entity_type_name: entity_type_name ?? undefined,
      }),
    ),
    extraartists: release.extraartists.map(credit),
    tracklist: releaseTracks(release.tracks),
  })
}

const RawRecordSchema = z.record(z.string(), JsonValueSchema)

export async function readDiscogsCatalogue(
  kind: DiscogsCatalogueKind,
  id: string,
  signal: AbortSignal,
): Promise<DiscogsCatalogueRecord | undefined> {
  const numericId = idSchema.safeParse(Number(id))
  if (!numericId.success || signal.aborted) return undefined
  const recordKey = `${kind}:${id}`
  const cached = cachedRecords.get(recordKey)
  if (cached) return remember(cachedRecords, recordKey, cached, 16)

  try {
    const index = await readShardIndex(kind, signal)
    const shard = index.find(
      ({ min_id, max_id }) =>
        min_id <= numericId.data && numericId.data <= max_id,
    )
    if (!shard) return undefined
    const file = remoteShard(shard, signal)
    const cachedMetadata = fileMetadata.get(shard.shard)
    const metadata =
      cachedMetadata ??
      (await parquetMetadataAsync(file, { initialFetchSize: 8 }))
    if (
      metadata.num_rows !== shard.rows ||
      metadata.row_groups.length !== shard.row_groups
    )
      throw new Error('Discogs catalogue shard disagrees with its index.')
    remember(fileMetadata, shard.shard, metadata, 3)
    const span = selectGroup(metadata, numericId.data)
    if (!span) return undefined
    const rows: unknown[] = await parquetReadObjects({
      file,
      metadata,
      compressors,
      rowStart: span.rowStart,
      rowEnd: span.rowEnd,
    })
    const candidates = rows.filter(
      (row) =>
        z.object({ id: z.literal(numericId.data) }).safeParse(row).success,
    )
    if (candidates.length !== 1) return undefined
    const raw = RawRecordSchema.parse(candidates[0])
    if (JSON.stringify(raw).length > rawRecordLimit) return undefined
    const record = mapRecord(kind, raw)
    return remember(
      cachedRecords,
      recordKey,
      {
        kind,
        id,
        sourceUrl: `${origin}${shard.shard}`,
        rowGroup: span.rowGroup,
        raw,
        record,
      },
      16,
    )
  } catch {
    // The pinned mirror is optional. A miss or failed read uses the existing API path.
    return undefined
  }
}
