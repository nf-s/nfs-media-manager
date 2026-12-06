'use client'

import { BrowseSelectVisible } from './browse-selection'
import { rowSelectionWidth } from './merge-bar'
import { TrackSelectionBar, SelectableTrackRow } from './track-merge-bar'
import { useLocalTrackSelection } from '@/hooks/useTrackSelection'

import { useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Music2 } from 'lucide-react'
import {
  SoundchartsIdSchema,
  SoundchartsPlaylistSchema,
  type SoundchartsPlaylist,
} from '@repo/schemas/soundcharts'
import { Thumb } from '@repo/ui/components/ds/artwork'
import { DetailHeader } from '@repo/ui/components/ds/detail-header'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatItemCount,
  formatTrackLength,
} from '@repo/ui/lib/format'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { libraryTrackPlayable } from '@/utils/playback'
import { CatalogLibraryAction } from './catalog-detail'
import { CreatorDetailState } from './creator-detail-state'
import { useDetailView } from './detail-inspector-context'
import { DetailLink } from './detail-link'
import { TrackRowPlay } from './detail-play'
import { useConfig } from './providers'
import {
  soundchartsPlatformLabels,
  soundchartsPlaylistPlatform,
} from './public-playlist-appearances'
import { ReadButton } from './read-button'
import { useTableWidths, type TableColumn } from './secondary-table'
import ServiceIconLinks from './service-icon-links'
import {
  soundchartsReadKey,
  SoundchartsFetchStatus,
  useSoundchartsRead,
} from './soundcharts-refresh'

type Snapshot = NonNullable<SoundchartsPlaylist['snapshot']>
type Receipt = Pick<Snapshot, 'jobId' | 'responseId' | 'observedAt'>

const trackColumns: readonly TableColumn[] = [
  { key: 'position', label: 'Position', width: 40 },
  { key: 'track', label: 'Track', width: 168, fill: true },
  { key: 'actions', label: 'Actions', width: 120, resizable: false },
]

function DateEvidence({ receipt }: { receipt: Receipt }) {
  return (
    <>
      {formatDate(receipt.observedAt)}
      {' · '}
      <DetailLink
        kind="job"
        id={receipt.jobId}
        tab="data"
        view={{ jobResponse: receipt.responseId }}
      >
        Open response
      </DetailLink>
    </>
  )
}

function SnapshotTracks({ snapshot }: { snapshot: Snapshot }) {
  const widths = useTableWidths('public-playlist-tracks', trackColumns)
  const tracks = useLocalTrackSelection(
    JSON.stringify([snapshot.jobId, snapshot.entries[0]?.position]),
    snapshot.entries.map((entry) => entry.track?.id),
  )
  const layout = widths.layout([
    rowSelectionWidth,
    ...trackColumns.map(({ key }) => key),
  ])
  const matched = new Set(snapshot.seedPositions)
  if (!snapshot.entries.length)
    return <State title="No tracks in this snapshot" />
  return (
    <>
      <Table rows="two" aria-label="Tracks in source order" {...layout.table}>
        {layout.colgroup}
        <TableHeader>
          <TableRow>
            <TableHead sticky={0}>
              <BrowseSelectVisible selection={tracks.selection} />
            </TableHead>
            <TableHead
              align="end"
              resizer={widths.resizer('position')}
              aria-label="Position"
            >
              #
            </TableHead>
            <TableHead resizer={widths.resizer('track')}>Track</TableHead>
            <TableHead align="end">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {snapshot.entries.map(({ track, title, artist, position }) => {
            const match = matched.has(position)
            const name = track?.title ?? title ?? 'Track unavailable'
            const by = [
              match && 'Matched track',
              track?.artists.join(', ') || artist,
              track?.durationSec != null &&
                formatTrackLength(track.durationSec * 1000),
              !track && title && 'Track unavailable',
            ]
              .filter(Boolean)
              .join(' · ')
            const identity = (
              <>
                <Thumb size={24}>
                  {track?.artworkUrl ? (
                    <img
                      className="ds-artimg"
                      src={track.artworkUrl}
                      alt=""
                      loading="lazy"
                    />
                  ) : (
                    <Music2 className="ds-i" aria-hidden="true" />
                  )}
                </Thumb>
                <span className="ds-cell-two">
                  <span className="ds-cell-title" title={name}>
                    {name}
                  </span>
                  <span className="ds-cell-sub ds-truncate" title={by}>
                    {by}
                  </span>
                </span>
              </>
            )
            const add = track && (
              <CatalogLibraryAction
                kind="track"
                id={track.id}
                title={track.title}
                inLibrary={track.inLibrary}
                inline
              />
            )
            return (
              <SelectableTrackRow
                key={position}
                tracks={tracks}
                id={track?.id}
                title={name}
                highlighted={match}
              >
                <TableCell align="end" className="ds-num ds-muted">
                  {formatCount(position)}
                </TableCell>
                <TableCell>
                  {track ? (
                    <DetailLink
                      kind="track"
                      id={track.id}
                      className="ds-cell-id"
                    >
                      {identity}
                    </DetailLink>
                  ) : (
                    <span className="ds-cell-id">{identity}</span>
                  )}
                </TableCell>
                <TableCell align="end">
                  {track && libraryTrackPlayable(track) ? (
                    <TrackRowPlay track={track} more={add} />
                  ) : (
                    add
                  )}
                </TableCell>
              </SelectableTrackRow>
            )
          })}
        </TableBody>
      </Table>
      <TrackSelectionBar selection={tracks.selection} />
    </>
  )
}

