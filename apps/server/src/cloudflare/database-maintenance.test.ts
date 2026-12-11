import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  runDatabaseMaintenance,
  runRecordingOrderMaintenance,
} from './database-maintenance'

const {
  execute,
  recoverReads,
  log,
  refreshDeviceFeed,
  refreshDuplicates,
  refreshFacets,
  refreshAlbumFacets,
  refreshFilmFacets,
  refreshOrder,
  refreshBrowseSearch,
  refreshResourceSearch,
  refreshIdPass,
} = vi.hoisted(() => ({
  execute: vi.fn(),
  recoverReads: vi.fn(),
  log: vi.fn(),
  refreshDeviceFeed: vi.fn(),
  refreshDuplicates: vi.fn(),
  refreshFacets: vi.fn(),
  refreshAlbumFacets: vi.fn(),
  refreshFilmFacets: vi.fn(),
  refreshOrder: vi.fn(),
  refreshBrowseSearch: vi.fn(),
  refreshResourceSearch: vi.fn(),
  refreshIdPass: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ db: { execute } }))
vi.mock('@/services/jobs', () => ({
  recoverInterruptedSimilarReads: recoverReads,
}))
vi.mock('@/lib/request-log', () => ({ writeRequestLog: log }))
vi.mock('@/services/browse', () => ({
  refreshTrackFacetVocabularyForMaintenance: refreshFacets,
  refreshAlbumFacetVocabularyForMaintenance: refreshAlbumFacets,
  refreshFilmFacetVocabularyForMaintenance: refreshFilmFacets,
  refreshRecordingBrowseOrderForMaintenance: refreshOrder,
}))
vi.mock('@/services/track-duplicates', () => ({
  refreshTrackDuplicatesForMaintenance: refreshDuplicates,
}))
vi.mock('@/services/browse-search-index', () => ({
  refreshBrowseSearchForMaintenance: refreshBrowseSearch,
}))
vi.mock('@/services/resource-search-index', () => ({
  refreshResourceSearchForMaintenance: refreshResourceSearch,
}))
vi.mock('@/services/musicbrainz-id-pass/pending', () => ({
  refreshMusicBrainzIdPassForMaintenance: refreshIdPass,
}))
vi.mock('@/services/device-feed', () => ({
  runDeviceFeedMaintenance: refreshDeviceFeed,
}))

const dailyTick = Date.UTC(2026, 0, 1, 20, 0)
beforeEach(() => vi.resetAllMocks())

