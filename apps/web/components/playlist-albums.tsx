'use client'

import { useQuery } from '@tanstack/react-query'
import {
  PlaylistAlbumsSchema,
  type PlaylistAlbums as AlbumResults,
} from '@repo/schemas/playlist-albums'
import type { PlaylistExploreParams } from '@repo/schemas/playlist-explore'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { Pills } from '@repo/ui/components/ds/pill'
import { Segmented } from '@repo/ui/components/ds/segmented'
import { FilterLine } from '@repo/ui/components/ds/toolbar'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailNetwork, detailRequestSignal } from '@/utils/detail-request'
import { LibraryAdditionFailures } from './catalog-detail'
import { DetailLink } from './detail-link'
import { useDetailView } from './detail-inspector-context'
import { SourcePopover } from './metadata-source-control'
import { useConfig } from './providers'
import { ReadButton } from './read-button'
import {
  SimilarAlbumBrowser,
  type SimilarAlbumEntry,
} from './similar-album-browser'
import {
  listAlbumEntry,
  tidalAlbumEntry,
  SIMILAR_SOURCE_PARAM,
} from './similar-items'

type TidalAlbum = Extract<AlbumResults, { source: 'tidal' }>['items'][number]

function playlistTidalEntry(
  { item, links, evidence }: TidalAlbum,
  listKey: string[],
): SimilarAlbumEntry[] {
  const [seed] = evidence
  if (!seed) return []
  const details = (
    <ul className="data-picker" aria-label="TIDAL lists">
      {evidence.map((album) => (
        <li key={album.id}>
          <span className="ds-cell-lines">
            <DetailLink kind="album" id={album.id} className="ds-cell-title">
              {album.title}
            </DetailLink>
            <span className="ds-help">
              TIDAL · Position {formatCount(album.position)}
            </span>
          </span>
        </li>
      ))}
      {links > evidence.length && (
        <li>{formatCount(links - evidence.length)} more not shown</li>
      )}
    </ul>
  )
  return [
    {
      ...tidalAlbumEntry(seed.id, item, false, false, details, listKey),
      sharedLists: links,
      shared: (
        <Pills>
          <SourcePopover
            name={item.title}
            pillLabel={formatItemCount(links, {
              one: 'TIDAL list',
              other: 'TIDAL lists',
            })}
          >
            {details}
          </SourcePopover>
        </Pills>
      ),
    },
  ]
}

export function PlaylistAlbums({
  path,
  kind,
  id,
}: PlaylistExploreParams & { path: string }) {
  const view = useDetailView()
  const { apiBaseUrl } = useConfig()
  const source =
    view.params.get(SIMILAR_SOURCE_PARAM) === 'tidal' ? 'tidal' : 'lists'
  const query = useQuery({
    ...detailNetwork,
    queryKey: ['playlist', id, 'explore', kind, 'albums', source],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}/albums?source=${source}`,
        PlaylistAlbumsSchema,
        {
          signal: detailRequestSignal(signal),
        },
      ),
    retry: false,
  })
  const data = query.data
  const additionKey = ['add-playlist-explore-album', kind, id]
  const entries =
    data?.source === 'tidal'
      ? data.items.flatMap((item) => playlistTidalEntry(item, additionKey))
      : (data?.items.map(listAlbumEntry) ?? [])
  return (
    <>
      <FilterLine>
        <Segmented
          label="Similar albums from"
          value={source}
          options={[
            { value: 'lists', label: 'Shared lists' },
            { value: 'tidal', label: 'TIDAL' },
          ]}
          onChange={(next) => {
            const params = new URLSearchParams(view.params)
            params.set(SIMILAR_SOURCE_PARAM, next)
            view.replace(params)
          }}
        />
        {data?.source === 'tidal' && (
          <span className="ds-help">
            {formatItemCount(
              data.read,
              { one: 'album', other: 'albums' },
              data.albums,
            )}{' '}
            with saved TIDAL lists
          </span>
        )}
      </FilterLine>
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => query.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load similar albums.
        </Notice>
      )}
      {query.isPending && <Skeleton />}
      {data && !entries.length && (
        <State
          size="sm"
          title={
            data.source === 'lists'
              ? 'No other albums share these lists'
              : 'No similar albums in saved TIDAL lists'
          }
        >
          {data.source === 'tidal' &&
            data.read < data.albums &&
            'Open Similar on an album to read its TIDAL list.'}
        </State>
      )}
      {data?.source === 'tidal' && (
        <LibraryAdditionFailures mutationKey={additionKey} />
      )}
      {entries.length > 0 && (
        <SimilarAlbumBrowser
          key={source}
          storage="similar-album-lists"
          label="Similar albums"
          entries={entries}
          count={(visible) =>
            formatItemCount(
              visible,
              { one: 'album', other: 'albums' },
              entries.length,
            )
          }
          end={null}
        />
      )}
    </>
  )
}
