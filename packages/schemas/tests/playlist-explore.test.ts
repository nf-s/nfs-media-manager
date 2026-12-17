import { expect, it } from 'vitest'
import {
  PlaylistExploreReadQuerySchema,
  PlaylistMatchQuoteSchema,
} from '../src/playlist-explore'

it('accepts either Explore provider or no selection', () => {
  expect(PlaylistExploreReadQuerySchema.parse({})).toEqual({})
  for (const provider of ['tidal', 'lastfm'])
    expect(PlaylistExploreReadQuerySchema.parse({ provider })).toEqual({
      provider,
    })
  for (const provider of ['spotify', '', ['tidal', 'lastfm']])
    expect(PlaylistExploreReadQuerySchema.safeParse({ provider }).success).toBe(
      false,
    )
})

const full = {
  rows: 100,
  sonovault: 100,
  spotify: 0,
  spotifyMax: 100,
  catalogueMax: 105,
  skipped: 0,
  skips: {
    matched: 0,
    core: 0,
    duplicate: 0,
    pending: 0,
    recent: 0,
    ambiguous: 0,
    unavailable: 0,
  },
  issuedAt: 1,
  signature: 'a'.repeat(64),
}

it('accepts the largest quote and never accepts client-selected identities or larger limits', () => {
  expect(PlaylistMatchQuoteSchema.parse(full)).toEqual(full)
  for (const changed of [
    { ranks: [101] },
    { searches: [] },
    { rows: 101 },
    { sonovault: 101 },
    { spotifyMax: 101 },
    { catalogueMax: 106 },
    { catalogueMax: 104.5 },
    { signature: '' },
    { issuedAt: -1 },
  ])
    expect(
      PlaylistMatchQuoteSchema.safeParse({ ...full, ...changed }).success,
    ).toBe(false)
})
