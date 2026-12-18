import { browseFilterFieldLabel, type BrowseField } from '@repo/schemas/browse'
import { foldText } from '../fold'
import { facetMatch, facetMatchCondition } from '../compile/facets'
import { readRows, sql, values } from '../compile/sql'
import { unsupported } from '../compile/unsupported'
import type { DeviceRead } from './read'

// Older device rows cannot distinguish a legacy list from a saved public
// snapshot. Use the API until a synced row explicitly rules out a snapshot.
const savedPublic = sql`source = 'library' AND (
  SELECT json_extract(j.item, '$.savedPublic') FROM item_json j
  WHERE j.entity = 'playlist' AND j.rid = playlist.rid
) IS NOT 0`

/** Snapshot entries and their matches are read live by the API. */
export async function checkPublicPlaylistReads(
  read: DeviceRead,
  names: readonly string[],
) {
  if (names.length === 0) return
  const match = sql`sort_name IN ${values(names.map((name) => foldText(name, read.fold)))}`
  const rows = await readRows(
    read.tx,
    sql`SELECT 1 FROM playlist
    WHERE ${match} AND ${savedPublic} LIMIT 1`,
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
    WHERE ${condition} AND ${savedPublic} LIMIT 1`,
  )
  if (rows.length > 0) unsupported('public-playlist')
}
