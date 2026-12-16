'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  type BrowseField,
  type BrowseFilter,
  type BrowseRange,
  type TagLevels,
} from '@repo/schemas/browse'
import { useBrowseFacets } from '@/hooks/useBrowseFacets'
import { aiSearchParams, mediaAiSearchTarget } from '@/utils/ai-search'
import { trackRangeLabel, type BrowseFilterHref } from '@/utils/browse-items'
import { matchingTitleFilters } from '@/utils/browse-suggestions'
import {
  clearCreatorScope,
  type CreatorBrowseScope,
} from '@/utils/creator-browse'
import { loadTrackMatchDiagnosticsPage } from '@/utils/match-diagnostics'
import {
  loadTrackTitleMatches,
  similarToParam,
  trackTitleSuggestions,
} from '@/utils/track-browse'
import {
  similarBrowseFacets,
  similarBrowseTitleMatches,
  type SimilarBrowseRow,
} from '@/utils/similar-track-browse'
import AiSearch from './ai-search'
import { BrowseFilterChips, BrowseFilterPill } from './browse-controls'
import { CreatorScopeChip } from './creator-scope-chip'
import { useConfig } from './providers'
import {
  useLibraryPlaylistSuggestions,
  type SmartPlaylistBrowse,
} from './smart-playlist-controls'

export function TrackBrowseSearch({
  fields,
  filters,
  creator,
  queryIdentity,
  onOpenItem,
  onAddFilter,
  filterHref,
  searchHref,
  setParams,
  ready = true,
  disabled = false,
  matches = false,
  tagLevels,
  catalogParams,
  smart = null,
  recommendations,
  recommendationParams,
  similarTo,
}: {
  fields: BrowseField[]
  filters: BrowseFilter[]
  creator?: CreatorBrowseScope
  queryIdentity: string
  onOpenItem: (id: string, trigger?: HTMLElement) => void
  onAddFilter: (filter: BrowseFilter, keepOpen?: boolean) => void
  filterHref?: BrowseFilterHref
  searchHref?: (value: string) => string
  setParams: (updates: Record<string, string | null>) => void
  ready?: boolean
  disabled?: boolean
  matches?: boolean
  /** Where the Tags suggestions are counted; left out for Auto. */
  tagLevels?: TagLevels
  catalogParams?: Readonly<Record<string, string>>
  /** Tracks Browse: the search box also offers its playlists (PL-44). */
  smart?: SmartPlaylistBrowse | null
  recommendations?: readonly SimilarBrowseRow[]
  recommendationParams?: URLSearchParams
  /** The main Browse search can use a matching track as a Similar seed. */
  similarTo?: { currentId?: string }
}) {
  const { apiBaseUrl } = useConfig()
  const [draft, setDraft] = useState('')
  const facets = useBrowseFacets(
    apiBaseUrl,
    'tracks',
    draft,
    ready && !disabled && (!recommendations || Boolean(similarTo)),
    matches,
    tagLevels,
    false,
    catalogParams,
  )
  const boundedFacets = useMemo(
    () =>
      recommendations &&
      similarBrowseFacets(
        recommendations,
        draft,
        recommendationParams ?? new URLSearchParams(),
      ),
    [recommendations, draft, recommendationParams],
  )
  const suggestions = boundedFacets ?? facets.data ?? []
  const localTitles = similarTo ? undefined : recommendations
  const titleFilters = matchingTitleFilters(
    localTitles ? suggestions : (facets.data ?? []),
    localTitles ? draft : facets.search,
  )
  const titleMatches = useQuery({
    queryKey: [
      'tracks',
      matches ? 'match-title-suggestions' : 'title-suggestions',
      titleFilters,
      ...(creator ? [creator] : []),
      ...(catalogParams ? [catalogParams] : []),
    ],
    enabled: ready && !disabled && !localTitles && titleFilters.length > 0,
    queryFn: async ({ signal }) => {
      if (matches) {
        const result = await loadTrackMatchDiagnosticsPage(
          apiBaseUrl,
          {
            page: 1,
            size: 100,
            filters: titleFilters,
            ranges: [],
            sortBy: 'title',
            direction: 'asc',
            ...creator,
          },
          signal,
        )
        return {
          items: result.items.map(({ id, name, creator, track }) => ({
            id,
            title: name,
            artists: track?.artists ?? (creator ? [creator] : []),
          })),
        }
      }
      return loadTrackTitleMatches(
        apiBaseUrl,
        titleFilters,
        creator,
        signal,
        catalogParams,
      )
    },
  })
  const titlesLoading =
    !localTitles &&
    (facets.isDebouncing ||
      facets.isPending ||
      (titleFilters.length > 0 && titleMatches.isPending))
  const items =
    !titlesLoading && draft.trim() && titleFilters.length > 0
      ? trackTitleSuggestions(
          localTitles
            ? similarBrowseTitleMatches(
                localTitles,
                titleFilters,
                recommendationParams ?? new URLSearchParams(),
              )
            : (titleMatches.data?.items ?? []),
        )
      : []
  const playlistSuggestions = useLibraryPlaylistSuggestions(
    localTitles ? null : smart,
    facets.isDebouncing ? '' : facets.search,
  )
  const options = [...suggestions, ...playlistSuggestions.options].filter(
    (option) =>
      !filters.some(
        (filter) =>
          filter.field === option.field && filter.value === option.value,
      ),
  )
  return (
    <AiSearch
      target={mediaAiSearchTarget(
        'track',
        fields,
        matches ? 'matches' : undefined,
      )}
      queryIdentity={queryIdentity}
      autocomplete={{
        items,
        itemKind: 'track',
        titleFilter:
          similarTo &&
          (({ id, label }) =>
            id === similarTo.currentId
              ? undefined
              : {
                  field: similarToParam,
                  value: id,
                  label: `Similar to ${label}`,
                  count: 0,
                  uncounted: true,
                }),
        smartPlaylists: playlistSuggestions.smartPlaylists,
        onOpenSmartPlaylist: smart
          ? (playlist) => {
              smart.choose(playlist)
              setDraft('')
            }
          : undefined,
        titlesLoading,
        suggestionsFromLastRefresh: facets.fromLastRefresh,
        titlesError:
          !localTitles &&
          (facets.isError ||
            playlistSuggestions.isError ||
            (titleFilters.length > 0 && titleMatches.isError)),
        onOpenItem,
        options,
        placeholder: 'Search titles, artists, albums, playlists...',
        value: draft,
        disabled,
        onOpen: facets.activate,
        onValueChange: setDraft,
        onAddFilter: (filter) => {
          if (filter.field === similarToParam) setDraft('')
          onAddFilter(filter)
        },
        filterHref,
        searchHref,
        onApplyText: (value) => {
          setParams({ q: value || null })
          setDraft('')
        },
      }}
      onApply={(plan) => {
        setParams(aiSearchParams(plan, matches ? 'matches' : undefined))
        setDraft('')
      }}
    />
  )
}

