import PublicPlaylistDetailPageClient from '@/components/pages/public-playlist-detail-page-client'

export default async function PublicPlaylistPage({
  params,
}: {
  params: Promise<{ playlistId: string }>
}) {
  const { playlistId } = await params
  return <PublicPlaylistDetailPageClient playlistId={playlistId} />
}
