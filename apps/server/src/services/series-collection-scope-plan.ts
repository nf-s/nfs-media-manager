import { z } from 'zod'
import {
  bulkSeriesPin,
  readSeriesEligibility,
  requirePlanPin,
} from './bulk-album-series-plan'

export const seriesScopeType = z.enum([
  'release_group',
  'release',
  'recording',
  'artist',
  'event',
  'work',
  'series',
])

const sourceHeader = z.object({
  seriesId: z.uuid(),
  entityType: seriesScopeType,
  eligible: z.boolean(),
  reason: z.string().trim().min(1),
  sourceCount: z.int().nonnegative(),
})

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const scopeExport = z.object({
  mirrorCommit: bulkSeriesPin.shape.mirrorCommit,
  snapshotDate: bulkSeriesPin.shape.snapshotDate,
  packRevision: bulkSeriesPin.shape.revision,
  eligibilitySha256: digest,
  membersSha256: digest.optional(),
  albumOccurrencesSha256: digest.optional(),
  headers: z.array(sourceHeader).min(1),
})

export type SeriesScopePlan = z.infer<typeof scopeExport>

export function readSeriesScopePlan(input: {
  data: string
  eligibility: string
  eligibilitySha256: string
  mirrorCommit: string
  snapshotDate: string
}) {
  const plan = scopeExport.parse(JSON.parse(input.data))
  const approval = readSeriesEligibility(input.eligibility)
  requirePlanPin({
    revision: plan.packRevision,
    snapshotDate: plan.snapshotDate,
    mirrorCommit: plan.mirrorCommit,
  })
  if (
    plan.mirrorCommit !== input.mirrorCommit ||
    plan.snapshotDate !== input.snapshotDate ||
    !plan.packRevision.endsWith('-v4') ||
    approval.digest !== input.eligibilitySha256 ||
    plan.eligibilitySha256 !== approval.digest
  )
    throw new Error(
      'The scope export differs from the approved snapshot or manifest.',
    )

  for (const header of plan.headers) {
    const approved = approval.rows.get(header.seriesId)
    if (
      !approved ||
      approved.entityType !== header.entityType ||
      approved.eligible !== header.eligible ||
      approved.reason !== header.reason
    )
      throw new Error('The scope differs from an approved series entry.')
    approval.rows.delete(header.seriesId)
  }
  if (approval.rows.size)
    throw new Error('The scope export omits approved or excluded series.')
  return plan
}

export function verifySeriesScopeDirectory(
  plan: SeriesScopePlan,
  directory: readonly {
    seriesId: string
    entityType: string
    revision: string
    snapshotDate: string
  }[],
) {
  const expected = new Map(
    plan.headers.map((row) => [row.seriesId, row.entityType]),
  )
  for (const row of directory) {
    if (
      expected.get(row.seriesId) !== row.entityType ||
      row.revision !== plan.mirrorCommit ||
      row.snapshotDate !== plan.snapshotDate
    )
      throw new Error(
        'The installed series directory differs from the scope export.',
      )
    expected.delete(row.seriesId)
  }
  if (expected.size)
    throw new Error('The installed series directory is incomplete.')
}
