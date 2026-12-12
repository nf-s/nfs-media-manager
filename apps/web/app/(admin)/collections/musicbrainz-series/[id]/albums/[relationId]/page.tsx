import { notFound, redirect } from 'next/navigation'
import {
  collectionRedirect,
  type CollectionSearchParams,
} from '@/utils/collection-redirects'
import { parseSeriesAlbumDetailId } from '@/utils/musicbrainz-series'

export default async function SeriesAlbumPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; relationId: string }>
  searchParams: Promise<CollectionSearchParams>
}) {
  const { id, relationId } = await params
  const reference = parseSeriesAlbumDetailId(`${id}:${relationId}`)
  if (!reference) notFound()
  redirect(
    collectionRedirect(
      await searchParams,
      `/playlists/musicbrainz-series/${reference.seriesId}/albums/${reference.relationId}`,
    ),
  )
}
