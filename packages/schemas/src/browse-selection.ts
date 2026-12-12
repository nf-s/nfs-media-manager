import { z } from 'zod'

export const BrowseSelectionTableSchema = z.enum([
  'tracks',
  'tracks/playlists',
  'albums',
  'albums/playlists',
  'albums/collections',
  'albums/tags',
  'artists',
  'films',
  'films/people',
  'films/playlists',
  'films/collections',
  'films/tags',
  'subscriptions',
  'subscriptions/channels',
  'subscriptions/playlists',
  'mixes',
  'mixes/shows',
  'mixes/playlists',
])

export type BrowseSelectionTable = z.infer<typeof BrowseSelectionTableSchema>

export const BROWSE_SELECTION_MAX = 10_000

const position = z.int().min(0).max(2_147_483_646)
const id = z.string().min(1).max(500)

export const BrowseSelectionRequestSchema = z.object({
  table: BrowseSelectionTableSchema,
  query: z.record(z.string(), z.string()),
  ranges: z
    .array(z.tuple([position, position]))
    .min(1)
    .max(BROWSE_SELECTION_MAX),
  witnesses: z
    .array(z.object({ position, id }))
    .max(BROWSE_SELECTION_MAX)
    .optional(),
})

export type BrowseSelectionRequest = z.infer<
  typeof BrowseSelectionRequestSchema
>

export const BrowseSelectionResultSchema = z.object({
  ids: z.array(id).max(BROWSE_SELECTION_MAX),
})

export type BrowseSelectionResult = z.infer<typeof BrowseSelectionResultSchema>

/** Candidate IDs to retain when moving between Browse and Ratings. */
export const BrowseSelectionMatchRequestSchema = z.object({
  table: z.enum(['albums', 'films']),
  query: BrowseSelectionRequestSchema.shape.query,
  ids: BrowseSelectionResultSchema.shape.ids.min(1),
})

export type BrowseSelectionMatchRequest = z.infer<
  typeof BrowseSelectionMatchRequestSchema
>

export const BrowseSelectionIdentitiesRequestSchema = z.object({
  table: BrowseSelectionTableSchema,
  ids: z.array(id).min(1).max(100),
})

export type BrowseSelectionIdentitiesRequest = z.infer<
  typeof BrowseSelectionIdentitiesRequestSchema
>

export const BrowseSelectionIdentitiesResultSchema = z.object({
  items: z.array(z.object({ id, title: z.string() })).max(100),
})
