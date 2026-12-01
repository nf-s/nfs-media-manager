import { MusicBrainzSeriesDetail } from '@/components/musicbrainz-series-directory'

export default async function SeriesPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return <MusicBrainzSeriesDetail id={id} />
}
