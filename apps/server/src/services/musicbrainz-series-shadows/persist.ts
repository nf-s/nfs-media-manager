import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  musicBrainzSeriesShadowsObservation,
  type MusicBrainzSeriesShadowsWrites,
} from '@repo/schemas/musicbrainz-series-shadows'
import type { db } from '@/lib/db'
import { providerReference } from '@/schemas/db'
import {
  catalogReferenceValues,
  observeCatalogOccurrences,
  writeOutsideCatalogMedia,
} from '@/services/catalog-discoveries'
import {
  decideMusicBrainzSeriesShadowWith,
  readMusicBrainzSeriesShadowsLibrary,
} from './library'
import type { MusicBrainzSeriesShadowsPlan } from './plan'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type MusicBrainzSeriesShadowsRun = { runId: string; jobId: string }

export function emptyMusicBrainzSeriesShadowsWrites(): MusicBrainzSeriesShadowsWrites {
  return { albums: 0, references: 0, observations: 0 }
}

/** The sum of two windows' writes. */
export function addMusicBrainzSeriesShadowsWrites(
  left: MusicBrainzSeriesShadowsWrites,
  right: MusicBrainzSeriesShadowsWrites,
): MusicBrainzSeriesShadowsWrites {
  return {
    albums: left.albums + right.albums,
    references: left.references + right.references,
    observations: left.observations + right.observations,
  }
}

const IdRowsSchema = z.array(z.object({ id: z.string() }))

const batchSize = 500

/**
 * Writes one planned window in the job's finishing transaction, under the
 * catalogue write lock, and returns what it wrote: each album outside the
 * library, its release-group reference and the observation that marks it as
 * the run's. Each batch is decided again on what the library holds under
 * the lock, so a group the library has come to hold since the plan, or an
 * ID taken since, gets no album.
 */
export async function persistMusicBrainzSeriesShadowsPlan(
  tx: Transaction,
  plan: Pick<MusicBrainzSeriesShadowsPlan, 'create'>,
  run: MusicBrainzSeriesShadowsRun,
): Promise<MusicBrainzSeriesShadowsWrites> {
  const written = emptyMusicBrainzSeriesShadowsWrites()
  if (!plan.create.length) return written
  await lockLibraryTrackWrites(tx)
  for (let start = 0; start < plan.create.length; start += batchSize) {
    const batch = plan.create.slice(start, start + batchSize)
    const library = await readMusicBrainzSeriesShadowsLibrary(
      tx,
      batch.map((entry) => entry.group),
      batch.map((entry) => entry.id),
    )
    const entries = batch.filter(
      (entry) =>
        decideMusicBrainzSeriesShadowWith(library, entry.group, entry.id) ===
        'create',
    )
    if (!entries.length) continue
    await writeOutsideCatalogMedia(
      tx,
      entries.map(({ id, media, initialMetadata }) => ({
        id,
        media,
        initialMetadata,
      })),
    )
    const references = entries.flatMap(({ id, media }) => {
      const reference = catalogReferenceValues(id, media)
      return reference ? [reference] : []
    })
    const inserted = references.length
      ? await tx
          .insert(providerReference)
          .values(references)
          .onConflictDoNothing()
          .returning({ id: providerReference.id })
      : []
    await observeCatalogOccurrences(
      tx,
      entries.map((entry) => ({
        target: { kind: 'album', id: entry.id },
        origin: {
          ...musicBrainzSeriesShadowsObservation,
          occurrenceKey: entry.group.id,
          subjectId: run.runId,
          importId: run.runId,
          jobId: run.jobId,
          details: entry.details,
        },
      })),
    )
    written.albums += entries.length
    written.references += inserted.length
    written.observations += entries.length
  }
  return written
}

const ForeignKeyRowsSchema = z.array(
  z.object({ schema: z.string(), table: z.string(), column: z.string() }),
)

/**
 * A CTE `run` of the run's albums that still exist (`id`), with the release
 * group each was created for (`group_id`).
 */
export const musicBrainzSeriesShadowsRunSql = (runId: string) => sql`run as (
  select o.media_item_id as id, o.details->>'groupId' as group_id
  from catalog_observation o
  where o.subject_kind = ${musicBrainzSeriesShadowsObservation.subjectKind}
    and o.subject_id = ${runId}
    and o.operation = ${musicBrainzSeriesShadowsObservation.operation}
    and o.media_item_id is not null)`

/** An observation that is not the run's own mark on the album. */
const notOwnObservation = (runId: string) => sql`not (
  t.subject_kind = ${musicBrainzSeriesShadowsObservation.subjectKind}
  and t.subject_id = ${runId}
  and t.operation = ${musicBrainzSeriesShadowsObservation.operation})`

/**
 * Values that hold an album ID without a foreign key, and the rows of each
 * that count as a use: series pass history and change-log before-images
 * among them, so a later series pass revert can put a link back.
 */
