import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import {
  musicBrainzCatalogueBatchLookup,
  withAlbumCatalogue,
} from '../src/services/album-catalogue'

const caseSchema = z.object({
  key: z.string(),
  expected: z.enum(['hit', 'miss', 'ambiguous']),
})
type LookupCase = z.infer<typeof caseSchema>

const candidateSchema = z.object({
  kind: z.literal('candidates'),
  groupIds: z.array(z.string()).optional(),
  editionIds: z.array(z.string()).optional(),
  artistIds: z.array(z.string()).optional(),
  recordingIds: z.array(z.string()).optional(),
  truncated: z.boolean().optional(),
})
type Range = { offset: number; length: number }

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function fixtureCases(): LookupCase[] {
  const cases: LookupCase[] = []
  for (let index = 0; index < 1_000; index++) {
    const kind = index % 10
    const original = cases[Math.floor(index / 20)]
    if (kind === 9 && original) {
      cases.push(original)
      continue
    }
    cases.push({
      key: `title:album ${index}\tartist ${index % 211}`,
      expected: kind === 7 ? 'miss' : kind === 8 ? 'ambiguous' : 'hit',
    })
  }
  return cases
}

async function writeFixture(directory: string, cases: LookupCase[]) {
  await mkdir(join(directory, 'packs'))
  const byShard = new Map<string, Map<string, LookupCase>>()
  for (const input of cases) {
    const hash = digest(input.key)
    const prefix = hash.slice(0, 3)
    const entries = byShard.get(prefix) ?? new Map<string, LookupCase>()
    entries.set(hash, input)
    byShard.set(prefix, entries)
  }
  const shards = new Map<string, [string, number, number, number, number]>()
  for (const [prefix, entries] of byShard) {
    const example = gzipSync(
      JSON.stringify({ kind: 'candidates', groupIds: [], editionIds: [] }),
    )
    const members = [example]
    const rows = new Map<string, string>()
    let offset = example.length
    for (const [hash, input] of entries) {
      if (input.expected === 'miss') continue
      const payload = gzipSync(
        JSON.stringify({
          kind: 'candidates',
          groupIds: [
            digest(input.key).slice(0, 36),
            ...(input.expected === 'ambiguous'
              ? [digest(input.key + ':alternate').slice(0, 36)]
              : []),
          ],
          editionIds: [digest(input.key + ':edition').slice(0, 36)],
          truncated: false,
        }),
      )
      rows.set(hash, `${offset}\t${payload.length}`)
      members.push(payload)
      offset += payload.length
    }
    // Pad each touched shard to the documented production average (~398 KiB).
    // These evenly spaced filler hashes point to a shared, unused fixture record.
    const rowCount = 5_506
    const step = (1n << 244n) / BigInt(rowCount)
    for (let row = 0; row < rowCount; row++) {
      const hash = prefix + (BigInt(row) * step).toString(16).padStart(61, '0')
      if (!entries.has(hash)) rows.set(hash, `000000\t${example.length}`)
    }
    const index = Buffer.from(
      [...rows.keys()]
        .sort()
        .map((hash) => `${hash}\t${rows.get(hash)}\n`)
        .join(''),
    )
    const packed = Buffer.concat([index, ...members])
    const pack = digest(packed)
    await writeFile(join(directory, 'packs', pack), packed)
    shards.set(prefix, [pack, 0, index.length, index.length, offset])
  }
  await writeFile(
    join(directory, 'current.json'),
    JSON.stringify({
      format: 1,
      revision: 'synthetic-catalogue',
      snapshotDate: '2026-11-28',
      shards: Object.fromEntries(shards),
    }),
  )
}

function measuredReader(directory: string) {
  let reads = 0
  let bytes = 0
  let active = 0
  let peakReads = 0
  const lookup = withAlbumCatalogue(async (key, limit, range?: Range) => {
    reads++
    active++
    peakReads = Math.max(peakReads, active)
    try {
      const file = await open(join(directory, key), 'r')
      try {
        const size = (await file.stat()).size
        const offset = range?.offset ?? 0
        const length = range?.length ?? size
        if (length > limit || offset + length > size) return null
        const output = Buffer.alloc(length)
        let received = 0
        while (received < length) {
          const result = await file.read(
            output,
            received,
            length - received,
            offset + received,
          )
          if (!result.bytesRead) return null
          received += result.bytesRead
        }
        bytes += received
        return output
      } finally {
        await file.close()
      }
    } finally {
      active--
    }
  }, musicBrainzCatalogueBatchLookup)
  if (!lookup) throw new Error('Catalogue reader is unavailable')
  return {
    lookup,
    metrics() {
      const snapshot = { reads, bytes, peakReads }
      reads = 0
      bytes = 0
      peakReads = 0
      return snapshot
    },
  }
}

