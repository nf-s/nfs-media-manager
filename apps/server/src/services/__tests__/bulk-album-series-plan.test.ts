import { expect, it, vi } from 'vitest'
import {
  bulkSeriesCanaries,
  planAlbumSeries,
  readSeriesEligibility,
  seriesReceiptCount,
  verifyPlanScope,
} from '../bulk-album-series-plan'

const group = '00000000-0000-4000-8000-000000000001'
const release = '00000000-0000-4000-8000-000000000002'
const empty = '00000000-0000-4000-8000-000000000003'
const excluded = '00000000-0000-4000-8000-000000000004'
const recording = '00000000-0000-4000-8000-000000000005'
const mirrorCommit = 'b'.repeat(40)
const snapshotDate = '2026-11-28'
const pin = {
  mirrorCommit,
  snapshotDate,
  revision: `core-series-members-${snapshotDate}-${mirrorCommit.slice(0, 12)}-v3`,
}
const rows = [
  { seriesId: group, entityType: 'release_group', eligible: true },
  { seriesId: release, entityType: 'release', eligible: true },
  { seriesId: empty, entityType: 'release_group', eligible: true },
  { seriesId: excluded, entityType: 'release_group', eligible: false },
  { seriesId: recording, entityType: 'recording', eligible: true },
]
const ndjson = rows
  .map((row) => JSON.stringify({ ...row, reason: 'Fixture decision' }))
  .join('\n')
const directory = rows.map(({ seriesId, entityType }) => ({
  seriesId,
  entityType,
  snapshotDate,
  revision: mirrorCommit,
  saved: seriesId === release,
}))

function records(revision = pin.revision) {
  return new Map(
    rows.map(({ seriesId, entityType }) => {
      const total = seriesId === empty ? 0 : 1
      return [
        `series:${seriesId}:1`,
        {
          revision,
          snapshotDate,
          value: {
            seriesId,
            total,
            page: 1,
            pageSize: 50,
            members: total
              ? [
                  {
                    id: group,
                    entityType,
                    relationId: 1,
                    title: 'Fixture member',
                    artist: 'Fixture credit',
                    number: '4',
                    ended: false,
                    sourceOrder: 0,
                  },
                ]
              : [],
          },
        },
      ]
    }),
  )
}

it('plans only eligible Album series including empty and previously saved series', async () => {
  const eligibility = readSeriesEligibility(ndjson)
  const read = vi.fn(async () => records())
  const plan = await planAlbumSeries({ pin, eligibility, directory, read })
  verifyPlanScope(plan, eligibility)
  expect(read).toHaveBeenCalledExactlyOnceWith(
    [group, release, empty].map((id) => `series:${id}:1`),
  )
  expect(plan.entries).toEqual([
    { seriesId: group, entityType: 'release_group', members: 1, saved: false },
    { seriesId: release, entityType: 'release', members: 1, saved: true },
    { seriesId: empty, entityType: 'release_group', members: 0, saved: false },
  ])
  expect(plan.entries.map((row) => seriesReceiptCount(row.members))).toEqual([
    1, 1, 1,
  ])
  expect(bulkSeriesCanaries(plan, group, release)).toHaveLength(2)
  expect(() => bulkSeriesCanaries(plan, empty, release)).toThrow('nonempty')
  expect(() =>
    verifyPlanScope(
      { ...plan, entries: plan.entries.slice(0, 2) },
      eligibility,
    ),
  ).toThrow('approved Album series scope')
  expect(() =>
    verifyPlanScope(plan, readSeriesEligibility(`${ndjson}\n`)),
  ).toThrow('changed after planning')
})

it('refuses duplicate eligibility, missing directory decisions and mismatched roster pins', async () => {
  expect(() => readSeriesEligibility(`${ndjson}\n${ndjson}`)).toThrow(
    'repeated',
  )
  const eligibility = readSeriesEligibility(ndjson)
  await expect(
    planAlbumSeries({
      pin,
      eligibility,
      directory: directory.slice(1),
      read: async () => records(),
    }),
  ).rejects.toThrow('directory is missing')
  await expect(
    planAlbumSeries({
      pin,
      eligibility,
      directory,
      read: async () => records(`${pin.revision}4`),
    }),
  ).rejects.toThrow('requested snapshot')
})
