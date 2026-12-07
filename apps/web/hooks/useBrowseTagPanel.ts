'use client'

import { useEffect, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { BrowseFilter } from '@repo/schemas/browse'
import { TagCountsSchema } from '@repo/schemas/tag-counts'
import { useConfig } from '@/components/providers'
import { fetchApiData } from '@/utils/api'
import {
  libraryTagCountParams,
  readTagPanelState,
  tagPanelRows,
  tagPanelSortUpdates,
  type TagExpansion,
  type TagPanelLibrary,
  type TagPanelSort,
} from '@/utils/browse-tags'
import { browseRequestSignal } from '@/utils/virtual-browse'
import { clientQueryDefaults } from '@/utils/query-cache'
import { usePhoneWidth } from './useGridDensity'
import { useQueryFetching } from './useQueryFetching'

/** What a Browse page gives its tags panel. */
export type BrowseTagPanelOptions = {
  library: TagPanelLibrary
  /** The page's URL parameters, which hold the panel's state. */
  searchParams: URLSearchParams
  /** The rows request's parameters without page and size. */
  params: URLSearchParams
  setParams: (updates: Record<string, string | null>) => void
  filters: readonly BrowseFilter[]
  /** Writes the page's filter list, keeping the panel and the detail open. */
  changeFilters: (next: BrowseFilter[]) => void
  /** Leaves `filter` as the only filter and clears search, ranges and listening rules. */
  replaceFilters: (filter: BrowseFilter) => void
  /** Selects exactly these items for the selection bar. */
  select: (ids: string[]) => void
  /** Tracks with Group recordings on: the counts are not read. */
  grouped?: boolean
  /** The page has read its saved state. */
  ready: boolean
  /** A layout, page or Ratings view: a change moves the panel to the top. */
  scrollIdentity: string
}

/**
 * The state and reads of the tags panel (TAGP-02 to TAGP-13). The counts are
 * read only while the panel or the phone sheet is open, and the library's
 * only for the wide form or the sheet. Previous counts stay on screen while
 * a new count loads.
 */
export function useBrowseTagPanel(options: BrowseTagPanelOptions) {
  const { apiBaseUrl } = useConfig()
  const { library, searchParams, params, setParams, ready, grouped } = options
  const state = readTagPanelState(searchParams)
  const phone = usePhoneWidth()
  const [sheet, setSheet] = useState(false)
  const [expansion, setExpansion] = useState<TagExpansion>({
    all: false,
    toggled: new Set(),
  })
  // Leaving phone width closes the sheet.
  useEffect(() => {
    if (!phone) setSheet(false)
  }, [phone])
  const docked = state.open && !phone
  const shown = docked || sheet
  const countsParams = params.toString()
  const countsKey = [library, 'tag-counts', countsParams]
  const counts = useQuery({
    queryKey: countsKey,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${library}/tag-counts?${countsParams}`,
        TagCountsSchema,
        { signal: browseRequestSignal(signal) },
      ),
    enabled: ready && shown && !grouped,
    placeholderData: keepPreviousData,
    ...clientQueryDefaults,
    retry: false,
  })
  const libraryParams = libraryTagCountParams(params).toString()
  const libraryCounts = useQuery({
    queryKey: [library, 'tag-counts', libraryParams],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/${library}/tag-counts?${libraryParams}`,
        TagCountsSchema,
        { signal: browseRequestSignal(signal) },
      ),
    enabled: ready && ((docked && state.wide) || sheet) && !grouped,
    placeholderData: keepPreviousData,
    ...clientQueryDefaults,
    retry: false,
  })
  const counting = useQueryFetching(countsKey)
  const rows = counts.data
    ? tagPanelRows({
        counts: counts.data,
        library: libraryCounts.data,
        filters: options.filters,
        sort: state.sort,
        direction: state.direction,
        expansion,
      })
    : undefined

  return {
    ...options,
    state,
    phone,
    docked,
    sheet,
    rows,
    total: counts.data?.total,
    libraryTotal: libraryCounts.data?.total,
    counting,
    countError: counts.isError,
    async retry() {
      await counts.refetch()
    },
    expansion,
    setExpansion,
    toggle() {
      setParams({
        tagPanel: state.open ? null : 'true',
      })
    },
    openSheet() {
      setSheet(true)
    },
    closeSheet() {
      setSheet(false)
    },
    widen() {
      setParams({ tagPanelWide: state.wide ? null : 'true' })
    },
    sort(key: TagPanelSort) {
      setParams(tagPanelSortUpdates(state, key))
    },
  }
}

export type BrowseTagPanel = ReturnType<typeof useBrowseTagPanel>
