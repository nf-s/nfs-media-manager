import { AlbumQuerySchema, type AlbumListItem } from '@repo/schemas/media'
import type { PlayableItem, SavedSource } from '@repo/schemas/playback'
import {
  albumPlaybackItems,
  libraryTrackPlayable,
  tracksInAlbum,
} from '@repo/schemas/playback-items'
import {
  PlaylistDetailQuerySchema,
  TRACK_POSITIONS_MAX,
  TrackPositionsQuerySchema,
  TrackQuerySchema,
  type TrackListItem,
} from '@repo/schemas/tracks'
import { listLibraryPlaylistEntries } from './library-playlists'
import { getAlbumDetail, listAlbumBrowsePage } from './media'
import {
  getPlaylistDetail,
  listTrackBrowsePage,
  listTracksAtPositions,
} from './tracks'

const PAGE_SIZE = 100
const LOOKAHEAD = 30

type SourceRow = Pick<AlbumListItem, 'id' | 'mediaType'> | TrackListItem

async function readPage(
  descriptor: SavedSource['descriptor'],
  page: number,
): Promise<SourceRow[]> {
  const paging = { page, size: PAGE_SIZE }
  if (descriptor.type === 'library-playlist') {
    const result = await listLibraryPlaylistEntries(descriptor.id, paging)
    if (result.library === 'albums' || result.library === 'tracks')
      return result.items.map(({ item }) => item)
    return []
  }
  if (descriptor.type !== 'playlist' && descriptor.type !== 'browse') return []
  const query = {
    ...Object.fromEntries(new URLSearchParams(descriptor.params)),
    ...paging,
  }
  if (descriptor.type === 'playlist') {
    const result = await getPlaylistDetail(
      descriptor.id,
      PlaylistDetailQuerySchema.parse(query),
    )
    return (
      result?.items.items.map(
        (entry): SourceRow =>
          entry.kind === 'album'
            ? { mediaType: 'album', id: entry.album.id }
            : entry.track,
      ) ?? []
    )
  }
  if (descriptor.collection === 'albums')
    return (await listAlbumBrowsePage(AlbumQuerySchema.parse(query))).items
  return (await listTrackBrowsePage(TrackQuerySchema.parse(query))).items
}

function sourceReader(descriptor: SavedSource['descriptor']) {
  const pages = new Map<number, SourceRow[]>()
  return async (index: number): Promise<PlayableItem[]> => {
    if (descriptor.type === 'album') return index === 0 ? descriptor.tracks : []
    if (descriptor.type === 'similar-tracks') {
      const track = descriptor.tracks[index]
      return track ? [track] : []
    }
    const page = Math.floor(index / PAGE_SIZE) + 1
    let rows = pages.get(page)
    if (!rows) {
      rows = await readPage(descriptor, page)
      pages.set(page, rows)
    }
    const row = rows[index % PAGE_SIZE]
    if (!row) return []
    if (row.mediaType === 'album') {
      const album = await getAlbumDetail(row.id)
      if (!album) return []
      return descriptor.groupAlbums
        ? albumPlaybackItems(album)
        : tracksInAlbum(album)
    }
    const track = libraryTrackPlayable(row)
    return track ? [track] : []
  }
}

/** Remove one completed source row without expanding a large Browse selection. */
function withoutIndex(
  ranges: SavedSource['remaining'],
  index: number,
): SavedSource['remaining'] {
  return ranges.flatMap(([from, to]): SavedSource['remaining'] => {
    if (index < from || index >= to) return [[from, to]]
    const kept: SavedSource['remaining'] = []
    if (from < index) kept.push([from, index])
    if (index + 1 < to) kept.push([index + 1, to])
    return kept
  })
}

function nextRows(source: SavedSource, shuffle: boolean): number[] {
  const rows: number[] = []
  let candidates: SavedSource['remaining'] = source.remaining
    .map(([from, to]): [number, number] => [from, Math.min(to, source.length)])
    .filter(([from, to]) => from < to)
  while (rows.length < TRACK_POSITIONS_MAX && candidates.length) {
    let offset = shuffle
      ? Math.floor(
          Math.random() * candidates.reduce((sum, [a, b]) => sum + b - a, 0),
        )
      : 0
    let index: number | undefined
    for (const [from, to] of candidates) {
      if (offset < to - from) {
        index = from + offset
        break
      }
      offset -= to - from
    }
    if (index === undefined) break
    rows.push(index)
    candidates = withoutIndex(candidates, index)
  }
  return rows
}

/** Shuffled Tracks Browse can hydrate its scattered positions in one query. */
async function readerForWindow(
  source: SavedSource,
  rows: number[],
  shuffle: boolean,
) {
  const { descriptor } = source
  if (
    !shuffle ||
    !rows.length ||
    descriptor.type !== 'browse' ||
    descriptor.collection !== 'tracks'
  )
    return sourceReader(descriptor)
  const query = TrackPositionsQuerySchema.parse({
    ...Object.fromEntries(new URLSearchParams(descriptor.params)),
    positions: rows.join(','),
  })
  const { items } = await listTracksAtPositions(query)
  const tracks = new Map(
    items.map(({ item, position }) => [position, libraryTrackPlayable(item)]),
  )
  return async (index: number) => {
    const track = tracks.get(index)
    return track ? [track] : []
  }
}

/** Resolve another window of the captured view while its browser is closed. */
export async function refillConnectSource(
  source: SavedSource,
  shuffle: boolean,
): Promise<SavedSource> {
  if (source.upcoming.length >= LOOKAHEAD || !source.remaining.length)
    return source
  const rows = nextRows(source, shuffle)
  const read = await readerForWindow(source, rows, shuffle)
  const upcoming = [...source.upcoming]
  const played = new Set(source.played)
  const skipped = new Set(source.skipped)
  const exhausted = new Set(source.exhausted)
  const used = new Set(
    upcoming.map(({ index, position }) => `${index}:${position}`),
  )
  let remaining = source.remaining
  const shuffledRemainder: SavedSource['upcoming'] = []
  for (const index of rows) {
    if (upcoming.length >= LOOKAHEAD) break
    const tracks = await read(index)
    const available = tracks.flatMap((item, position) => {
      const key = `${index}:${position}`
      return played.has(key) || skipped.has(key)
        ? []
        : [{ key, item, position }]
    })
    if (!available.length) {
      remaining = withoutIndex(remaining, index)
      if (tracks.every((_, pos) => played.has(`${index}:${pos}`)))
        exhausted.add(index)
      continue
    }
    const unseen = available
      .filter(({ key }) => !used.has(key))
      .map(({ position, item }) => ({ index, position, item }))
    if (!shuffle) upcoming.push(...unseen.slice(0, LOOKAHEAD - upcoming.length))
    else if (unseen.length) {
      upcoming.push(
        ...unseen.splice(Math.floor(Math.random() * unseen.length), 1),
      )
      shuffledRemainder.push(...unseen)
    }
  }
  while (upcoming.length < LOOKAHEAD && shuffledRemainder.length)
    upcoming.push(
      ...shuffledRemainder.splice(
        Math.floor(Math.random() * shuffledRemainder.length),
        1,
      ),
    )
  if (
    upcoming.length === source.upcoming.length &&
    remaining === source.remaining
  )
    return source
  return { ...source, upcoming, remaining, exhausted: [...exhausted] }
}
