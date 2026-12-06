import { notFound } from 'next/navigation'
import CollectionPageClient from '@/components/pages/collection-page-client'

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
}: {
  params: Promise<{ collectionId: string }>
}) {
  const { collectionId } = await params
  return <CollectionPageClient collectionId={collectionIdFrom(collectionId)} />
}