describe('scheduled database monitoring', () => {
  it.each([
    [true, 'published'],
    [false, 'skipped'],
  ])(
    'records a healthy probe and the maintenance result',
    async (published, outcome) => {
      refreshFacets.mockResolvedValue(published)
      refreshAlbumFacets.mockResolvedValue(published)
      refreshFilmFacets.mockResolvedValue(published)
      refreshOrder.mockResolvedValue(published)
      refreshDuplicates.mockResolvedValue(published)
      refreshBrowseSearch.mockResolvedValue(published)
      refreshResourceSearch.mockResolvedValue(published)
      refreshIdPass.mockResolvedValue(published)
      refreshDeviceFeed.mockResolvedValue({ published, renderFailures: {} })
      await runDatabaseMaintenance(dailyTick)
      expect(execute).toHaveBeenCalledOnce()
      expect(log.mock.calls.map(([event]) => event)).toEqual([
        {
          event: 'database.probe',
          outcome: 'ok',
          durationMs: expect.any(Number),
        },
        {
          event: 'database.facet-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.album-facet-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.film-facet-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.recording-order-maintenance',
          source: 'scheduled',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.duplicate-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.browse-search-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.resource-search-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.musicbrainz-id-pass-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
        {
          event: 'database.device-feed-maintenance',
          outcome,
          durationMs: expect.any(Number),
        },
      ])
    },
  )

  it('runs ordinary maintenance between daily probes without the synthetic query', async () => {
    refreshDeviceFeed.mockResolvedValue({
      published: false,
      renderFailures: {},
    })
    await runDatabaseMaintenance(dailyTick + 5 * 60_000)
    expect(execute).not.toHaveBeenCalled()
    expect(recoverReads).toHaveBeenCalledOnce()
    expect(refreshFacets).toHaveBeenCalledOnce()
    expect(refreshAlbumFacets).toHaveBeenCalledOnce()
    expect(refreshFilmFacets).toHaveBeenCalledOnce()
    expect(refreshOrder).toHaveBeenCalledOnce()
    expect(refreshDuplicates).toHaveBeenCalledOnce()
    expect(refreshBrowseSearch).toHaveBeenCalledOnce()
    expect(refreshResourceSearch).toHaveBeenCalledOnce()
    expect(refreshIdPass).toHaveBeenCalledOnce()
    expect(refreshDeviceFeed).toHaveBeenCalledOnce()
    expect(log.mock.calls.map(([event]) => event)).toEqual([
      {
        event: 'database.facet-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.album-facet-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.film-facet-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.recording-order-maintenance',
        source: 'scheduled',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.duplicate-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.browse-search-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.resource-search-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.musicbrainz-id-pass-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
      {
        event: 'database.device-feed-maintenance',
        outcome: 'skipped',
        durationMs: expect.any(Number),
      },
    ])
  })

  it('records a failed probe without the database error contents', async () => {
    const failure = new Error('fixture connection failure')
    execute.mockRejectedValue(failure)
    await expect(runDatabaseMaintenance(dailyTick)).rejects.toBe(failure)
    expect(refreshFacets).not.toHaveBeenCalled()
    expect(refreshAlbumFacets).not.toHaveBeenCalled()
    expect(refreshFilmFacets).not.toHaveBeenCalled()
    expect(refreshOrder).not.toHaveBeenCalled()
    expect(refreshDuplicates).not.toHaveBeenCalled()
    expect(refreshBrowseSearch).not.toHaveBeenCalled()
    expect(refreshResourceSearch).not.toHaveBeenCalled()
    expect(refreshIdPass).not.toHaveBeenCalled()
    expect(refreshDeviceFeed).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'database.probe',
      outcome: 'failed',
      durationMs: expect.any(Number),
    })
  })

  it('finishes each scheduled rebuild before starting the next one', async () => {
    const steps: string[] = []
    for (const { name, refresh } of [
      { name: 'facets', refresh: refreshFacets },
      { name: 'album facets', refresh: refreshAlbumFacets },
      { name: 'recording order', refresh: refreshOrder },
      { name: 'duplicates', refresh: refreshDuplicates },
      { name: 'browse search', refresh: refreshBrowseSearch },
      { name: 'resource search', refresh: refreshResourceSearch },
      { name: 'ID pass', refresh: refreshIdPass },
      { name: 'device feed', refresh: refreshDeviceFeed },
    ]) {
      refresh.mockImplementation(async () => {
        steps.push(`start ${name}`)
        await Promise.resolve()
        steps.push(`finish ${name}`)
        return true
      })
    }

    await runDatabaseMaintenance(dailyTick + 5 * 60_000)

    expect(steps).toEqual([
      'start facets',
      'finish facets',
      'start album facets',
      'finish album facets',
      'start recording order',
      'finish recording order',
      'start duplicates',
      'finish duplicates',
      'start browse search',
      'finish browse search',
      'start resource search',
      'finish resource search',
      'start ID pass',
      'finish ID pass',
      'start device feed',
      'finish device feed',
    ])
  })

  it('counts device feed rows that could not be rendered, by entity', async () => {
    refreshDeviceFeed.mockResolvedValue({
      published: true,
      renderFailures: { track: 2, album_plays: 1 },
    })
    await runDatabaseMaintenance(dailyTick + 5 * 60_000)
    expect(log).toHaveBeenCalledWith({
      event: 'database.device-feed-maintenance',
      outcome: 'published',
      durationMs: expect.any(Number),
      renderFailures: { track: 2, album_plays: 1 },
    })
  })

  it('gives the device feed the scheduled time and records its run in counts', async () => {
    const run = {
      marksRead: 3000,
      idsSwept: 20_500,
      rowsRendered: 24_000,
      rowsWritten: 23_000,
      stoppedAtCeiling: true,
    }
    refreshDeviceFeed.mockResolvedValue({
      published: true,
      renderFailures: {},
      run,
    })
    await runDatabaseMaintenance(dailyTick + 5 * 60_000)
    expect(refreshDeviceFeed).toHaveBeenCalledExactlyOnceWith({
      scheduledTime: dailyTick + 5 * 60_000,
    })
    expect(log).toHaveBeenCalledWith({
      event: 'database.device-feed-maintenance',
      outcome: 'published',
      durationMs: expect.any(Number),
      ...run,
    })
  })

  it('reports an interrupted device feed batch separately from an idle feed', async () => {
    const run = {
      marksRead: 0,
      idsSwept: 0,
      rowsRendered: 0,
      rowsWritten: 0,
      stoppedAtCeiling: false,
      interruption: 'query-cancelled',
    }
    refreshDeviceFeed.mockResolvedValue({
      published: false,
      renderFailures: {},
      run,
    })
    await runDatabaseMaintenance(dailyTick + 5 * 60_000)
    expect(log).toHaveBeenCalledWith({
      event: 'database.device-feed-maintenance',
      outcome: 'deferred',
      durationMs: expect.any(Number),
      ...run,
    })
  })

  it('distinguishes refresh failure from a successful connection', async () => {
    const failure = new Error('fixture refresh failure')
    refreshFacets.mockRejectedValue(failure)
    refreshOrder.mockResolvedValue(true)
    refreshDuplicates.mockRejectedValue(new Error('fixture duplicate failure'))
    await expect(runDatabaseMaintenance(dailyTick)).rejects.toBe(failure)
    expect(log).toHaveBeenCalledWith({
      event: 'database.facet-maintenance',
      outcome: 'failed',
      durationMs: expect.any(Number),
    })
    expect(log).toHaveBeenCalledWith({
      event: 'database.recording-order-maintenance',
      source: 'scheduled',
      outcome: 'published',
      durationMs: expect.any(Number),
    })
    expect(log).toHaveBeenCalledWith({
      event: 'database.duplicate-maintenance',
      outcome: 'failed',
      durationMs: expect.any(Number),
    })
  })
})

it('refreshes only recording order for a Browse request', async () => {
  refreshOrder.mockResolvedValue(true)
  await runRecordingOrderMaintenance('browse')
  expect(execute).not.toHaveBeenCalled()
  expect(refreshFacets).not.toHaveBeenCalled()
  expect(refreshOrder).toHaveBeenCalledExactlyOnceWith('browse')
  expect(log).toHaveBeenCalledExactlyOnceWith({
    event: 'database.recording-order-maintenance',
    source: 'browse',
    outcome: 'published',
    durationMs: expect.any(Number),
  })
})
