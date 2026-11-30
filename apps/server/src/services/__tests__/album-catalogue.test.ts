import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  musicBrainzCatalogueBatchLookup,
  musicBrainzCatalogueLookup,
  withAlbumCatalogue,
} from '../album-catalogue'

vi.mock('@/env', () => ({ env: { RUNTIME_KIND: 'node' } }))

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function sharedShardKeys(key: string, count: number) {
  const prefix = digest(key).slice(0, 3)
  const keys = [key]
  for (let sequence = 0; keys.length < count; sequence++) {
    const candidate = `title:record ${sequence}\tartist`
    if (digest(candidate).startsWith(prefix)) keys.push(candidate)
  }
  return keys
}

function catalogueFixture(keys: string[]) {
  const shards = new Map<string, Array<{ key: string; hash: string }>>()
  for (const key of keys) {
    const hash = digest(key)
    const prefix = hash.slice(0, 3)
    const shard = shards.get(prefix)
    if (shard) shard.push({ key, hash })
    else shards.set(prefix, [{ key, hash }])
  }
  const objects = new Map<string, Buffer>()
  let current = 'first'
  let activeReads = 0
  let peakReads = 0
  const makeManifest = () =>
    Buffer.from(
      JSON.stringify({
        format: 1,
        revision: current,
        snapshotDate: '2026-11-28',
        shards: Object.fromEntries(
          [...shards].map(([prefix, records]) => {
            const lines: Array<{ hash: string; line: string }> = []
            let offset = 0
            const members = records.map(({ key, hash }) => {
              const compressed = gzipSync(JSON.stringify({ key }))
              lines.push({
                hash,
                line: `${hash}\t${offset}\t${compressed.length}\n`,
              })
              offset += compressed.length
              return compressed
            })
            lines.sort((a, b) => a.hash.localeCompare(b.hash, 'en'))
            const index = Buffer.from(lines.map(({ line }) => line).join(''))
            const data = Buffer.concat(members)
            const pack = digest(current + prefix)
            objects.set(`packs/${pack}`, Buffer.concat([index, data]))
            return [prefix, [pack, 0, index.length, index.length, data.length]]
          }),
        ),
      }),
    )
  let manifest = makeManifest()
  const read = vi.fn(
    async (
      key: string,
      _limit: number,
      range?: { offset: number; length: number },
    ) => {
      activeReads++
      peakReads = Math.max(activeReads, peakReads)
      await Promise.resolve()
      activeReads--
      const object = key === 'current.json' ? manifest : objects.get(key)
      if (!object) return null
      return range
        ? object.subarray(range.offset, range.offset + range.length)
        : object
    },
  )
  return {
    read,
    peakReads: () => peakReads,
    updateManifest: () => {
      current = 'second'
      manifest = makeManifest()
    },
  }
}

function batchLookup(read: Parameters<typeof withAlbumCatalogue>[0]) {
  const lookup = withAlbumCatalogue(read, musicBrainzCatalogueBatchLookup)
  if (!lookup) throw new Error('Missing fixture reader')
  return lookup
}

