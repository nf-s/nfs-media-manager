import { browseFilterFieldLabel, type BrowseField } from '@repo/schemas/browse'
import { foldText } from '../fold'
import { facetMatch, facetMatchCondition } from '../compile/facets'
import { readRows, sql, values } from '../compile/sql'
import { unsupported } from '../compile/unsupported'
import type { DeviceRead } from './read'

/** Snapshot entries and their matches are read live by the API. */
export async function checkPublicPlaylistReads(
  read: DeviceRead,
  names: readonly string[],
) {
  if (names.length === 0) return
  // The imported directory row's source is 'library' for saved public
  // playlists. Legacy playlists can have that source too.
  const match = sql`sort_name IN ${values(names.map((name) => foldText(name, read.fold)))}`
  const rows = await readRows(
    read.tx,
    sql`SELECT 1 FROM playlist
    WHERE source = 'library' AND ${match} LIMIT 1`,
  )
  if (rows.length > 0) unsupported('public-playlist')
}

/** A suggestion can remain on the device if no public playlist name matches. */
export async function checkPublicPlaylistFacetReads(
  read: DeviceRead,
  fields: readonly BrowseField[],
  q?: string,
) {
  const field = fields.find(
    (field) => field.key === 'playlist' && field.filterable,
  )
  if (!field) return
  const match = facetMatch(
    { ...field, label: browseFilterFieldLabel('playlist', fields) },
    q,
    read.fold,
  )
  const condition = facetMatchCondition(
    match,
    sql`sort_name`,
    sql`sort_name`,
    read.fold,
  )
  const rows = await readRows(
    read.tx,
    sql`SELECT 1 FROM playlist
    WHERE source = 'library' AND ${condition} LIMIT 1`,
  )
  if (rows.length > 0) unsupported('public-playlist')
}
