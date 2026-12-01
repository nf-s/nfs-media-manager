import { HTTPException } from 'hono/http-exception'
import { SeriesMemberRosterPageSchema } from '@repo/schemas/musicbrainz-series-directory'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { requireMusicBrainzSeries } from './musicbrainz-series-directory'

const unavailable = () =>
  new HTTPException(503, {
    message: 'The complete MusicBrainz source roster is unavailable',
  })

export function pinnedSeriesRosterReader(series: {
  id: string
  snapshotDate: string
  revision: string
}) {
  const lookup = musicBrainzCatalogueBatchLookup('series-members')
  return async (page: number) => {
    const key = `series:${series.id}:${page}`
    const record = (await lookup?.([key]).catch(() => undefined))?.get(key)
    if (!record) throw unavailable()
    const prefix = `core-series-members-${series.snapshotDate}-${series.revision.slice(0, 12)}`
    if (
      record.snapshotDate !== series.snapshotDate ||
      ![`${prefix}-v2`, `${prefix}-v3`, `${prefix}-v4`].includes(
        record.revision,
      )
    )
      throw new HTTPException(409, {
        message: 'The roster and directory MusicBrainz snapshots differ',
      })
    const roster = SeriesMemberRosterPageSchema.safeParse(record.value).data
    if (!roster || roster.seriesId !== series.id || roster.page !== page)
      throw unavailable()
    const start = (page - 1) * roster.pageSize
    const remaining = roster.total - start
    if (page > 1 && remaining <= 0)
      throw new HTTPException(404, { message: 'Series page unavailable' })
    if (roster.members.length !== Math.min(remaining, roster.pageSize))
      throw unavailable()
    return {
      roster,
      revision: record.revision,
      snapshotDate: record.snapshotDate,
    }
  }
}

export async function readPinnedSeriesRosterPage(
  seriesId: string,
  page: number,
) {
  const series = await requireMusicBrainzSeries(seriesId)
  return { series, ...(await pinnedSeriesRosterReader(series)(page)) }
}
