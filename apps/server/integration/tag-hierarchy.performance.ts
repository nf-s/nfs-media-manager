import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createTrackPerformanceFixture } from './fixtures/track-performance'
import {
  insertTagHierarchyFixture,
  tagHierarchyFixtureTables,
} from './fixtures/tag-hierarchy-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

beforeAll(async () => {
  await insertTagHierarchyFixture(pool)
  const { rebuildTagAncestors } = await import('@/services/tag-hierarchy')
  await database.transaction((transaction) =>
    rebuildTagAncestors(transaction, 'album'),
  )
  for (const table of tagHierarchyFixtureTables)
    await pool.query(`vacuum analyze ${table}`)
}, 300_000)

const planNodeSchema = z.object({
  'Actual Rows': z.number(),
  'Actual Loops': z.number(),
  Plans: z.array(z.unknown()).default([]),
})

/** Rows every plan node returned across all its loops, sub-plans included. */
function rowsProduced(plan: unknown): number {
  const node = planNodeSchema.parse(plan)
  return (
    node['Actual Rows'] * node['Actual Loops'] +
    node.Plans.reduce<number>((sum, child) => sum + rowsProduced(child), 0)
  )
}

it('bounds the album tag hierarchy at the size of the MusicBrainz tag merge', async () => {
  const { getTagHierarchy } = await import('@/services/tag-hierarchy')
  // Looking up each node's parents in the list of nodes read the whole list
  // once per node: 53 million rows and 16,190 blocks here, and 3.7 seconds
  // for the service call. Grouped once, the read measured 1,675 blocks,
  // 832,011 rows and 0.27 seconds.
  let rows = 0
  const hierarchy = await checkBudget(
    'album tag hierarchy',
    2_500,
    4,
    () => getTagHierarchy({ mediaType: 'album' }),
    undefined,
    (plan) => {
      rows += rowsProduced(plan)
    },
  )
  process.stdout.write(`album tag hierarchy: ${rows}/1500000 plan rows\n`)
  expect(rows, 'album tag hierarchy plan rows').toBeLessThanOrEqual(1_500_000)

  // Placed tags with no albums and hidden placed tags stay in the tree.
  const { nodes } = hierarchy
  expect(nodes).toHaveLength(7_300)
  expect(hierarchy.unplacedCount).toBe(300)
  expect(nodes.filter((node) => node.hidden)).toHaveLength(300)
  expect(nodes.filter((node) => node.mediaCount === 0)).toHaveLength(4_700)
  expect(nodes.filter((node) => node.parentIds.length > 1)).toHaveLength(986)
  const byName = new Map(nodes.map((node) => [node.name, node]))
  // Parents are ordered by name: 1169 sits under 0195 and 0167.
  expect(byName.get('Fixture Style 1169')?.parentIds).toEqual([
    'tag-node-167',
    'tag-node-195',
  ])
  expect(byName.get('Fixture Hidden 0001')?.parentIds).toEqual(['tag-node-20'])
  expect(byName.get('Fixture Style 0001')?.parentIds).toEqual([])
  expect(byName.get('Fixture Style 0001')?.totalCount).toBe(3_000)
}, 120_000)
