import type { TidalSimilarKind } from '@repo/schemas/tidal'

export const similarPath = (kind: TidalSimilarKind, id: string) =>
  `/api/v1/tidal/similar/${kind === 'album' ? 'albums' : 'tracks'}/${encodeURIComponent(id)}`

export const similarKey = (kind: TidalSimilarKind, id: string) =>
  kind === 'track'
    ? ['tracks', 'tidal-similar', id]
    : ['tidal-similar', kind, id]
