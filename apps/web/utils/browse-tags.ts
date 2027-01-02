import { z } from 'zod'
import type { PillMode } from '@repo/ui/components/ds/pill'
import { formatCount } from '@repo/ui/lib/format'
import { sameBrowseFilter, type BrowseFilter } from '@repo/schemas/browse'
import type {
  TagCount,
  TagCountCells,
  TagCountColumn,
  TagCountReason,
  TagCountRow,
  TagCounts,
  TagCountMatch,
} from '@repo/schemas/tag-counts'
import { normalizeTagName } from '@repo/schemas/tags'
import { clearLibraryScope } from './library-scope'

/**
 * The tags panel of Browse and Ratings (TAGP-01 to TAGP-19): its URL state,
 * the tag tree built from the counts read, its sorting and expansion, the
 * filter each click writes, and its labels.
 */

export type TagLocation = 'track' | 'album' | 'artist'
/** A column of numbers: the first count, a tag location, or the library. */
export type TagPanelColumn = 'count' | TagLocation | 'library'
export type TagPanelSort = 'name' | TagPanelColumn
export type TagPanelDirection = 'asc' | 'desc'
export type TagPanelLibrary = 'tracks' | 'albums' | 'films'

const TagPanelSortSchema = z.enum([
  'name',
  'count',
  'track',
  'album',
  'artist',
  'library',
])

export type TagPanelState = {
  open: boolean
  wide: boolean
  sort: TagPanelSort
  direction: TagPanelDirection
}

export function readTagPanelState(params: URLSearchParams): TagPanelState {
  return {
    open: params.get('tagPanel') === 'true',
    wide: params.get('tagPanelWide') === 'true',
    sort: TagPanelSortSchema.catch('count').parse(params.get('tagSort')),
    direction: params.get('tagDir') === 'asc' ? 'asc' : 'desc',
  }
}

/**
 * A heading click: the sorted column flips its direction; another column
 * starts A to Z for Tag and largest first for a count. Defaults are left out.
 */
export function tagPanelSortUpdates(
  state: Pick<TagPanelState, 'sort' | 'direction'>,
  key: TagPanelSort,
): Record<string, string | null> {
  const direction =
    state.sort === key
      ? state.direction === 'asc'
        ? 'desc'
        : 'asc'
      : key === 'name'
        ? 'asc'
        : 'desc'
  return {
    tagSort: key === 'count' ? null : key,
    tagDir: direction === 'desc' ? null : direction,
  }
}

/** Library columns, after the first count, in the wide form and the sheet. */
export function tagLocations(library: TagPanelLibrary): TagLocation[] {
  return library === 'tracks'
    ? ['track', 'album', 'artist']
    : library === 'albums'
      ? ['album', 'artist']
      : []
}

/**
 * Column widths in pixels. Tag takes the width that is left and is never
 * less than `tag`; the panel then scrolls sideways. The phone sheet gives
 * Tag and the first count the width of the screen, so it opens with both
 * whole and the other columns a swipe away.
 */
export const tagPanelWidths = {
  tag: 214,
  count: 104,
  location: 92,
  library: 78,
}

/**
 * The indent of one level, in whole pixels, in a Tag column of this width: 12,
 * and down to 4 in a narrow one. The ninth level keeps 182px after its
 * indent, which holds its toggle and a filter chip with a word of 15 letters.
 */
export function tagTreeStep(tagWidth: number) {
  return Math.max(4, Math.min(12, Math.floor((tagWidth - 182) / 8)))
}

/** The wide panel's width until the divider sets one: room for its columns. */
export const tagPanelWideWidths: Record<TagPanelLibrary, string> = {
  tracks: 'min(63%, 680px)',
  albums: 'min(63%, 680px)',
  films: 'min(63%, 460px)',
}

const TagPanelStoredWidthsSchema = z.object({
  docked: z.number().finite().positive().optional(),
  wide: z.number().finite().positive().optional(),
})

