'use client'

import Link from 'next/link'
import { useDeferredValue, useState } from 'react'
import type { PlaylistExploreParams } from '@repo/schemas/playlist-explore'
import type { z } from 'zod'
import { providerHref } from '@/utils/provider-overview'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  PlaylistOverlapPageSchema,
  PlaylistOverlapJobSchema,
  type PlaylistOverlapReadSchema,
  type PlaylistOverlap,
  type PlaylistOverlapPage,
  type PlaylistOverlapQuery,
} from '@repo/schemas/playlist-overlap'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { FilterLine } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
  TableState,
} from '@repo/ui/components/ui/table'
import {
  formatCount,
  formatItemCount,
  formatDateTime,
} from '@repo/ui/lib/format'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { fetchApiData } from '@/utils/api'
import { PLAYLIST_SYNC_POLL_MS } from '@/utils/playlist-sync'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { DetailLink } from './detail-link'
import { JobStatusIndicator } from './job-indicator'
import { errorMessage } from './lastfm-sync'
import { PlaylistNameCell } from './playlist-table-cells'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SecondaryTableHead,
  SecondaryTableScroll,
  SecondaryTableSearch,
  SecondaryTableToolbar,
  SecondaryVirtualRows,
  useTableWidths,
  type TableColumn,
} from './secondary-table'
import { ServiceAnchor } from './service-icon-links'
import { isActiveSimilarJob } from './similar-items'

type Track = PlaylistOverlapPage['tracks'][number]
type OverlapRow = PlaylistOverlap & { tracks: Track[] }
type OverlapRead = z.input<typeof PlaylistOverlapReadSchema>
const findLabel = 'Find Spotify playlists'
const reasons = {
  read: 'Checked',
  stale: 'Refresh to complete these saved results',
  missing: 'Not checked',
  partial: 'More placements to check',
  unavailable: 'No usable recording ID, Spotify track ID or ISRC',
  unmatched: 'No unique Soundcharts match',
}
const columns: TableColumn[] = [
  { key: 'name', label: 'Playlist', width: 120, fill: true },
  { key: 'links', label: 'Links', width: 72 },
  { key: 'evidence', label: 'Evidence', width: 90, resizable: false },
]

function TrackEvidence({
  tracks,
  row,
  onClose,
}: {
  tracks: Track[]
  row?: PlaylistOverlap
  onClose: () => void
}) {
  const items = row
    ? row.evidence.flatMap((link) => {
        const track = tracks[link.track]
        if (!track) return []
        return [
          {
            track,
            detail: [
              link.position && 'Position ' + formatCount(link.position),
              'Soundcharts',
              formatDateTime(link.observedAt),
            ]
              .filter(Boolean)
              .join(' · '),
          },
        ]
      })
    : tracks.map((track) => ({ track, detail: reasons[track.state] }))
  const title = row ? 'Shared tracks' : 'Track coverage'
  return (
    <BrowseSelectionDialog
      title={row ? 'Evidence · ' + row.name : title}
      onClose={onClose}
    >
      <Section title={title} note={formatCount(items.length)}>
        <ul className="data-picker" aria-label={title}>
          {items.map(({ track, detail }, index) => {
            const label =
              [track.artists.join(', '), track.title]
                .filter(Boolean)
                .join(' – ') || 'Track ' + formatCount(track.position)
            return (
              <li key={index}>
                <span className="ds-cell-lines">
                  {track.id ? (
                    <DetailLink
                      kind="track"
                      id={track.id}
                      onClick={onClose}
                      className="ds-cell-title"
                    >
                      {label}
                    </DetailLink>
                  ) : (
                    <span>{label}</span>
                  )}
                  <span className="ds-help">{detail}</span>
                </span>
              </li>
            )
          })}
        </ul>
      </Section>
    </BrowseSelectionDialog>
  )
}

