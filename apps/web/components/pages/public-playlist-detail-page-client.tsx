'use client'

import { useSearchParams } from 'next/navigation'
import { detailPageHref } from '@/utils/detail-inspector'
import { DetailPage } from '../detail-frame'
import { PlaylistInspectorContent } from '../detail-inspector'
import { publicPlaylistSeed } from '../public-playlist-detail'

export default function PublicPlaylistDetailPageClient({
  playlistId,
}: {
  playlistId: string
}) {
  const seedTrackId = publicPlaylistSeed(new URLSearchParams(useSearchParams()))
  return (
    <DetailPage
      back={
        seedTrackId
          ? {
              href: detailPageHref(
                { kind: 'track', id: seedTrackId },
                new URLSearchParams({ tab: 'appearances' }),
              ),
              label: 'Back to appearances',
            }
          : { href: '/playlists', label: 'Back to playlists' }
      }
    >
      <PlaylistInspectorContent publicSource id={playlistId} />
    </DetailPage>
  )
}