/** The widths set with the divider, one for each form of the panel. */
export type TagPanelStoredWidths = z.infer<typeof TagPanelStoredWidthsSchema>

const storedWidthsKey = 'browse-tags-panel:width'

export function readTagPanelWidths(): TagPanelStoredWidths {
  try {
    const raw = window.localStorage.getItem(storedWidthsKey)
    return TagPanelStoredWidthsSchema.catch({}).parse(
      raw ? JSON.parse(raw) : {},
    )
  } catch {
    return {}
  }
}

export function storeTagPanelWidths(widths: TagPanelStoredWidths) {
  try {
    window.localStorage.setItem(storedWidthsKey, JSON.stringify(widths))
  } catch {
    // The width still applies until the page is left.
  }
}

export const outsideKey = '~outside'
export const outsideName = 'Outside the hierarchy'

export type TagPanelCells = {
  count: number
  track?: number
  album?: number
  artist?: number
  /** Absent until the library read answers. */
  library?: number
}

export type TagPanelRow = {
  kind: 'with' | 'without' | 'tag' | 'outside'
  /** The row's path: `/electronic/ambient`, `/~outside/lo-fi`, `with`. */
  id: string
  /** The tag's normalised name; `~outside` for the group row. */
  key: string
  name: string
  depth: number
  cells: TagPanelCells
  /** Listed direct subtags. */
  subtags: number
  /** Visible subtags at any depth, for the evidence sentence. */
  descendants: number
  expanded: boolean
  /** Its mode when the tag is in the Tags filter. */
  mode?: PillMode
  /** Listed while finding a tag only for a match beneath it. */
  context?: boolean
}

export type TagExpansion = {
  /** Expand all is on: `toggled` lists the rows collapsed by hand. */
  all: boolean
  toggled: ReadonlySet<string>
}

/** The normalised key a Tags filter value names. */
export function tagFilterKey(value: string) {
  return normalizeTagName(value)
}

/** Tags filters (`genre`) by tag key, first one per key, with their mode. */
export function tagFilterModes(filters: readonly BrowseFilter[]) {
  const modes = new Map<string, PillMode>()
  for (const filter of filters) {
    if (filter.field !== 'genre') continue
    const key = tagFilterKey(filter.value)
    if (!modes.has(key)) modes.set(key, filter.mode ?? 'any')
  }
  return modes
}

/** Text compared without case or accents, as Find a tag compares it. */
function foldTagText(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

const collator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
})

function cellsOf(
  tag: TagCountCells,
  library: number | undefined,
): TagPanelCells {
  return {
    count: tag.count,
    track: tag.track,
    album: tag.album,
    artist: tag.artist,
    library,
  }
}

function cellValue(cells: TagPanelCells, column: TagPanelColumn) {
  return cells[column] ?? 0
}

type Node = {
  key: string
  name: string
  cells: TagPanelCells
  descendants: number
}

/**
 * Sorts one list of siblings. Ties fall back to the name; a count sort
 * breaks ties A to Z whatever its direction.
 */
export function sortTagSiblings<Item extends Node>(
  items: readonly Item[],
  sort: TagPanelSort,
  direction: TagPanelDirection,
): Item[] {
  const sign = direction === 'asc' ? 1 : -1
  return [...items].sort((left, right) => {
    if (sort === 'name')
      return (
        sign * collator.compare(left.name, right.name) ||
        sign * left.key.localeCompare(right.key)
      )
    const difference =
      cellValue(left.cells, sort) - cellValue(right.cells, sort)
    return (
      sign * difference ||
      collator.compare(left.name, right.name) ||
      left.key.localeCompare(right.key)
    )
  })
}

/**
 * The panel's rows in order: With tags, Without tags, the tree (roots, each
 * expanded row followed by its listed subtags), then Outside the hierarchy.
 * Every tag the counts read returns is listed: it lists the tags with a
 * count in any column and the Tags filter's tags with their parents.
 *
 * With `find` the rows are the tags whose name contains it and the tags above
 * them, opened down to each match, without the summary rows. `expansion` then
 * holds the rows opened or closed by hand while finding.
 */