function OverlapControls({
  data,
  read,
  busy,
  showCoverage,
}: {
  data: PlaylistOverlapPage
  showCoverage: () => void
  read: (input: OverlapRead) => void
  busy: boolean
}) {
  const [dialog, setDialog] = useState<'find' | 'refresh' | null>(null)
  const { tracks, job, pending, configured, refresh } = data
  const refreshLabel = refresh?.resume
    ? 'Resume refresh'
    : 'Refresh saved results'
  const active = isActiveSimilarJob(job)
  const disabled = !configured || active || busy
  const skipped = tracks.filter((track) => track.state === 'unavailable').length
  const unmatched = tracks.filter((track) => track.state === 'unmatched').length
  const checked =
    tracks.filter((track) => track.state === 'read').length + unmatched
  const summary = `${formatCount(checked)} of ${formatCount(tracks.length)} tracks checked`
  const refreshing = dialog === 'refresh'
  const quote = refreshing ? refresh : dialog === 'find' ? data : undefined
  return (
    <>
      <FilterLine>
        <Button
          size="xs"
          disabled={disabled || !pending}
          onClick={() => setDialog('find')}
        >
          {findLabel}
        </Button>
        {refresh && (
          <Button
            size="xs"
            disabled={disabled || !refresh.pending}
            onClick={() => setDialog('refresh')}
          >
            {refreshLabel}
          </Button>
        )}
        <Button
          size="xs"
          variant="link"
          disabled={!tracks.length}
          onClick={showCoverage}
        >
          {[
            summary,
            skipped && formatCount(skipped) + ' unavailable',
            unmatched && formatCount(unmatched) + ' unmatched',
          ]
            .filter(Boolean)
            .join(' · ')}
        </Button>
        {job && (
          <JobStatusIndicator
            job={job}
            provider="soundcharts"
            name="Spotify playlist results"
            count={active ? summary : undefined}
          />
        )}
      </FilterLine>
      {!configured && (pending > 0 || refresh) && (
        <Notice>
          Enable scraping and configure Soundcharts in{' '}
          <Link href={providerHref('soundcharts', 'settings')}>Providers</Link>{' '}
          to find Spotify playlists.
        </Notice>
      )}
      {job?.status === 'failed' && (
        <Notice tone="danger">
          {job.errorMessage || 'Could not finish reading Spotify playlists.'}{' '}
          {refresh?.resume
            ? 'Resume refresh to check the remaining results.'
            : pending > 0
              ? `Use ${findLabel} to continue from saved pages.`
              : refresh
                ? `Use ${refreshLabel} to try again.`
                : null}
        </Notice>
      )}
      {quote && (
        <BrowseSelectionDialog
          title={refreshing ? refreshLabel : findLabel}
          onClose={() => setDialog(null)}
        >
          <p>
            {formatItemCount(quote.pending, { one: 'track', other: 'tracks' })}{' '}
            {refreshing ? 'to refresh' : 'to check'}. Soundcharts needs at least{' '}
            {formatItemCount(quote.pending + quote.lookups, {
              one: 'request',
              other: 'requests',
            })}{' '}
            if all recordings match, plus another request for each additional
            page of playlists.
          </p>
          <FilterLine>
            {data.budget && (
              <span>
                {formatItemCount(data.budget.remaining, {
                  one: 'request',
                  other: 'requests',
                })}{' '}
                left · resets {formatDateTime(data.budget.resetsAt)}
              </span>
            )}
            <Button onClick={() => setDialog(null)}>Cancel</Button>
            <Button
              disabled={disabled || !quote.pending}
              onClick={() => {
                setDialog(null)
                read({
                  confirmation: quote.confirmation,
                  ...(refreshing && { refresh: true }),
                })
              }}
            >
              {refreshing ? 'Confirm refresh' : 'Confirm read'}
            </Button>
          </FilterLine>
        </BrowseSelectionDialog>
      )}
    </>
  )
}

