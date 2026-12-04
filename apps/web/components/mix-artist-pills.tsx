import Link from 'next/link'
import type { SubscriptionItem } from '@repo/schemas/subscriptions'
import { Pill, PillLabel, Pills } from '@repo/ui/components/ds/pill'
import { detailPageHref } from '@/utils/detail-inspector'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'

export function MixArtistPills({
  item,
  compact = false,
}: {
  item: Extract<SubscriptionItem, { artists: string[] }>
  compact?: boolean
}) {
  const size = compact ? undefined : 'md'
  return (
    <Pills label={compact ? 'Artist' : 'Artists'} max={2} wrap={!compact}>
      {item.artists.map((name) => {
        const key = name.trim().toLowerCase()
        const [artist, other] = item.libraryArtists.filter(
          ({ matchedName, name }) =>
            (matchedName ?? name).trim().toLowerCase() === key,
        )
        if (!artist || other)
          return (
            <Pill key={name} size={size} title={name}>
              {name}
            </Pill>
          )
        const href = detailPageHref({ kind: 'artist', id: artist.id })
        return (
          <Pill asChild key={name} size={size}>
            <Link
              href={href}
              {...workspaceTabLinkProps(href, artist.name)}
              prefetch={false}
              title={`Open ${artist.name}`}
            >
              <PillLabel>{name}</PillLabel>
            </Link>
          </Pill>
        )
      })}
    </Pills>
  )
}
