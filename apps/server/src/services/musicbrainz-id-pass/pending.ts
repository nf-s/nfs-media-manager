import { sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  MUSICBRAINZ_ID_PASS_PAGE_LIMIT,
  MUSICBRAINZ_ID_PASS_PAGE_MARK_LIMIT,
  MUSICBRAINZ_ID_PASS_TASK,
  MusicBrainzIdPassItemKindSchema,
  type MusicBrainzIdPassItemKind,
} from '@repo/schemas/musicbrainz-id-pass'
import { canReadDatabaseWithoutCache } from '@/lib/database-read-cache'
import { db } from '@/lib/db'
import { createTaskJob } from '@/services/jobs'
import { readMusicBrainzLocalLookupStatus } from '@/services/musicbrainz-local/lookup'
import { getProviderSafety } from '@/services/provider-requests'

/**
 * Items added or given an identifier since the ID pass last saw them: triggers
 * mark them in `musicbrainz_id_pass_dirty` (migration 0114), and the
 * five-minute maintenance run sends them, a page of one kind at a time, to the
 * MusicBrainz lookup as ID pass jobs (docs/musicbrainz-id-pass.md).
 */

type Database = typeof db

/** Pages one maintenance run creates at most. */
const maintenancePages = 10
/** No page starts after this much of a maintenance run. */
const maintenanceBudgetMs = 60_000
/** The run of the hosted pages of one UTC day, also their jobs' batch. */
export function musicBrainzIdPassHostedRunId(at: Date) {
  return `hosted-${at.toISOString().slice(0, 10)}`
}

const PendingSchema = z.object({ pending: z.boolean() })
const MarkRowsSchema = z.array(
  z.object({
    kind: MusicBrainzIdPassItemKindSchema,
    key: z.coerce.number().int().positive(),
    id: z.string().min(1),
  }),
)

export type MusicBrainzIdPassMarkPage = {
  kind: MusicBrainzIdPassItemKind
  /** Item IDs in the order of their first mark. */
  ids: string[]
  /** Keys of every mark read for those items. */
  marks: number[]
}

/**
 * The next page: the kind of the oldest mark, and up to 200 items of that
 * kind in the order of their first mark, with the keys of their marks among
 * the next marks of that kind. Undefined when nothing is marked.
 */
export async function readMusicBrainzIdPassMarkPage(
  database: Pick<Database, 'execute'>,
): Promise<MusicBrainzIdPassMarkPage | undefined> {
  const rows = MarkRowsSchema.parse(
    (
      await database.execute(sql`
        with oldest as (select kind from musicbrainz_id_pass_dirty order by key limit 1),
        scanned as (
          select d.key, d.kind, d.id from musicbrainz_id_pass_dirty d join oldest using (kind)
          order by d.key limit ${MUSICBRAINZ_ID_PASS_PAGE_MARK_LIMIT}
        ),
        page as (
          select id, min(key) as first from scanned group by id
          order by first limit ${MUSICBRAINZ_ID_PASS_PAGE_LIMIT}
        )
        select s.kind, s.key, s.id from scanned s join page p using (id)
        order by p.first, s.key`)
    ).rows,
  )
  const [first] = rows
  if (!first) return undefined
  return {
    kind: first.kind,
    ids: [...new Set(rows.map((row) => row.id))],
    marks: rows.map((row) => row.key),
  }
}

/**
 * The five-minute maintenance step: while items are marked, the lookup
 * answers and MusicBrainz is neither halted nor cooling down, creates one ID
 * pass job per page, oldest marks first, and runs each in this invocation.
 * Stops at the first job that does not succeed, after 10 pages or after 60
 * seconds; the next run starts again from the oldest marks. With nothing marked it is one
 * read. `true` when a page job succeeded.
 */
export async function refreshMusicBrainzIdPassForMaintenance(
  database: Database = db,
): Promise<boolean> {
  const start = Date.now()
  try {
    const state = PendingSchema.parse(
      (
        await database.execute(
          sql`select exists (select 1 from musicbrainz_id_pass_dirty) as pending`,
        )
      ).rows[0],
    )
    if (!state.pending) return false
  } catch (error) {
    // A table not yet migrated leaves the work to a later tick.
    if (canReadDatabaseWithoutCache(error)) return false
    throw error
  }
  const lookup = await readMusicBrainzLocalLookupStatus()
  if (!lookup.reachable) return false
  const safety = await getProviderSafety('musicbrainz')
  if (safety.halted || safety.cooldownUntil) return false
  let succeeded = false
  for (
    let pages = 0;
    pages < maintenancePages && Date.now() - start < maintenanceBudgetMs;
    pages += 1
  ) {
    const page = await readMusicBrainzIdPassMarkPage(database)
    if (!page) break
    const runId = musicBrainzIdPassHostedRunId(new Date())
    const job = await createTaskJob(MUSICBRAINZ_ID_PASS_TASK, null, {
      scheduled: true,
      taskOptions: {
        runId,
        kind: page.kind,
        ids: page.ids,
        nameFallback: false,
        heldMbid: true,
        marks: page.marks,
        batchId: runId,
      },
    })
    if (job.status !== 'succeeded') break
    succeeded = true
  }
  return succeeded
}
