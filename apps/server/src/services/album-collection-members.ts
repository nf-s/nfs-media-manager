import type { AlbumCollectionProviderPage } from '@repo/media-plugin-sdk'

/** Restore source order before checking the manifest or assigning collection positions. */
export function orderedCollectionMembers(page: AlbumCollectionProviderPage) {
  if (!page.skippedGroups?.length) return page.groups
  const size = page.groups.length + page.skippedGroups.length
  const skipped = new Map(
    page.skippedGroups.map((group) => [group.pagePosition, group]),
  )
  if (skipped.size !== page.skippedGroups.length)
    throw new Error('Repeated skipped group position in the collection page.')
  const albums = page.groups.values()
  return Array.from({ length: size }, (_, index) => {
    const member = skipped.get(index + 1) ?? albums.next().value
    if (!member)
      throw new Error('Invalid skipped group position in the collection page.')
    return member
  })
}