function percentile(numbers: number[], ratio: number) {
  return numbers.slice().sort((a, b) => a - b)[
    Math.ceil(numbers.length * ratio) - 1
  ]
}

async function measure(
  directory: string,
  inputs: LookupCase[],
  concurrency: number,
  iterations: number,
) {
  const phases: Record<'cold' | 'warm', Sample[]> = { cold: [], warm: [] }
  const batchSize = Math.ceil(inputs.length / concurrency)
  const batches = Array.from({ length: concurrency }, (_, index) =>
    inputs.slice(index * batchSize, (index + 1) * batchSize),
  )
  for (let iteration = 0; iteration < iterations; iteration++) {
    const reader = measuredReader(directory)
    for (const sample of [phases.cold, phases.warm]) {
      const start = performance.now()
      const results = await Promise.all(
        batches.map((batch) => reader.lookup(batch.map(({ key }) => key))),
      )
      const ms = performance.now() - start
      for (const [index, result] of results.entries()) {
        for (const { key, expected } of batches[index] ?? []) {
          const record = result.get(key)
          const candidate = candidateSchema.safeParse(record?.value)
          const ambiguous =
            candidate.success &&
            (candidate.data.truncated ||
              [
                candidate.data.groupIds,
                candidate.data.editionIds,
                candidate.data.artistIds,
                candidate.data.recordingIds,
              ].some((ids) => ids && ids.length > 1))
          const actual = !record ? 'miss' : ambiguous ? 'ambiguous' : 'hit'
          if (actual !== expected) throw new Error('Unexpected fixture result')
        }
      }
      sample.push({ ms, ...reader.metrics() })
    }
  }
  return Object.fromEntries(
    Object.entries(phases).map(([phase, samples]) => {
      const p50Ms = percentile(
        samples.map(({ ms }) => ms),
        0.5,
      )
      return [
        phase,
        {
          p50Ms,
          p95Ms: percentile(
            samples.map(({ ms }) => ms),
            0.95,
          ),
          keysPerSecond: p50Ms
            ? Math.round((inputs.length / p50Ms) * 1_000)
            : null,
          reads: percentile(
            samples.map(({ reads }) => reads),
            0.5,
          ),
          bytes: percentile(
            samples.map(({ bytes }) => bytes),
            0.5,
          ),
          peakReads: Math.max(...samples.map(({ peakReads }) => peakReads)),
        },
      ]
    }),
  )
}

type Sample = { ms: number; reads: number; bytes: number; peakReads: number }

async function main() {
  const { values } = parseArgs({
    options: {
      catalogue: { type: 'string' },
      cases: { type: 'string' },
      iterations: { type: 'string', default: '7' },
    },
  })
  if (Boolean(values.catalogue) !== Boolean(values.cases))
    throw new Error(
      'Supply both --catalogue and --cases, or neither for synthetic input',
    )
  const iterations = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(values.iterations)
  const scratch = values.catalogue
    ? undefined
    : await mkdtemp(join(tmpdir(), 'mb-catalogue-'))
  const directory = values.catalogue ?? scratch
  if (!directory) throw new Error('No benchmark directory')
  try {
    const inputs = values.cases
      ? z
          .array(caseSchema)
          .min(1)
          .parse(JSON.parse(await readFile(values.cases, 'utf8')))
      : fixtureCases()
    if (scratch) await writeFixture(scratch, inputs)
    for (const count of new Set(
      [25, 100, 500, 1_000].map((size) => Math.min(size, inputs.length)),
    )) {
      const cases = inputs.slice(0, count)
      for (const concurrency of count < 4 ? [1] : [1, 4]) {
        const timings = await measure(directory, cases, concurrency, iterations)
        console.log(
          JSON.stringify({
            storage: 'local filesystem',
            source: scratch ? 'synthetic' : 'provided',
            iterations,
            inputs: count,
            distinct: new Set(cases.map(({ key }) => key)).size,
            misses: cases.filter(({ expected }) => expected === 'miss').length,
            ambiguities: cases.filter(
              ({ expected }) => expected === 'ambiguous',
            ).length,
            concurrency,
            ...timings,
          }),
        )
      }
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true })
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
