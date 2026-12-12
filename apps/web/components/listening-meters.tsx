import { Meter, Progress } from '@repo/ui/components/ds/meter'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { formatCount } from '@repo/ui/lib/format'
import type { TableColumn } from './secondary-table'

export const shareColumn: TableColumn & { key: 'share'; width: number } = {
  key: 'share',
  label: 'Share',
  width: 120,
}

/** As in Album Listening, the most played track in the result fills the bar. */
export function ScrobbleShare({
  count,
  most,
}: {
  count: number
  most: number | undefined
}) {
  if (most === undefined || count > most) return <EmptyValue />
  if (most === 0)
    return (
      <div role="img" aria-label="No tracks played" title="No tracks played">
        <Meter value={0} />
      </div>
    )
  const measurement = `${formatCount(count)} ${count === 1 ? 'scrobble' : 'scrobbles'}, most played track ${formatCount(most)}`
  return (
    <div
      role="meter"
      aria-label="Scrobbles relative to the most played track"
      aria-valuemin={0}
      aria-valuemax={most}
      aria-valuenow={count}
      aria-valuetext={measurement}
      title={measurement}
    >
      <Meter value={(count / most) * 100} />
    </div>
  )
}

export function TracksHeard({
  heard,
  total,
}: {
  heard: number | undefined
  total: number
}) {
  if (!total || heard === undefined) return null
  return (
    <div>
      <span className="ds-muted">Tracks heard</span>
      <Progress label="Tracks heard" done={heard} total={total} />
    </div>
  )
}
