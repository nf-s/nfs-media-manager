import { createHash } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { env } from '../src/env'
import { db } from '../src/lib/db'
import { musicBrainzCatalogueBatchLookup } from '../src/services/album-catalogue'
import {
  queueBulkAlbumSeriesWindow,
  readBulkAlbumSeriesState,
  readBulkSeriesDirectory,
  verifyBulkAlbumSeriesCanary,
  withLocalAlbumSeriesImport,
} from '../src/services/bulk-album-series-import'
import {
  bulkSeriesCanaries,
  bulkSeriesPin,
  bulkSeriesPlanSchema,
  bulkSeriesWindowSize,
  planAlbumSeries,
  readSeriesEligibility,
  seriesReceiptCount,
  verifyPlanScope,
  type BulkSeriesPlan,
} from '../src/services/bulk-album-series-plan'

const argsSchema = z.object({
  eligibility: z.string().min(1),
  plan: z.string().min(1),
  revision: z.string().optional(),
  'mirror-commit': z.string().optional(),
  'snapshot-date': z.string().optional(),
  'group-canary': z.uuid().optional(),
  'release-canary': z.uuid().optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(bulkSeriesWindowSize).default(25),
  retry: z.boolean().default(false),
  'process-now': z.boolean().default(false),
  parallel: z.coerce.number().int().min(1).max(8).default(1),
  all: z.boolean().default(false),
  'batch-empty': z.boolean().default(false),
  'empty-only': z.boolean().default(false),
  'batch-new-shadows': z.boolean().default(false),
})

const localManifest = z.object({
  format: z.literal(1),
  complete: z.literal(true),
  revision: z.string().min(1),
  snapshotDate: z.iso.date(),
  lane: z.enum(['albums', 'series-members', 'album-edition-urls']).optional(),
  shards: z.record(
    z.string().regex(/^[a-f0-9]{3}$/),
    z.tuple([
      z.string().regex(/^[a-f0-9]{64}$/),
      z.int().nonnegative(),
      z.int().positive(),
      z.int().nonnegative(),
      z.int().positive(),
    ]),
  ),
})

