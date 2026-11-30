import { withAlbumCatalogue } from '@/services/album-catalogue'

export function withR2AlbumCatalogue<T>(bucket: R2Bucket, execute: () => T) {
  return withAlbumCatalogue(async (key, limit, range) => {
    const object = await bucket.get(key, range ? { range } : undefined)
    if (!object) return null
    const bytes = range?.length ?? object.size
    if (bytes > limit || (range && range.offset + bytes > object.size)) {
      await object.body.cancel()
      return null
    }
    return new Uint8Array(await object.arrayBuffer())
  }, execute)
}