const unkeyedReferences = (
  runId: string,
): { table: string; value: SQL; condition: SQL }[] => [
  {
    table: 'catalog_observation',
    value: sql`t.target_id`,
    condition: notOwnObservation(runId),
  },
  {
    table: 'catalog_observation',
    value: sql`t.subject_id`,
    condition: notOwnObservation(runId),
  },
  {
    table: 'catalog_native_addition',
    value: sql`t.target_id`,
    condition: sql`true`,
  },
  {
    table: 'spotify_saved_album',
    value: sql`t.media_item_id`,
    condition: sql`true`,
  },
  {
    table: 'musicbrainz_series_match_veto',
    value: sql`t.album_id`,
    condition: sql`true`,
  },
  {
    table: 'duplicate_review_pair',
    value: sql`t.left_id`,
    condition: sql`true`,
  },
  {
    table: 'duplicate_review_pair',
    value: sql`t.right_id`,
    condition: sql`true`,
  },
  {
    table: 'library_match_rejection',
    value: sql`t.record_id`,
    condition: sql`true`,
  },
  {
    table: 'library_change_removal',
    value: sql`t.record_id`,
    condition: sql`true`,
  },
  {
    table: 'typed_series_member_history',
    value: sql`t.album_id`,
    condition: sql`true`,
  },
  {
    table: 'musicbrainz_series_pass_change',
    value: sql`t.before->>'media_item_id'`,
    condition: sql`t.kind = 'collection-item'`,
  },
]

/**
 * The rows of a referencing column that count as a use of a run's album:
 * every row except the album's own `album` row, its creation reference and
 * the run's own observation. Null for the album's own row.
 */
function useCondition(runId: string, table: string, column: string) {
  if (table === 'album' && column === 'media_item_id') return null
  if (table === 'provider_reference' && column === 'media_item_id')
    return sql`not (t.provider = 'musicbrainz' and t.reference_type = 'release-group'
      and t.external_id = r.group_id)`
  if (table === 'catalog_observation') return notOwnObservation(runId)
  return sql`true`
}

async function usedIds(tx: Transaction, statement: SQL) {
  return IdRowsSchema.parse((await tx.execute(statement)).rows).map(
    (row) => row.id,
  )
}

/**
 * Removes the albums a run created that nothing else uses. An album is kept,
 * and counted by reason, when it is in the library or when any row refers to
 * it other than its own `album` row, its creation reference and the run's
 * observation: a row of any table with a foreign key to `media_item` or
 * `album` (read from the catalogue, so a later table counts by default) or
 * one of the columns that hold an album ID without a key. Deleting the
 * `media_item` removes its album, reference and observation with it.
 */
export async function revertMusicBrainzSeriesShadowsRun(
  tx: Transaction,
  runId: string,
) {
  const albums = await usedIds(
    tx,
    sql`with ${musicBrainzSeriesShadowsRunSql(runId)} select distinct r.id from run r`,
  )
  const keptBy = new Map<string, Set<string>>()
  const keep = (reason: string, ids: string[]) => {
    if (!ids.length) return
    const set = keptBy.get(reason) ?? new Set<string>()
    keptBy.set(reason, set)
    for (const id of ids) set.add(id)
  }
  keep(
    'in_library',
    await usedIds(
      tx,
      sql`with ${musicBrainzSeriesShadowsRunSql(runId)} select distinct r.id from run r
        join media_item m on m.id = r.id where m.in_library`,
    ),
  )
  const keys = ForeignKeyRowsSchema.parse(
    (
      await tx.execute(sql`
        select n.nspname as schema, t.relname as table, a.attname as column
        from pg_constraint c
        join pg_class t on t.oid = c.conrelid
        join pg_namespace n on n.oid = t.relnamespace
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and c.conparentid = 0 and cardinality(c.conkey) = 1
          and c.confrelid in ('media_item'::regclass, 'album'::regclass)
        order by 1, 2, 3`)
    ).rows,
  )
  const references = [
    ...keys.flatMap(({ schema, table, column }) => {
      const condition = useCondition(runId, table, column)
      return condition
        ? [
            {
              table,
              target: sql`${sql.identifier(schema)}.${sql.identifier(table)}`,
              value: sql`t.${sql.identifier(column)}`,
              condition,
            },
          ]
        : []
    }),
    ...unkeyedReferences(runId).map((row) => ({
      ...row,
      target: sql.identifier(row.table),
    })),
  ]
  for (const { table, target, value, condition } of references)
    keep(
      table,
      await usedIds(
        tx,
        sql`with ${musicBrainzSeriesShadowsRunSql(runId)} select distinct r.id from ${target} t
          join run r on r.id = ${value} where ${condition}`,
      ),
    )
  const kept = new Set([...keptBy.values()].flatMap((ids) => [...ids]))
  const removable = albums.filter((id) => !kept.has(id))
  let removed = 0
  for (let start = 0; start < removable.length; start += batchSize)
    removed += (
      await tx.execute(
        sql`delete from media_item where id = any(${sql.param(removable.slice(start, start + batchSize))}::text[]) returning 1`,
      )
    ).rows.length
  return {
    removed,
    kept: kept.size,
    keptBy: Object.fromEntries(
      [...keptBy]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([reason, ids]) => [reason, ids.size]),
    ),
  }
}
