import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { z } from 'zod'
import { JsonValueSchema, type JsonValue } from '@repo/schemas/common'
import type { MediaPluginScrapeContext } from '@repo/media-plugin-sdk'
import { env } from '@/env'
import { isJsonRecord } from '@/lib/provider-normalizers'

type ByteRange = { offset: number; length: number }
type ReadObject = (
  key: string,
  limit: number,
  range?: ByteRange,
) => Promise<Uint8Array | null>
const catalogueStore = new AsyncLocalStorage<ReadObject>()
const maxIndexBytes = 4 * 1024 * 1024
const maxRecordBytes = 512 * 1024
const maxRecordJsonBytes = 1024 * 1024
const maxConcurrentReads = 4
const keysPerWindow = 256
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const offset = z.number().int().nonnegative().safe()
const length = z.number().int().positive().safe()
const manifestSchema = z.object({
  format: z.literal(1),
  revision: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
  snapshotDate: z.iso.date(),
  complete: z.boolean().optional(),
  lane: z
    .enum([
      'albums',
      'core-entities',
      'album-details',
      'album-edition-urls',
      'series-members',
    ])
    .optional(),
  // A pack holds consecutive shards. Each tuple identifies that shard's
  // sidecar and compressed members within its immutable pack.
  shards: z.record(
    z.string().regex(/^[0-9a-f]{3}$/),
    z.tuple([digest, offset, length, offset, length]),
  ),
})
const decoder = new TextDecoder('utf-8', { fatal: true })
type Manifest = z.infer<typeof manifestSchema>
type CatalogueRecord = Pick<Manifest, 'revision' | 'snapshotDate'> & {
  value: JsonValue
}
export type MusicBrainzCatalogueLane =
  | 'albums'
  | 'core-entities'
  | 'album-details'
  | 'album-edition-urls'
  | 'series-members'

class CatalogueCache<T> {
  private bytes = 0
  private readonly entries = new Map<string, { bytes: number; value: T }>()

