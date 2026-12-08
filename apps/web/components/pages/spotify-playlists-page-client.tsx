'use client'

import Link from 'next/link'
import { PageHead } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { ImportStatusNotice } from '@/components/imports-workspace'
import { useLibraryView } from '@/components/media-scope'
import SpotifyPlaylistImport from '@/components/spotify-playlist-import'
import { scopedHref } from '@/utils/media-scope'

export default function SpotifyPlaylistsPageClient() {
  const view = useLibraryView()
  return (
    <section className="sec-page">
      <PageHead
        title="Spotify playlists"
        actions={
          <Button asChild>
            <Link href={scopedHref('/playlists/search', view)}>
              Find public playlists
            </Link>
          </Button>
        }
      />
      <div className="sec-notices">
        <ImportStatusNotice />
      </div>
      <SpotifyPlaylistImport />
    </section>
  )
}
