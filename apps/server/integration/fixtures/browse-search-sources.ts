import type pg from 'pg'
import { z } from 'zod'
import { browseSearchMarkCap } from '@/services/browse-search-values'

/**
 * The search sources the Browse search parity tests compare, each set by
 * mocking `storedBrowseSearch`:
 * - `stored` reads as the application does: stored rows with no marks,
 *   stored and live rows with up to `browseSearchMarkCap` marks, and the
 *   per-field search above it;
 * - `uncapped` reads stored and live rows however many items are marked;
 * - `old` declines every search, so Browse reads one sub-query per field
 *   (`browseTextSearchIds`), as it did before stored rows.
 */
export type SearchSource = 'stored' | 'uncapped' | 'old'
export const searchSources: readonly SearchSource[] = [
  'stored',
  'uncapped',
  'old',
]

/** The mark cap a source passes to `storedBrowseSearch`. */
export function sourceCap(source: SearchSource, cap?: number) {
  return source === 'uncapped' ? Number.MAX_SAFE_INTEGER : cap
}

/**
 * The statement a search reads: stored rows alone (`unmarked`), stored rows
 * and the live rows of marked items (`marked`), or the per-field search.
 */
export type SearchShape = 'unmarked' | 'marked' | 'old'

/** The text of the statement that counts marks before a stored search. */
export const markProbeMarker = 'as marks from ('

const CountRowSchema = z.object({ count: z.coerce.number().int() })

/**
 * The shape a library search of `mediaType` reads from `source` in the
 * database's current state, counted as `storedBrowseSearch` counts marks.
 */
export async function expectedSearchShape(
  pool: pg.Pool,
  mediaType: 'album' | 'track',
  source: SearchSource,
): Promise<SearchShape> {
  if (source === 'old') return 'old'
  const { rows } = await pool.query(
    `select count(*) from browse_search_dirty d
    join media_item m on m.id = d.media_item_id
    where m.media_type = $1 and m.in_library`,
    [mediaType],
  )
  const marks = CountRowSchema.parse(rows[0]).count
  if (marks === 0) return 'unmarked'
  return marks <= (sourceCap(source) ?? browseSearchMarkCap) ? 'marked' : 'old'
}

/**
 * The shape of one search statement, from its text: the per-field
 * sub-queries, the live rows' CTE, or stored rows alone with no read of the
 * marks.
 */
export function statementSearchShape(statement: string): SearchShape {
  if (statement.includes('searchable_values')) return 'old'
  if (statement.includes('browse_search_live')) return 'marked'
  if (
    statement.includes('browse_search_value') &&
    !statement.includes('browse_search_dirty') &&
    !statement.includes('browse_artist_tag_labels')
  )
    return 'unmarked'
  throw new Error('A search statement of no known shape')
}
