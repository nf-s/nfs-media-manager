import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { canReadDatabaseWithoutCache } from '@/lib/database-read-cache'
import { db } from '@/lib/db'
import { searchText } from '@/lib/resource-search-text'
import {
  artist,
  libraryPlaylist,
  mediaItem,
  playlist,
  subscriptionItem,
  subscriptionSource,
} from '@/schemas/db'
import { scopedArtists } from './artist-browse'
import {
  listedInLibraryBrowse,
  nonredundantTrackRow,
  notAlbumEdition,
  unarchivedMedia,
} from './browse'
import { storedBrowseField } from './browse-expressions'
import { collectionMemberStatus, matchingCollections } from './collections'
import { knownPerson, personMember } from './creators'
import { playlistMember, visiblePlaylists } from './playlist-directory'
import {
  inSubscriptionLibrary,
  subscriptionItemMembership,
  subscriptionSourceMembership,
} from './subscription-library'

/**
 * The resource search index (docs/requirements/search.md): one row per
 * resource a Browse list shows at the All known scope, with the folded keys
 * the search matches and ranks on. Triggers mark source rows in
 * `resource_search_dirty`; `drainResourceSearchMarks` renders them and a
 * sweep corrects anything a mark missed, both under one advisory lock.
 */

type Database = typeof db
type Reader = Pick<Database, 'execute'>

/** The tables that render index rows, in sweep order; also the unit of a mark. */
export const ResourceSearchSourceSchema = z.enum([
  'media',
  'artist',
  'playlist',
  'library_playlist',
  'subscription_item',
  'subscription_source',
])
export type ResourceSearchSource = z.infer<typeof ResourceSearchSourceSchema>
const sweepOrder = ResourceSearchSourceSchema.options
const firstSource: ResourceSearchSource = 'media'

export interface ResourceSearchRef {
  source: ResourceSearchSource
  id: string
}

const ResourceSearchKindSchema = z.enum([
  'album',
  'track',
  'film',
  'artist',
  'person',
  'playlist',
  'library-playlist',
  'smart-playlist',
  'album-collection',
  'film-collection',
  'subscription',
  'mix',
  'channel',
  'show',
])
type ResourceSearchKind = z.infer<typeof ResourceSearchKindSchema>

/** The response group of each kind. */
const kindGroup: Record<ResourceSearchKind, string> = {
  album: 'album',
  track: 'track',
  film: 'film',
  artist: 'artist',
  person: 'person',
  playlist: 'playlist',
  'library-playlist': 'playlist',
  'smart-playlist': 'playlist',
  'album-collection': 'collection',
  'film-collection': 'collection',
  subscription: 'subscription',
  mix: 'mix',
  channel: 'channel',
  show: 'show',
}

/** Marks read per drain batch when the caller gives no smaller limit. */
const drainMarkBatch = 1000
/** IDs listed per sweep batch. */
const sweepBatch = 1000
/** A completed sweep rests this long before the next pass starts. */
export const RESOURCE_SEARCH_SWEEP_REST_HOURS = 24
/**
 * Within the five-minute maintenance invocation, which runs before the
 * device feed's: marks are rendered for up to 10 seconds, then a routine
 * sweep goes on until 20 seconds from the start, for at most 20,000 IDs, so
 * a daily pass over 400,000 IDs takes about 20 runs. While the index has
 * never been built, the sweep goes on until 90 seconds from the start with
 * a ceiling of 200,000 IDs a run: about 4 seconds of the Worker's CPU (the
 * renders fold text in TypeScript), so 400,000 IDs are built in 2 to 4 runs.
 */
const maintenanceDrainBudgetMs = 10_000
const maintenanceBudgetMs = 20_000
const maintenanceSweepRows = 20_000
const firstBuildBudgetMs = 90_000
const firstBuildSweepRows = 200_000
/** The statement and lock budget of a rebuild. */
const rebuildBudgetMs = 60 * 60 * 1000

const SourceRowsSchema = z.array(
  z.object({
    kind: ResourceSearchKindSchema,
    id: z.string(),
    title: z.string(),
    creators: z.array(z.string()),
    alt_names: z.array(z.string()),
    in_library: z.boolean(),
    plays: z.coerce.number().int(),
  }),
)
const CountRowSchema = z.object({ written: z.coerce.number().int() })
const IdRowsSchema = z.array(z.object({ id: z.string() }))
const MarkRowsSchema = z.array(
  z.object({
    key: z.coerce.number().int(),
    source: z.string(),
    id: z.string(),
  }),
)
const LockRowSchema = z.object({ locked: z.boolean(), pending: z.boolean() })
const MaintenanceStateSchema = z.object({
  building: z.boolean(),
  pending: z.boolean(),
  sweep_due: z.boolean(),
})
const StateRowSchema = z.object({
  sweep_source: ResourceSearchSourceSchema.nullable(),
  sweep_after: z.string().nullable(),
  sweep_due: z.boolean(),
})

