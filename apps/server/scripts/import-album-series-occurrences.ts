import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { z } from 'zod'
import { env } from '../src/env'
import { getDatabaseConnectionOptions } from '../src/lib/database-config'
import { createStableId } from '../src/lib/media-utils'
import {
  musicBrainzSeries,
  seriesAlbumIdentity,
  seriesAlbumOccurrence,
  seriesCollectionScope,
} from '../src/schemas/db'
import {
  readSeriesScopePlan,
  verifySeriesScopeDirectory,
  type SeriesScopePlan,
} from '../src/services/series-collection-scope-plan'

const exportedSeries = z.object({
  seriesId: z.uuid(),
  entityType: z.enum(['release_group', 'release']),
  members: z
    .array(
      z.object({
        relationId: z.int().positive(),
        sourcePosition: z.int().positive(),
        id: z.uuid(),
        groupId: z.uuid().nullable(),
        matchTitle: z.string().nullable(),
        matchArtist: z.string().nullable(),
      }),
    )
    .max(10_000),
})
type OccurrenceSeries = z.infer<typeof exportedSeries>
const transactionSeries = 100

async function readExport(
  file: string,
  plan: SeriesScopePlan,
  options: { one?: string; canary?: string; offset: number; limit: number },
) {
  if (!plan.albumOccurrencesSha256)
    throw new Error('Supply the album occurrence export checksum.')
  const pending = new Map(
    plan.headers
      .filter(
        (row) =>
          row.eligible &&
          (row.entityType === 'release' || row.entityType === 'release_group'),
      )
      .map((row) => [row.seriesId, row]),
  )
  const total = pending.size
  const selected: OccurrenceSeries[] = []
  let canary: OccurrenceSeries | undefined
  const digest = createHash('sha256')
  const stream = createReadStream(file)
  stream.on('data', (bytes) => digest.update(bytes))
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let index = 0
  try {
    for await (const line of lines) {
      const source = exportedSeries.parse(JSON.parse(line))
      const header = pending.get(source.seriesId)
      if (
        !header ||
        source.entityType !== header.entityType ||
        source.members.length !== header.sourceCount ||
        source.members.some(
          (member, i) =>
            member.sourcePosition !== i + 1 ||
            Boolean(member.matchTitle) !== Boolean(member.matchArtist),
        )
      )
        throw new Error(
          'An album occurrence roster differs from its verified header.',
        )
      if (
        new Set(source.members.map(({ relationId }) => relationId)).size !==
        source.members.length
      )
        throw new Error('An album roster repeats a relation ID.')
      pending.delete(source.seriesId)
      if (options.canary === source.seriesId) canary = source
      if (
        options.one
          ? options.one === source.seriesId
          : index >= options.offset && index < options.offset + options.limit
      )
        selected.push(source)
      index++
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  if (
    digest.digest('hex') !== plan.albumOccurrencesSha256 ||
    pending.size ||
    !selected.length
  )
    throw new Error('Album occurrences failed complete export verification.')
  return { selected, canary, total }
}

async function writeAndVerify(
  database: NodePgDatabase,
  plan: SeriesScopePlan,
  sources: readonly OccurrenceSeries[],
  mode: 'apply' | 'verify' | 'dry-run',
) {
  const ids = sources.map(({ seriesId }) => seriesId)
  return database.transaction(
    async (tx) => {
      await tx.execute(sql`set local statement_timeout='30s'`)
      await tx.execute(sql`set local lock_timeout='2s'`)
      const query = tx
        .select({
          seriesId: seriesCollectionScope.seriesId,
          entityType: seriesCollectionScope.entityType,
          mirrorCommit: seriesCollectionScope.mirrorCommit,
          eligible: seriesCollectionScope.eligible,
          sourceCount: seriesCollectionScope.sourceCount,
          occurrenceRevision: seriesCollectionScope.occurrenceRevision,
        })
        .from(seriesCollectionScope)
        .where(inArray(seriesCollectionScope.seriesId, ids))
        .orderBy(seriesCollectionScope.seriesId)
      const rows = mode === 'apply' ? await query.for('update') : await query
      const current = new Map(rows.map((row) => [row.seriesId, row]))
      for (const source of sources) {
        const header = current.get(source.seriesId)
        if (
          !header?.eligible ||
          header.entityType !== source.entityType ||
          header.mirrorCommit !== plan.mirrorCommit ||
          header.sourceCount !== source.members.length
        )
          throw new Error(
            'Register the full approved scope before installing occurrences.',
          )
      }
      if (mode === 'dry-run') return
      const identities = new Map<
        string,
        typeof seriesAlbumIdentity.$inferInsert
      >()
      const occurrences: (typeof seriesAlbumOccurrence.$inferInsert)[] = []
      const selected =
        mode === 'apply'
          ? sources.filter(
              ({ seriesId }) =>
                current.get(seriesId)?.occurrenceRevision !== plan.packRevision,
            )
          : sources
      for (const { seriesId, entityType, members } of selected)
        for (const member of members) {
          const {
            id,
            groupId,
            matchTitle,
            matchArtist,
            relationId,
            sourcePosition,
          } = member
          identities.set(`${entityType}:${id}`, {
            mirrorCommit: plan.mirrorCommit,
            entityType,
            entityId: id,
            groupId,
            matchTitle,
            matchArtist,
            nativeAlbumId: createStableId(
              'catalog-album',
              JSON.stringify([
                'musicbrainz',
                entityType === 'release' ? 'release' : 'release-group',
                id,
              ]),
            ),
          })
          occurrences.push({
            seriesId,
            relationId,
            ordinal: sourcePosition,
            entityId: id,
          })
        }
      if (mode === 'apply' && selected.length) {
        const selectedIds = selected.map(({ seriesId }) => seriesId)
        const evidence = [...identities.values()]
        await tx
          .delete(seriesAlbumOccurrence)
          .where(inArray(seriesAlbumOccurrence.seriesId, selectedIds))
        for (let start = 0; start < evidence.length; start += 500)
          await tx
            .insert(seriesAlbumIdentity)
            .values(evidence.slice(start, start + 500))
            .onConflictDoNothing()
        for (let start = 0; start < occurrences.length; start += 500)
          await tx
            .insert(seriesAlbumOccurrence)
            .values(occurrences.slice(start, start + 500))
        await tx
          .update(seriesCollectionScope)
          .set({ occurrenceRevision: plan.packRevision })
          .where(inArray(seriesCollectionScope.seriesId, selectedIds))
      }
      if (mode !== 'verify') return
      const installed = await tx
        .select({
          occurrence: seriesAlbumOccurrence,
          identity: seriesAlbumIdentity,
        })
        .from(seriesAlbumOccurrence)
        .innerJoin(
          seriesCollectionScope,
          eq(seriesCollectionScope.seriesId, seriesAlbumOccurrence.seriesId),
        )
        .innerJoin(
          seriesAlbumIdentity,
          and(
            eq(seriesAlbumIdentity.entityId, seriesAlbumOccurrence.entityId),
            eq(
              seriesAlbumIdentity.entityType,
              seriesCollectionScope.entityType,
            ),
            eq(
              seriesAlbumIdentity.mirrorCommit,
              seriesCollectionScope.mirrorCommit,
            ),
          ),
        )
        .where(inArray(seriesAlbumOccurrence.seriesId, ids))
      const expected = new Map(
        occurrences.map((row) => [`${row.seriesId}:${row.relationId}`, row]),
      )
      for (const { occurrence, identity } of installed) {
        const key = `${occurrence.seriesId}:${occurrence.relationId}`
        const row = expected.get(key)
        const source = identities.get(
          `${identity.entityType}:${occurrence.entityId}`,
        )
        if (
          !row ||
          !source ||
          row.entityId !== occurrence.entityId ||
          row.ordinal !== occurrence.ordinal ||
          identity.groupId !== source.groupId ||
          identity.nativeAlbumId !== source.nativeAlbumId ||
          identity.matchTitle !== source.matchTitle ||
          identity.matchArtist !== source.matchArtist
        )
          throw new Error(
            'Stored album occurrence proof differs from the verified roster.',
          )
        expected.delete(key)
      }
      if (
        expected.size ||
        rows.some(
          ({ occurrenceRevision }) => occurrenceRevision !== plan.packRevision,
        )
      )
        throw new Error('Album occurrence readback was incomplete.')
    },
    {
      accessMode: mode === 'apply' ? 'read write' : 'read only',
      isolationLevel: 'repeatable read',
    },
  )
}

async function main() {
  const { values } = parseArgs({
    options: {
      headers: { type: 'string' },
      occurrences: { type: 'string' },
      eligibility: { type: 'string' },
      'eligibility-sha256': { type: 'string' },
      'mirror-commit': { type: 'string' },
      'snapshot-date': { type: 'string' },
      series: { type: 'string' },
      canary: { type: 'string' },
      offset: { type: 'string', default: '0' },
      limit: { type: 'string', default: '750' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      verify: { type: 'boolean' },
    },
  })
  const {
    headers,
    occurrences,
    eligibility,
    'eligibility-sha256': eligibilitySha256,
    'mirror-commit': mirrorCommit,
    'snapshot-date': snapshotDate,
  } = values
  const offset = Number(values.offset),
    limit = Number(values.limit)
  if (
    !headers ||
    !occurrences ||
    !eligibility ||
    !eligibilitySha256 ||
    !mirrorCommit ||
    !snapshotDate ||
    [values['dry-run'], values.apply, values.verify].filter(Boolean).length !==
      1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 750 ||
    (values.apply && !values.series && !values.canary)
  )
    throw new Error(
      'Supply the occurrence and scope exports, approved pin, one mode, and a series or verified canary for apply.',
    )
  const plan = readSeriesScopePlan({
    data: await readFile(headers, 'utf8'),
    eligibility: await readFile(eligibility, 'utf8'),
    eligibilitySha256,
    mirrorCommit,
    snapshotDate,
  })
  const source = await readExport(occurrences, plan, {
    one: values.series,
    canary: values.canary,
    offset,
    limit,
  })
  const client = new pg.Client(getDatabaseConnectionOptions(env))
  await client.connect()
  try {
    const database = drizzle(client)
    await database.transaction(
      async (tx) => {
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
      },
      { accessMode: 'read only' },
    )
    if (values.apply && !values.series) {
      if (!source.canary?.members.length)
        throw new Error(
          'Verify an album occurrence canary with source members.',
        )
      await writeAndVerify(database, plan, [source.canary], 'verify')
    }
    for (
      let start = 0;
      start < source.selected.length;
      start += transactionSeries
    ) {
      const batch = source.selected.slice(start, start + transactionSeries)
      if (values.apply) await writeAndVerify(database, plan, batch, 'apply')
      await writeAndVerify(
        database,
        plan,
        batch,
        values['dry-run'] ? 'dry-run' : 'verify',
      )
    }
    console.info(
      JSON.stringify({
        scope: source.total,
        selected: source.selected.length,
        occurrences: source.selected.reduce(
          (sum, row) => sum + row.members.length,
          0,
        ),
        ...(values.series
          ? {}
          : { nextOffset: offset + source.selected.length }),
      }),
    )
  } finally {
    await client.end()
  }
}

void main().catch(() => {
  console.error('Album occurrence projection failed.')
  process.exitCode = 1
})
