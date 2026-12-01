import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { env } from '../src/env'
import { getDatabaseConnectionOptions } from '../src/lib/database-config'
import { musicBrainzSeries, seriesCollectionScope } from '../src/schemas/db'
import {
  readSeriesScopePlan,
  verifySeriesScopeDirectory,
} from '../src/services/series-collection-scope-plan'

async function main() {
  const { values } = parseArgs({
    options: {
      headers: { type: 'string' },
      eligibility: { type: 'string' },
      'eligibility-sha256': { type: 'string' },
      'mirror-commit': { type: 'string' },
      'snapshot-date': { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      verify: { type: 'boolean' },
    },
  })
  const {
    headers,
    eligibility,
    'eligibility-sha256': eligibilitySha256,
    'mirror-commit': mirrorCommit,
    'snapshot-date': snapshotDate,
  } = values
  if (
    !headers ||
    !eligibility ||
    !eligibilitySha256 ||
    !mirrorCommit ||
    !snapshotDate ||
    [values['dry-run'], values.apply, values.verify].filter(Boolean).length !==
      1
  )
    throw new Error(
      'Supply --headers, --eligibility, --eligibility-sha256, --mirror-commit, --snapshot-date and one of --dry-run, --apply or --verify.',
    )
  const plan = readSeriesScopePlan({
    data: await readFile(headers, 'utf8'),
    eligibility: await readFile(eligibility, 'utf8'),
    eligibilitySha256,
    mirrorCommit,
    snapshotDate,
  })
  const client = new pg.Client(getDatabaseConnectionOptions(env))
  await client.connect()
  try {
    const database = drizzle(client)
    const check = async (apply: boolean, after: boolean) =>
      database.transaction(
        async (tx) => {
          await tx.execute(sql`set local lock_timeout = '2s'`)
          await tx.execute(sql`set local statement_timeout = '30s'`)
          if (apply) {
            await tx.execute(sql`lock table musicbrainz_series in share mode`)
            await tx.execute(
              sql`lock table series_collection_scope in share row exclusive mode`,
            )
            if (
              (
                await tx
                  .select({ id: seriesCollectionScope.seriesId })
                  .from(seriesCollectionScope)
                  .where(
                    sql`${seriesCollectionScope.mirrorCommit} is distinct from ${plan.mirrorCommit}`,
                  )
                  .limit(1)
              ).length
            )
              throw new Error(
                'A registered series belongs to a different snapshot.',
              )
          }
          verifySeriesScopeDirectory(
            plan,
            await tx
              .select({
                seriesId: musicBrainzSeries.id,
                entityType: musicBrainzSeries.entityType,
                revision: musicBrainzSeries.revision,
                snapshotDate: musicBrainzSeries.snapshotDate,
              })
              .from(musicBrainzSeries),
          )
          if (apply)
            await tx.execute(sql`
        insert into series_collection_scope (series_id,entity_type,eligible,reason,mirror_commit,source_count)
        select "seriesId","entityType",eligible,reason,${plan.mirrorCommit},"sourceCount"
        from jsonb_to_recordset(${JSON.stringify(plan.headers)}::jsonb)
          as incoming("seriesId" text,"entityType" text,eligible boolean,reason text,"sourceCount" integer)
        on conflict (series_id) do update set entity_type=excluded.entity_type,eligible=excluded.eligible,reason=excluded.reason,
          mirror_commit=excluded.mirror_commit,source_count=excluded.source_count
        where (series_collection_scope.entity_type,series_collection_scope.eligible,series_collection_scope.reason,
               series_collection_scope.mirror_commit,series_collection_scope.source_count)
          is distinct from (excluded.entity_type,excluded.eligible,excluded.reason,excluded.mirror_commit,excluded.source_count)
      `)
          const expected = new Map(
            plan.headers.map((header) => [header.seriesId, header]),
          )
          const stored = await tx
            .select({
              seriesId: seriesCollectionScope.seriesId,
              entityType: seriesCollectionScope.entityType,
              eligible: seriesCollectionScope.eligible,
              reason: seriesCollectionScope.reason,
              mirrorCommit: seriesCollectionScope.mirrorCommit,
              sourceCount: seriesCollectionScope.sourceCount,
            })
            .from(seriesCollectionScope)
          let matching = 0
          for (const row of stored) {
            const header = expected.get(row.seriesId)
            if (!header || row.mirrorCommit !== plan.mirrorCommit)
              throw new Error(
                'A registered series belongs to a different scope or snapshot.',
              )
            if (
              row.entityType === header.entityType &&
              row.eligible === header.eligible &&
              row.reason === header.reason &&
              row.sourceCount === header.sourceCount
            )
              matching++
          }
          if ((apply || after) && matching !== expected.size)
            throw new Error(
              'The registered scope did not match the entire pinned export.',
            )
          return { registered: stored.length, matching }
        },
        {
          accessMode: apply ? 'read write' : 'read only',
          isolationLevel: 'repeatable read',
        },
      )
    if (values.apply) await check(true, true)
    const readback = await check(false, Boolean(values.apply || values.verify))
    const eligible = plan.headers.filter((header) => header.eligible)
    console.info(
      JSON.stringify({
        headers: plan.headers.length,
        eligible: eligible.length,
        sourceMembers: eligible.reduce(
          (total, header) => total + header.sourceCount,
          0,
        ),
        ...readback,
      }),
    )
  } finally {
    await client.end()
  }
}

void main().catch(() => {
  console.error('Series scope registration failed.')
  process.exitCode = 1
})
