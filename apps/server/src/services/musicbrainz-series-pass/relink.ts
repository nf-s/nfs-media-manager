import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MusicBrainzIdPassItemSchema,
  type MusicBrainzIdPassItem,
} from '@repo/schemas/musicbrainz-id-pass'
import type { MusicBrainzSeriesPassCandidate } from '@repo/schemas/musicbrainz-series-pass'
import type { db } from '@/lib/db'
import {
  readArtistIdentities,
  readHeldIdentities,
  type HeldIdentities,
} from '@/services/musicbrainz-id-pass/library'
import { resolveMusicBrainzIdPass } from '@/services/musicbrainz-id-pass/resolve'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import {
  candidateKey,
  mbidList,
  musicBrainzSeriesIdentifiedSql,
} from './library'
import { decideMusicBrainzSeriesLink } from './links'
import {
  clearMusicBrainzSeriesMemberLinks,
  moveMusicBrainzSeriesMemberLinks,
} from './persist'

type Reader = Pick<typeof db, 'execute'>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Items resolved on the local database per call, as an ID pass window. */
const resolveBatch = 5000
const exampleLimit = 20

export type MusicBrainzSeriesRelinkTarget = 'track' | 'artist'

/**
 * What relink does with a link set before the pass whose item has no pass
 * identity for the member's MBID:
 * - `cleared`: the item's own IDs reach MusicBrainz entities and none is the
 *   member's, and no other item is identified with the member's MBID;
 * - `moved`: as `cleared`, but another item is identified with the member's
 *   MBID, and the link moves there;
 * - `consistent`: the member's entity is among those the item's IDs reach;
 * - `no-ids`: the item's IDs reach no MusicBrainz entity, or it holds none.
 */
export type MusicBrainzSeriesRelinkClass =
  | 'cleared'
  | 'moved'
  | 'consistent'
  | 'no-ids'

export type MusicBrainzSeriesRelinkRow = {
  target: MusicBrainzSeriesRelinkTarget
  seriesId: string
  relationId: number
  entityId: string
  itemId: string
  class: MusicBrainzSeriesRelinkClass
  /** For `moved`: the item the member's MBID identifies. */
  movedTo: { id: string; basis: 'recording' | 'artist' } | null
}

const LinkRowsSchema = z.array(
  z.object({
    target: z.enum(['track', 'artist']),
    seriesId: z.string(),
    relationId: z.number().int(),
    entityId: z.string(),
    itemId: z.string(),
  }),
)

const CandidateRowsSchema = z.array(
  z.object({
    basis: z.enum(['recording', 'artist']),
    mbid: z.string(),
    id: z.string(),
    inLibrary: z.boolean(),
    byId: z.boolean(),
  }),
)

const noMbids = sql`select null::text as mbid where false`

const linkedMbids = (entityType: string, column: SQL) =>
  sql`select distinct entity_id as mbid from typed_series_member
    where entity_type = ${entityType} and ${column} is not null and link_run_id is null`

/**
 * Track and artist links no run of the pass set (`link_run_id` null) whose
 * item is not identified with the member's MBID, in series and relationship
 * order. Needs migration 0100.
 */
async function readUnconfirmedLinks(database: Reader) {
  return LinkRowsSchema.parse(
    (
      await database.execute(sql`
        with identified as (${musicBrainzSeriesIdentifiedSql({
          releaseGroup: noMbids,
          release: noMbids,
          recording: linkedMbids('recording', sql`local_track_id`),
          artist: linkedMbids('artist', sql`local_artist_id`),
        })})
        select case when m.entity_type = 'recording' then 'track' else 'artist' end as target,
          m.series_id as "seriesId", m.relation_id as "relationId", m.entity_id as "entityId",
          case when m.entity_type = 'recording' then m.local_track_id else m.local_artist_id end
            as "itemId"
        from typed_series_member m
        where m.link_run_id is null and (
          (m.entity_type = 'recording' and m.local_track_id is not null and not exists (
            select from identified i
            where i.basis = 'recording' and i.mbid = m.entity_id and i.id = m.local_track_id))
          or (m.entity_type = 'artist' and m.local_artist_id is not null and not exists (
            select from identified i
            where i.basis = 'artist' and i.mbid = m.entity_id and i.id = m.local_artist_id)))
        order by m.series_id, m.relation_id`)
    ).rows,
  )
}