export function tagPanelRows({
  counts,
  library,
  filters,
  sort,
  direction,
  expansion,
  find = '',
}: {
  counts: TagCounts
  library?: TagCounts
  filters: readonly BrowseFilter[]
  sort: TagPanelSort
  direction: TagPanelDirection
  expansion: TagExpansion
  find?: string
}): TagPanelRow[] {
  const modes = tagFilterModes(filters)
  const libraryCounts = new Map(
    library?.tags.map((tag) => [tag.key, tag.count]),
  )
  const libraryCount = (key: string) =>
    library ? (libraryCounts.get(key) ?? 0) : undefined
  const tags = new Map(counts.tags.map((tag) => [tag.key, tag]))
  const children = new Map<string, TagCount[]>()
  const roots: TagCount[] = []
  const outside: TagCount[] = []
  for (const tag of counts.tags) {
    if (!tag.placed) {
      outside.push(tag)
      continue
    }
    const parents = tag.parents.filter((parent) => tags.has(parent))
    if (!parents.length) roots.push(tag)
    for (const parent of parents)
      children.set(parent, [...(children.get(parent) ?? []), tag])
  }
  const node = (tag: TagCount): Node => ({
    key: tag.key,
    name: tag.name,
    cells: cellsOf(tag, libraryCount(tag.key)),
    descendants: tag.subtags,
  })

  // Whether the tag or a tag beneath it is in the Tags filter.
  const holding = new Map<string, boolean>()
  function holdsFilter(key: string, seen: ReadonlySet<string>): boolean {
    const known = holding.get(key)
    if (known !== undefined) return known
    if (seen.has(key)) return false
    const next = new Set(seen).add(key)
    const result =
      modes.has(key) ||
      (children.get(key) ?? []).some((child) => holdsFilter(child.key, next))
    holding.set(key, result)
    return result
  }
  // A row opens regardless when a listed subtag holding a filter tag
  // matches nothing in the first column.
  const forced = (members: readonly TagCount[]) =>
    members.some(
      (child) => child.count === 0 && holdsFilter(child.key, new Set()),
    )
  const query = foldTagText(find).trim()
  const matches = (tag: TagCount) => foldTagText(tag.name).includes(query)
  // Whether a tag beneath this one matches Find a tag.
  const below = new Map<string, boolean>()
  function matchesBelow(key: string, seen: ReadonlySet<string>): boolean {
    const known = below.get(key)
    if (known !== undefined) return known
    const next = new Set(seen).add(key)
    const result = (children.get(key) ?? []).some(
      (child) =>
        !next.has(child.key) &&
        (matches(child) || matchesBelow(child.key, next)),
    )
    below.set(key, result)
    return result
  }
  const found = (tag: TagCount) =>
    matches(tag) || matchesBelow(tag.key, new Set())
  const open = (id: string, members: readonly TagCount[], hit: boolean) => {
    if (!members.length) return false
    const toggled = expansion.toggled.has(id)
    if (query) return hit !== toggled
    return forced(members) || expansion.all !== toggled
  }

  const rows: TagPanelRow[] = []
  const summary = (kind: 'with' | 'without'): TagPanelRow => {
    const cells = (source: TagCounts): TagPanelCells => {
      const value = (column: TagCountColumn) => {
        const withTags = source.withTags[column]
        if (withTags === undefined) return undefined
        return kind === 'with' ? withTags : source.total - withTags
      }
      return {
        count: value('count') ?? 0,
        track: value('track'),
        album: value('album'),
        artist: value('artist'),
      }
    }
    return {
      kind,
      id: kind,
      key: kind,
      name: kind === 'with' ? 'With tags' : 'Without tags',
      depth: 0,
      cells: {
        ...cells(counts),
        library: library ? cells(library).count : undefined,
      },
      subtags: 0,
      descendants: 0,
      expanded: false,
    }
  }
  if (!query) rows.push(summary('with'), summary('without'))
  const withNode = (tag: TagCount) => ({ ...node(tag), tag })

  function visit(
    tag: TagCount,
    path: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ) {
    const id = `${path}/${tag.key}`
    // A tag never nests under itself, whatever the hierarchy says.
    const members = (children.get(tag.key) ?? []).filter(
      (child) => !ancestors.has(child.key),
    )
    const hit = Boolean(query) && matchesBelow(tag.key, new Set())
    const expanded = open(id, members, hit)
    rows.push({
      kind: 'tag',
      id,
      ...node(tag),
      depth,
      subtags: members.length,
      expanded,
      mode: modes.get(tag.key),
      context: Boolean(query) && !matches(tag),
    })
    if (!expanded) return
    const within = new Set(ancestors).add(tag.key)
    const listed = hit ? members.filter(found) : members
    for (const child of sortTagSiblings(listed.map(withNode), sort, direction))
      visit(child.tag, id, depth + 1, within)
  }
  const listedRoots = query ? roots.filter(found) : roots
  for (const root of sortTagSiblings(
    listedRoots.map(withNode),
    sort,
    direction,
  ))
    visit(root.tag, '', 0, new Set())

  const loose = query ? outside.filter(matches) : outside
  if (loose.length) {
    const id = `/${outsideKey}`
    const expanded = open(id, loose, Boolean(query))
    rows.push({
      kind: 'outside',
      id,
      key: outsideKey,
      name: outsideName,
      depth: 0,
      cells: cellsOf(counts.outside, library?.outside.count),
      subtags: outside.length,
      descendants: 0,
      expanded,
      context: Boolean(query),
    })
    if (expanded)
      for (const member of sortTagSiblings(
        loose.map(withNode),
        sort,
        direction,
      ))
        rows.push({
          kind: 'tag',
          id: `${id}/${member.key}`,
          ...node(member.tag),
          depth: 1,
          subtags: 0,
          expanded: false,
          mode: modes.get(member.key),
        })
  }
  return rows
}

