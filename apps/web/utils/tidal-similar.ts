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

/** A track's second hop (SIMILAR-23); POST to `/{provider}` reads one source. */
export const similarHopsPath = (id: string) =>
  `${similarPath('track', id)}/hops`

export const similarHopsKey = (id: string) => ['tracks', 'similar-hops', id]

/** Explore's Match click (SIMILAR-24); `/plan` answers its cost first. */
export const similarLookupPath = (id: string) =>
  `${similarPath('track', id)}/lookup`