/** Items identified with each member MBID, by `candidateKey(basis, mbid)`. */
async function readHolders(
  database: Reader,
  links: readonly z.infer<typeof LinkRowsSchema>[number][],
) {
  const mbids = (target: MusicBrainzSeriesRelinkTarget) =>
    links.filter((link) => link.target === target).map((link) => link.entityId)
  const rows = CandidateRowsSchema.parse(
    (
      await database.execute(
        musicBrainzSeriesIdentifiedSql({
          releaseGroup: noMbids,
          release: noMbids,
          recording: mbidList(mbids('track')),
          artist: mbidList(mbids('artist')),
        }),
      )
    ).rows,
  )
  const holders = new Map<string, MusicBrainzSeriesPassCandidate[]>()
  for (const row of rows) {
    const key = candidateKey(row.basis, row.mbid)
    const list = holders.get(key) ?? []
    holders.set(key, list)
    list.push({
      id: row.id,
      basis: row.basis,
      inLibrary: row.inLibrary,
      byId: row.byId,
    })
  }
  return holders
}

/**
 * The item's own IDs as an ID pass item: every identity the ID pass reads for
 * it except MusicBrainz IDs, which are what the link is checked against. No
 * title or artist, so the resolver matches by ID only.
 */
function ownIdsItem(
  kind: MusicBrainzSeriesRelinkTarget,
  id: string,
  held: HeldIdentities | undefined,
): MusicBrainzIdPassItem {
  return MusicBrainzIdPassItemSchema.parse({
    kind,
    id,
    inLibrary: true,
    title: null,
    artist: null,
    identities: [...(held?.identities.values() ?? [])].filter(
      (identity) => identity.service !== 'musicbrainz',
    ),
    trackCount: null,
    trackIdentities: [],
  })
}

/** The MBIDs of the entities each item's own IDs reach on the local database. */
async function readReached(
  database: Reader,
  local: MusicBrainzLocalDatabase,
  kind: MusicBrainzSeriesRelinkTarget,
  ids: readonly string[],
) {
  const reached = new Map<string, Set<string>>()
  for (let start = 0; start < ids.length; start += resolveBatch) {
    const batch = ids.slice(start, start + resolveBatch)
    const held =
      kind === 'track'
        ? await readHeldIdentities(database, 'track', batch)
        : await readArtistIdentities(database, batch)
    const resolutions = await resolveMusicBrainzIdPass(
      local,
      batch.map((id) => ownIdsItem(kind, id, held.get(id))),
    )
    for (const resolution of resolutions)
      reached.set(
        resolution.id,
        new Set(
          resolution.matches
            .filter((match) => match.input !== null)
            .map((match) => match.target.mbid),
        ),
      )
  }
  return reached
}

export type MusicBrainzSeriesRelinkPlan = {
  exportName: string
  rows: MusicBrainzSeriesRelinkRow[]
}

/**
 * Checks every link set before the pass whose item has no pass identity for
 * the member's MBID against the item's own IDs on the local MusicBrainz
 * database, and decides what relink does with it. Reads only; the resolver's
 * temporary tables are on the local database.
 */
export async function planMusicBrainzSeriesRelink(
  database: Reader,
  local: MusicBrainzLocalDatabase,
): Promise<MusicBrainzSeriesRelinkPlan> {
  const exported = await readMusicBrainzLocalExport(local)
  if (!exported)
    throw new Error('The local MusicBrainz database has no export record.')
  const links = await readUnconfirmedLinks(database)
  const holders = await readHolders(database, links)
  const itemIds = (target: MusicBrainzSeriesRelinkTarget) => [
    ...new Set(
      links.filter((link) => link.target === target).map((link) => link.itemId),
    ),
  ]
  const reached = {
    track: await readReached(database, local, 'track', itemIds('track')),
    artist: await readReached(database, local, 'artist', itemIds('artist')),
  }
  const rows = links.map((link): MusicBrainzSeriesRelinkRow => {
    const entities = reached[link.target].get(link.itemId) ?? new Set()
    const row = { ...link, movedTo: null }
    if (entities.size === 0) return { ...row, class: 'no-ids' }
    if (entities.has(link.entityId)) return { ...row, class: 'consistent' }
    const basis = link.target === 'track' ? 'recording' : 'artist'
    const decided = decideMusicBrainzSeriesLink({
      member: {
        entityType: link.target === 'track' ? 'recording' : 'artist',
        entityId: link.entityId,
      },
      existing: null,
      candidates: holders.get(candidateKey(basis, link.entityId)) ?? [],
      collection: new Set(),
      vetoed: new Set(),
    })
    return decided.state === 'set' &&
      decided.id !== null &&
      decided.id !== link.itemId
      ? { ...row, class: 'moved', movedTo: { id: decided.id, basis } }
      : { ...row, class: 'cleared' }
  })
  return { exportName: exported.exportName, rows }
}

