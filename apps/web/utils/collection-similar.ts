export const collectionSimilarPath = (id: string) =>
  `/api/v1/albums/${encodeURIComponent(id)}/similar-lists`

/** Under `albums`, so an album added to the library refreshes the list. */
export const collectionSimilarKey = (id: string) => [
  'albums',
  'similar-lists',
  id,
]
