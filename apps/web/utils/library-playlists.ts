import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import {
  albumBrowseFields,
  filmBrowseFields,
  formatBrowseFilterValue,
  isTagBrowseField,
  LIBRARY_PLAYLIST_FILTER_FIELD,
  PLAYLIST_FOLDER_FILTER_FIELD,
  trackBrowseFields,
  type BrowseField,
  type BrowseFilter,
} from '@repo/schemas/browse'
import { subscriptionBrowseFieldsFor } from '@repo/schemas/subscriptions'
import type { PlaylistAlbumCheck } from '@repo/schemas/tracks'
import {
  CreateLibraryPlaylistSchema,
  libraryBrowseParams,
  LibraryPlaylistAdditionUndoneSchema,
  LibraryPlaylistCreatedSchema,
  LibraryPlaylistDetailSchema,
  LibraryPlaylistEntryAdditionInputSchema,
  LibraryPlaylistEntryAdditionSchema,
  LibraryPlaylistEntryCheckInputSchema,
  LibraryPlaylistEntryCheckSchema,
  LibraryPlaylistEntryRemovalInputSchema,
  LibraryPlaylistEntryRemovalSchema,
  LibraryPlaylistEntryRestoreInputSchema,
  LibraryPlaylistEntryRestoreSchema,
  LibraryPlaylistEntriesPageSchema,
  LibraryPlaylistListQuerySchema,
  LibraryPlaylistMembershipsSchema,
  LibraryPlaylistNameSchema,
  LibraryPlaylistPageSchema,
  LIBRARY_PLAYLIST_PAGE_MAX,
  UpdateLibraryPlaylistSchema,
  type CreateLibraryPlaylist,
  type LibraryPlaylistDuplicates,
  type LibraryPlaylistEntryAddition,
  type LibraryPlaylistEntryCheck,
  type LibraryPlaylistEntryRemovalInput,
  type LibraryPlaylistLibrary,
  type LibraryPlaylistListQuery,
  type LibraryPlaylistSummary,
  type LibraryPlaylistSelection,
  libraryPlaylistNouns,
  type LibraryPlaylistView,
} from '@repo/schemas/library-playlists'
import { formatCount, formatDate, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from './api'
import { detailQuery, detailRequestSignal, detailRetry } from './detail-request'
import type {
  FilterSuggestion,
  SmartPlaylistSuggestion,
} from './browse-suggestions'
import type { Library } from './media-scope'

export { libraryPlaylistNouns } from '@repo/schemas/library-playlists'

/** "40 tracks", "1 album", or "6 of 40 tracks" with a total. */
export function libraryItemCount(
  library: LibraryPlaylistLibrary,
  count: number,
  total?: number,
) {
  return formatItemCount(count, libraryPlaylistNouns[library], total)
}

/** The detail kind that opens one of a library's items. */
export const libraryDetailKinds = {
  albums: 'album',
  tracks: 'track',
  films: 'film',
  subscriptions: 'subscription',
  mixes: 'mix',
} as const satisfies Record<LibraryPlaylistLibrary, string>

/**
 * What an Add to playlist action adds: chosen IDs now, or every match of a
 * Browse query less some IDs once Select all matching passes one.
 */
export type PlaylistSubject = {
  library: LibraryPlaylistLibrary
  selection: LibraryPlaylistSelection
  /** How many items the selection holds. */
  count: number
  /** The item's title when the selection is one known item. */
  title: string | null
}

/** The subject for one item, as a row's More menu adds it. */
export function itemSubject(
  library: LibraryPlaylistLibrary,
  item: { id: string; title: string },
): PlaylistSubject {
  return { library, selection: { ids: [item.id] }, count: 1, title: item.title }
}

/**
 * The subject for one item outside the library, before it is added: it names
 * the item and holds no library ID, so no playlist is shown as holding it.
 * The picker's `prepare` adds the item and gives its `itemSubject`.
 */
export function outsideItemSubject(
  library: LibraryPlaylistLibrary,
  title: string,
): PlaylistSubject {
  return { library, selection: { ids: [] }, count: 1, title }
}

type SelectionRow = { id: string; title: string; inLibrary?: boolean }

/**
 * PL-02: the selection bar's subject, the ticked rows in the library in
 * selection order. A ticked row the table has loaded as outside the library
 * is left out; with none left the count is 0.
 */
export function selectionSubject(
  library: LibraryPlaylistLibrary,
  ids: readonly string[],
  rows: readonly (SelectionRow | null | undefined)[],
): PlaylistSubject {
  const loaded = new Map(
    rows.flatMap((row): [string, SelectionRow][] =>
      row ? [[row.id, row]] : [],
    ),
  )
  const inLibrary = ids.filter((id) => loaded.get(id)?.inLibrary !== false)
  const [first] = inLibrary
  return {
    library,
    selection: { ids: inLibrary },
    count: inLibrary.length,
    title:
      inLibrary.length === 1 && first !== undefined
        ? (loaded.get(first)?.title ?? null)
        : null,
  }
}

/**
 * PL-32: the subject of Select all matching, every match of the view's Browse
 * query (its parameters as Browse sends them) less the unticked rows. `count`
 * is how many the server will add: those Browse lists at the In library scope.
 * Parameters that are not part of the library's view, such as the `library`
 * Subscriptions and Mixes Browse send, are left out: the playlist names it.
 */
export function matchingSubject(
  library: LibraryPlaylistLibrary,
  params: URLSearchParams,
  excludeIds: readonly string[],
  count: number,
): PlaylistSubject {
  return {
    library,
    selection: {
      query: Object.fromEntries(
        [...params].filter(([key]) =>
          libraryBrowseParams[library].includes(key),
        ),
      ),
      excludeIds: [...excludeIds],
    },
    count,
    title: null,
  }
}

/** PL-02: why Add to playlist cannot take items outside the library. */
export const outsideLibraryReason =
  'Items outside the library cannot be added to a playlist.'
export const notInAppReason =
  'Rows not in the app cannot be added to a playlist.'

/**
 * Why Add to playlist cannot take a whole-result selection, or null: at the
 * Outside scope the view shows no item in the library (PL-32), and a failed
 * count gives its request's message.
 */
export function matchingBlocked(count: {
  outside: boolean
  error: string | null
}) {
  return count.outside ? outsideLibraryReason : count.error
}

/**
 * How many items a whole-result selection adds: the view's count at the In
 * library scope less the unticked rows in the library.
 */
export function matchingCount(
  inLibraryTotal: number,
  selection: { excludeIds: readonly string[]; outsideExcluded: number },
) {
  return Math.max(
    0,
    inLibraryTotal - (selection.excludeIds.length - selection.outsideExcluded),
  )
}

/** The one item's title, when the subject is a single named item. */
export function singleTitle(subject: PlaylistSubject) {
  return subject.count === 1 ? subject.title : null
}

/** The one item's ID, for showing which playlists already hold it. */
export function singleItemId(subject: PlaylistSubject) {
  return subject.count === 1 &&
    'ids' in subject.selection &&
    subject.selection.ids.length === 1
    ? subject.selection.ids[0]
    : undefined
}

const quote = (text: string) => `“${text}”`

export function subjectName(subject: PlaylistSubject, count = subject.count) {
  const title = singleTitle(subject)
  return title === null
    ? libraryItemCount(subject.library, count)
    : quote(title)
}

/** The picker's heading: "Add 40 tracks to a playlist". */
export function pickerHeading(subject: PlaylistSubject) {
  return `Add ${subjectName(subject)} to a playlist`
}

/** The New playlist step's button: "Create and add 40". */
export function createButtonLabel(subject: PlaylistSubject) {
  return singleTitle(subject) === null
    ? `Create and add ${formatCount(subject.count)}`
    : 'Create and add'
}

/**
 * A playlist check: a selection's, or an album's, whose total is null when
 * its track list is not stored.
 */
export type DuplicatesCheck = LibraryPlaylistEntryCheck | PlaylistAlbumCheck

/** Whether every selected item is already in the playlist. */
export function allPresent(
  subject: PlaylistSubject,
  check: DuplicatesCheck | null,
) {
  return (
    singleTitle(subject) !== null ||
    !check ||
    (check.total !== null && check.present >= check.total)
  )
}

/**
 * The line that says how much of the selection a playlist already holds.
 * `check` is null for one item already known to be there.
 */
export function duplicatesLine(
  subject: PlaylistSubject,
  check: DuplicatesCheck | null,
) {
  const title = singleTitle(subject)
  if (title !== null) return `${quote(title)} is already in this playlist.`
  if (check && check.total === null)
    return `${libraryItemCount(subject.library, check.present)} ${check.present === 1 ? 'is' : 'are'} already in this playlist.`
  const total = check?.total ?? subject.count
  if (allPresent(subject, check))
    return `All ${libraryItemCount(subject.library, total)} are already in this playlist.`
  return `${libraryItemCount(subject.library, check?.present ?? 0, total)} are already in this playlist.`
}

/** One present item as evidence: "Title · Artist". */
export function duplicateEvidence(item: {
  title: string
  creator: string | null
}) {
  return item.creator ? `${item.title} · ${item.creator}` : item.title
}

/** "+1 more" for present items beyond the five shown. */
export function duplicatesMore(check: DuplicatesCheck) {
  const rest = check.present - check.sample.length
  return rest > 0 ? `+${formatCount(rest)} more` : null
}

/** The result line after an addition. */
export function additionResultText(
  subject: PlaylistSubject,
  playlistName: string,
  addition: Pick<
    LibraryPlaylistEntryAddition,
    'added' | 'skipped' | 'repeated'
  >,
) {
  const single = singleTitle(subject) !== null
  const text = `Added ${subjectName(subject, addition.added)} to ${quote(playlistName)}.`
  if (single) return addition.repeated ? `${text} It is now in it twice.` : text
  return [
    text,
    addition.skipped
      ? `Skipped ${formatCount(addition.skipped)} already there.`
      : '',
    addition.repeated
      ? `${formatCount(addition.repeated)} were already there and are now in it twice.`
      : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/** The result line after New playlist: "Created “Name” with 40 tracks." */
export function createdResultText(
  subject: PlaylistSubject,
  playlistName: string,
  added: number,
) {
  return `Created ${quote(playlistName)} with ${subjectName(subject, added)}.`
}

/** The result line after Remove from this playlist. */
export function removedResultText(title: string, playlistName: string) {
  return `Removed ${quote(title)} from ${quote(playlistName)}.`
}

/** The result line after Undo. */
export function undoneResultText(text: string) {
  return `Undone: ${text}`
}

/**
 * A name for a playlist made from a Browse view: the tag values it filters by,
 * then its search text.
 */
export function suggestedPlaylistName(
  filters: readonly BrowseFilter[],
  search: string,
) {
  const parts = filters
    .filter(
      (filter) => isTagBrowseField(filter.field) && filter.mode !== 'exclude',
    )
    .map((filter) => formatBrowseFilterValue(filter.field, filter.value))
  const text = search.trim()
  const name = [...new Set([...parts, ...(text ? [text] : [])])].join(', ')
  const parsed = LibraryPlaylistNameSchema.safeParse(name.slice(0, 200))
  return parsed.success ? parsed.data : ''
}

const NameTakenErrorSchema = z.object({ statusCode: z.literal(409) })

/** Whether a create or rename failed because the name is taken. */
export function playlistNameTaken(error: unknown) {
  return NameTakenErrorSchema.safeParse(error).success
}

const RejectedSelectionSchema = z.object({
  statusCode: z.literal(422),
  message: z.string(),
})

/**
 * The server's reason a selection cannot be added, such as "Only items in
 * the library can be added to a playlist." (PL-02), or null.
 */
export function selectionRejection(error: unknown) {
  const parsed = RejectedSelectionSchema.safeParse(error)
  return parsed.success ? parsed.data.message : null
}

/** Every library playlist read starts with this key. */
export const libraryPlaylistsKey = ['library-playlists'] as const

/** A picker's pages: one library's playlists matching `q`. */
export function libraryPlaylistPickerKey(
  library: LibraryPlaylistLibrary,
  q: string,
  itemId: string | undefined,
) {
  return [...libraryPlaylistsKey, 'picker', library, q, itemId ?? null]
}

const browseCollections = new Set([
  'albums',
  'tracks',
  'films',
  'subscriptions',
  'mixes',
])

/** Refresh saved playlist rows without refetching placement searches. */
export function invalidatePublicPlaylistRows(client: QueryClient, id?: string) {
  const path =
    id && `/api/v1/soundcharts/playlists/${encodeURIComponent(id)}/snapshot`
  return Promise.all([
    client.invalidateQueries({
      queryKey: ['soundcharts'],
      predicate: ({ queryKey }) => {
        const url = queryKey[2]
        if (typeof url !== 'string') return false
        return path
          ? url.split('?')[0] === path
          : url.startsWith('/api/v1/soundcharts/playlists/')
      },
    }),
    ...(id
      ? [client.invalidateQueries({ queryKey: ['playlist', id] })]
      : [
          client.invalidateQueries({
            predicate: ({ queryKey }) =>
              queryKey[0] === 'playlist' && queryKey[2] === 'public-entries',
          }),
        ]),
  ])
}

/**
 * Refreshes library playlists, the Playlists directory, Appears in, and
 * Browse reads filtered by the changed playlist, whose ID is in their key.
 */
export function invalidateLibraryPlaylists(
  client: QueryClient,
  playlistId?: string,
) {
  return client.invalidateQueries({
    predicate: ({ queryKey }) => {
      const [head] = queryKey
      if (
        head === libraryPlaylistsKey[0] ||
        (head === 'playlist' &&
          queryKey[2] === 'explore' &&
          queryKey[3] === 'library-playlist' &&
          (!playlistId || queryKey[1] === playlistId)) ||
        head === 'playlists' ||
        head === 'item-appearances'
      )
        return true
      if (!browseCollections.has(String(head))) return false
      const key = JSON.stringify(queryKey)
      return (
        key.includes(PLAYLIST_FOLDER_FILTER_FIELD) ||
        (playlistId !== undefined && key.includes(playlistId))
      )
    },
  })
}

const base = '/api/v1/library-playlists'
const path = (id: string, rest = '') =>
  `${base}/${encodeURIComponent(id)}${rest}`

/** PL-10: a page of one library's playlists for a picker. */
export function fetchLibraryPlaylistPage(
  apiBaseUrl: string,
  query: Partial<LibraryPlaylistListQuery> &
    Pick<LibraryPlaylistListQuery, 'library'>,
  signal?: AbortSignal,
) {
  const parsed = LibraryPlaylistListQuerySchema.parse(query)
  const params = new URLSearchParams({
    library: parsed.library,
    page: String(parsed.page),
    size: String(parsed.size),
    ...(parsed.type ? { type: parsed.type } : {}),
    ...(parsed.q ? { q: parsed.q, searchFolders: 'true' } : {}),
    ...(parsed.itemId ? { itemId: parsed.itemId } : {}),
  })
  return fetchApiData(
    apiBaseUrl,
    `${base}?${params}`,
    LibraryPlaylistPageSchema,
    {
      signal,
    },
  )
}

/**
 * Every playlist of one library that matches `query`, in name order: the
 * PL-10 pages at their largest size, read until no more remain.
 */
export async function fetchAllLibraryPlaylists(
  apiBaseUrl: string,
  query: Omit<Partial<LibraryPlaylistListQuery>, 'page' | 'size' | 'itemId'> &
    Pick<LibraryPlaylistListQuery, 'library'>,
  signal?: AbortSignal,
) {
  const items: LibraryPlaylistSummary[] = []
  for (let page = 1; ; page += 1) {
    const result = await fetchLibraryPlaylistPage(
      apiBaseUrl,
      { ...query, page, size: LIBRARY_PLAYLIST_PAGE_MAX },
      signal,
    )
    items.push(...result.items)
    if (!result.hasMore) return items
  }
}

/** PL-11: a new playlist, with what its selection added. */
export function createLibraryPlaylist(
  apiBaseUrl: string,
  input: CreateLibraryPlaylist,
) {
  return fetchApiData(apiBaseUrl, base, LibraryPlaylistCreatedSchema, {
    method: 'POST',
    body: JSON.stringify(CreateLibraryPlaylistSchema.parse(input)),
  })
}

/** PL-11: deletes a playlist; it can be restored for 24 hours. */
export function deleteLibraryPlaylist(apiBaseUrl: string, id: string) {
  return fetchApiData(apiBaseUrl, path(id), LibraryPlaylistDetailSchema, {
    method: 'DELETE',
  })
}

export function restoreLibraryPlaylist(apiBaseUrl: string, id: string) {
  return fetchApiData(
    apiBaseUrl,
    path(id, '/restore'),
    LibraryPlaylistDetailSchema,
    { method: 'POST' },
  )
}

/** PL-14: how much of a selection the playlist already holds. */
export function checkLibraryPlaylistEntries(
  apiBaseUrl: string,
  id: string,
  selection: LibraryPlaylistSelection,
  signal?: AbortSignal,
) {
  return fetchApiData(
    apiBaseUrl,
    path(id, '/entries/check'),
    LibraryPlaylistEntryCheckSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        LibraryPlaylistEntryCheckInputSchema.parse({ selection }),
      ),
      signal,
    },
  )
}

/** PL-14: appends a selection, skipping or repeating items already there. */
export function addLibraryPlaylistEntries(
  apiBaseUrl: string,
  id: string,
  selection: LibraryPlaylistSelection,
  duplicates: LibraryPlaylistDuplicates,
  includeIds?: boolean,
) {
  return fetchApiData(
    apiBaseUrl,
    path(id, '/entries'),
    LibraryPlaylistEntryAdditionSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        LibraryPlaylistEntryAdditionInputSchema.parse({
          selection,
          duplicates,
          includeIds,
        }),
      ),
    },
  )
}