function SnapshotPages({
  snapshot,
  path,
}: {
  snapshot: Snapshot
  path: string
}) {
  const { apiBaseUrl } = useConfig()
  const [pages, setPages] = useState([0])
  const offset = pages.at(-1) ?? 0
  const params = new URLSearchParams({
    offset: String(offset),
    version: snapshot.jobId,
  })
  const pagePath = `${path}${path.includes('?') ? '&' : '?'}${params}`
  const page = useQuery({
    ...detailNetwork,
    queryKey: soundchartsReadKey(apiBaseUrl, pagePath),
    enabled: offset > 0,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, pagePath, SoundchartsPlaylistSchema, {
        signal: detailRequestSignal(signal),
      }),
  })
  const shown = offset === 0 ? snapshot : (page.data?.snapshot ?? snapshot)
  const loading = offset > 0 && page.isFetching
  const failed =
    offset > 0 && (page.isError || (page.isSuccess && !page.data.snapshot))
  const next = shown.nextOffset
  return (
    <div aria-busy={loading || undefined}>
      {failed && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={page.refetch}>
              Retry
            </ReadButton>
          }
        >
          Could not read this page of the playlist snapshot.
        </Notice>
      )}
      <SnapshotTracks snapshot={shown} />
      {(offset > 0 || shown.nextOffset !== null) && (
        <div className="data-picker" aria-label="Playlist track pages">
          <Button
            size="xs"
            disabled={offset === 0}
            onClick={() => setPages((current) => current.slice(0, -1))}
          >
            Previous page
          </Button>
          <span className="ds-muted">Page {pages.length}</span>
          <Button
            size="xs"
            disabled={loading || failed || next === null || next <= offset}
            onClick={() => {
              if (next !== null)
                setPages((current) =>
                  (current.at(-1) ?? 0) < next ? [...current, next] : current,
                )
            }}
          >
            Next page
          </Button>
        </div>
      )}
    </div>
  )
}

