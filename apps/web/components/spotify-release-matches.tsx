'use client'

import { useEffect, useRef, useState } from 'react'
import type { LibraryChange } from '@repo/schemas/library-changes'
import { Notice } from '@repo/ui/components/ds/feedback'
import { PageHead } from '@repo/ui/components/ds/toolbar'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableState,
} from '@repo/ui/components/ui/table'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import {
  loadSpotifyReleasePage,
  spotifyReleasePagesKey,
} from '@/utils/spotify-release-review'
import { MatchViews } from './match-review'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import { ResultSection } from './result-feedback'
import {
  SecondaryTableScroll,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableWidths,
} from './secondary-table'
import {
  SpotifyReleaseChangeNotice,
  SpotifyReleaseReviewButton,
  SpotifyReleaseReviewDialog,
} from './spotify-release-review'
import { SystemLibrarySelect } from './system-workspace'

const title = 'Spotify releases'
const pageSize = 25
const columns = [
  { key: 'release', label: 'Spotify release', width: 278, fill: true },
  { key: 'inLibrary', label: 'Library tracks', width: 126 },
  { key: 'outside', label: 'Outside tracks', width: 126 },
]

/** One unresolved Spotify release per row, in the server's order of library impact. */
export function SpotifyReleaseMatches() {
  const { apiBaseUrl } = useConfig()
  const [change, setChange] = useState<LibraryChange>()
  const [reviewId, setReviewId] = useState<string>()
  const result = useRef<HTMLDivElement>(null)
  const widths = useTableWidths('spotify-release-matches', columns)
  const layout = widths.layout(columns.map(({ key }) => key))
  const query = useVirtualTable({
    queryKey: spotifyReleasePagesKey,
    pageSize,
    rowHeight: 44,
    loadPage: (page, size, signal) =>
      loadSpotifyReleasePage(apiBaseUrl, page, size, signal),
  })
  useEffect(() => {
    if (change) result.current?.focus({ preventScroll: true })
  }, [change])
  return (
    <ResultSection
      identity="spotify-releases"
      result={query}
      className="browse-workspace"
      aria-label={title}
    >
      <PageHead title={title} actions={<SystemLibrarySelect tab="matches" />} />
      <MatchViews library="track" view="spotify-releases" />
      {change?.target && (
        <div ref={result} tabIndex={-1}>
          <SpotifyReleaseChangeNotice
            change={change}
            target={change.target}
            onChanged={setChange}
          />
        </div>
      )}
      <SecondaryTableToolbar
        count={
          query.hasTotal
            ? formatItemCount(query.total, {
                one: 'release',
                other: 'releases',
              })
            : undefined
        }
      />
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={query.retry}>
              Retry
            </ReadButton>
          }
        >
          Could not load Spotify releases.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        role="region"
        aria-label={title}
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          data-rows="two"
          aria-label={title}
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              {columns.map(({ key, label }) => (
                <TableHead
                  key={key}
                  align={key === 'release' ? undefined : 'end'}
                  resizer={widths.resizer(key)}
                >
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && !query.total && (
              <TableState colSpan={columns.length}>
                No Spotify releases to review.
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={columns.length}
              renderRow={(item, index) => {
                const label =
                  item.hidden && item.candidateCount === 1
                    ? 'Review hidden album'
                    : 'Review matches'
                const summary = [
                  item.artists.join(', '),
                  formatItemCount(item.candidateCount, {
                    one: 'album',
                    other: 'albums',
                  }),
                  item.hidden ? 'Includes hidden album' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <TableRow key={item.spotifyAlbumId} aria-rowindex={index + 2}>
                    <TableCell>
                      <span className="ds-cell-id">
                        <span className="ds-cell-two">
                          <span className="ds-cell-title" title={item.title}>
                            {item.title}
                          </span>
                          <span className="ds-cell-sub" title={summary}>
                            {summary}
                          </span>
                        </span>
                        <span className="ds-cell-actions">
                          <SpotifyReleaseReviewButton
                            label={label}
                            accessibleLabel={`${label} for ${item.title}`}
                            onReview={() => setReviewId(item.spotifyAlbumId)}
                          />
                        </span>
                      </span>
                    </TableCell>
                    <TableCell align="end">
                      {formatCount(item.libraryTracks)}
                    </TableCell>
                    <TableCell align="end">
                      {formatCount(item.outsideTracks)}
                    </TableCell>
                  </TableRow>
                )
              }}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      {reviewId && (
        <SpotifyReleaseReviewDialog
          spotifyAlbumId={reviewId}
          onSaved={setChange}
          onClose={() => setReviewId(undefined)}
        />
      )}
    </ResultSection>
  )
}
