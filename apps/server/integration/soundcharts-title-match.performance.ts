import { expect, it, vi } from 'vitest'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { database, checkBudget } = createTrackPerformanceFixture()

vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

const mediaItemScan = /"Node Type":"Seq Scan"[^{}]*"Relation Name":"media_item"/

it('finds the library tracks of a snapshot by exact title and artist through the title index', async () => {
  // The job registry loads first, as in the server, because the Soundcharts
  // services import one another through it.
  await import('@/services/jobs')
  const { loadSoundchartsTitleMatches, soundchartsTextKey } =
    await import('@/services/soundcharts-recordings')
  // 650 recordings with one library track each, as in a long playlist,
  // and 100 that the library does not hold.
  const texts = [
    ...Array.from({ length: 650 }, (_, index) => ({
      title: `Fixture track ${String(1001 + index).padStart(5, '0')}`,
      artist: `Fixture artist ${index + 1}`,
    })),
    ...Array.from({ length: 100 }, (_, index) => ({
      title: `Unheld recording ${index}`,
      artist: 'Fixture artist 1',
    })),
  ]
  const matches = await checkBudget(
    'Soundcharts title and artist matches for 750 entries',
    12_800,
    1,
    () => loadSoundchartsTitleMatches(database, texts),
    undefined,
    (plan) => expect(JSON.stringify(plan)).not.toMatch(mediaItemScan),
  )
  expect(matches.size).toBe(650)
  expect(
    matches.get(
      soundchartsTextKey({
        title: 'Fixture track 01001',
        artist: 'Fixture artist 1',
      }),
    ),
  ).toEqual([expect.objectContaining({ id: 'track-1001' })])
  // A recording the library holds twice has two matches.
  const twice = await loadSoundchartsTitleMatches(database, [
    { title: 'Fixture track 00001', artist: 'Fixture artist 1' },
  ])
  expect([...twice.values()][0]).toHaveLength(2)
})