export function TrackBrowseFilterChips({
  q,
  creator,
  filters,
  ranges,
  fields,
  limitResults,
  setParams,
  filterHref,
}: {
  q: string
  creator?: CreatorBrowseScope
  filters: BrowseFilter[]
  ranges: BrowseRange[]
  fields: BrowseField[]
  limitResults?: number
  setParams: (updates: Record<string, string | null>) => void
  filterHref?: BrowseFilterHref
}) {
  return (
    <>
      {creator && (
        <CreatorScopeChip
          scope={creator}
          onMoved={(creatorId) => setParams({ creatorId })}
          onRemove={() => setParams(clearCreatorScope)}
        />
      )}
      {q && (
        <BrowseFilterPill
          removeLabel="Remove search"
          onRemove={() => setParams({ q: null })}
        >
          Search: {q}
        </BrowseFilterPill>
      )}
      <BrowseFilterChips
        filters={filters}
        fields={fields}
        filterHref={filterHref}
        onChange={(next) =>
          setParams({ filters: next.length ? JSON.stringify(next) : null })
        }
      />
      {ranges.map((range) => {
        const label = trackRangeLabel(range, fields)
        return (
          <BrowseFilterPill
            key={range.field}
            removeLabel={`Remove ${label}`}
            onRemove={() =>
              setParams({
                ranges: JSON.stringify(
                  ranges.filter((item) => item.field !== range.field),
                ),
              })
            }
          >
            {label}
          </BrowseFilterPill>
        )
      })}
      {limitResults !== undefined && (
        <BrowseFilterPill
          removeLabel="Remove result limit"
          onRemove={() => setParams({ limitResults: null })}
        >
          Limit: {limitResults}
        </BrowseFilterPill>
      )}
    </>
  )
}
