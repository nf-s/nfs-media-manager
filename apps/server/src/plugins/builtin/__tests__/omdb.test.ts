import { describe, expect, it, vi } from 'vitest'
import {
  providerItemClassification,
  type MediaPluginScrapeContext,
  type PluginDiagnostic,
} from '@repo/media-plugin-sdk'
import { omdbPlugin } from '@/plugins/builtin/omdb'

function createContext(overrides: Partial<MediaPluginScrapeContext> = {}) {
  const recordDiagnostic = vi.fn<(diagnostic: PluginDiagnostic) => void>()
  const request = vi.fn<MediaPluginScrapeContext['request']>(async () =>
    Response.json({ Response: 'False', Error: 'Incorrect IMDb ID.' }),
  )
  const context: MediaPluginScrapeContext = {
    mediaItemId: 'film_1',
    mediaType: 'film',
    media: { title: 'Example Film', artists: [] },
    existingReferences: [
      { referenceType: 'imdb', externalId: 'tt0000001', isPrimary: true },
    ],
    secrets: { apiKey: 'offline-key' },
    request,
    log: vi.fn(async () => undefined),
    recordDiagnostic,
    ...overrides,
  }
  return { context, request, recordDiagnostic }
}

async function scrapeError(context: MediaPluginScrapeContext) {
  if (!omdbPlugin.scrapeMediaItem) throw new Error('Missing scrape hook')
  return omdbPlugin.scrapeMediaItem(context).then(
    () => {
      throw new Error('Expected the scrape to fail')
    },
    (error: unknown) => error,
  )
}

describe('OMDb film lookup endings', () => {
  it('ends without an identifier and without a search when the film has no IMDb reference', async () => {
    const { context, request, recordDiagnostic } = createContext({
      existingReferences: [
        { referenceType: 'tmdb', externalId: '101', isPrimary: true },
      ],
    })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('no-identifier')
    expect(error).toHaveProperty(
      'message',
      'OMDb scraping requires an IMDb reference.',
    )
    expect(request).not.toHaveBeenCalled()
    expect(recordDiagnostic).not.toHaveBeenCalled()
  })

  it('classifies an IMDb ID OMDb has no result for as not found, with no candidates', async () => {
    const request = vi.fn<MediaPluginScrapeContext['request']>(async () =>
      Response.json({ Response: 'False', Error: 'Movie not found!' }),
    )
    const { context, recordDiagnostic } = createContext({ request })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('not-found')
    expect(error).toHaveProperty('message', 'OMDb returned no result.')
    expect(request).toHaveBeenCalledOnce()
    expect(recordDiagnostic).not.toHaveBeenCalled()
  })

  it('classifies an identifier OMDb does not have as not found', async () => {
    const { context } = createContext()
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBe('not-found')
  })

  it.each([
    { Response: 'False', Error: 'Request limit reached!' },
    { Response: 'False', Error: 'Error getting data.' },
    { Response: 'False' },
  ])('keeps an OMDb error body %j as a provider fault', async (body) => {
    const { context } = createContext({
      request: vi.fn(async () => Response.json(body)),
    })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBeNull()
    expect(error).toHaveProperty('message', 'OMDb returned no result.')
  })

  it('keeps a response for a different film as a provider fault', async () => {
    const { context } = createContext({
      request: vi.fn(async () =>
        Response.json({ Response: 'True', imdbID: 'tt0000002', Type: 'movie' }),
      ),
    })
    const error = await scrapeError(context)

    expect(providerItemClassification(error)).toBeNull()
    expect(error).toHaveProperty(
      'message',
      'OMDb response does not match the requested film.',
    )
  })
})
