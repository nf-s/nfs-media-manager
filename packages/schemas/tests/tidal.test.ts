import { describe, expect, it } from 'vitest'
import {
  LastfmSimilarSchema,
  SimilarHopsResponseSchema,
  SimilarHopsSchema,
  TidalSimilarSchema,
  TidalSuggestionSchema,
} from '../src/tidal'

const albumTitle = 'x'.repeat(993)
const library = {
  id: 'library-track',
  title: 'Example Track',
  artworkUrl: null,
  spotifyId: null,
  album: { id: 'library-album', title: albumTitle },
  albumName: null,
  trackCount: null,
}
const similarItem = {
  title: 'Example Track',
  artists: ['Example Artist'],
  durationSec: null,
  url: 'https://provider.example.test/tracks/example-track',
  state: 'library',
  library,
  spotify: null,
}
const tidalItem = {
  ...similarItem,
  tidalId: '123',
  version: null,
  code: null,
  releaseDate: null,
}
const lastfmItem = {
  ...similarItem,
  provider: 'lastfm',
  lastfmPath: 'example-artist/_/example-track',
  match: 1,
}

describe('Similar Tracks album titles', () => {
  it('preserves the full linked album title in both direct lists', () => {
    const directList = {
      kind: 'track',
      itemId: 'seed-track',
      job: null,
      readAt: null,
    }
    const tidal = TidalSimilarSchema.parse({
      ...directList,
      matched: true,
      matchJob: null,
      unmatched: null,
      lookupJob: null,
      source: null,
      items: [tidalItem],
    })
    const lastfm = LastfmSimilarSchema.parse({
      ...directList,
      provider: 'lastfm',
      response: null,
      items: [lastfmItem],
    })

    expect(tidal.items[0]?.library?.album?.title).toBe(albumTitle)
    expect(lastfm.items[0]?.library?.album?.title).toBe(albumTitle)
  })

  it('preserves the full linked album title in both Two hops lists', () => {
    const source = { branches: [], job: null }
    const result = SimilarHopsResponseSchema.parse({
      itemId: 'seed-track',
      tidal: source,
      lastfm: source,
      tidalItems: [tidalItem],
      lastfmItems: [lastfmItem],
      versionGroups: {},
      lookups: {
        job: null,
        pending: { isrcs: [], paths: [] },
        failed: { isrcs: [], paths: [], error: null },
      },
    })
    const parsed = SimilarHopsSchema.parse(result)

    expect(parsed.tidalItems[0]?.library?.album?.title).toBe(albumTitle)
    expect(parsed.lastfmItems[0]?.library?.album?.title).toBe(albumTitle)
  })

  it('still bounds linked album titles supplied by TIDAL', () => {
    expect(
      TidalSuggestionSchema.safeParse({
        ...tidalItem,
        linkedAlbums: [{ id: '456', title: albumTitle, releaseDate: null }],
      }),
    ).toMatchObject({
      success: false,
      error: {
        issues: [{ code: 'too_big', path: ['linkedAlbums', 0, 'title'] }],
      },
    })
  })
})