/** PL-14: removes what one addition added. */
export function undoLibraryPlaylistAddition(
  apiBaseUrl: string,
  id: string,
  batchId: string,
) {
  return fetchApiData(
    apiBaseUrl,
    path(id, `/entries/batches/${encodeURIComponent(batchId)}`),
    LibraryPlaylistAdditionUndoneSchema,
    { method: 'DELETE' },
  )
}

/** PL-15: removes entries; the batch puts them back. */
export function removeLibraryPlaylistEntries(
  apiBaseUrl: string,
  id: string,
  input: LibraryPlaylistEntryRemovalInput,
) {
  return fetchApiData(
    apiBaseUrl,
    path(id, '/entries/remove'),
    LibraryPlaylistEntryRemovalSchema,
    {
      method: 'POST',
      body: JSON.stringify(LibraryPlaylistEntryRemovalInputSchema.parse(input)),
    },
  )
}

export function restoreLibraryPlaylistEntries(
  apiBaseUrl: string,
  id: string,
  batchId: string,
) {
  return fetchApiData(
    apiBaseUrl,
    path(id, '/entries/restore'),
    LibraryPlaylistEntryRestoreSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        LibraryPlaylistEntryRestoreInputSchema.parse({ batchId }),
      ),
    },
  )
}

/** PL-12: the playlist with its entry and repeat counts. */
export function libraryPlaylistKey(id: string) {
  return [...libraryPlaylistsKey, 'detail', id]
}

