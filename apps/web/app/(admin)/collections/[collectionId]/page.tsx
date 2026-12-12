import { notFound, redirect } from 'next/navigation'
import {
  collectionRedirect,
  type CollectionSearchParams,
} from '@/utils/collection-redirects'

/** The route keeps `:` in `musicbrainz-series:<MBID>` percent-encoded. */
function collectionIdFrom(param: string) {
  try {
    return decodeURIComponent(param)
  } catch {
    notFound()
  }
}

export default async function CollectionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ collectionId: string }>
  searchParams: Promise<CollectionSearchParams>
}) {
  const { collectionId } = await params
  redirect(
    collectionRedirect(
      await searchParams,
      `/playlists/collections/${encodeURIComponent(collectionIdFrom(collectionId))}`,
    ),
  )
}
