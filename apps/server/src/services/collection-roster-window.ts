import type {
  AlbumCollectionRosterPage,
  AlbumCollectionRosterQuery,
} from '@repo/schemas/album-collections'
import type { SeriesMemberRosterPage } from '@repo/schemas/musicbrainz-series-directory'

type Members = SeriesMemberRosterPage['members']
type Row = AlbumCollectionRosterPage['items'][number]
export type RosterEntry = { member: Members[number]; ordinal: number }
type Candidate = RosterEntry & { row?: Row }

const pageSize = 50
const pageFor = (ordinal: number) => Math.ceil(ordinal / pageSize)
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

function compareSourceNumbers(a: string, b: string) {
  const numeric = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/
  const an = numeric.test(a) ? Number(a) : null
  const bn = numeric.test(b) ? Number(b) : null
  if (an !== null && bn !== null) return an - bn
  if (an !== null) return -1
  if (bn !== null) return 1
  return collator.compare(a, b)
}

function sortValue(
  entry: Candidate,
  key: AlbumCollectionRosterQuery['sortBy'],
) {
  switch (key) {
    case 'position':
      return entry.ordinal
    case 'sourceNumber':
      return entry.member.number
    case 'title':
      return entry.member.title
    case 'artists':
      return entry.member.artist
    default:
      return entry.row?.[key] ?? null
  }
}

/** Page the pinned order directly. For other orders, keep only candidates
 * through the requested page and hydrate just the winners of source-only sorts. */
export async function readCollectionRosterWindow({
  query,
  sourceTotal,
  readPage,
  resolveRows,
}: {
  query: AlbumCollectionRosterQuery
  sourceTotal: number
  readPage: (page: number) => Promise<Members>
  resolveRows: (page: number, entries: RosterEntry[]) => Promise<Row[]>
}): Promise<AlbumCollectionRosterPage> {
  const result: AlbumCollectionRosterPage = {
    page: query.page,
    pageSize,
    total: sourceTotal,
    sourceTotal,
    items: [],
  }
  const start = (query.page - 1) * pageSize
  if (
    start >= sourceTotal &&
    !query.q &&
    !query.discoverySources &&
    (!query.libraryScope || query.libraryScope === 'all')
  )
    return result
  const end = start + pageSize
  const forward = query.direction === 'asc'
  const natural = query.sortBy === 'position'
  const scoped = Boolean(
    query.discoverySources ||
    (query.libraryScope && query.libraryScope !== 'all'),
  )
  const needle = query.q?.toLowerCase()
  async function entriesFor(page: number) {
    return (await readPage(page)).map((member, index) => ({
      member,
      ordinal: (page - 1) * pageSize + index + 1,
    }))
  }

  if (natural && !scoped && !needle) {
    const first = forward ? start + 1 : Math.max(1, sourceTotal - end + 1)
    const last = forward ? Math.min(end, sourceTotal) : sourceTotal - start
    for (let page = pageFor(first); page <= pageFor(last); page++) {
      const entries = (await entriesFor(page)).filter(
        ({ ordinal }) => ordinal >= first && ordinal <= last,
      )
      result.items.push(...(await resolveRows(page, entries)))
    }
    if (!forward) result.items.reverse()
    return result
  }

  const needsLocal =
    scoped ||
    !['position', 'sourceNumber', 'title', 'artists'].includes(query.sortBy)
  function compare(a: Candidate, b: Candidate) {
    const av = sortValue(a, query.sortBy)
    const bv = sortValue(b, query.sortBy)
    if (av === null && bv !== null) return 1
    if (bv === null && av !== null) return -1
    const diff =
      query.sortBy === 'sourceNumber' &&
      typeof av === 'string' &&
      typeof bv === 'string'
        ? compareSourceNumbers(av, bv)
        : typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : collator.compare(String(av ?? ''), String(bv ?? ''))
    return (forward ? diff : -diff) || a.ordinal - b.ordinal
  }
  const kept: Candidate[] = []
  result.total = 0
  const pages = Math.ceil(sourceTotal / pageSize)
  async function candidatesFor(page: number): Promise<Candidate[]> {
    const entries = (await entriesFor(page)).filter(
      ({ member }) =>
        !needle ||
        member.title.toLowerCase().includes(needle) ||
        member.artist?.toLowerCase().includes(needle),
    )
    if (!needsLocal || !entries.length) return entries
    const rows = new Map(
      (await resolveRows(page, entries)).map((row) => [row.position, row]),
    )
    return entries.flatMap((entry) => {
      const row = rows.get(entry.ordinal)
      return row ? [{ ...entry, row }] : []
    })
  }
  // Limit simultaneous pack reads and local match queries, including on large series.
  for (let offset = 0; offset < pages; offset += 4) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(4, pages - offset) }, (_, i) =>
        candidatesFor(
          natural && !forward ? pages - offset - i : offset + i + 1,
        ),
      ),
    )
    for (const entries of batch) {
      if (natural) {
        if (!forward) entries.reverse()
        kept.push(
          ...entries.slice(
            Math.max(0, start - result.total),
            Math.max(0, end - result.total),
          ),
        )
      } else {
        kept.push(...entries)
      }
      result.total += entries.length
    }
    if (!natural) {
      kept.sort(compare)
      if (kept.length > end) kept.length = end
    }
  }
  const selected = natural ? kept : kept.slice(start)
  if (needsLocal) {
    result.items = selected.flatMap(({ row }) => (row ? [row] : []))
  } else {
    const groups = new Map<number, RosterEntry[]>()
    for (const entry of selected) {
      const page = pageFor(entry.ordinal)
      const group = groups.get(page)
      if (group) group.push(entry)
      else groups.set(page, [entry])
    }
    const byOrdinal = new Map<number, Row>()
    for (const [page, entries] of groups)
      for (const row of await resolveRows(page, entries))
        byOrdinal.set(row.position, row)
    result.items = selected.flatMap(({ ordinal }) => {
      const row = byOrdinal.get(ordinal)
      return row ? [row] : []
    })
  }
  return result
}
