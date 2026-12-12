import { Meter, Progress } from '@repo/ui/components/ds/meter'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { formatCount } from '@repo/ui/lib/format'
import type { TableColumn } from './secondary-table'

export const shareColumn: TableColumn & { key: 'share'; width: number } = {
  key: 'share',
  label: 'Share',
  width: 120,
}

type ListeningKind = 'track' | 'album' | 'artist'

/** As in Album Listening, the most played item in the result fills the bar.
 * A missing scale leaves the count alone, without reserving space for a meter.
 */
export function scrobbleMeter(
  count: number | undefined,
  most: number | undefined,
  kind: ListeningKind = 'track',
  inline = true,
) {
  if (count === undefined || most === undefined || count > most) return null
  const Wrapper = inline ? 'span' : 'div'
  const empty = `No ${kind}s played`
  if (most === 0)
    return (
      <Wrapper role="img" aria-label={empty} title={empty}>
        <Meter value={0} inline={inline} />
      </Wrapper>
    )
  const measurement = `${formatCount(count)} ${count === 1 ? 'scrobble' : 'scrobbles'}, most played ${kind} ${formatCount(most)}`
  return (
    <Wrapper
      role="meter"
      aria-label={`Scrobbles relative to the most played ${kind}`}
      aria-valuemin={0}
      aria-valuemax={most}
      aria-valuenow={count}
      aria-valuetext={measurement}
      title={measurement}
    >
      <Meter value={(count / most) * 100} inline={inline} />
    </Wrapper>
  )
}

export function ScrobbleShare({
  count,
  most,
  kind,
}: {
  count: number
  most: number | undefined
  kind?: ListeningKind
}) {
  return scrobbleMeter(count, most, kind, false) ?? <EmptyValue />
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
