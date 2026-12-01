'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  ProviderSearchOpenInputSchema,
  type ProviderSearchOpenInput,
} from '@repo/schemas/provider-search'
import { State } from '@repo/ui/components/ds/feedback'
import { DetailPage } from '@/components/detail-frame'
import { SpotifySearchReference } from '@/components/spotify-search-detail-link'
import { detailPageHref } from '@/utils/detail-inspector'

/** The page used for a direct link or a separately opened workspace tab. */
export function SpotifySearchDetailPageClient({
  kind,
}: {
  kind: ProviderSearchOpenInput['kind']
}) {
  const pathname = usePathname()
  const params = useSearchParams()
  const router = useRouter()
  const parsed = ProviderSearchOpenInputSchema.safeParse({
    kind,
    spotifyId: params.get('spotifyId'),
    snapshotId: params.get('snapshotId'),
  })

  return (
    <DetailPage back={{ href: '/search', label: 'Back to search' }}>
      {parsed.success ? (
        <SpotifySearchReference
          reference={parsed.data}
          onResolved={(detail) => {
            const current = new URLSearchParams(window.location.search)
            if (
              window.location.pathname === pathname &&
              current.get('spotifyId') === parsed.data.spotifyId &&
              current.get('snapshotId') === parsed.data.snapshotId
            )
              router.replace(detailPageHref(detail))
          }}
        />
      ) : (
        <State error title={`Invalid Spotify ${kind} link`} />
      )}
    </DetailPage>
  )
}