const ids = (values: readonly string[]) => sql`${sql.param(values)}::text[]`
/** The source row ID each row query is read for, one at a time. */
const ref = sql`ref.id`

const albumPlays = sql`(case when jsonb_typeof(${storedBrowseField('scrobbles', 'album')}) = 'number'
  then (${storedBrowseField('scrobbles', 'album')})::numeric::int else 0 end)`

/**
 * Albums, tracks and films: the rows Browse lists at the All known scope
 * (not archived, not an edition, a library track that no listed row
 * repeats), member as Browse at the In library scope. An album's editions
 * are its alternate names; a track's album is not in its row.
 */
const mediaRow = sql`select ${mediaItem.mediaType}::text as kind, ${mediaItem.id} as id,
    ${mediaItem.title} as title,
    array(select a.name from media_credit c join artist a on a.id = c.artist_id
      where c.media_item_id = ${mediaItem.id}
        and c.role = case when ${mediaItem.mediaType} = 'film' then 'director' else 'artist' end
      order by c.billing_order, a.name, a.id) as creators,
    array_remove(array[${mediaItem.originalTitle}], null)
      || case when ${mediaItem.mediaType} = 'album' then array(
        select e.title from album edition join media_item e on e.id = edition.media_item_id
        where edition.edition_of_id = ${mediaItem.id} order by e.title, e.id)
      else '{}'::text[] end as alt_names,
    case ${mediaItem.mediaType}
      when 'album' then ${listedInLibraryBrowse('album', ref)}
      when 'track' then ${listedInLibraryBrowse('track', ref)}
      else ${listedInLibraryBrowse('film', ref)} end as in_library,
    case ${mediaItem.mediaType}
      when 'album' then ${albumPlays}
      when 'track' then coalesce((select lt.scrobble_count from library_track lt
        where lt.media_item_id = ${mediaItem.id}), 0)
      else 0 end as plays
  from ${mediaItem}
  where ${mediaItem.id} = ${ref} and ${unarchivedMedia}
    and (${mediaItem.mediaType} <> 'album' or ${notAlbumEdition})
    and (${mediaItem.mediaType} <> 'track'
      or (exists (select 1 from library_track lt where lt.media_item_id = ${mediaItem.id})
        and ${nonredundantTrackRow}))`

/** An artist's or person's sort name and the names of the artists merged into it. */
const artistAlternates = sql`array_remove(array[a.sort_name], null)
  || array(select merged.name from artist merged
    where merged.merged_into_id = a.id order by merged.name, merged.id)`

/** People, from an `artist` row, where the People list shows it. */
const personRow = sql`select 'person' as kind, a.id, a.name as title,
    '{}'::text[] as creators, ${artistAlternates} as alt_names,
    ${personMember(sql`a.id`)} as in_library, 0 as plays
  from artist a
  where a.id = ${ref} and a.merged_into_id is null and ${knownPerson(sql`a.id`)}`

/**
 * Artists, where the Artists list shows them, read for the whole batch at
 * once: the list's tests read added and observed names as sets
 * (artistFamilyAdded, artistFamilyObserved), which a statement reads once,
 * but a per-ID subquery reads once per ID.
 */
const artistRows = (values: readonly string[]) => sql`select 'artist' as kind,
    a.id, a.name as title, '{}'::text[] as creators, ${artistAlternates} as alt_names,
    ${scopedArtists({})} as in_library, a.scrobble_count as plays
  from artist a
  where a.id = any(${ids(values)}) and ${scopedArtists({ libraryScope: 'all' })}`

/**
 * Imported playlists as the playlist directory lists them, by owner, and
 * collections as each collection list does, one row per media type listed.
 */
const collectionRow = (kind: 'album' | 'film') => sql`
  select ${`${kind}-collection`}::text as kind, ${playlist.id} as id, ${playlist.name} as title,
    '{}'::text[] as creators, '{}'::text[] as alt_names,
    ${collectionMemberStatus(kind)} as in_library, 0 as plays
  from ${playlist}
  where ${playlist.id} = ${ref} and ${matchingCollections(kind, { libraryScope: 'all' })}`
