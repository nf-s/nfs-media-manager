import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { z } from 'zod'
import { BROWSE_SELECTION_MAX } from '@repo/schemas/browse-selection'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'

export type BrowseSelectionRow = { id: string; position: number }

export type BrowseSelectionPositions = {
  ranges: { first: number; last: number }[]
  count: number
  deepest: number
}

export function selectionPositions(
  ranges: [number, number][],
  maxCount = BROWSE_SELECTION_MAX,
): BrowseSelectionPositions {
  const normalized = ranges
    .map(([start, end]) => ({
      first: Math.min(start, end),
      last: Math.max(start, end),
    }))
    .sort((a, b) => a.first - b.first)
  const merged: BrowseSelectionPositions['ranges'] = []
  let previous: (typeof merged)[number] | undefined
  for (const range of normalized) {
    if (previous && range.first <= previous.last + 1) {
      previous.last = Math.max(previous.last, range.last)
    } else {
      previous = range
      merged.push(range)
    }
  }
  const count = merged.reduce(
    (size, range) => size + range.last - range.first + 1,
    0,
  )
  if (count > maxCount)
    throw new ServerError({
      statusCode: 422,
      message: 'Choose up to 10,000 rows per selection request.',
    })
  return { ranges: merged, count, deepest: previous?.last ?? -1 }
}

export function expandSelectionPositions(selection: BrowseSelectionPositions) {
  return selection.ranges.flatMap(({ first, last }) =>
    Array.from({ length: last - first + 1 }, (_, index) => first + index),
  )
}

/** Read the selected ranks in one snapshot, without loading their full rows. */
export function browseSelectionStatement(
  ranked: SQLWrapper,
  selection: BrowseSelectionPositions,
  prefix: SQL = sql``,
) {
  const [range] = selection.ranges
  const condition =
    range && selection.ranges.length === 1
      ? sql`r.rank >= ${range.first + 1}`
      : sql`r.rank in (select unnest(${sql.param(expandSelectionPositions(selection).map((position) => position + 1))}::bigint[]))`
  return sql`${prefix}
    select r.id, (r.rank - 1)::int position from (${ranked}) r
    where r.rank <= ${selection.deepest + 1} and ${condition}
    order by r.rank`
}

export const BrowseSelectionRowsSchema = z.array(
  z.object({ id: z.string(), position: z.int().nonnegative() }),
)

export async function readBrowseSelectionRows(
  ranked: SQLWrapper,
  selection: BrowseSelectionPositions,
  prefix?: SQL,
): Promise<BrowseSelectionRow[]> {
  const { rows } = await db.execute(
    browseSelectionStatement(ranked, selection, prefix),
  )
  return BrowseSelectionRowsSchema.parse(rows)
}