function SourceDetails({
  data,
  seedTrackId,
}: {
  data: SoundchartsPlaylist
  seedTrackId?: string
}) {
  const { source, snapshot, placement } = data
  const matchedTrack = snapshot?.entries.find((entry) =>
    snapshot.seedPositions.includes(entry.position),
  )?.track
  const placementPosition =
    placement?.position == null
      ? EMPTY_VALUE
      : [
          formatCount(placement.position),
          placement.reportedCount !== null
            ? formatCount(placement.reportedCount)
            : null,
        ]
          .filter(Boolean)
          .join(' of ')
  return (
    <Section title="Source details">
      <KeyValues
        items={[
          {
            label: 'Platform',
            value: soundchartsPlaylistPlatform(
              source.platform,
              source.storefront,
            ),
          },
          { label: 'Curator', value: source.curator ?? EMPTY_VALUE },
          ...(snapshot
            ? [
                {
                  label: 'Snapshot',
                  value: <DateEvidence receipt={snapshot} />,
                },
              ]
            : []),
          ...(matchedTrack
            ? [
                {
                  label: 'Matched track',
                  value: (
                    <DetailLink
                      kind="track"
                      id={matchedTrack.id}
                      tab="appearances"
                    >
                      {matchedTrack.title}
                    </DetailLink>
                  ),
                },
              ]
            : []),
          ...(seedTrackId && snapshot
            ? [
                {
                  label: 'Playlist position',
                  value: snapshot.seedPositions.length
                    ? `${snapshot.seedPositions.map((position) => formatCount(position)).join(', ')} of ${formatCount(snapshot.total)}`
                    : 'Unverified in this snapshot',
                },
              ]
            : []),
          ...(placement
            ? [
                {
                  label: 'Reported position',
                  value: (
                    <>
                      {placementPosition}
                      {' · '}
                      <DateEvidence receipt={placement} />
                    </>
                  ),
                },
              ]
            : []),
          { label: 'Data source', value: 'Soundcharts' },
        ]}
      />
    </Section>
  )
}

export function publicPlaylistSeed(params: URLSearchParams) {
  const seed = SoundchartsIdSchema.safeParse(params.get('seedTrackId'))
  return seed.success ? seed.data : undefined
}

export function PublicPlaylistDetail({ id }: { id: string }) {
  const detail = useDetailView()
  const seedTrackId = publicPlaylistSeed(detail.params)
  const snapshotPath = `/api/v1/soundcharts/playlists/${encodeURIComponent(id)}/snapshot`
  const path = seedTrackId
    ? `${snapshotPath}?${new URLSearchParams({ seedTrackId })}`
    : snapshotPath
  const read = useSoundchartsRead({
    path,
    schema: SoundchartsPlaylistSchema,
  })
  const { data, isPending, refetch } = read.query
  usePlaceholderCrumb({ title: data?.source.name ?? '' })
  if (!data)
    return isPending ? (
      <CreatorDetailState pending retry={refetch} subject="public playlist" />
    ) : (
      <SoundchartsFetchStatus read={read} label="public playlist" />
    )
  const { source, snapshot } = data
  return (
    <article className="dtl-detail">
      <DetailHeader
        kind="Public playlist"
        title={source.name}
        links={
          source.sourceUrl && (
            <ServiceIconLinks
              itemTitle={source.name}
              links={[
                {
                  provider: source.platform,
                  label: soundchartsPlatformLabels[source.platform],
                  url: source.sourceUrl,
                },
              ]}
            />
          )
        }
        by={[
          source.curator,
          soundchartsPlaylistPlatform(source.platform, source.storefront),
        ]
          .filter(Boolean)
          .join(' · ')}
        facts={
          snapshot
            ? [
                formatDate(snapshot.observedAt),
                formatItemCount(snapshot.total, {
                  one: 'track',
                  other: 'tracks',
                }),
              ]
            : []
        }
      />
      <SoundchartsFetchStatus read={read} label="playlist snapshot" />
      <Section title="Tracks" flush>
        {snapshot ? (
          <SnapshotPages key={snapshot.jobId} path={path} snapshot={snapshot} />
        ) : (
          <State title="No stored snapshot">
            {!data.configured && 'Soundcharts is unavailable.'}
          </State>
        )}
      </Section>
      <SourceDetails data={data} seedTrackId={seedTrackId} />
    </article>
  )
}