const playlistRow = () => sql`select 'playlist' as kind, p.id, p.name as title,
    array_remove(array[p.owner_name], null) as creators, '{}'::text[] as alt_names,
    ${playlistMember} as in_library, 0 as plays
  from playlist p
  where p.id = ${ref} and ${visiblePlaylists}
  union all ${collectionRow('album')}
  union all ${collectionRow('film')}`

/** Library and smart playlists that are not deleted: always in the library. */
const libraryPlaylistRow = sql`select
    case lp.type when 'smart' then 'smart-playlist' else 'library-playlist' end as kind,
    lp.id, lp.name as title, '{}'::text[] as creators, '{}'::text[] as alt_names,
    true as in_library, 0 as plays
  from ${libraryPlaylist} lp
  where lp.id = ${ref} and lp.deleted_at is null`

/**
 * Subscription items and mixes, by their source; a mix also by its billed
 * performers.
 */
const mixItem = inSubscriptionLibrary(sql`i.type`, 'mixes')
const subscriptionItemRow = sql`select
    case when ${mixItem} then 'mix' else 'subscription' end as kind,
    i.id, i.title,
    array[s.title] || case when ${mixItem} then array(
      select billed.value from jsonb_array_elements_text(i.artists) with ordinality billed(value, n)
      order by billed.n) else '{}'::text[] end as creators,
    '{}'::text[] as alt_names,
    ${subscriptionItemMembership} as in_library, 0 as plays
  from ${subscriptionItem} i
  join ${subscriptionSource} s on s.id = i.source_id
  where i.id = ${ref}
    and (${inSubscriptionLibrary(sql`i.type`, 'subscriptions')} or ${mixItem})`

/** Channels and shows, with their handle as an alternate name. */
const showSource = inSubscriptionLibrary(sql`s.type`, 'mixes')
const subscriptionSourceRow = sql`select
    case when ${showSource} then 'show' else 'channel' end as kind,
    s.id, s.title, '{}'::text[] as creators,
    array_remove(array[s.handle], null) as alt_names,
    ${subscriptionSourceMembership} as in_library, 0 as plays
  from ${subscriptionSource} s
  where s.id = ${ref}
    and (${inSubscriptionLibrary(sql`s.type`, 'subscriptions')} or ${showSource})`

/**
 * For each source, the index rows of the source row `ref.id` (for
 * `artist`, its person row; see artistRows). Built when
 * read: the collection tests are query builders on the database.
 */
const sourceRow: Record<ResourceSearchSource, () => SQL> = {
  media: () => mediaRow,
  artist: () => personRow,
  playlist: playlistRow,
  library_playlist: () => libraryPlaylistRow,
  subscription_item: () => subscriptionItemRow,
  subscription_source: () => subscriptionSourceRow,
}

/**
 * The index rows of a set of source rows: the row query read for each ID
 * alone. `offset 0` keeps it a per-ID subquery, so every membership test
 * runs once per ID through its indexes rather than as a hashed pass over
 * the whole table, which the planner picks for a batch of IDs.
 */
function sourceRows(source: ResourceSearchSource, values: readonly string[]) {
  const perId = sql`select row.* from unnest(${ids(values)}) ref(id)
    cross join lateral (${sourceRow[source]()} offset 0) row`
  return source === 'artist'
    ? sql`${perId} union all ${artistRows(values)}`
    : perId
}

/** The ID column of each source table, which the sweep walks. */
const sourceIds: Record<ResourceSearchSource, SQL> = {
  media: sql`select ${mediaItem.id} as id from ${mediaItem}`,
  artist: sql`select ${artist.id} as id from ${artist}`,
  playlist: sql`select ${playlist.id} as id from ${playlist}`,
  library_playlist: sql`select ${libraryPlaylist.id} as id from ${libraryPlaylist}`,
  subscription_item: sql`select ${subscriptionItem.id} as id from ${subscriptionItem}`,
  subscription_source: sql`select ${subscriptionSource.id} as id from ${subscriptionSource}`,
}

/**
 * Renders one source's rows of `values` and writes what changed: a row whose
 * columns differ is updated, a missing one inserted, and a stored row of
 * these source rows that was not rendered is deleted. Returns the rows
 * written.
 */
