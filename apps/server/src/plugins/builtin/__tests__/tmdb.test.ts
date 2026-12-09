import { describe, expect, it, vi } from 'vitest'
import {
  MATCH_CANDIDATES_STAGE,
  MatchCandidatesEvidenceSchema,
  providerItemClassification,
  type MediaPluginScrapeContext,
  type PluginDiagnostic,
} from '@repo/media-plugin-sdk'
import { tmdbPlugin } from '@/plugins/builtin/tmdb'

function createContext(overrides: Partial<MediaPluginScrapeContext> = {}) {
  const recordDiagnostic = vi.fn<(diagnostic: PluginDiagnostic) => void>()
  const context: MediaPluginScrapeContext = {
    mediaItemId: 'film_1',
    mediaType: 'film',
    media: {
      title: 'Example Film',
      artists: [],
      releaseDate: '2001-05-04T00:00:00.000Z',
    },
    existingReferences: [],
    secrets: { apiKey: 'offline-key' },
    request: vi.fn(async () => {
      throw new Error('Unexpected request')
    }),
    log: vi.fn(async () => undefined),
    recordDiagnostic,
    ...overrides,
  }
  return { context, recordDiagnostic }
}

async function scrapeError(context: MediaPluginScrapeContext) {
  if (!tmdbPlugin.scrapeMediaItem) throw new Error('Missing scrape hook')
  return tmdbPlugin.scrapeMediaItem(context).then(
    () => {
      throw new Error('Expected the scrape to fail')
    },
    (error: unknown) => error,
  )
}

function recordedCandidates(
  recordDiagnostic: ReturnType<typeof createContext>['recordDiagnostic'],
) {
  const entries = recordDiagnostic.mock.calls
    .map(([diagnostic]) => diagnostic)
    .filter(({ stage }) => stage === MATCH_CANDIDATES_STAGE)
  expect(entries).toHaveLength(1)
  return MatchCandidatesEvidenceSchema.parse(entries[0]?.evidence)
}

describe('TMDb film lookup endings', () => {
  it('records the title search as candidates when the film has no reference', async () => {
    const request = vi.fn<MediaPluginScrapeContext['request']>(async () =>
      Response.json({
        page: 1,
        total_pages: 2,
        total_results: 25,
        results: [
          {
            id: 101,
            title: 'Example Film (Remake)',
            release_date: '2001-05-04',
          },
          { id: 102, title: 'Example Film', release_date: '1999-01-01' },
          {
            id: 103,
            title: 'Example Film',
            release_date: '2001-06-01',
            poster_path: '/example.jpg',
          },
        ],
      }),
    )
    const { context, recordDiagnostic } = createContext({ request })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('no-identifier')
    expect(error).toHaveProperty(
      'message',
      'TMDb scraping requires a TMDb or IMDb reference.',
    )
    expect(request).toHaveBeenCalledOnce()
    const url = new URL(String(request.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/3/search/movie')
    expect(url.searchParams.get('query')).toBe('Example Film')
    expect(recordedCandidates(recordDiagnostic)).toEqual({
      reason: 'no-identifier',
      total: 25,
      candidates: [
        {
          referenceType: 'tmdb',
          externalId: '103',
          title: 'Example Film',
          credits: [],
          year: 2001,
          type: 'movie',
          url: 'https://www.themoviedb.org/movie/103',
          reason: 'not-verified',
          plausible: true,
        },
        {
          referenceType: 'tmdb',
          externalId: '101',
          title: 'Example Film (Remake)',
          credits: [],
          year: 2001,
          type: 'movie',
          url: 'https://www.themoviedb.org/movie/101',
          reason: 'title-mismatch',
          plausible: false,
        },
        {
          referenceType: 'tmdb',
          externalId: '102',
          title: 'Example Film',
          credits: [],
          year: 1999,
          type: 'movie',
          url: 'https://www.themoviedb.org/movie/102',
          reason: 'year-mismatch',
          plausible: false,
        },
      ],
    })
  })

  it('still ends without an identifier when the title search fails', async () => {
    const request = vi.fn<MediaPluginScrapeContext['request']>(
      async () => new Response('{}', { status: 500 }),
    )
    const { context, recordDiagnostic } = createContext({ request })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('no-identifier')
    expect(request).toHaveBeenCalledOnce()
    expect(recordDiagnostic).not.toHaveBeenCalled()
  })

  it('classifies an IMDb reference TMDb has no film for as not found', async () => {
    const request = vi.fn<MediaPluginScrapeContext['request']>(async () =>
      Response.json({ movie_results: [] }),
    )
    const { context, recordDiagnostic } = createContext({
      request,
      existingReferences: [
        { referenceType: 'imdb', externalId: 'tt0000001', isPrimary: true },
      ],
    })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('not-found')
    expect(error).toHaveProperty(
      'message',
      'TMDb did not return a film for IMDb id tt0000001.',
    )
    expect(request).toHaveBeenCalledOnce()
    expect(recordDiagnostic).not.toHaveBeenCalled()
  })

  it('keeps a response for a different film as a provider fault', async () => {
    const request = vi.fn<MediaPluginScrapeContext['request']>(async () =>
      Response.json({ id: 999, title: 'Example Film' }),
    )
    const { context, recordDiagnostic } = createContext({
      request,
      existingReferences: [
        { referenceType: 'tmdb', externalId: '101', isPrimary: true },
      ],
    })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBeNull()
    expect(error).toHaveProperty(
      'message',
      'TMDb response does not match the requested film.',
    )
    expect(recordDiagnostic).not.toHaveBeenCalled()
  })
})