/** Expand all or Collapse all: every row by hand is forgotten. */
export function toggleAllTags(expansion: TagExpansion): TagExpansion {
  return { all: !expansion.all, toggled: new Set() }
}

/** One row's toggle. */
export function toggleTagRow(
  expansion: TagExpansion,
  id: string,
): TagExpansion {
  const toggled = new Set(expansion.toggled)
  if (toggled.has(id)) toggled.delete(id)
  else toggled.add(id)
  return { all: expansion.all, toggled }
}

/**
 * A click on a tag's name (`any`), plus (`required`) or minus (`exclude`):
 * its first Tags filter is removed; when that filter was in the clicked mode
 * that is all, otherwise the tag is added at the end in the clicked mode.
 * Any is written without a mode, as the tag pills add it.
 */
export function toggleTagFilter(
  filters: readonly BrowseFilter[],
  tag: { key: string; name: string },
  mode: PillMode,
): BrowseFilter[] {
  const index = filters.findIndex(
    (filter) =>
      filter.field === 'genre' && tagFilterKey(filter.value) === tag.key,
  )
  const current = index < 0 ? undefined : filters[index]
  const rest = filters.filter((_, position) => position !== index)
  if (current && (current.mode ?? 'any') === mode) return rest
  return [
    ...rest,
    mode === 'any'
      ? { field: 'genre', value: tag.name }
      : { field: 'genre', value: tag.name, mode },
  ]
}

/** The chip in a row: removes the tag's first Tags filter. */
export function removeTagFilter(
  filters: readonly BrowseFilter[],
  key: string,
): BrowseFilter[] {
  const index = filters.findIndex(
    (filter) => filter.field === 'genre' && tagFilterKey(filter.value) === key,
  )
  return filters.filter((_, position) => position !== index)
}

