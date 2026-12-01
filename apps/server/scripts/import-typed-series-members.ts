import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { asc, inArray, sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { env } from '../src/env'
import { getDatabaseConnectionOptions } from '../src/lib/database-config'
import {
  musicBrainzSeries,
  seriesCollectionScope,
  typedSeriesMember,
} from '../src/schemas/db'
import {
  readSeriesScopePlan,
  verifySeriesScopeDirectory,
  type SeriesScopePlan,
} from '../src/services/series-collection-scope-plan'
import {
  readTypedSeriesOwners,
  typedSeriesMemberRows,
  typedSeriesSource,
  type TypedSeriesSource,
} from '../src/services/typed-series-import'

const maxBatchSize = 350
const maximumTransactionRows = 1_000
const maximumTransactionSeries = 50

function approvedTypedSeries(plan: SeriesScopePlan) {
  return new Map(
    plan.headers
      .filter(
        ({ entityType, eligible }) =>
          eligible &&
          typedSeriesSource.shape.entityType.safeParse(entityType).success,
      )
      .map((row) => [row.seriesId, row]),
  )
}

async function selectSeries(
  path: string,
  plan: SeriesScopePlan,
  options: { one?: string; canary?: string; offset: number; limit: number },
) {
  if (!plan.membersSha256)
    throw new Error(
      'Supply a verified export that includes typed membership pages.',
    )
  const expected = approvedTypedSeries(plan)
  const total = expected.size
  if (options.one && !expected.has(options.one))
    throw new Error('Choose an approved non-album series.')
  if (options.canary && !expected.has(options.canary))
    throw new Error('Choose a verified non-album canary.')
  const hash = createHash('sha256')
  const stream = createReadStream(path)
  stream.on('data', (bytes) => hash.update(bytes))
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const selected: TypedSeriesSource[] = []
  let canary: TypedSeriesSource | undefined
  let index = 0
  try {
    for await (const line of lines) {
      const source = typedSeriesSource.parse(JSON.parse(line))
      const header = expected.get(source.seriesId)
      if (
        !header ||
        header.entityType !== source.entityType ||
        header.sourceCount !== source.members.length
      )
        throw new Error(
          'A typed roster differs from its registered source header.',
        )
      expected.delete(source.seriesId)
      const relations = new Set<number>()
      for (const [position, member] of source.members.entries()) {
        if (
          member.entityType !== source.entityType ||
          member.sourcePosition !== position + 1 ||
          relations.has(member.relationId)
        )
          throw new Error(
            'A typed roster has a missing, repeated or out-of-order relationship.',
          )
        relations.add(member.relationId)
      }
      if (source.seriesId === options.canary) canary = source
      if (
        options.one
          ? source.seriesId === options.one
          : index >= options.offset && index < options.offset + options.limit
      )
        selected.push(source)
      index++
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  if (hash.digest('hex') !== plan.membersSha256)
    throw new Error('Typed memberships do not match the verified export.')
  if (expected.size || !selected.length)
    throw new Error(
      'The typed roster file is incomplete or the requested batch is empty.',
    )
  return { selected, canary, total }
}

type PlannedRows = ReturnType<typeof typedSeriesMemberRows>
type ImportEntry = { source: TypedSeriesSource; rows: PlannedRows }

function chunks(entries: readonly ImportEntry[]) {
  const batches: ImportEntry[][] = []
  let pending: ImportEntry[] = []
  let size = 0
  for (const entry of entries) {
    if (
      pending.length &&
      (size + entry.rows.length > maximumTransactionRows ||
        pending.length === maximumTransactionSeries)
    ) {
      batches.push(pending)
      pending = []
      size = 0
    }
    pending.push(entry)
    size += entry.rows.length
  }
  if (pending.length) batches.push(pending)
  return batches
}

async function processBatch(
  database: NodePgDatabase,
  plan: SeriesScopePlan,
  batch: readonly ImportEntry[],
  mode: 'apply' | 'verify' | 'dry-run',
) {
  const ids = batch.map(({ source }) => source.seriesId).sort()
  return database.transaction(
    async (tx) => {
      await tx.execute(sql`set local lock_timeout = '2s'`)
      await tx.execute(sql`set local statement_timeout = '30s'`)
      const scopes = tx
        .select({
          seriesId: seriesCollectionScope.seriesId,
          entityType: seriesCollectionScope.entityType,
          eligible: seriesCollectionScope.eligible,
          reason: seriesCollectionScope.reason,
          mirrorCommit: seriesCollectionScope.mirrorCommit,
          sourceCount: seriesCollectionScope.sourceCount,
          importedRevision: seriesCollectionScope.importedRevision,
          importedAt: seriesCollectionScope.importedAt,
          registeredAt: seriesCollectionScope.registeredAt,
        })
        .from(seriesCollectionScope)
        .where(inArray(seriesCollectionScope.seriesId, ids))
        .orderBy(asc(seriesCollectionScope.seriesId))
      const rows = mode === 'apply' ? await scopes.for('update') : await scopes
      const storedHeaders = new Map(rows.map((row) => [row.seriesId, row]))
      const expectedHeaders = new Map(
        plan.headers.map((row) => [row.seriesId, row]),
      )
      for (const { source } of batch) {
        const stored = storedHeaders.get(source.seriesId)
        const expected = expectedHeaders.get(source.seriesId)
        if (
          !expected ||
          !stored ||
          !stored.eligible ||
          stored.entityType !== source.entityType ||
          stored.mirrorCommit !== plan.mirrorCommit ||
          stored.sourceCount !== source.members.length ||
          stored.reason !== expected.reason
        )
          throw new Error(
            'Register the complete approved series scope before importing memberships.',
          )
      }
      const storedMembers = await tx
        .select()
        .from(typedSeriesMember)
        .where(inArray(typedSeriesMember.seriesId, ids))
        .orderBy(asc(typedSeriesMember.ordinal))
      const storedBySeries = new Map<string, typeof storedMembers>()
      for (const row of storedMembers) {
        const roster = storedBySeries.get(row.seriesId) ?? []
        roster.push(row)
        storedBySeries.set(row.seriesId, roster)
      }
      const changed = batch.filter(({ source, rows }) => {
        const header = storedHeaders.get(source.seriesId)
        return (
          header?.importedRevision !== plan.packRevision ||
          !header?.importedAt ||
          !isDeepStrictEqual(storedBySeries.get(source.seriesId) ?? [], rows)
        )
      })
      if (mode === 'verify' && changed.length)
        throw new Error('Stored typed memberships failed source readback.')
      if (mode === 'apply' && changed.length) {
        const changedIds = changed.map(({ source }) => source.seriesId)
        await tx
          .delete(typedSeriesMember)
          .where(inArray(typedSeriesMember.seriesId, changedIds))
        const members = changed.flatMap((entry) => entry.rows)
        for (let start = 0; start < members.length; start += 500) {
          await tx
            .insert(typedSeriesMember)
            .values(members.slice(start, start + 500))
        }
        await tx
          .update(seriesCollectionScope)
          .set({ importedRevision: plan.packRevision, importedAt: new Date() })
          .where(inArray(seriesCollectionScope.seriesId, changedIds))
      }
      return changed.length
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
      members: { type: 'string' },
      eligibility: { type: 'string' },
      'eligibility-sha256': { type: 'string' },
      'mirror-commit': { type: 'string' },
      'snapshot-date': { type: 'string' },
      series: { type: 'string' },
      canary: { type: 'string' },
      offset: { type: 'string', default: '0' },
      limit: { type: 'string', default: '350' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      verify: { type: 'boolean' },
    },
  })
  const {
    headers,
    members,
    eligibility,
    'eligibility-sha256': eligibilitySha256,
    'mirror-commit': mirrorCommit,
    'snapshot-date': snapshotDate,
  } = values
  const offset = Number(values.offset)
  const limit = Number(values.limit)
  if (
    !headers ||
    !members ||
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
    limit > maxBatchSize ||
    (values.apply && !values.series && !values.canary)
  )
    throw new Error(
      'Supply the typed roster and approved pin, one mode, and either a series or a verified canary for apply.',
    )
  const plan = readSeriesScopePlan({
    data: await readFile(headers, 'utf8'),
    eligibility: await readFile(eligibility, 'utf8'),
    eligibilitySha256,
    mirrorCommit,
    snapshotDate,
  })
  const selection = await selectSeries(members, plan, {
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
    const kinds = new Set(selection.selected.map((source) => source.entityType))
    if (selection.canary) kinds.add(selection.canary.entityType)
    const owners = await readTypedSeriesOwners(database, kinds)
    const entries = selection.selected.map((source) => ({
      source,
      rows: typedSeriesMemberRows(source, owners),
    }))
    if (values.apply && !values.series) {
      if (!selection.canary?.members.length)
        throw new Error('The bulk canary must have at least one source member.')
      const rows = typedSeriesMemberRows(selection.canary, owners)
      await processBatch(
        database,
        plan,
        [{ source: selection.canary, rows }],
        'verify',
      )
    }
    let changed = 0
    for (const batch of chunks(entries)) {
      changed += await processBatch(
        database,
        plan,
        batch,
        values.apply ? 'apply' : values.verify ? 'verify' : 'dry-run',
      )
      if (values.apply) await processBatch(database, plan, batch, 'verify')
    }
    const rows = entries.flatMap((entry) => entry.rows)
    const linkedTracks = rows.filter((row) => row.localTrackId).length
    const linkedArtists = rows.filter((row) => row.localArtistId).length
    console.info(
      JSON.stringify({
        scope: selection.total,
        selected: entries.length,
        members: rows.length,
        linkedTracks,
        linkedArtists,
        openOrSourceOnly: rows.length - linkedTracks - linkedArtists,
        changed,
        ...(values.series ? {} : { nextOffset: offset + entries.length }),
      }),
    )
  } finally {
    await client.end()
  }
}

void main().catch(() => {
  console.error('Typed series member import or readback failed.')
  process.exitCode = 1
})