export function fetchLibraryPlaylist(
  apiBaseUrl: string,
  id: string,
  signal?: AbortSignal,
) {
  return fetchApiData(apiBaseUrl, path(id), LibraryPlaylistDetailSchema, {
    signal,
  })
}

/**
 * The playlist read that its detail, its page and the playlist names share:
 * whichever mounts first starts it, so each spreads these options and it
 * ends within `detailRequestSignal`'s time limit.
 */
export function libraryPlaylistOptions(apiBaseUrl: string, id: string) {
  return queryOptions({
    queryKey: libraryPlaylistKey(id),
    queryFn: ({ signal }) =>
      fetchLibraryPlaylist(apiBaseUrl, id, detailRequestSignal(signal)),
    ...detailQuery,
  })
}

/** Retries a playlist read twice, except after the time limit or a not found answer. */
export function libraryPlaylistReadRetry(count: number, error: unknown) {
  return !playlistNotFound(error) && count < 2 && detailRetry(count, error)
}

/** PL-12: a page of entries in position order. */
export function libraryPlaylistEntriesKey(id: string) {
  return [...libraryPlaylistsKey, 'entries', id]
}

export function fetchLibraryPlaylistEntries(
  apiBaseUrl: string,
  id: string,
  page: number,
  size: number,
  signal?: AbortSignal,
) {
  return fetchApiData(
    apiBaseUrl,
    path(
      id,
      `/entries?${new URLSearchParams({ page: String(page), size: String(size) })}`,
    ),
    LibraryPlaylistEntriesPageSchema,
    { signal },
  )
}