async function verifyLocalPacks(
  pin: BulkSeriesPlan['pin'],
  editionUrls: boolean,
) {
  const directory = env.MUSICBRAINZ_CATALOGUE_DIRECTORY
  if (!directory)
    throw new Error(
      'Configure the local MusicBrainz catalogue before running imports in this process.',
    )
  const lanes = [
    'albums',
    'series-members',
    ...(editionUrls ? ['album-edition-urls'] : []),
  ]
  for (const lane of lanes) {
    const root = lane === 'albums' ? directory : join(directory, lane)
    const archive = `${pin.snapshotDate}-${pin.mirrorCommit.slice(0, 12)}`
    const file =
      lane === 'album-edition-urls'
        ? join(root, 'snapshots', `${archive}.json`)
        : join(root, 'current.json')
    const manifest = localManifest.safeParse(
      JSON.parse(await readFile(file, 'utf8')),
    ).data
    const expectedRevision =
      lane === 'albums'
        ? `musicbrainz-${archive}-v`
        : lane === 'album-edition-urls'
          ? `core-edition-urls-${archive}-v`
          : pin.revision
    if (
      !manifest ||
      manifest.snapshotDate !== pin.snapshotDate ||
      (lane === 'series-members'
        ? manifest.lane !== lane || manifest.revision !== expectedRevision
        : (lane === 'album-edition-urls' && manifest.lane !== lane) ||
          (manifest.lane && manifest.lane !== lane) ||
          !manifest.revision.startsWith(expectedRevision))
    )
      throw new Error(
        `The local ${lane} manifest does not match the import snapshot.`,
      )
    const packs = new Map<string, number>()
    for (const [
      pack,
      indexStart,
      indexLength,
      dataStart,
      dataLength,
    ] of Object.values(manifest.shards)) {
      const minimum = Math.max(
        indexStart + indexLength,
        dataStart + dataLength,
        packs.get(pack) ?? 0,
      )
      packs.set(pack, minimum)
    }
    if (!packs.size) throw new Error(`The local ${lane} manifest has no packs.`)
    for (const [name, minimum] of packs) {
      const file = await stat(join(root, 'packs', name)).catch(() => null)
      if (!file?.isFile() || file.size < minimum)
        throw new Error(`A local ${lane} pack is missing or incomplete.`)
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      eligibility: { type: 'string' },
      plan: { type: 'string' },
      revision: { type: 'string' },
      'mirror-commit': { type: 'string' },
      'snapshot-date': { type: 'string' },
      'group-canary': { type: 'string' },
      'release-canary': { type: 'string' },
      offset: { type: 'string' },
      limit: { type: 'string' },
      retry: { type: 'boolean' },
      'process-now': { type: 'boolean' },
      parallel: { type: 'string' },
      all: { type: 'boolean' },
      'batch-empty': { type: 'boolean' },
      'empty-only': { type: 'boolean' },
      'batch-new-shadows': { type: 'boolean' },
    },
  })
  const [command] = z
    .tuple([z.enum(['plan', 'canary', 'apply', 'status'])])
    .parse(positionals)
  const args = argsSchema.parse(values)
  if (args.all && (command !== 'apply' || !args['process-now']))
    throw new Error('Use --all with apply --process-now.')
  if (
    (args['batch-empty'] || args['batch-new-shadows']) &&
    !args['process-now']
  )
    throw new Error('Batch publication requires --process-now.')
  if (args['empty-only'] && command !== 'apply' && command !== 'status')
    throw new Error('Use --empty-only with apply or status.')
  const eligibility = readSeriesEligibility(
    await readFile(args.eligibility, 'utf8'),
  )
  if (command === 'plan') {
    const pin = bulkSeriesPin.parse({
      revision: args.revision,
      mirrorCommit: args['mirror-commit'],
      snapshotDate: args['snapshot-date'],
    })
    const read = musicBrainzCatalogueBatchLookup('series-members')
    if (!read)
      throw new Error('The pinned MusicBrainz series catalogue is unavailable.')
    const plan = await planAlbumSeries({
      eligibility,
      pin,
      read,
      directory: await readBulkSeriesDirectory(),
    })
    await writeFile(args.plan, JSON.stringify(plan), {
      mode: 0o600,
      flag: 'wx',
    })
    console.info(
      JSON.stringify(
        Object.fromEntries(
          ['release_group', 'release'].map((type) => {
            const entries = plan.entries.filter(
              (entry) => entry.entityType === type,
            )
            return [
              type,
              {
                eligible: entries.length,
                empty: entries.filter((entry) => entry.members === 0).length,
                saved: entries.filter((entry) => entry.saved).length,
                sourceRanks: entries.reduce(
                  (total, entry) => total + entry.members,
                  0,
                ),
                receipts: entries.reduce(
                  (total, entry) => total + seriesReceiptCount(entry.members),
                  0,
                ),
              },
            ]
          }),
        ),
      ),
    )
    return
  }

  const plan = bulkSeriesPlanSchema.parse(
    JSON.parse(await readFile(args.plan, 'utf8')),
  )
  verifyPlanScope(plan, eligibility)
  const scope = args['empty-only']
    ? plan.entries.filter((entry) => entry.members === 0)
    : plan.entries
  const batchId = `core-album-series-${createHash('sha256')
    .update(JSON.stringify([plan.pin, plan.eligibilityDigest]))
    .digest('hex')}`
  const window = scope.slice(args.offset, args.offset + args.limit)
  const nextOffset = Math.min(scope.length, args.offset + window.length)
  if (command === 'status') {
    const results = await readBulkAlbumSeriesState(plan, window, batchId)
    console.info(JSON.stringify({ nextOffset, total: scope.length, results }))
    return
  }
  if (!args['group-canary'] || !args['release-canary'])
    throw new Error('Supply both canary series identifiers.')
  const canaries = bulkSeriesCanaries(
    plan,
    args['group-canary'],
    args['release-canary'],
  )
  async function verifyCanaries() {
    const state = await readBulkAlbumSeriesState(plan, canaries, batchId)
    for (const row of state) {
      if (row.complete && row.scanId && row.completeJob)
        await verifyBulkAlbumSeriesCanary(plan, row.entry, {
          scanId: row.scanId,
          completeJob: row.completeJob,
          collectionId: row.collectionId,
        })
    }
    return state.filter((row) => row.complete).length
  }
  const started = performance.now()
  async function run(local?: Parameters<typeof queueBulkAlbumSeriesWindow>[4]) {
    async function publish(current: BulkSeriesPlan['entries']) {
      let summary = await queueBulkAlbumSeriesWindow(
        plan,
        current,
        batchId,
        args.retry,
        local,
      )
      for (let retries = 0; summary.deferred && retries < 2; retries++) {
        await setTimeout(350 * (retries + 1))
        summary = await queueBulkAlbumSeriesWindow(
          plan,
          current,
          batchId,
          args.retry,
          local,
        )
      }
      return summary
    }
    const verified = await verifyCanaries()
    if (command === 'canary') {
      const summary = await publish(canaries)
      const finalVerified = local ? await verifyCanaries() : verified
      console.info(
        JSON.stringify({
          ...summary,
          verified: finalVerified,
          seconds: (performance.now() - started) / 1000,
        }),
      )
      if (summary.deferred)
        throw new Error(
          'Another catalogue writer is active. Resume this window after it finishes.',
        )
      return
    }
    if (verified !== canaries.length)
      throw new Error(
        'The two canary publications and receipt sets must pass readback before bulk import.',
      )
    let cursor = args.offset
    while (cursor < scope.length) {
      const waveStarted = performance.now()
      const current = scope.slice(cursor, cursor + args.limit)
      const summary = await publish(current)
      const readback = local
        ? await readBulkAlbumSeriesState(plan, current, batchId)
        : undefined
      const verified = readback?.filter((row) => row.complete).length
      const firstUnverified = readback?.findIndex((row) => !row.complete) ?? -1
      cursor += firstUnverified === -1 ? summary.advanced : firstUnverified
      console.info(
        JSON.stringify({
          ...summary,
          verified,
          nextOffset: cursor,
          total: scope.length,
          seconds: (performance.now() - waveStarted) / 1000,
        }),
      )
      if (summary.deferred)
        throw new Error(
          'Another catalogue writer is active. Resume this window after it finishes.',
        )
      if (args.all && verified !== current.length)
        throw new Error('The current window still has unfinished publications.')
      if (!args.all || !summary.advanced) break
    }
  }
  if (args['process-now']) {
    const pending =
      command === 'canary'
        ? canaries
        : args.all
          ? scope.slice(args.offset)
          : window
    await verifyLocalPacks(
      plan.pin,
      pending.some((row) => row.entityType === 'release' && row.members > 0),
    )
    await withLocalAlbumSeriesImport((canContinue) =>
      run({
        canContinue,
        concurrency: args.parallel,
        batchEmpty: args['batch-empty'],
        batchNewShadows: args['batch-new-shadows'],
      }),
    )
  } else await run()
}

void main()
  .catch((error: unknown) => {
    console.error(
      error instanceof Error
        ? error.message
        : 'The album series command failed.',
    )
    process.exitCode = 1
  })
  .finally(() => db.$client.end())