const hasFields: Record<'count' | TagLocation, string> = {
  count: 'hasTags',
  track: 'hasTrackTags',
  album: 'hasAlbumTags',
  artist: 'hasArtistTags',
}
const tagFields: Record<'count' | TagLocation, string> = {
  count: 'genre',
  track: 'trackTag',
  album: 'albumTag',
  artist: 'artistTag',
}

/**
 * The filter behind a number, as Required: the tag at that column's field,
 * or Has tags Yes or No for With tags and Without tags. Outside the
 * hierarchy has none.
 */
export function tagCellFilter(
  row: Pick<TagPanelRow, 'kind' | 'name'>,
  column: TagPanelColumn,
): BrowseFilter | undefined {
  const field = column === 'library' ? 'count' : column
  if (row.kind === 'outside') return undefined
  if (row.kind === 'tag')
    return { field: tagFields[field], value: row.name, mode: 'required' }
  return {
    field: hasFields[field],
    value: row.kind === 'with' ? 'Yes' : 'No',
    mode: 'required',
  }
}

/** Narrow results to these: replaces a filter on the same field and value. */
export function narrowFilters(
  filters: readonly BrowseFilter[],
  filter: BrowseFilter,
): BrowseFilter[] {
  return [...filters.filter((item) => !sameBrowseFilter(item, filter)), filter]
}

/** The read's cell: which row and column of the counts. */
export function tagCellQuery(
  row: Pick<TagPanelRow, 'kind' | 'key'>,
  column: TagPanelColumn,
): { row: TagCountRow; tag?: string; column: TagCountColumn } {
  return {
    row: row.kind,
    ...(row.kind === 'tag' ? { tag: row.key } : {}),
    column: column === 'library' ? 'count' : column,
  }
}

/**
 * The Ratings chart views count the matching items without the Hide
 * without a score cut.
 */
export function unscoredRatingsConfig(config: string): string {
  try {
    const parsed = z
      .record(z.string(), z.unknown())
      .safeParse(JSON.parse(config))
    return parsed.success
      ? JSON.stringify({ ...parsed.data, scoredOnly: false })
      : config
  } catch {
    return config
  }
}

/** The library read keeps only the scope settings of the rows request. */
export function libraryTagCountParams(
  params: URLSearchParams,
): URLSearchParams {
  const scope = [
    ...Object.keys(clearLibraryScope),
    'includeArchived',
    'editions',
    'tagLevels',
  ]
  return new URLSearchParams([...params].filter(([key]) => scope.includes(key)))
}

// Labels ------------------------------------------------------------------

const locationLabels: Record<TagLocation, string> = {
  track: 'Track tags',
  album: 'Album tags',
  artist: 'Artist tags',
}
const locationNouns: Record<TagLocation, string> = {
  track: 'track',
  album: 'album',
  artist: 'artist',
}

export function tagColumnLabel(column: TagPanelColumn, plural: string): string {
  if (column === 'count') return capitalise(plural)
  if (column === 'library') return 'Library'
  return locationLabels[column]
}

export function tagColumnTitle(column: TagPanelColumn, plural: string): string {
  const Plural = capitalise(plural)
  switch (column) {
    case 'count':
      return `${Plural} in the current results that a Tags filter on the row would match, subtags included`
    case 'library':
      return `${Plural} in the whole library, without the current filters`
    case 'track':
      return 'Results with the tag among the track’s own tags'
    case 'album':
      return 'Results with the tag among the album’s tags'
    case 'artist':
      return 'Results with the tag among the artists’ tags'
  }
}