describe('MusicBrainz catalogue reader', () => {
  it('refuses sample and wrong-lane manifests before reading keys', async () => {
    for (const fields of [
      { complete: false, lane: 'core-entities' },
      { complete: true, lane: 'albums' },
    ]) {
      const read = vi.fn(async () =>
        Buffer.from(
          JSON.stringify({
            format: 1,
            revision: 'r1',
            snapshotDate: '2026-11-28',
            shards: {},
            ...fields,
          }),
        ),
      )
      const lookup = withAlbumCatalogue(read, () =>
        musicBrainzCatalogueBatchLookup('core-entities'),
      )
      if (!lookup) throw new Error('Missing fixture reader')
      await expect(lookup(['artist-name:common'])).rejects.toThrow(
        /Incomplete|Unexpected/,
      )
      expect(read).toHaveBeenCalledTimes(1)
    }
  })
  it('deduplicates keys, locates the first and last rows, and shares reads within and across batches', async () => {
    const keys = sharedShardKeys('tidal:123456', 15)
    const hits = keys.slice(1)
    const miss = keys[0]
    if (!miss) throw new Error('Missing fixture key')
    const { read, peakReads } = catalogueFixture(hits)
    const lookup = batchLookup(read)
    const [first, second] = await Promise.all([
      lookup([miss, ...hits, ...hits]),
      lookup(hits.slice().reverse()),
    ])
    for (const key of hits) {
      expect(first.get(key)).toEqual({
        revision: 'first',
        snapshotDate: '2026-11-28',
        value: { key },
      })
      expect(second.get(key)).toEqual(first.get(key))
    }
    expect(first.has(miss)).toBe(false)
    expect(read).toHaveBeenCalledTimes(2 + hits.length)
    expect(peakReads()).toBe(4)
    expect(await lookup([miss, ...hits])).toEqual(first)
    expect(read).toHaveBeenCalledTimes(2 + hits.length)
  })

  it('keeps its pinned revision while a new reader follows the new pointer', async () => {
    const { read, updateManifest } = catalogueFixture(['one', 'two'])
    const first = batchLookup(read)
    expect((await first(['one'])).get('one')?.revision).toBe('first')
    updateManifest()
    expect((await first(['two'])).get('two')?.revision).toBe('first')
    expect((await batchLookup(read)(['two'])).get('two')?.revision).toBe(
      'second',
    )
    expect(
      read.mock.calls.filter(([key]) => key === 'current.json'),
    ).toHaveLength(2)
  })

  it('reads separate revisions and packs for albums and Core entities', async () => {
    const albums = catalogueFixture(['album key'])
    const core = catalogueFixture(['core key'])
    core.updateManifest()
    await withAlbumCatalogue(
      (key, limit, range) => {
        const prefix = 'core-entities/'
        return key.startsWith(prefix)
          ? core.read(key.slice(prefix.length), limit, range)
          : albums.read(key, limit, range)
      },
      async () => {
        const albumLookup = musicBrainzCatalogueBatchLookup()
        const coreLookup = musicBrainzCatalogueLookup('core-entities')
        if (!albumLookup || !coreLookup)
          throw new Error('Missing fixture reader')
        expect(await albumLookup(['core key'])).toEqual(new Map())
        expect((await coreLookup('core key'))?.revision).toBe('second')
        expect(
          (await albumLookup(['album key'])).get('album key')?.revision,
        ).toBe('first')
        expect(await coreLookup('album key')).toBeNull()
      },
    )
    expect(albums.read).toHaveBeenCalledTimes(3)
    expect(core.read).toHaveBeenCalledTimes(3)
  })

  it('retries a missing manifest, missing index, and truncated record without caching a miss', async () => {
    const { read } = catalogueFixture(['first key'])
    const lookup = batchLookup(read)
    read.mockResolvedValueOnce(null)
    await expect(lookup(['first key'])).rejects.toThrow(
      'manifest is unavailable',
    )
    read.mockImplementationOnce(
      read.getMockImplementation() ?? (async () => null),
    )
    read.mockResolvedValueOnce(null)
    await expect(lookup(['first key'])).rejects.toThrow('range is unavailable')
    read.mockImplementationOnce(
      read.getMockImplementation() ?? (async () => null),
    )
    read.mockResolvedValueOnce(Buffer.alloc(1))
    await expect(lookup(['first key'])).rejects.toThrow('range is unavailable')
    expect((await lookup(['first key'])).get('first key')?.value).toEqual({
      key: 'first key',
    })
  })

  it('keeps reads bounded across windows and handles a missing shard', async () => {
    const keys = Array.from({ length: 300 }, (_, index) => `tidal:${index}`)
    const { read, peakReads } = catalogueFixture(keys)
    const lookup = batchLookup(read)
    const missing = 'title:entry outside the fixture\tartist'
    expect(await lookup([])).toEqual(new Map())
    expect(read).not.toHaveBeenCalled()
    const records = await lookup([...keys, missing, 'x'.repeat(2049)])
    expect(records.size).toBe(keys.length)
    expect(records.has(missing)).toBe(false)
    expect(peakReads()).toBe(4)
  })

  it('retains the single lookup contract when ranges cannot be read', async () => {
    const { read } = catalogueFixture(['one'])
    const lookup = withAlbumCatalogue(read, musicBrainzCatalogueLookup)
    if (!lookup) throw new Error('Missing fixture reader')
    read.mockRejectedValueOnce(new Error('Temporary error'))
    expect(await lookup('one')).toBeNull()
    expect((await lookup('one'))?.value).toEqual({ key: 'one' })
    expect(await lookup('unknown')).toBeNull()
  })
})