/** PL-16: the playlists that hold one item. */
export function libraryPlaylistMembershipsKey(
  library: LibraryPlaylistLibrary,
  itemId: string,
) {
  return [...libraryPlaylistsKey, 'memberships', library, itemId]
}

export function fetchLibraryPlaylistMemberships(
  apiBaseUrl: string,
  library: LibraryPlaylistLibrary,
  itemId: string,
  signal?: AbortSignal,
) {
  return fetchApiData(
    apiBaseUrl,
    `${base}/memberships?${new URLSearchParams({ library, itemId })}`,
    LibraryPlaylistMembershipsSchema,
    { signal },
  )
}

/** PL-11: renames a playlist or smart playlist. */
export function renameLibraryPlaylist(
  apiBaseUrl: string,
  id: string,
  name: string,
) {
  return fetchApiData(apiBaseUrl, path(id), LibraryPlaylistDetailSchema, {
    method: 'PATCH',
    body: JSON.stringify({ name: LibraryPlaylistNameSchema.parse(name) }),
  })
}

/** PL-11: replaces a smart playlist's view. */
export function updateLibraryPlaylistView(
  apiBaseUrl: string,
  id: string,
  view: LibraryPlaylistView,
) {
  return fetchApiData(apiBaseUrl, path(id), LibraryPlaylistDetailSchema, {
    method: 'PATCH',
    body: JSON.stringify(UpdateLibraryPlaylistSchema.parse({ view })),
  })
}

