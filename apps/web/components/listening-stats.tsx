'use client'

import { useMemo } from 'react'
import {
  Stats,
  type StatItem,
  type StatTrend,
} from '@repo/ui/components/ds/facts'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { formatCount } from '@repo/ui/lib/format'
import type { ListeningSeries } from '@repo/schemas/lastfm'
import type { ListeningSeriesKind } from '@/utils/listening-series'
import { listeningMonthsSince } from '@/utils/listening-months'
import { ListeningDate, useListeningSeries } from './listening-trend'

function scrobbleTrend(series: ListeningSeries | undefined) {
  if (!series || series.total === 0 || !series.historyFrom) return undefined
  return {
    values: listeningMonthsSince(series.months, series.historyFrom, new Date()),
    label: `Scrobbles since ${series.historyFrom}`,
  }
}

/**
 * Scrobbles per UTC calendar month since the earliest stored scrobble of
 * anything, so every item's sparkline covers the same period. From the same
 * request and cache entry as the Listening chart. Undefined while loading,
 * after a failure, or when nothing is scrobbled.
 */
export function useScrobbleTrend(
  kind: ListeningSeriesKind,
  id: string,
): StatTrend | undefined {
  const { data } = useListeningSeries(kind, id)
  return useMemo(() => scrobbleTrend(data), [data])
}

/** The detail's Listening tab, opened by clicking the scrobbles figure. */
export type ListeningTabLink = { href: string; onOpen: () => void }

function listeningOpen(listening: ListeningTabLink) {
  return { ...listening, label: 'Open Listening' }
}

/**
 * Stats with the scrobble trend beside the stat labelled `trendOn`, which
 * opens `listening` when given.
 */
export function ListeningStats({
  kind,
  id,
  trendOn,
  items,
  listening,
}: {
  kind: ListeningSeriesKind
  id: string
  trendOn: string
  items: readonly StatItem[]
  listening?: ListeningTabLink
}) {
  const trend = useScrobbleTrend(kind, id)
  return (
    <Stats
      items={items.map((item) =>
        item.label === trendOn
          ? {
              ...item,
              ...(trend && { trend }),
              ...(listening && { open: listeningOpen(listening) }),
            }
          : item,
      )}
    />
  )
}

/**
 * Stats led by scrobbles, with their trend, and last played, both read from
 * the listening series: for an artist or playlist, whose detail does not
 * carry them. The two are empty until the series has loaded. Scrobbles opens
 * `listening` when given.
 */
export function ScrobbleStats({
  kind,
  id,
  items,
  listening,
}: {
  kind: ListeningSeriesKind
  id: string
  items: readonly StatItem[]
  listening?: ListeningTabLink
}) {
  const { data } = useListeningSeries(kind, id)
  const trend = useMemo(() => scrobbleTrend(data), [data])
  return (
    <Stats
      items={[
        {
          label: 'scrobbles',
          value: data ? formatCount(data.total) : <EmptyValue />,
          trend,
          ...(listening && { open: listeningOpen(listening) }),
        },
        {
          label: 'last played',
          value: <ListeningDate value={data?.lastDate ?? null} />,
        },
        ...items,
      ]}
    />
  )
}
