import { AsyncLocalStorage } from 'node:async_hooks'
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
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const offset = z.number().int().nonnegative().safe()
const length = z.number().int().positive().safe()
const manifestSchema = z.object({
  format: z.literal(1),
  revision: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
  snapshotDate: z.iso.date(),
  // A pack holds consecutive shards. Each tuple identifies that shard's
  // sidecar and compressed members within its immutable pack.
  shards: z.record(
    z.string().regex(/^[0-9a-f]{3}$/),
    z.tuple([digest, offset, length, offset, length]),
  ),
})
const decoder = new TextDecoder('utf-8', { fatal: true })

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

/** Keep one revision for the entire album lookup, including its candidate and edition reads. */
export function musicBrainzCatalogueLookup(): MediaPluginScrapeContext['lookupMusicBrainzCatalogue'] {
  const read =
    catalogueStore.getStore() ??
    (env.RUNTIME_KIND === 'node' && env.MUSICBRAINZ_CATALOGUE_DIRECTORY
      ? directoryReader(env.MUSICBRAINZ_CATALOGUE_DIRECTORY)
      : undefined)
  if (!read) return undefined
  async function readManifest(reader: ReadObject) {
    const bytes = await reader('current.json', 1024 * 1024)
    return bytes
      ? manifestSchema.parse(JSON.parse(decoder.decode(bytes)))
      : null
  }
  let manifest: ReturnType<typeof readManifest> | undefined
  return async (key) => {
    try {
      manifest ??= readManifest(read)
      const current = await manifest
      if (!current || key.length > 2048) return null
      const hash = Buffer.from(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)),
      ).toString('hex')
      const shard = current.shards[hash.slice(0, 3)]
      if (!shard) return null
      const [pack, indexStart, indexLength, dataStart, dataLength] = shard
      if (indexLength > maxIndexBytes) return null
      const objectKey = `packs/${pack}`
      const index = await read(objectKey, maxIndexBytes, {
        offset: indexStart,
        length: indexLength,
      })
      if (!index || index.length !== indexLength) return null
      const row = decoder
        .decode(index)
        .split('\n')
        .find((line) => line.startsWith(hash + '\t'))
      if (!row) return null
      const fields = row.split('\t')
      if (fields.length !== 3 || !fields.slice(1).every((v) => /^\d+$/.test(v)))
        return null
      const start = Number(fields[1])
      const bytes = Number(fields[2])
      if (
        !Number.isSafeInteger(start) ||
        bytes < 1 ||
        bytes > maxRecordBytes ||
        start + bytes > dataLength
      )
        return null
      const compressed = await read(objectKey, maxRecordBytes, {
        offset: dataStart + start,
        length: bytes,
      })
      if (!compressed || compressed.length !== bytes) return null
      const json = decoder.decode(
        gunzipSync(compressed, { maxOutputLength: 1024 * 1024 }),
      )
      return {
        revision: current.revision,
        snapshotDate: current.snapshotDate,
        value: JsonValueSchema.parse(JSON.parse(json)),
      }
    } catch {
      // An unavailable or invalid catalogue entry uses the ordinary provider path.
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