const NotFoundErrorSchema = z.object({ statusCode: z.literal(404) })

/** Whether a read failed because the playlist no longer exists. */
export function playlistNotFound(error: unknown) {
  return NotFoundErrorSchema.safeParse(error).success
}

/** "Created “Name”." after New playlist on the Playlists page. */
export function createdPlaylistText(playlistName: string) {
  return `Created ${quote(playlistName)}.`
}

/** "Deleted “Name”." after Delete playlist. */
export function deletedPlaylistText(playlistName: string) {
  return `Deleted ${quote(playlistName)}.`
}

/** "3 tracks are in this playlist more than once." */
export function repeatsNoticeText(
  library: LibraryPlaylistLibrary,
  repeats: number,
) {
  return `${libraryItemCount(library, repeats)} ${repeats === 1 ? 'is' : 'are'} in this playlist more than once.`
}

/** "Removed 3 repeats from “Name”." after Remove repeats. */
export function removedRepeatsText(removed: number, playlistName: string) {
  return `Removed ${formatItemCount(removed, { one: 'repeat', other: 'repeats' })} from ${quote(playlistName)}.`
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** The library's items as a heading: "Tracks". */
export function libraryItemsTitle(library: LibraryPlaylistLibrary) {
  return capital(libraryPlaylistNouns[library].other)
}

/** The action that filters Browse by a playlist: "Filter tracks". */
export function filterItemsLabel(library: LibraryPlaylistLibrary) {
  return `Filter ${libraryPlaylistNouns[library].other}`
}

/** A playlist's header facts: "52 tracks · Updated 28 Nov 2026 · Library". */
export function libraryPlaylistFacts(playlist: {
  library: LibraryPlaylistLibrary
  entryCount: number | null
  updatedAt: string
}) {
  return [
    playlist.entryCount === null
      ? libraryItemsTitle(playlist.library)
      : libraryItemCount(playlist.library, playlist.entryCount),
    `Updated ${formatDate(playlist.updatedAt)}`,
    'Library',
  ]
}

const fieldLabel = (fields: readonly BrowseField[], key: string) =>
  fields.find((field) => field.key === key)?.label ?? key

/** The creator column of a library's entries, named as its Browse names it. */
export const libraryCreatorLabels: Record<LibraryPlaylistLibrary, string> = {
  albums: fieldLabel(albumBrowseFields, 'artist'),
  tracks: fieldLabel(trackBrowseFields, 'artist'),
  films: fieldLabel(filmBrowseFields, 'director'),
  subscriptions: fieldLabel(
    subscriptionBrowseFieldsFor('subscriptions'),
    'source',
  ),
  mixes: fieldLabel(subscriptionBrowseFieldsFor('mixes'), 'source'),
}

/** The libraries whose items the player can play. */
export type PlayableLibrary = Extract<
  LibraryPlaylistLibrary,
  'albums' | 'tracks'
>

export function playableLibrary(
  library: LibraryPlaylistLibrary,
): PlayableLibrary | null {
  return library === 'albums' || library === 'tracks' ? library : null
}

/**
 * PL-17: whether a library's Playlists page lists imported playlists beside
 * its own, and so offers Import playlists and the imported-playlist columns.
 */
export function listsImportedPlaylists(library: LibraryPlaylistLibrary) {
  return library === 'albums' || library === 'tracks'
}

/** The playlist library of the library a page is scoped to; Artists has none. */
export function playlistLibraryForView(
  view: Library,
): LibraryPlaylistLibrary | null {
  switch (view) {
    case 'album':
      return 'albums'
    case 'track':
      return 'tracks'
    case 'film':
      return 'films'
    case 'subscription':
      return 'subscriptions'
    case 'mix':
      return 'mixes'
    case 'artist':
      return null
  }
}

/** Each library's Browse page. */
export const libraryBrowsePaths: Record<LibraryPlaylistLibrary, string> = {
  albums: '/albums',
  tracks: '/tracks',
  films: '/films',
  subscriptions: '/subscriptions',
  mixes: '/mixes',
}

/** PL-18: the Browse filter on one library playlist. */
export function libraryPlaylistFilter(
  id: string,
  mode: BrowseFilter['mode'] = 'required',
): BrowseFilter {
  return { field: LIBRARY_PLAYLIST_FILTER_FIELD, value: id, mode }
}

/** Filter tracks: the library's Browse with only this playlist's filter. */
export function libraryPlaylistFilterHref(
  library: LibraryPlaylistLibrary,
  id: string,
) {
  return `${libraryBrowsePaths[library]}?${new URLSearchParams({
    filters: JSON.stringify([libraryPlaylistFilter(id)]),
  })}`
}

/** The URL parameter that names the smart playlist a Browse view came from. */
export const SMART_PLAYLIST_PARAM = 'smartPlaylist'

/** A smart playlist opened: its library's Browse with its view and its ID. */
export function smartPlaylistHref(
  library: LibraryPlaylistLibrary,
  id: string,
  view: LibraryPlaylistView,
) {
  const params = new URLSearchParams(view)
  params.set(SMART_PLAYLIST_PARAM, id)
  const path = libraryBrowsePaths[library]
  return `${path}${view.ratings && (library === 'albums' || library === 'films') ? '/ratings' : ''}?${params}`
}

/**
 * PL-44: one library's playlists as Browse search suggestions: a playlist as
 * its filter, "Playlist: Name" with its entry count, and a smart playlist as
 * "Smart playlist: Name", which opens its details.
 */
export function libraryPlaylistSuggestions(
  playlists: readonly Pick<
    LibraryPlaylistSummary,
    'id' | 'type' | 'name' | 'entryCount' | 'view'
  >[],
): {
  options: FilterSuggestion[]
  smartPlaylists: SmartPlaylistSuggestion[]
} {
  const options: FilterSuggestion[] = []
  const smartPlaylists: SmartPlaylistSuggestion[] = []
  for (const { id, type, name, entryCount, view } of playlists) {
    if (type === 'playlist')
      options.push({
        field: LIBRARY_PLAYLIST_FILTER_FIELD,
        value: id,
        name,
        label: `Playlist: ${name}`,
        count: entryCount ?? 0,
      })
    else if (view)
      smartPlaylists.push({
        id,
        name,
        label: `Smart playlist: ${name}`,
      })
  }
  return { options, smartPlaylists }
}

/** The Browse chip of a playlist filter: "Playlist: Name", or "Playlist: removed". */
export function libraryPlaylistChipValue(name: string | null) {
  return name ?? 'removed'
}

/** The library a page is scoped to for each playlist library. */
export const playlistLibraryViews: Record<LibraryPlaylistLibrary, Library> = {
  albums: 'album',
  tracks: 'track',
  films: 'film',
  subscriptions: 'subscription',
  mixes: 'mix',
}