const classes: readonly MusicBrainzSeriesRelinkClass[] = [
  'cleared',
  'moved',
  'consistent',
  'no-ids',
]

const exampleKey = (row: MusicBrainzSeriesRelinkRow) =>
  `${row.seriesId}/${String(row.relationId)} → ${row.itemId}${row.movedTo ? ` → ${row.movedTo.id}` : ''}`

/**
 * Counts per kind and class, the history rows an apply writes (one per
 * cleared or moved link) and up to 20 example keys per class, as
 * `series/relationship → item` (and `→ new item` for a move). IDs only.
 */
export function summarizeMusicBrainzSeriesRelink(
  plan: MusicBrainzSeriesRelinkPlan,
) {
  const counts = () => ({ cleared: 0, moved: 0, consistent: 0, 'no-ids': 0 })
  const links = { track: counts(), artist: counts() }
  const examples = Object.fromEntries(
    classes.map((name) => [
      name,
      plan.rows
        .filter((row) => row.class === name)
        .slice(0, exampleLimit)
        .map(exampleKey),
    ]),
  )
  for (const row of plan.rows) links[row.target][row.class] += 1
  return {
    exportName: plan.exportName,
    links,
    historyRows: plan.rows.filter(
      (row) => row.class === 'cleared' || row.class === 'moved',
    ).length,
    examples,
  }
}

const UsedSchema = z.array(z.object({ used: z.boolean() }))

/** Whether a run ID already names rows, so a relink run cannot share it. */
async function runUsed(tx: Transaction, runId: string) {
  const [row] = UsedSchema.parse(
    (
      await tx.execute(sql`select
        exists (select from typed_series_member_history where changed_run_id = ${runId})
        or exists (select from musicbrainz_series_pass_change where run_id = ${runId})
        or exists (select from typed_series_member where run_id = ${runId} or link_run_id = ${runId})
        or exists (select from playlist where musicbrainz_series_run_id = ${runId}) as used`)
    ).rows,
  )
  return row?.used ?? false
}

/**
 * Plans relink inside the transaction and writes it under a new run: clears
 * the `cleared` links and moves the `moved` ones, each with a history row, so
 * `revert --run` restores them. Refuses a run ID that already names rows.
 */
export async function applyMusicBrainzSeriesRelink(
  tx: Transaction,
  local: MusicBrainzLocalDatabase,
  runId: string,
) {
  if (await runUsed(tx, runId))
    throw new Error(`Run ${runId} already has rows; relink needs a new run ID.`)
  const plan = await planMusicBrainzSeriesRelink(tx, local)
  const key = (row: MusicBrainzSeriesRelinkRow) => ({
    seriesId: row.seriesId,
    relationId: row.relationId,
    itemId: row.itemId,
  })
  const cleared = await clearMusicBrainzSeriesMemberLinks(
    tx,
    runId,
    plan.rows.filter((row) => row.class === 'cleared').map(key),
  )
  const moved = await moveMusicBrainzSeriesMemberLinks(
    tx,
    runId,
    plan.rows.flatMap((row) =>
      row.class === 'moved' && row.movedTo
        ? [{ ...key(row), to: row.movedTo.id, basis: row.movedTo.basis }]
        : [],
    ),
  )
  return {
    plan,
    written: {
      cleared: cleared.cleared,
      moved: moved.moved,
      historyRows: cleared.historyRows + moved.historyRows,
    },
  }
}
