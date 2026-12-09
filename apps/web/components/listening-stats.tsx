'use client'

import type { StatItem } from '@repo/ui/components/ds/facts'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { formatCount } from '@repo/ui/lib/format'
import type { ListeningSeriesKind } from '@/utils/listening-series'
import { ListeningDate, useListeningSeries } from './listening-trend'

/** The detail's Listening tab, opened by clicking the scrobbles figure. */
export type ListeningTabLink = { href: string; onOpen: () => void }

function listeningOpen(listening: ListeningTabLink) {
  return { ...listening, label: 'Open Listening' }
}

/**
 * A detail header's figures led by scrobbles and last played, both read from
 * the listening series: for an artist or playlist, whose detail does not
 * carry them. The two are empty until the series has loaded. Scrobbles opens
 * `listening` when given.
 */
export function useScrobbleFigures(
  kind: ListeningSeriesKind,
  id: string,
  items: readonly StatItem[],
  listening?: ListeningTabLink,
): StatItem[] {
  const { data } = useListeningSeries(kind, id)
  return [
    {
      label: 'scrobbles',
      value: data ? formatCount(data.total) : <EmptyValue />,
      ...(listening && { open: listeningOpen(listening) }),
    },
    {
      label: 'last played',
      value: <ListeningDate value={data?.lastDate ?? null} />,
      labelFirst: true,
    },
    ...items,
  ]
}
