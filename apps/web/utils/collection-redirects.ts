import { mediaScope } from './media-scope'

export type CollectionSearchParams = Record<
  string,
  string | string[] | undefined
>

/** Old directories were scoped to films by default and showed all album series. */
export function collectionRedirect(
  search: CollectionSearchParams,
  path = '/playlists',
) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    if (Array.isArray(value))
      value.forEach((entry) => params.append(key, entry))
    else if (value !== undefined) params.set(key, value)
  }
  const mediaType = path.startsWith('/playlists/musicbrainz-series/')
    ? 'album'
    : mediaScope(params.get('mediaType'))
  params.set('mediaType', mediaType)
  if (path === '/playlists') {
    params.set('directory', 'collections')
    params.set(
      'types',
      JSON.stringify(
        mediaType === 'album' ? ['collection', 'series'] : ['collection'],
      ),
    )
    if (
      mediaType === 'album' &&
      !params.has('libraryScope') &&
      !params.has('discoverySources') &&
      !params.has('discoverySourceScope')
    )
      params.set('libraryScope', 'all')
    const sources = params.get('sources')
    if (sources) params.set('collectionSources', sources)
    params.delete('sources')
    const sort = params.get('sortBy')
    if (sort === 'createdAt') params.set('sortBy', 'added')
    if (sort === 'albumCount' || sort === 'filmCount')
      params.set('sortBy', 'count')
  }
  return `${path}?${params}`
}
