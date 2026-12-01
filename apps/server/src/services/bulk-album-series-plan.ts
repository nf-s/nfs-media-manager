import { createHash } from 'node:crypto'
import { z } from 'zod'
import { SeriesMemberRosterPageSchema } from '@repo/schemas/musicbrainz-series-directory'

const albumSeriesType = z.enum(['release_group', 'release'])
const eligibilityRow = z.object({
  seriesId: z.uuid(),
  entityType: z.string().min(1),
  eligible: z.boolean(),
  reason: z.string().trim().min(1),
})
export const bulkSeriesPin = z.object({
  revision: z
    .string()
    .regex(/^core-series-members-\d{4}-\d{2}-\d{2}-[a-f0-9]{12}-v[3-9]\d*$/),
  mirrorCommit: z.string().regex(/^[a-f0-9]{40}$/),
  snapshotDate: z.iso.date(),
})
const planEntry = z.object({
  seriesId: z.uuid(),
  entityType: albumSeriesType,
  members: z.int().min(0).max(10_000),
  saved: z.boolean(),
})
export const bulkSeriesPlanSchema = z.object({
  pin: bulkSeriesPin,
  eligibilityDigest: z.string().regex(/^[a-f0-9]{64}$/),
  entries: z.array(planEntry).min(1),
})
export type BulkSeriesPlan = z.infer<typeof bulkSeriesPlanSchema>
export type BulkSeriesEntry = z.infer<typeof planEntry>
export const bulkSeriesWindowSize = 100

export function readSeriesEligibility(contents: string) {
  const rows = new Map<string, z.infer<typeof eligibilityRow>>()
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue
    const row = eligibilityRow.parse(JSON.parse(line))
    if (rows.has(row.seriesId))
      throw new Error('Series eligibility is repeated.')
    rows.set(row.seriesId, row)
  }
  if (!rows.size) throw new Error('The series eligibility list is empty.')
  return { rows, digest: createHash('sha256').update(contents).digest('hex') }
}

export function requirePlanPin(pin: BulkSeriesPlan['pin']) {
  const prefix = `core-series-members-${pin.snapshotDate}-${pin.mirrorCommit.slice(0, 12)}-v`
  if (!pin.revision.startsWith(prefix))
    throw new Error('The roster and directory revisions differ.')
}

export function verifyPlanScope(
  plan: BulkSeriesPlan,
  eligibility: ReturnType<typeof readSeriesEligibility>,
) {
  requirePlanPin(plan.pin)
  if (plan.eligibilityDigest !== eligibility.digest)
    throw new Error('The series eligibility file changed after planning.')
  const expected = [...eligibility.rows.values()]
    .filter(
      (row) =>
        row.eligible && albumSeriesType.safeParse(row.entityType).success,
    )
    .sort((left, right) => left.seriesId.localeCompare(right.seriesId))
  if (
    plan.entries.length !== expected.length ||
    plan.entries.some((row, index) => {
      const source = expected[index]
      return (
        row.seriesId !== source?.seriesId ||
        row.entityType !== source.entityType
      )
    })
  )
    throw new Error('The plan differs from the approved Album series scope.')
}

export async function planAlbumSeries(input: {
  pin: BulkSeriesPlan['pin']
  eligibility: ReturnType<typeof readSeriesEligibility>
  directory: readonly {
    seriesId: string
    entityType: string
    revision: string
    snapshotDate: string
    saved: boolean
  }[]
  read: (keys: readonly string[]) => Promise<
    ReadonlyMap<
      string,
      {
        revision: string
        snapshotDate: string
        value: unknown
      }
    >
  >
}): Promise<BulkSeriesPlan> {
  requirePlanPin(input.pin)
  const expected = new Map(input.eligibility.rows)
  const selected: Omit<BulkSeriesEntry, 'members'>[] = []
  for (const row of input.directory) {
    const eligible = expected.get(row.seriesId)
    if (
      eligible?.entityType !== row.entityType ||
      row.revision !== input.pin.mirrorCommit ||
      row.snapshotDate !== input.pin.snapshotDate
    )
      throw new Error(
        'The directory and eligibility file do not identify the same snapshot.',
      )
    expected.delete(row.seriesId)
    const entityType = albumSeriesType.safeParse(row.entityType).data
    if (eligible.eligible && entityType)
      selected.push({ seriesId: row.seriesId, entityType, saved: row.saved })
  }
  if (expected.size)
    throw new Error('The directory is missing an eligible or excluded series.')
  selected.sort((left, right) => left.seriesId.localeCompare(right.seriesId))
  const entries: BulkSeriesEntry[] = []
  for (
    let offset = 0;
    offset < selected.length;
    offset += bulkSeriesWindowSize
  ) {
    const window = selected.slice(offset, offset + bulkSeriesWindowSize)
    const keys = window.map((row) => `series:${row.seriesId}:1`)
    const records = await input.read(keys)
    for (const row of window) {
      const record = records.get(`series:${row.seriesId}:1`)
      if (
        record?.revision !== input.pin.revision ||
        record.snapshotDate !== input.pin.snapshotDate
      )
        throw new Error('A roster page is missing from the requested snapshot.')
      const page = SeriesMemberRosterPageSchema.parse(record.value)
      if (
        page.seriesId !== row.seriesId ||
        page.page !== 1 ||
        page.members.length !== Math.min(page.total, page.pageSize) ||
        page.members.some((member) => member.entityType !== row.entityType)
      )
        throw new Error(
          'The source roster does not match the directory series.',
        )
      entries.push(planEntry.parse({ ...row, members: page.total }))
    }
  }
  return bulkSeriesPlanSchema.parse({
    pin: input.pin,
    eligibilityDigest: input.eligibility.digest,
    entries,
  })
}

export function seriesReceiptCount(members: number) {
  return Math.max(1, Math.ceil(members / 50))
}

export function bulkSeriesCanaries(
  plan: BulkSeriesPlan,
  groupId: string,
  releaseId: string,
) {
  const group = plan.entries.find(
    (row) => row.seriesId === groupId && row.entityType === 'release_group',
  )
  const release = plan.entries.find(
    (row) => row.seriesId === releaseId && row.entityType === 'release',
  )
  if (!group?.members || !release?.members)
    throw new Error(
      'Choose a nonempty eligible release-group series and a nonempty eligible release series.',
    )
  return [group, release]
}