async function renderSource(
  reader: Reader,
  source: ResourceSearchSource,
  values: readonly string[],
) {
  const rendered = SourceRowsSchema.parse(
    (await reader.execute(sourceRows(source, values))).rows,
  ).map((row) => {
    const columns = searchText({
      title: row.title,
      creators: row.creators,
      altNames: row.alt_names,
    })
    return {
      kind: row.kind,
      id: row.id,
      grp: kindGroup[row.kind],
      title: row.title,
      title_key: columns.titleKey,
      title_squash: columns.titleSquash,
      title_order: columns.titleOrder,
      creator_key: columns.creatorKey,
      alt_names: columns.altNames,
      alt_keys: columns.altKeys,
      search_text: columns.searchText,
      in_library: row.in_library,
      plays: row.plays,
    }
  })
  const textArray = (field: string) => sql`array(
    select value from jsonb_array_elements_text(row->${field}::text) with ordinality item(value, n)
    order by item.n)`
  const result = await reader.execute(sql`
    with input as (
      select row->>'kind' as kind, row->>'id' as id, row->>'grp' as grp,
        row->>'title' as title, row->>'title_key' as title_key,
        row->>'title_squash' as title_squash, (row->>'title_order')::bigint as title_order,
        row->>'creator_key' as creator_key,
        ${textArray('alt_names')} as alt_names, ${textArray('alt_keys')} as alt_keys,
        row->>'search_text' as search_text, (row->>'in_library')::boolean as in_library,
        (row->>'plays')::int as plays
      from jsonb_array_elements(${JSON.stringify(rendered)}::jsonb) row
    ), removed as (
      delete from resource_search stored
      where stored.source = ${source} and stored.id = any(${ids(values)})
        and not exists (select 1 from input
          where input.kind = stored.kind and input.id = stored.id)
      returning 1
    ), written as (
      insert into resource_search as stored (kind, id, grp, source, title,
        title_key, title_squash, title_order, creator_key, alt_names, alt_keys, search_text, in_library,
        plays, updated_at)
      select kind, id, grp, ${source}, title, title_key, title_squash, title_order,
        creator_key, alt_names,
        alt_keys, search_text, in_library, plays, now()
      from input
      on conflict (kind, id) do update set grp = excluded.grp,
        source = excluded.source, title = excluded.title,
        title_key = excluded.title_key, title_squash = excluded.title_squash,
        title_order = excluded.title_order, creator_key = excluded.creator_key,
        alt_names = excluded.alt_names, alt_keys = excluded.alt_keys,
        search_text = excluded.search_text, in_library = excluded.in_library,
        plays = excluded.plays, updated_at = excluded.updated_at
      where (stored.grp, stored.source, stored.title, stored.title_key,
          stored.title_squash, stored.title_order, stored.creator_key, stored.alt_names, stored.alt_keys,
          stored.search_text, stored.in_library, stored.plays)
        is distinct from (excluded.grp, excluded.source, excluded.title,
          excluded.title_key, excluded.title_squash, excluded.title_order,
          excluded.creator_key, excluded.alt_names,
          excluded.alt_keys, excluded.search_text, excluded.in_library,
          excluded.plays)
      returning 1
    )
    select (select count(*) from removed) + (select count(*) from written) as written`)
  return CountRowSchema.parse(result.rows[0]).written
}

/**
 * Renders the index rows of the given source rows and writes what changed
 * (see renderSource). Takes no lock: drains and sweeps call it under theirs.
 * Returns the rows written.
 */
