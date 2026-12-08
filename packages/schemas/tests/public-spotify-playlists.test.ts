import { describe, expect, it } from 'vitest'
import {
  parsePublicSpotifyPlaylistInput,
  PublicSpotifyPlaylistSearchInputSchema,
} from '../src/public-spotify-playlists'

describe('public Spotify playlist input', () => {
  const id = '37i9dQZF1DX4UtSsGT1Sbe'

  it('recognizes copied share URLs with locality and tracking parameters', () => {
    for (const path of [`playlist/${id}`, `intl-pt-BR/playlist/${id}/`]) {
      expect(
        parsePublicSpotifyPlaylistInput(
          ` https://open.spotify.com/${path}?si=copied#ref `,
        ),
      ).toEqual({ kind: 'url', spotifyPlaylistId: id })
    }
  })

  it('keeps punctuation-heavy playlist names eligible for search', () => {
    for (const query of ['Vol.1/2', 'R.E.M./U2', 'Dance: Disco']) {
      expect(parsePublicSpotifyPlaylistInput(query)).toEqual({
        kind: 'query',
        query,
      })
      expect(
        PublicSpotifyPlaylistSearchInputSchema.safeParse({
          provider: 'soundcharts',
          query,
        }).success,
      ).toBe(true)
    }
  })

  it('rejects invalid Spotify paths and link lookalikes', () => {
    for (const url of [
      `https://open.spotify.com/album/${id}`,
      `https://open.spotify.com.attacker.example/playlist/${id}`,
      `https://open.spotify.com@another.example/playlist/${id}`,
      `https://open.spotify.com/playlist/${id}/extra`,
      `https://open.spotify.com:443/playlist/${id}`,
      'spotify.link/example',
      'https://open.spotify.com/playlist/short',
    ]) {
      expect(parsePublicSpotifyPlaylistInput(url)).toEqual({ kind: 'invalid' })
    }
  })
})
