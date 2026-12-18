'use client'

import { useDeferredValue, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { BrowseCountSchema } from '@repo/schemas/browse'
import { ArtistQuerySchema } from '@repo/schemas/creators'
import { PlaylistBrowsePageSchema } from '@repo/schemas/tracks'
import { Pill, PillLabel, PillModeGlyph } from '@repo/ui/components/ds/pill'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { detailPageHref } from '@/utils/detail-inspector'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { useDetailView } from './detail-inspector-context'
import { useConfig } from './providers'
import { SecondaryHeaderFilter, SecondaryTableSearch } from './secondary-table'
import { MoreRows, RetryButton } from './browse-items'
import { useImportedPlaylistMatches } from './playlist-addition-controls'
import {
  PlaylistHierarchy,
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
} from './playlist-folders'

export function useArtistPlaylistFilter(disabled = false) {
  const view = useDetailView()
  const parsed = ArtistQuerySchema.shape.playlistIds.safeParse(
    view.params.get('playlistIds') ?? undefined,
  )
  const selected = parsed.success ? [...new Set(parsed.data)] : []

  function change(next: string[]) {
    if (disabled) return
    const params = new URLSearchParams(view.params)
    if (next.length) params.set('playlistIds', JSON.stringify(next))
    else params.delete('playlistIds')
    params.delete('page')
    view.replace(params)
  }

  return {
    filters: selected.length
      ? { playlistIds: JSON.stringify(selected) }
      : undefined,
    control: (
      <SecondaryHeaderFilter
        label="Playlists"
        active={selected.length > 0}
        disabled={disabled}
      >
        <ArtistPlaylistChoices
          selected={selected}
          onChange={change}
          disabled={disabled}
        />
      </SecondaryHeaderFilter>
    ),
  }
}

function ArtistPlaylistChoices({
  selected,
  onChange,
  disabled,
}: {
  selected: string[]
  onChange: (ids: string[]) => void
  disabled: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const [search, setSearch] = useState('')
  const name = useDeferredValue(search.trim())
  const library = 'tracks'
  const folders = usePlaylistFolders(library)
  const choices = useImportedPlaylistMatches({ library, name })
  const count = useQuery({
    queryKey: ['playlists', 'artist-filter-count', name],
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-count?${new URLSearchParams(
          name ? { name, playlistFolderLibrary: library } : undefined,
        )}`,
        BrowseCountSchema,
        { signal },
      ),
  })
  const selectedNames = useQuery({
    queryKey: ['playlists', 'artist-filter-selected', selected],
    enabled: selected.length > 0,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-page?${new URLSearchParams({
          ids: JSON.stringify(selected),
          size: String(selected.length),
        })}`,
        PlaylistBrowsePageSchema,
        { signal },
      ),
  })
  const items = choices.data?.pages.flatMap((page) => page.items) ?? []
  const names = new Map<string, string>()
  for (const item of items) names.set(item.id, item.name)
  for (const item of selectedNames.data?.items ?? [])
    names.set(item.id, item.name)
  const failed = choices.isError || count.isError

  return (
    <div className="grid w-64 max-w-full gap-2">
      <SecondaryTableSearch
        label="Search playlist filters"
        placeholder="Search playlists or folders"
        maxLength={200}
        value={search}
        onChange={setSearch}
        disabled={disabled}
      />
      {selected.length > 0 && (
        <div
          className="ds-pills max-h-28 overflow-auto"
          data-wrap=""
          role="group"
          aria-label="Selected playlists"
        >
          {selected.map((id) => {
            const title = names.get(id) ?? 'Selected playlist'
            const parent = playlistParent(folders.data, 'imported', id)
            const path = parent
              ? `${playlistFolderPath(folders.data, parent)} / ${title}`
              : title
            return (
              <Pill asChild mode="required" key={id}>
                <button
                  {...workspaceTabLinkProps(
                    detailPageHref({ kind: 'playlist', id }),
                    title,
                  )}
                  type="button"
                  aria-label={`Remove playlist filter: ${title}`}
                  title={path}
                  disabled={disabled}
                  onClick={() =>
                    onChange(selected.filter((value) => value !== id))
                  }
                >
                  <PillModeGlyph mode="required" />
                  <PillLabel>{title}</PillLabel>
                  <X className="ds-i" aria-hidden="true" />
                </button>
              </Pill>
            )
          })}
        </div>
      )}
      {selectedNames.isError && selected.length > 0 && (
        <Notice
          tone="danger"
          action={<RetryButton onClick={() => selectedNames.refetch()} />}
        >
          Could not load selected playlist names.
        </Notice>
      )}
      {failed && (
        <Notice
          tone="danger"
          action={
            <RetryButton
              onClick={() =>
                Promise.all([
                  choices.isError &&
                    (choices.isFetchNextPageError
                      ? choices.fetchNextPage()
                      : choices.refetch()),
                  count.isError && count.refetch(),
                ])
              }
            />
          }
        >
          Could not load playlists.
        </Notice>
      )}
      {count.data && (
        <span className="ds-muted">
          {formatItemCount(count.data.totalCount, {
            one: 'playlist',
            other: 'playlists',
          })}
        </span>
      )}
      {choices.isSuccess && !items.length && !choices.hasNextPage ? (
        <State size="sm" title="No playlists match" />
      ) : (
        <div
          className="max-h-[min(256px,40dvh)] overflow-auto overscroll-contain [overflow-anchor:none]"
          role="region"
          aria-label="Playlist filter choices"
          aria-busy={choices.isFetching}
          tabIndex={0}
          data-inspector-scroll=""
        >
          <PlaylistHierarchy
            library={library}
            entries={items.map((item) => ({
              ...item,
              playlistId: item.id,
              origin: 'imported',
            }))}
            search={name}
            showCounts={choices.isSuccess && !choices.hasNextPage}
            renderItem={(item) => (
              <label className="ds-menu-item" title={item.name}>
                <input
                  type="checkbox"
                  className="ds-check"
                  checked={selected.includes(item.id)}
                  disabled={
                    disabled ||
                    (selected.length >= 100 && !selected.includes(item.id))
                  }
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...selected, item.id]
                        : selected.filter((id) => id !== item.id),
                    )
                  }
                />
                <span className="ds-truncate">{item.name}</span>
              </label>
            )}
          />
          {choices.isPending && <Skeleton height={10} width="70%" />}
          {choices.hasNextPage && !choices.isError && (
            <MoreRows
              count={1}
              loading={choices.isFetching}
              onVisible={() => void choices.fetchNextPage()}
            />
          )}
        </div>
      )}
    </div>
  )
}