export function PlaylistOverlaps({
  path,
  id,
  kind,
}: PlaylistExploreParams & { path: string }) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const key = ['playlist', id, 'explore', kind, 'playlists']
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [sort, setSort] = useState<
    Pick<PlaylistOverlapQuery, 'sortBy' | 'direction'>
  >({ sortBy: 'links', direction: 'desc' })
  const [coverage, setCoverage] = useState(false)
  const [evidence, setEvidence] = useState<{
    row: PlaylistOverlap
    tracks: Track[]
  } | null>(null)
  const filters = { q, ...sort }
  const table = useTableWidths('playlist-overlaps', columns)
  const layout = table.layout(columns.map((column) => column.key))
  const query = useVirtualTable<
    Omit<PlaylistOverlapPage, 'items'> & { items: OverlapRow[] }
  >({
    queryKey: [...key, filters],
    pageSize: 50,
    fitDetail: true,
    refetchInterval: (page) =>
      isActiveSimilarJob(page?.job) ? PLAYLIST_SYNC_POLL_MS : false,
    loadPage: async (page, size, signal) => {
      const result = await fetchApiData(
        apiBaseUrl,
        `${path}/playlists?${new URLSearchParams({ ...filters, page: String(page), size: String(size) })}`,
        PlaylistOverlapPageSchema,
        { signal },
      )
      // A recording match can merge duplicates while another page is loading.
      // Evidence indices always refer to the tracks returned with their page.
      return {
        ...result,
        items: result.items.map((row) => ({ ...row, tracks: result.tracks })),
      }
    },
  })
  const read = useMutation({
    mutationFn: (input: OverlapRead) =>
      fetchApiData(
        apiBaseUrl,
        path + '/playlists/read',
        PlaylistOverlapJobSchema,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    retry: false,
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  })
  const data = query.firstPage
  const sortHeader = {
    ...sort,
    onSort: (sortBy: PlaylistOverlapQuery['sortBy']) =>
      setSort({
        sortBy,
        direction:
          sort.sortBy === sortBy
            ? sort.direction === 'asc'
              ? 'desc'
              : 'asc'
            : sortBy === 'name'
              ? 'asc'
              : 'desc',
      }),
  }
  return (
    <>
      {data && (
        <OverlapControls
          key={JSON.stringify([data.confirmation, data.refresh?.confirmation])}
          data={data}
          showCoverage={() => setCoverage(true)}
          read={(input) => read.mutate(input)}
          busy={read.isPending || query.isError}
        />
      )}
      {read.isError && (
        <Notice tone="danger">
          {errorMessage(
            read.error,
            'Could not start reading Spotify playlists.',
          )}
        </Notice>
      )}
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search Spotify playlists"
            value={search}
            maxLength={200}
            onChange={setSearch}
          />
        }
        count={
          query.hasTotal
            ? formatItemCount(query.total, {
                one: 'playlist',
                other: 'playlists',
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
          Could not load Spotify playlists.
        </Notice>
      )}
      <SecondaryTableScroll
        ref={query.scroller}
        onScroll={query.onScroll}
        className="dtl-entries"
        role="region"
        aria-label="Shared playlists"
        data-inspector-scroll=""
        aria-busy={query.isFetching}
      >
        <table
          className="ds-table"
          aria-label="Shared playlists"
          aria-rowcount={query.hasTotal ? query.total + 1 : undefined}
          {...layout.table}
        >
          {layout.colgroup}
          <TableHeader>
            <TableRow>
              <SecondaryTableHead
                sortKey="name"
                label="Playlist"
                resizer={table.resizer('name')}
                {...sortHeader}
              />
              <SecondaryTableHead
                sortKey="links"
                label="Links"
                align="end"
                resizer={table.resizer('links')}
                {...sortHeader}
              />
              <TableHead>Evidence</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.hasTotal && !query.total && (
              <TableState colSpan={3}>
                {q
                  ? 'No playlists match.'
                  : !data?.tracks.length
                    ? 'This playlist has no saved songs to compare.'
                    : data.pending
                      ? 'No shared playlists in saved results.'
                      : 'No shared Spotify playlists found.'}
              </TableState>
            )}
            <SecondaryVirtualRows
              window={query}
              colSpan={3}
              renderRow={(row: OverlapRow, index) => {
                const showEvidence = () =>
                  setEvidence({ row, tracks: row.tracks })
                return (
                  <TableRow
                    key={row.id}
                    aria-rowindex={index + 2}
                    style={{ height: query.rowHeight }}
                  >
                    <TableCell>
                      <PlaylistNameCell
                        playlist={row}
                        library="tracks"
                        notes={
                          row.spotifyUrl && (
                            <ServiceAnchor
                              compact
                              itemTitle={row.name}
                              link={{
                                provider: 'spotify',
                                label: 'Spotify',
                                url: row.spotifyUrl,
                              }}
                            />
                          )
                        }
                      />
                    </TableCell>
                    <TableCell align="end">
                      <Button
                        size="xs"
                        variant="link"
                        aria-label={
                          formatItemCount(row.links, {
                            one: 'shared track',
                            other: 'shared tracks',
                          }) +
                          ' with ' +
                          row.name
                        }
                        onClick={showEvidence}
                      >
                        {formatCount(row.links)}
                      </Button>
                    </TableCell>
                    <TableCell>
                      <Button
                        size="xs"
                        variant="link"
                        aria-label={'Evidence for ' + row.name}
                        onClick={showEvidence}
                      >
                        Evidence
                      </Button>
                    </TableCell>
                  </TableRow>
                )
              }}
            />
          </TableBody>
        </table>
      </SecondaryTableScroll>
      {coverage && data && (
        <TrackEvidence
          tracks={data.tracks}
          onClose={() => setCoverage(false)}
        />
      )}
      {evidence && (
        <TrackEvidence {...evidence} onClose={() => setEvidence(null)} />
      )}
    </>
  )
}
