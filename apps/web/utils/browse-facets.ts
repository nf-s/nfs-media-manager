import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import {
  BrowseFacetQuerySchema,
  TRACK_SUGGESTION_FRESHNESS_HEADER,
  formatBrowseFilterValue,
  formatTagLevelsParam,
  type TagLevels,
} from '@repo/schemas/browse'
import { FilmFilterOptionSchema } from '@repo/schemas/media'
import { fetchApiData } from './api'
import { clientQueryDefaults } from './query-cache'

/** Libraries with a `/facets` endpoint returning filter suggestions. */
export type BrowseFacetCollection =
  | 'albums'
  | 'films'
  | 'tracks'
  | 'artists'
  | 'subscriptions'
  | 'mixes'

/** Mixes are read from the Subscriptions endpoints with their library named. */
function facetEndpoint(collection: BrowseFacetCollection): {
  path: string
  params: Record<string, string>
} {
  return collection === 'mixes'
    ? { path: 'subscriptions', params: { library: collection } }
    : { path: collection, params: {} }
}

type FacetOption = z.infer<typeof FilmFilterOptionSchema>
type FacetResult = FacetOption[] | { publishedOptions: FacetOption[] }
const FacetUnavailableSchema = z.object({ statusCode: z.literal(503) })

/** The server labels a key in Camelot; show it in the chosen notation. */
function withKeyLabel(option: FacetOption): FacetOption {
  if (option.field !== 'musicalKey') return option
  const field = option.label.slice(0, option.label.indexOf(': ') + 2)
  return {
    ...option,
    label: `${field}${formatBrowseFilterValue(option.field, option.value)}`,
  }
}

/** Applied on read, so cached suggestions follow a change of notation. */
export function selectBrowseFacets(result: FacetResult) {
  const fromLastRefresh = !Array.isArray(result)
  const options = fromLastRefresh ? result.publishedOptions : result
  return { options: options.map(withKeyLabel), fromLastRefresh }
}

export function browseFacetOptions(
  apiBaseUrl: string,
  collection: BrowseFacetCollection,
  search: string,
  matches = false,
  /** Where the Tags suggestions are counted; left out for Auto. */
  tagLevels?: TagLevels,
  /** Albums and Films: count archived items, as the list does. */
  includeArchived = false,
  catalogParams?: Readonly<Record<string, string>>,
) {
  // Bound suggestion requests, not the user's full-text filter draft.
  const query = BrowseFacetQuerySchema.parse({ q: search.trim().slice(0, 200) })
  const endpoint = facetEndpoint(collection)
  const levels = formatTagLevelsParam(tagLevels)
  const trackSuggestions = collection === 'tracks' && !matches
  const params = new URLSearchParams({
    q: query.q ?? '',
    limitPerField: String(query.limitPerField),
    ...endpoint.params,
    ...(levels ? { tagLevels: levels } : {}),
    ...(includeArchived ? { includeArchived: 'true' } : {}),
    ...catalogParams,
  })
  return queryOptions({
    queryKey: [
      collection,
      matches ? 'match-facets' : 'facets',
      query.q ?? '',
      ...(levels ? [levels] : []),
      ...(includeArchived ? ['archived'] : []),
      ...(catalogParams && Object.keys(catalogParams).length
        ? [catalogParams]
        : []),
    ],
    queryFn: async ({ signal }): Promise<FacetResult> => {
      let fromLastRefresh = false
      const options = await fetchApiData(
        apiBaseUrl,
        `/api/v1/${endpoint.path}${matches ? '/match-diagnostics' : ''}/facets?${params}`,
        z.array(FilmFilterOptionSchema),
        {
          signal,
          onAnswer: (_, headers) => {
            fromLastRefresh =
              trackSuggestions &&
              headers?.get(TRACK_SUGGESTION_FRESHNESS_HEADER) === 'published'
          },
        },
      )
      return fromLastRefresh ? { publishedOptions: options } : options
    },
    select: (result) => selectBrowseFacets(result).options,
    ...clientQueryDefaults,
    // Let the user change or retry the search after the server's deadline.
    // Preserve the default retry count for other failures.
    ...(trackSuggestions
      ? {
          staleTime: ({ state }: { state: { data?: FacetResult } }) =>
            state.data && !Array.isArray(state.data)
              ? 0
              : clientQueryDefaults.staleTime,
          retry: (failureCount: number, error: unknown) =>
            failureCount < 3 &&
            !FacetUnavailableSchema.safeParse(error).success,
        }
      : {}),
  })
}