function capitalise(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** `1,204 tracks with Techno · album tags. Show them.` */
export function tagNumberLabel(
  value: number,
  plural: string,
  row: Pick<TagPanelRow, 'kind' | 'name'>,
  column: TagPanelColumn,
): string {
  const what =
    row.kind === 'with'
      ? 'with tags'
      : row.kind === 'without'
        ? 'without tags'
        : `with ${row.name}`
  const where =
    column === 'count'
      ? 'the current results'
      : column === 'library'
        ? 'the library'
        : `${locationNouns[column]} tags`
  return `${formatCount(value)} ${plural} ${what} · ${where}. Show them.`
}

/** The drawer's heading: `Ambient · Tags`, `Without album tags`. */
export function tagEvidenceHeading(
  row: Pick<TagPanelRow, 'kind' | 'name'>,
  column: TagPanelColumn,
): string {
  if (row.kind === 'with' || row.kind === 'without') {
    const word = row.kind === 'with' ? 'With' : 'Without'
    return column === 'count' || column === 'library'
      ? `${word} tags`
      : `${word} ${locationNouns[column]} tags`
  }
  const where =
    column === 'count'
      ? 'Tags'
      : column === 'library'
        ? 'Library'
        : locationLabels[column]
  return `${row.name} · ${where}`
}

/**
 * The drawer's first line: `10 of 25 albums in the current results carry
 * Ambient or one of its 3 subtags.`
 */
export function tagEvidenceSentence({
  row,
  column,
  matches,
  pool,
  plural,
}: {
  row: Pick<TagPanelRow, 'kind' | 'name' | 'descendants'>
  column: TagPanelColumn
  matches: number
  pool: number
  plural: string
}): string {
  const location = column === 'count' || column === 'library' ? null : column
  const meaning =
    row.kind === 'with'
      ? location
        ? `have at least one ${locationNouns[location]} tag`
        : 'have at least one tag'
      : row.kind === 'without'
        ? location
          ? `have no ${locationNouns[location]} tags`
          : 'have no tags'
        : row.kind === 'outside'
          ? 'carry a tag that has no parent or subtag'
          : `carry ${row.name}${row.descendants ? ` or one of its ${formatCount(row.descendants)} subtags` : ''}${location ? ` as ${location === 'album' || location === 'artist' ? 'an' : 'a'} ${locationNouns[location]} tag` : ''}`
  const where =
    column === 'library' ? 'in the library' : 'in the current results'
  return `${formatCount(matches)} of ${formatCount(pool)} ${plural} ${where} ${meaning}.`
}

/** The drawer's tag column: Matched tag, or for With tags its column. */
export function tagEvidenceMatchedLabel(
  row: Pick<TagPanelRow, 'kind'>,
  column: TagPanelColumn,
): string {
  if (row.kind !== 'with') return 'Matched tag'
  return column === 'count'
    ? 'Tags'
    : column === 'library'
      ? 'Library'
      : locationLabels[column]
}

/** The other locations a Without row lists the tags of. */
export function tagEvidenceOtherLocations(
  library: TagPanelLibrary,
  column: TagPanelColumn,
): TagLocation[] {
  return tagLocations(library).filter((location) => location !== column)
}

export function tagLocationLabel(location: TagLocation) {
  return locationLabels[location]
}

/** `Track · Sonovault; Album · Discogs, Last.fm` */
export function tagEvidenceFrom(matched: readonly TagCountMatch[]): string {
  const providers = new Map<TagLocation, string[]>()
  for (const match of matched) {
    if (!match.location) continue
    const known = providers.get(match.location) ?? []
    providers.set(match.location, [
      ...known,
      ...match.providers.filter((name) => !known.includes(name)),
    ])
  }
  return [...providers]
    .map(
      ([location, names]) =>
        `${capitalise(locationNouns[location])}${names.length ? ` · ${names.join(', ')}` : ''}`,
    )
    .join('; ')
}

/** Distinct matched tag names, in the order the read gives them. */
export function tagEvidenceNames(matched: readonly TagCountMatch[]): string[] {
  return [...new Set(matched.map((match) => match.name))]
}

const reasonLabels: Record<TagCountReason, string> = {
  albumNotInLibrary: 'Album not in library',
  albumNoTags: 'Album has no tags',
  artistNoTags: 'Artist has no tags',
  noSpotifyMatch: 'No Spotify match to look up',
  notLookedUp: 'Not looked up',
}

export function tagEvidenceReason(reason: TagCountReason | undefined) {
  return reason ? reasonLabels[reason] : undefined
}
