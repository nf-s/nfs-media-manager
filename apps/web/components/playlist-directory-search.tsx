'use client'

import { useDeferredValue, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import {
  AiPlaylistSearchResponseSchema,
  type AiPlaylistPlan,
} from '@repo/schemas/ai-search'
import {
  PlaylistBrowsePageSchema,
  type PlaylistSummary,
} from '@repo/schemas/tracks'
import type {
  BrowseField,
  BrowseFilter,
  LibraryPlaylistLibrary,
} from '@repo/schemas/browse'
import { fetchApiData } from '@/utils/api'
import { detailPageHref, type DetailTarget } from '@/utils/detail-inspector'
import { scopedHref, type Library } from '@/utils/media-scope'
import {
  smartPlaylistHref,
  listsImportedPlaylists,
} from '@/utils/library-playlists'
import type { AiSearchTarget } from '@/utils/ai-search'
import type { usePlaylistDirectoryFilters } from './playlist-directory-filters'
import { playlistTypeLabel } from './playlist-directory-cells'
import { useDetailInspector } from './detail-inspector-context'
import { useConfig } from './providers'
import { useLibraryView } from './media-scope'
import {
  playlistFolderPath,
  playlistParent,
  usePlaylistFolders,
} from './playlist-folders'
import AiSearch from './ai-search'

const labels = {
  type: 'Type',
  name: 'Name',
  owner: 'Owner',
  description: 'Description',
  source: 'Source',
  seriesType: 'Series type',
  count: 'Count',
  added: 'Added',
  updated: 'Updated',
}
export const playlistSearchFields: BrowseField[] = Object.entries(labels).map(
  ([key, label]) => ({ key, label, type: 'text', filterable: true }),
)

const target: AiSearchTarget<AiPlaylistPlan> = {
  mediaType: 'playlist',
  responseSchema: AiPlaylistSearchResponseSchema,
  describe: (plan) => [
    ...(plan.q ? [`Search: ${plan.q}`] : []),
    ...plan.filters.map(
      (filter) =>
        `${filter.mode ?? 'any'} · ${labels[filter.field]}: ${filter.value}`,
    ),
    ...Object.entries(plan.columnRanges).map(
      ([key, range]) => `${key}: ${range?.min ?? '…'} – ${range?.max ?? '…'}`,
    ),
    `Sort: ${labels[plan.sortBy]} · ${plan.direction === 'asc' ? 'Ascending' : 'Descending'}`,
  ],
}

export function playlistDestination(
  row: PlaylistSummary,
  library: LibraryPlaylistLibrary,
): DetailTarget {
  if (row.collection)
    return {
      kind: 'collection',
      id: row.id,
      mediaType: library === 'albums' ? 'album' : 'film',
    }
  return {
    kind: row.origin === 'library' ? 'library-playlist' : 'playlist',
    id: row.id,
  }
}

export function playlistFolderDirectoryHref(
  view: Library,
  folderId: string,
  current: Pick<URLSearchParams, 'get'>,
) {
  const location = new URLSearchParams({ folder: folderId })
  for (const key of ['view', 'density', 'sortBy', 'direction']) {
    const value = current.get(key)
    if (value) location.set(key, value)
  }
  return scopedHref(`/playlists?${location}`, view)
}

type Directory = ReturnType<typeof usePlaylistDirectoryFilters>
export function PlaylistDirectorySearch({
  library,
  directory,
  params,
  identity,
}: {
  library: LibraryPlaylistLibrary
  directory: Directory
  params: Record<string, string>
  identity: string
}) {
  const { apiBaseUrl } = useConfig()
  const router = useRouter()
  const directoryUrl = useSearchParams()
  const view = useLibraryView()
  const inspector = useDetailInspector()
  const [value, setValue] = useState('')
  const draft = useDeferredValue(value.trim().slice(0, 200))
  const query = {
    ...params,
    q: draft,
    library,
    size: '10',
    ...(params.includeCollections !== 'true'
      ? { playlistFolderLibrary: library }
      : {}),
  }
  const titles = useQuery({
    queryKey: ['playlists', 'suggestions', query],
    enabled: Boolean(draft),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/playlists/browse-page?${new URLSearchParams(query)}`,
        PlaylistBrowsePageSchema,
        { signal },
      ),
  })
  const rows = titles.data?.items ?? []
  const folders = usePlaylistFolders(
    library,
    params.includeCollections !== 'true',
  ).data
  const words = draft.toLowerCase().split(/\s+/).filter(Boolean)
  const folderItems =
    words.length && params.includeCollections !== 'true'
      ? (folders?.folders ?? [])
          .flatMap((folder) => {
            const path = playlistFolderPath(folders, folder.id)
            const label = `Folder: ${path}`
            if (!words.every((word) => label.toLowerCase().includes(word)))
              return []
            return [
              {
                id: `folder:${folder.id}`,
                title: folder.name,
                label,
                href: playlistFolderDirectoryHref(
                  view,
                  folder.id,
                  directoryUrl,
                ),
              },
            ]
          })
          .slice(0, 10)
      : []
  const filters = directory.filters.filters ?? []
  const choices = (
    field: 'type' | 'seriesType' | 'source',
    options: readonly { value: string; label: string }[],
  ) =>
    options.map((option) => ({
      field,
      value: option.value,
      name: option.label,
      label: `${labels[field]}: ${option.label}`,
      count: 0,
      uncounted: true,
    }))
  function addFilter(filter: BrowseFilter) {
    if (
      filters.some(
        (item) => item.field === filter.field && item.value === filter.value,
      )
    )
      return
    directory.update({ filters: JSON.stringify([...filters, filter]) })
  }
  function href(row: PlaylistSummary) {
    return row.type === 'smart'
      ? smartPlaylistHref(library, row.id, row.view ?? {})
      : detailPageHref(playlistDestination(row, library))
  }
  return (
    <AiSearch
      target={target}
      queryIdentity={identity}
      onApply={(plan) => {
        setValue('')
        directory.update({
          ...Object.fromEntries(
            Object.keys(directory.params).map((key) => [key, undefined]),
          ),
          q: plan.q,
          sortBy: plan.sortBy,
          direction: plan.direction,
          filters: plan.filters.length
            ? JSON.stringify(plan.filters)
            : undefined,
          columnRanges: Object.keys(plan.columnRanges).length
            ? JSON.stringify(plan.columnRanges)
            : undefined,
        })
      }}
      autocomplete={{
        placeholder:
          params.includeCollections === 'true'
            ? 'Search collections and series'
            : 'Search playlists',
        value,
        onValueChange: setValue,
        onApplyText: (text) => {
          directory.update({ q: text.slice(0, 200) })
          setValue('')
        },
        options: [
          ...choices('type', directory.typeOptions),
          ...choices('source', directory.sourceOptions),
          ...choices('seriesType', directory.seriesOptions),
          ...(draft
            ? [
                'name',
                ...(listsImportedPlaylists(library)
                  ? ['owner', 'description']
                  : []),
              ].map((field) => ({
                field,
                value: draft,
                label: `${playlistSearchFields.find((item) => item.key === field)?.label}: ${draft}`,
                count: 0,
                uncounted: true,
              }))
            : []),
        ],
        items: [
          ...folderItems,
          ...rows.map((row) => {
            const folderId =
              row.origin === 'collection'
                ? null
                : playlistParent(
                    folders,
                    row.origin === 'library' ? 'library' : 'imported',
                    row.id,
                  )
            return {
              id: row.id,
              title: row.name,
              label: [
                row.name,
                playlistTypeLabel(row),
                folderId && playlistFolderPath(folders, folderId),
              ]
                .filter(Boolean)
                .join(' · '),
            }
          }),
        ],
        titlesLoading: Boolean(draft) && titles.isPending,
        titlesError: titles.isError,
        onAddFilter: addFilter,
        itemHref: (id) => {
          const folder = folderItems.find((item) => item.id === id)
          if (folder) return folder.href
          const row = rows.find((item) => item.id === id)
          return row && href(row)
        },
        onOpenItem: (id, trigger) => {
          const folder = folderItems.find((item) => item.id === id)
          if (folder) {
            router.push(folder.href)
            return
          }
          const row = rows.find((item) => item.id === id)
          if (!row) return
          if (row.type === 'smart' || !inspector) router.push(href(row))
          else inspector.open(playlistDestination(row, library), trigger)
        },
      }}
    />
  )
}