export async function renderResourceSearchRows(
  reader: Reader,
  refs: readonly ResourceSearchRef[],
): Promise<number> {
  let written = 0
  for (const source of sweepOrder) {
    const values = [
      ...new Set(
        refs.filter((ref) => ref.source === source).map((ref) => ref.id),
      ),
    ].sort()
    if (values.length > 0) written += await renderSource(reader, source, values)
  }
  return written
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

/**
 * Runs `work` in a transaction holding the index's write lock, with lock and
 * statement timeouts ending at `deadline`. Without `wait`, a held lock skips
 * the work. Undefined when the lock was not taken; `pending` says whether
 * marks were waiting when it was tried.
 */
async function withIndexLock<T>(
  database: Database,
  options: { wait: boolean; deadline: number },
  work: (tx: Transaction) => Promise<T>,
): Promise<{ done: T | undefined; pending: boolean }> {
  const remainingMs = String(Math.max(1, options.deadline - Date.now()))
  return database.transaction(async (tx) => {
    const lock = sql`hashtextextended(current_schema() || ':resource_search', 0)`
    const result = await tx.execute(sql`select
      set_config('lock_timeout', ${remainingMs}, true),
      set_config('statement_timeout', ${remainingMs}, true),
      ${options.wait ? sql`pg_advisory_xact_lock(${lock}) is not null` : sql`pg_try_advisory_xact_lock(${lock})`} as locked,
      exists (select 1 from resource_search_dirty) as pending`)
    const { locked, pending } = LockRowSchema.parse(result.rows[0])
    if (!locked) return { done: undefined, pending }
    return { done: await work(tx), pending }
  })
}

/**
 * Renders marked source rows, oldest marks first, in batches of at most
 * `limit` marks until none remain or `budgetMs` has passed, and deletes only
 * the marks each batch read, so a mark made meanwhile stays. Returns at once
 * with nothing rendered when another drain or sweep holds the lock.
 * `rendered` counts the source rows rendered; `pending` says marks remain.
 */
export async function drainResourceSearchMarks(
  database: Database,
  options: { limit: number; budgetMs: number },
): Promise<{ rendered: number; pending: boolean }> {
  const deadline = Date.now() + options.budgetMs
  const limit = Math.max(1, Math.min(options.limit, drainMarkBatch))
  let rendered = 0
  try {
    for (;;) {
      const batch = await withIndexLock(
        database,
        { wait: false, deadline },
        async (tx) => {
          const marks = MarkRowsSchema.parse(
            (
              await tx.execute(sql`select key, source, id from resource_search_dirty
                order by key limit ${limit}`)
            ).rows,
          )
          const refs = marks.flatMap(({ source, id }) => {
            const parsed = ResourceSearchSourceSchema.safeParse(source)
            return parsed.success ? [{ source: parsed.data, id }] : []
          })
          await renderResourceSearchRows(tx, refs)
          if (marks.length > 0)
            await tx.execute(sql`delete from resource_search_dirty
              where key = any(${sql.param(marks.map(({ key }) => key))}::bigint[])`)
          return {
            read: marks.length,
            rendered: new Set(refs.map((ref) => `${ref.source}:${ref.id}`))
              .size,
          }
        },
      )
      if (!batch.done) return { rendered, pending: batch.pending }
      rendered += batch.done.rendered
      if (batch.done.read < limit) return { rendered, pending: false }
      if (Date.now() >= deadline) return { rendered, pending: true }
    }
  } catch (error) {
    // A timeout or a table not yet migrated leaves the marks for later.
    if (canReadDatabaseWithoutCache(error)) return { rendered, pending: true }
    throw error
  }
}

// A pass is due while the index has never been built, a pass is under way,
// or the last completed pass has rested.
const stateColumns = sql`sweep_source, sweep_after,
  (built_at is null or sweep_source is not null or swept_at is null
    or swept_at <= now() - make_interval(hours => ${RESOURCE_SEARCH_SWEEP_REST_HOURS})) as sweep_due`

/**
 * The state row's `columns`. A missing row, as after a truncate, is created
 * as "never built" and read again, so the next sweep builds the index.
 */
async function readState<T>(
  reader: Reader,
  schema: z.ZodType<T>,
  columns: SQL,
): Promise<T> {
  const read = async () =>
    (
      await reader.execute(
        sql`select ${columns} from resource_search_state where id`,
      )
    ).rows[0]
  const row = await read()
  if (row !== undefined) return schema.parse(row)
  await ensureState(reader)
  return schema.parse(await read())
}

/** Creates the state row when it is missing. */
async function ensureState(reader: Reader) {
  await reader.execute(
    sql`insert into resource_search_state (id) values (true) on conflict do nothing`,
  )
}

/**
 * The next IDs of `source` after `after`: those of the source table and
 * those of its stored rows, so a missing row is added and a stale one
 * removed.
 */
async function listSweepIds(
  reader: Reader,
  source: ResourceSearchSource,
  after: string | null,
  limit: number,
) {
  const result = await reader.execute(sql`
    select id from (
      (select id from (${sourceIds[source]}) listed
        ${after === null ? sql`` : sql`where id > ${after}`} order by id limit ${limit})
      union
      (select id from resource_search
        where source = ${source} ${after === null ? sql`` : sql`and id > ${after}`}
        order by id limit ${limit})
    ) ids order by id limit ${limit}`)
  return IdRowsSchema.parse(result.rows).map(({ id }) => id)
}

/**
 * One sweep batch under the lock: renders the next IDs at the cursor and
 * moves it, to the next source after a short listing. Completing the last
 * source ends the pass. Undefined when no pass is due.
 */
async function sweepBatchUnderLock(
  database: Database,
  deadline: number,
  limit: number,
) {
  const batch = await withIndexLock(
    database,
    { wait: true, deadline },
    async (tx) => {
      const state = await readState(tx, StateRowSchema, stateColumns)
      if (!state.sweep_due) return undefined
      const source = state.sweep_source ?? firstSource
      const after = state.sweep_source ? state.sweep_after : null
      const listed = await listSweepIds(tx, source, after, limit)
      const written = await renderResourceSearchRows(
        tx,
        listed.map((id) => ({ source, id })),
      )
      const following = sweepOrder[sweepOrder.indexOf(source) + 1]
      const next =
        listed.length === limit
          ? { source, after: listed.at(-1) ?? null }
          : following
            ? { source: following, after: null }
            : undefined
      const complete = next === undefined
      await tx.execute(sql`update resource_search_state set
        sweep_source = ${next?.source ?? null}, sweep_after = ${next?.after ?? null},
        built_at = case when ${complete} then coalesce(built_at, now()) else built_at end,
        swept_at = case when ${complete} then now() else swept_at end
        where id`)
      return { listed: listed.length, written, complete }
    },
  )
  return batch.done
}

/**
 * Sweeps until a pass completes, `maxRows` IDs were listed or `budgetMs`
 * passed. A pass starts when the index was never built or the last pass
 * completed more than RESOURCE_SEARCH_SWEEP_REST_HOURS ago. `swept` counts
 * the IDs listed, `written` the rows written, and `complete` says a pass
 * completed.
 */
export async function sweepResourceSearch(
  database: Database,
  options: { maxRows: number; budgetMs: number },
): Promise<{ swept: number; written: number; complete: boolean }> {
  const deadline = Date.now() + options.budgetMs
  let swept = 0
  let written = 0
  while (swept < options.maxRows && Date.now() < deadline) {
    const batch = await sweepBatchUnderLock(
      database,
      deadline,
      Math.min(sweepBatch, options.maxRows - swept),
    )
    if (!batch) break
    swept += batch.listed
    written += batch.written
    if (batch.complete) return { swept, written, complete: true }
  }
  return { swept, written, complete: false }
}

/**
 * Builds the whole index again from the first source: restarts the pass at
 * the start and sweeps until it completes. Rows that are already right are
 * not written, so it is safe to run again. A sweep running beside it
 * shares the pass; it ends when either completes it.
 */
export async function rebuildResourceSearchIndex(
  database: Database,
): Promise<{ swept: number; written: number }> {
  await ensureState(database)
  await database.execute(sql`update resource_search_state
    set sweep_source = ${firstSource}, sweep_after = null where id`)
  let swept = 0
  let written = 0
  for (;;) {
    const result = await sweepResourceSearch(database, {
      maxRows: Number.MAX_SAFE_INTEGER,
      budgetMs: rebuildBudgetMs,
    })
    swept += result.swept
    written += result.written
    if (result.complete || result.swept === 0) return { swept, written }
  }
}

/**
 * The five-minute maintenance task: renders marked rows, then continues a
 * due sweep within the run's budget. One read decides which has work, so a
 * run with none is one statement. `true` when it rendered or wrote a row.
 */
export async function refreshResourceSearchForMaintenance(
  database: Database = db,
): Promise<boolean> {
  const start = Date.now()
  let written = false
  try {
    const state = await readState(
      database,
      MaintenanceStateSchema,
      sql`built_at is null as building,
        exists (select 1 from resource_search_dirty) as pending, ${stateColumns}`,
    )
    if (state.pending) {
      const drained = await drainResourceSearchMarks(database, {
        limit: drainMarkBatch,
        budgetMs: maintenanceDrainBudgetMs,
      })
      written = drained.rendered > 0
    }
    if (!state.sweep_due) return written
    const swept = await sweepResourceSearch(database, {
      maxRows: state.building ? firstBuildSweepRows : maintenanceSweepRows,
      budgetMs: Math.max(
        0,
        start +
          (state.building ? firstBuildBudgetMs : maintenanceBudgetMs) -
          Date.now(),
      ),
    })
    return written || swept.written > 0
  } catch (error) {
    // Lock waits, timeouts and tables not yet migrated leave the rest of the
    // work to the next tick.
    if (canReadDatabaseWithoutCache(error)) return written
    throw error
  }
}
