import type { TidalSimilarKind } from '@repo/schemas/tidal'

export const similarPath = (kind: TidalSimilarKind, id: string) =>
  `/api/v1/tidal/similar/${kind === 'album' ? 'albums' : 'tracks'}/${encodeURIComponent(id)}`

export const similarKey = (kind: TidalSimilarKind, id: string) =>
  kind === 'track'
    ? ['tracks', 'tidal-similar', id]
    : ['tidal-similar', kind, id]

export const lastfmSimilarPath = (id: string) =>
  `/api/v1/lastfm/similar/tracks/${encodeURIComponent(id)}`

export const lastfmSimilarKey = (id: string) => ['tracks', 'lastfm-similar', id]