  constructor(private readonly maxBytes: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  delete(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.bytes -= entry.bytes
    this.entries.delete(key)
  }

  set(key: string, value: T, bytes: number) {
    if (bytes > this.maxBytes) return
    this.delete(key)
    for (const [oldestKey, entry] of this.entries) {
      if (this.bytes + bytes <= this.maxBytes) break
      this.bytes -= entry.bytes
      this.entries.delete(oldestKey)
    }
    this.entries.set(key, { bytes, value })
    this.bytes += bytes
  }
}

export function withAlbumCatalogue<T>(reader: ReadObject, execute: () => T): T {
  return catalogueStore.run(reader, execute)
}

function directoryReader(directory: string): ReadObject {
  return async (key, limit, range) => {
    const file = await open(join(directory, key), 'r')
    try {
      const size = (await file.stat()).size
      const start = range?.offset ?? 0
      const bytes = range?.length ?? size
      if (bytes > limit || start + bytes > size) return null
      const data = Buffer.alloc(bytes)
      let read = 0
      while (read < bytes) {
        const next = await file.read(data, read, bytes - read, start + read)
        if (!next.bytesRead) return null
        read += next.bytesRead
      }
      return data
    } finally {
      await file.close()
    }
  }
}

function findRecordRange(index: Buffer, hash: string, dataLength: number) {
  // The packer sorts variable-length sidecar rows by their fixed-length hashes.
  // Seek to the row containing the midpoint without decoding the whole sidecar.
  let start = 0
  let end = index.length
  while (start < end) {
    const midpoint = start + Math.floor((end - start) / 2)
    const lineStart =
      midpoint === start ? start : index.lastIndexOf(10, midpoint - 1) + 1
    const lineEnd = index.indexOf(10, midpoint)
    if (lineEnd < 0 || lineEnd - lineStart < 68)
      throw new Error('Invalid MusicBrainz catalogue index row')
    const rowHash = index.toString('ascii', lineStart, lineStart + 64)
    if (rowHash < hash) start = lineEnd + 1
    else if (rowHash > hash) end = lineStart
    else {
      const range = /^\t(\d+)\t(\d+)$/.exec(
        index.toString('ascii', lineStart + 64, lineEnd),
      )
      const offset = Number(range?.[1])
      const length = Number(range?.[2])
      if (
        !Number.isSafeInteger(offset) ||
        length < 1 ||
        length > maxRecordBytes ||
        !Number.isSafeInteger(length) ||
        offset + length > dataLength
      )
        throw new Error('Invalid MusicBrainz catalogue record range')
      return { offset, length }
    }
  }
  return null
}

async function sharedRead<T>(
  pending: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(key)
  if (existing) return existing
  const reading = load()
  pending.set(key, reading)
  try {
    return await reading
  } finally {
    pending.delete(key)
  }
}

/** Pin one revision for a job and reuse immutable data across its batches. */
export function musicBrainzCatalogueBatchLookup(
  lane: MusicBrainzCatalogueLane = 'albums',
  options: {
    allowIncompleteForBenchmark?: boolean
    snapshot?: string
    expectedSnapshot?: string
  } = {},
):
  | ((keys: readonly string[]) => Promise<Map<string, CatalogueRecord>>)
  | undefined {
  const read =
    catalogueStore.getStore() ??
    (env.RUNTIME_KIND === 'node' && env.MUSICBRAINZ_CATALOGUE_DIRECTORY
      ? directoryReader(env.MUSICBRAINZ_CATALOGUE_DIRECTORY)
      : undefined)
  if (!read) return undefined

  const directory = lane === 'albums' ? '' : `${lane}/`
  const sidecars = new CatalogueCache<Buffer>(8 * 1024 * 1024)
  const records = new CatalogueCache<CatalogueRecord | null>(2 * 1024 * 1024)
  const pendingIndexes = new Map<string, Promise<Buffer>>()
  const pendingRecords = new Map<string, Promise<CatalogueRecord | null>>()
  const waitingReads: Array<() => void> = []
  let activeReads = 0
  let manifest: Promise<Manifest> | undefined

  async function readManifest(reader: ReadObject): Promise<Manifest> {
    const archive = options.snapshot
    if (
      archive &&
      ((lane !== 'album-details' && lane !== 'album-edition-urls') ||
        !/^\d{4}-\d{2}-\d{2}-[a-f0-9]{12}$/.test(archive))
    )
      throw new Error('Invalid MusicBrainz catalogue snapshot')
    const pointer = archive ? `snapshots/${archive}.json` : 'current.json'
    const bytes = await reader(`${directory}${pointer}`, 1024 * 1024)
    if (!bytes) throw new Error('MusicBrainz catalogue manifest is unavailable')
    const loaded = manifestSchema.parse(JSON.parse(decoder.decode(bytes)))
    if (
      options.expectedSnapshot &&
      (loaded.complete !== true ||
        /\d{4}-\d{2}-\d{2}-[a-f0-9]{12}(?=-|$)/.exec(loaded.revision)?.[0] !==
          options.expectedSnapshot ||
        !options.expectedSnapshot.startsWith(`${loaded.snapshotDate}-`))
    )
      throw new Error('Complete matching MusicBrainz catalogue required')
    if (lane === 'series-members' && (loaded.lane !== lane || !loaded.complete))
      throw new Error('Complete MusicBrainz series catalogue required')
    if (
      lane === 'album-edition-urls' &&
      (loaded.lane !== lane ||
        !loaded.complete ||
        (archive &&
          !loaded.revision.startsWith(`core-edition-urls-${archive}-v`)))
    )
      throw new Error(
        'Complete matching MusicBrainz edition URL catalogue required',
      )
    if (
      loaded.complete === false &&
      lane !== 'album-details' &&
      !options.allowIncompleteForBenchmark
    )
      throw new Error(
        'Incomplete MusicBrainz catalogues are ineligible for matching',
      )
    if ((loaded.lane || lane === 'album-details') && loaded.lane !== lane)
      throw new Error('Unexpected MusicBrainz catalogue lane')
    return loaded
  }

  async function readRange(
    reader: ReadObject,
    pack: string,
    limit: number,
    range: ByteRange,
  ) {
    if (activeReads >= maxConcurrentReads)
      await new Promise<void>((resolve) => waitingReads.push(resolve))
    else activeReads++
    try {
      const bytes = await reader(`${directory}packs/${pack}`, limit, range)
      if (bytes?.length !== range.length)
        throw new Error('MusicBrainz catalogue range is unavailable')
      return bytes
    } finally {
      const next = waitingReads.shift()
      if (next) next()
      else activeReads--
    }
  }

  async function readRecord(
    reader: ReadObject,
    current: Manifest,
    hash: string,
  ) {
    const cached = records.get(hash)
    if (cached !== undefined) return cached
    return sharedRead(pendingRecords, hash, async () => {
      const prefix = hash.slice(0, 3)
      const shard = current.shards[prefix]
      if (!shard) return null
      const [pack, indexStart, indexLength, dataStart, dataLength] = shard
      if (
        indexLength > maxIndexBytes ||
        !Number.isSafeInteger(indexStart + indexLength) ||
        !Number.isSafeInteger(dataStart + dataLength)
      )
        throw new Error('Invalid MusicBrainz catalogue shard range')
      const index =
        sidecars.get(prefix) ??
        (await sharedRead(pendingIndexes, prefix, async () => {
          const bytes = await readRange(reader, pack, maxIndexBytes, {
            offset: indexStart,
            length: indexLength,
          })
          const index = Buffer.from(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          )
          sidecars.set(prefix, index, index.length + 128)
          return index
        }))
      let range: ByteRange | null
      try {
        range = findRecordRange(index, hash, dataLength)
      } catch (error) {
        sidecars.delete(prefix)
        throw error
      }
      if (!range) {
        records.set(hash, null, 128)
        return null
      }
      const compressed = await readRange(reader, pack, maxRecordBytes, {
        offset: dataStart + range.offset,
        length: range.length,
      })
      const json = gunzipSync(compressed, {
        maxOutputLength: maxRecordJsonBytes,
      })
      const record = {
        revision: current.revision,
        snapshotDate: current.snapshotDate,
        value: JsonValueSchema.parse(JSON.parse(decoder.decode(json))),
      }
      records.set(hash, record, json.length + 128)
      return record
    })
  }

  return async (keys) => {
    const unique = [...new Set(keys.filter((key) => key.length <= 2048))]
    const results = new Map<string, CatalogueRecord>()
    if (unique.length === 0) return results
    const pinned = (manifest ??= readManifest(read))
    const current = await pinned.catch((error: unknown) => {
      if (manifest === pinned) manifest = undefined
      throw error
    })
    const groups = new Map<string, Array<{ key: string; hash: string }>>()
    for (const key of unique) {
      const hash = createHash('sha256').update(key).digest('hex')
      const prefix = hash.slice(0, 3)
      const group = groups.get(prefix)
      if (group) group.push({ key, hash })
      else groups.set(prefix, [{ key, hash }])
    }
    const grouped = [...groups.values()].flat()
    for (let start = 0; start < grouped.length; start += keysPerWindow) {
      const window = await Promise.allSettled(
        grouped
          .slice(start, start + keysPerWindow)
          .map(async ({ key, hash }) => {
            const record = await readRecord(read, current, hash)
            if (record) results.set(key, structuredClone(record))
          }),
      )
      const failed = window.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    }
    return results
  }
}

/** An unavailable reference uses the ordinary provider path for an album job. */
export function musicBrainzCatalogueLookup(
  lane: MusicBrainzCatalogueLane = 'albums',
): MediaPluginScrapeContext['lookupMusicBrainzCatalogue'] {
  const lookup = musicBrainzCatalogueBatchLookup(lane)
  if (!lookup) return undefined
  return async (key) => {
    try {
      return (await lookup([key])).get(key) ?? null
    } catch {
      return null
    }
  }
}

export function albumCatalogueContext(
  provider: string,
  metadata: Record<string, JsonValue> | null,
  artworkUrl: string | null,
): Pick<
  MediaPluginScrapeContext,
  'albumCatalogue' | 'lookupMusicBrainzCatalogue'
> {
  const projected = metadata?.[`plugin.${provider}.details`]
  const details = isJsonRecord(projected) ? projected : undefined
  const browse = isJsonRecord(metadata?.browse) ? metadata.browse : {}
  const scope = browse['plugin.discogs.ratingScope']
  const releaseId =
    typeof scope === 'string'
      ? /^(?:Main release|Release) ([1-9]\d*) only$/.exec(scope)?.[1]
      : undefined
  const groupId =
    typeof details?.url === 'string'
      ? /^https:\/\/musicbrainz\.org\/release-group\/([0-9a-f-]{36})$/i.exec(
          details.url,
        )?.[1]
      : undefined
  const tags = metadata?.['plugin.musicbrainz.tagEvidence']
  const coverage = metadata?.['plugin.musicbrainz.groupCoverage']
  return {
    albumCatalogue: {
      previousDetails:
        provider === 'musicbrainz' && groupId && Array.isArray(tags)
          ? { releaseGroupId: groupId, tags, ...(coverage && { coverage }) }
          : projected,
      hasArtwork: Boolean(artworkUrl?.trim()),
      hasDiscogsCommunity: [
        'ratingDiscogsValue',
        'ratingDiscogsVotes',
        'popularityDiscogs',
        'plugin.discogs.have',
        'plugin.discogs.want',
      ].every((key) => typeof browse[key] === 'number'),
      communityReleaseId: releaseId,
    },
    lookupMusicBrainzCatalogue: musicBrainzCatalogueLookup(),
  }
}
