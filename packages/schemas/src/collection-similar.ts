import { z } from 'zod'
import { TidalSimilarJobSchema } from './tidal'

/** The library-wide pass that weighs every album collection for similarity. */
export const COLLECTION_SIMILARITY_LISTS_TASK = 'collection-similarity-lists'
/** The task that ranks one album's similar albums by the lists they share. */
export const COLLECTION_SIMILAR_TASK = 'collection-similar'

/** Albums kept for one seed. */
export const COLLECTION_SIMILAR_LIMIT = 50
/** Candidates with the largest shared weight that are normalised and ranked. */
export const COLLECTION_SIMILAR_CANDIDATES = 200
/**
 * Lists with more album members are not followed from the seed: their
 * weight is under 0.1, and they would make one read walk thousands of rows.
 */
export const COLLECTION_SIMILAR_MEMBER_CAP = 2000
/** A list where one artist credit holds this share of members is one artist's. */
export const COLLECTION_SIMILARITY_ONE_ARTIST_SHARE = 0.8
/** Lists whose album sets overlap at least this much count once. */
export const COLLECTION_SIMILARITY_FAMILY_JACCARD = 0.5

/** Where an album's Similar list comes from (SIMILAR-11). */
export const AlbumSimilarSourceSchema = z.enum(['tidal', 'lists'])
export type AlbumSimilarSource = z.infer<typeof AlbumSimilarSourceSchema>

/**
 * Why a list does not count: a MusicBrainz release series (pressings and
 * retail lines), one artist's releases, or a list of one album.
 */
export const CollectionSimilarityExclusionSchema = z.enum([
  'release-series',
  'one-artist',
  'one-member',
])
export type CollectionSimilarityExclusion = z.infer<
  typeof CollectionSimilarityExclusionSchema
>

/**
 * Shared lists kept per suggestion, heaviest first, for the evidence popover.
 * `score`, `shared` and `norm` stay exact: they are computed from every list.
 */
export const COLLECTION_SIMILAR_SHARED_LIST_LIMIT = 20

/** A list's weight: `1 / log2(1 + size)`, size being its family's largest list. */
export function collectionListWeight(size: number): number {
  return 1 / Math.log2(1 + size)
}

export const CollectionSimilarParamsSchema = z.object({
  id: z.string().trim().min(1).max(200),
})

/**
 * One list the seed and the suggestion share. `weight` is its family's
 * weight; `counted` is false for a second list of a family already counted.
 */
export const CollectionSimilarSharedListSchema = z.object({
  collectionId: z.string(),
  name: z.string(),
  provider: z.string().nullable(),
  memberCount: z.number().int().positive(),
  weight: z.number().positive(),
  counted: z.boolean(),
})
export type CollectionSimilarSharedList = z.infer<
  typeof CollectionSimilarSharedListSchema
>

/**
 * One suggested album, in or outside the library. `shared` is the sum of the
 * counted lists' weights, `norm` the sum of the weights of every list the
 * suggestion is on, and `score` is `shared / sqrt(norm)`. `lists` holds the
 * heaviest shared lists; `listCount` is how many it shares in all.
 */
export const CollectionSimilarItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.array(z.string()),
  releaseDate: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  inLibrary: z.boolean(),
  spotifyId: z
    .string()
    .regex(/^[A-Za-z0-9]{22}$/)
    .nullable(),
  score: z.number().nonnegative(),
  shared: z.number().nonnegative(),
  norm: z.number().positive(),
  listCount: z.number().int().nonnegative(),
  lists: z
    .array(CollectionSimilarSharedListSchema)
    .max(COLLECTION_SIMILAR_SHARED_LIST_LIMIT),
})
export type CollectionSimilarItem = z.infer<typeof CollectionSimilarItemSchema>

/**
 * The Lists source of an album's Similar tab. `lists` counts the album's
 * lists that count; with none there is nothing to rank. `computedAt` is null
 * until a ranking has been stored; `stale` says a later list pass changed
 * the weights since. `job` is the latest ranking job.
 */
export const CollectionSimilarSchema = z.object({
  itemId: z.string(),
  lists: z.number().int().nonnegative(),
  computedAt: z.string().datetime().nullable(),
  stale: z.boolean(),
  job: TidalSimilarJobSchema.nullable(),
  items: z.array(CollectionSimilarItemSchema).max(COLLECTION_SIMILAR_LIMIT),
})
export type CollectionSimilar = z.infer<typeof CollectionSimilarSchema>

/**
 * What the stored row holds per suggestion; names and albums are read live.
 * Rows stored before the shared lists were capped have no `listCount` and may
 * hold more lists: the read counts and slices them.
 */
export const CollectionSimilarStoredItemSchema = z.object({
  mediaItemId: z.string(),
  score: z.number().nonnegative(),
  shared: z.number().nonnegative(),
  norm: z.number().positive(),
  listCount: z.number().int().nonnegative().optional(),
  lists: z.array(
    z.object({
      playlistId: z.string(),
      weight: z.number().positive(),
      memberCount: z.number().int().positive(),
      counted: z.boolean(),
    }),
  ),
})
export type CollectionSimilarStoredItem = z.infer<
  typeof CollectionSimilarStoredItemSchema
>

/** Counts of one list pass, as `plan` prints them and `apply` stores them. */
export const CollectionSimilarityPassCountsSchema = z.object({
  lists: z.number().int().nonnegative(),
  counted: z.number().int().nonnegative(),
  excluded: z.record(
    CollectionSimilarityExclusionSchema,
    z.number().int().nonnegative(),
  ),
  families: z.number().int().nonnegative(),
  listsInFamilies: z.number().int().nonnegative(),
  inserted: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
})
export type CollectionSimilarityPassCounts = z.infer<
  typeof CollectionSimilarityPassCountsSchema
>
