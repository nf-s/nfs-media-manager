import { notFound } from 'next/navigation'
import { MusicBrainzSeriesAlbumDetail } from '@/components/musicbrainz-series-album-detail'
import { parseSeriesAlbumDetailId } from '@/utils/musicbrainz-series'

export default async function SeriesAlbumPage({
  params,
}: {
  params: Promise<{ id: string; relationId: string }>
}) {
  const { id, relationId } = await params
  const reference = parseSeriesAlbumDetailId(`${id}:${relationId}`)
  if (!reference) notFound()
  return <MusicBrainzSeriesAlbumDetail reference={reference} standalone />
}
