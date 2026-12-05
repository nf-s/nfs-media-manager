'use client'

import { Info } from 'lucide-react'
import type {
  RatingsRankingRow,
  RatingsSource,
} from '@repo/schemas/ratings-explorer'
import type { BrowseField } from '@repo/schemas/browse'
import { EmptyValue } from '@repo/ui/components/ds/pill'
import { RatingDifference } from '@repo/ui/components/ds/ratings-explorer'
import { Button } from '@repo/ui/components/ui/button'
import { EMPTY_VALUE, formatCount } from '@repo/ui/lib/format'
import { nativeScore } from './ratings-explorer-calculation'
import {
  ratingsSourceHeaders,
  shortSource,
} from '@/utils/ratings-explorer-labels'

type Library = 'film' | 'album'
export function rankingSourceColumns(
  sources: readonly RatingsSource[],
  library: Library,
) {
  const byKey = new Map(sources.map((source) => [source.key, source]))
  const ordered = [...ratingsSourceHeaders.keys()].flatMap(
    (key) => byKey.get(key) ?? [],
  )
  return [
    ...ordered,
    ...sources.filter((source) => !ratingsSourceHeaders.has(source.key)),
  ].map((source) => ({
    key: source.key,
    label: ratingsSourceHeaders.get(source.key) ?? shortSource(source, library),
    sortLabel: source.label,
  }))
}

const signed = new Intl.NumberFormat('en', {
  maximumFractionDigits: 0,
  signDisplay: 'exceptZero',
})

export function ratingsBrowseFields(library: Library): BrowseField[] {
  const fields: [string, string][] = [
    ['position', 'Rank'],
    ['score', 'Score'],
    ['spread', 'Spread'],
    ['counted', 'Ratings counted'],
    ['furthest', 'Furthest source'],
    ['criticGap', 'Critics − audiences'],
  ]
  if (library === 'film') fields.push(['personalGap', 'Mine − score'])
  return fields.map(([key, label]) => ({
    key,
    label,
    type: key === 'furthest' ? 'text' : 'number',
    filterable: false,
  }))
}

export function RatingCell({
  column,
  row,
  library,
  sources,
  sourceCount,
  display,
  onOpen,
}: {
  column: string
  row: RatingsRankingRow
  library: Library
  sources: RatingsSource[]
  sourceCount: number
  display: 'native' | 'adjusted'
  onOpen: () => void
}) {
  switch (column) {
    case 'position':
      return row.rank == null ? EMPTY_VALUE : formatCount(row.rank)
    case 'score':
      return (
        <Button
          variant="ghost"
          size="xs"
          aria-label={'Combined score calculation for ' + row.title}
          onClick={onOpen}
        >
          {row.score === null ? EMPTY_VALUE : Math.round(row.score)}
          <Info className="ds-i" data-size="sm" aria-hidden />
        </Button>
      )
    case 'counted':
      return row.counted + '/' + sourceCount
    case 'spread':
      return row.spread === null ? EMPTY_VALUE : Math.round(row.spread)
    case 'criticGap':
    case 'personalGap':
      return row[column] === null ? EMPTY_VALUE : signed.format(row[column])
    case 'furthest': {
      const source = sources.find((source) => source.key === row.furthest)
      return source ? shortSource(source, library) : <EmptyValue />
    }
    default: {
      const source = sources.find((s) => s.key === column)
      const rating = row.ratings.find((r) => r.key === column)
      if (!source || !rating || rating.raw === null || rating.adjusted === null)
        return <EmptyValue />
      return (
        <RatingDifference
          compact
          value={
            display === 'native'
              ? nativeScore(rating.raw, source.scale)
              : String(Math.round(rating.adjusted))
          }
          status={rating.status}
          difference={row.score === null ? null : rating.adjusted - row.score}
          label={
            source.label +
            ' calculation for ' +
            row.title +
            ', ' +
            rating.status
          }
          onClick={onOpen}
        />
      )
    }
  }
}
