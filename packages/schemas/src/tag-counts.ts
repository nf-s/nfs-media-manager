import { z } from 'zod'
import { TagLevelSchema } from './browse'
import { BROWSE_SELECTION_MAX } from './browse-selection'
import {
  AlbumListItemSchema,
  AlbumQuerySchema,
  FilmListItemSchema,
  FilmQuerySchema,
} from './media'
import { TrackListItemSchema, TrackQuerySchema } from './tracks'

/**
 * Tags of the results shown (TAGP-10 to TAGP-13): the Browse query of each
 * library without its page, counted over the items the page shows.
 */
export const TrackTagCountsQuerySchema = TrackQuerySchema.omit({
  page: true,
  size: true,
})
export type TrackTagCountsQuery = z.infer<typeof TrackTagCountsQuerySchema>
export const AlbumTagCountsQuerySchema = AlbumQuerySchema.omit({
  page: true,
  size: true,
})
export type AlbumTagCountsQuery = z.infer<typeof AlbumTagCountsQuerySchema>
export const FilmTagCountsQuerySchema = FilmQuerySchema.omit({
  page: true,
  size: true,
})
export type FilmTagCountsQuery = z.infer<typeof FilmTagCountsQuerySchema>

const count = z.number().int().nonnegative()

/**
 * One number per column: `count` follows the Tags field and the Tag
 * location; `track`, `album` and `artist` read that location's own tags.
 */
export const TagCountCellsSchema = z.object({
  count,
  track: count.optional(),
  album: count.optional(),
  artist: count.optional(),
})
export type TagCountCells = z.infer<typeof TagCountCellsSchema>

export const TagCountSchema = TagCountCellsSchema.extend({
  /** The normalised tag name, as the hierarchy and filters key tags. */
  key: z.string(),
  name: z.string(),
  /** Keys of the nearest visible tags above it. */
  parents: z.array(z.string()),
  /** It has a visible parent or a visible subtag. */
  placed: z.boolean(),
  /** Visible tags beneath it, at any depth. */
  subtags: count,
})
export type TagCount = z.infer<typeof TagCountSchema>

export const TagCountsSchema = z.object({
  /** The results shown. */
  total: count,
  locations: z.array(TagLevelSchema),
  /** Results with at least one visible tag in each column's sense. */
  withTags: TagCountCellsSchema,
  /** Results with at least one visible tag outside the hierarchy. */
  outside: TagCountCellsSchema,
  tags: z.array(TagCountSchema),
})
export type TagCounts = z.infer<typeof TagCountsSchema>

export const TagCountRowSchema = z.enum(['tag', 'with', 'without', 'outside'])
export type TagCountRow = z.infer<typeof TagCountRowSchema>
export const TagCountColumnSchema = z.enum([
  'count',
  'track',
  'album',
  'artist',
])
export type TagCountColumn = z.infer<typeof TagCountColumnSchema>

function tagCountCell<
  Columns extends readonly [TagCountColumn, ...TagCountColumn[]],
>(columns: Columns) {
  return {
    row: TagCountRowSchema,
    /** A key or a name; required for a tag row. */
    tag: z.string().trim().min(1).max(1000).optional(),
    column: z.enum(columns).default('count'),
  }
}

function requireTag(
  value: { row: TagCountRow; tag?: string },
  context: z.RefinementCtx,
) {
  if (value.row === 'tag' && value.tag === undefined)
    context.addIssue({
      code: 'custom',
      path: ['tag'],
      message: 'Choose a tag for a tag row',
    })
}

const trackCell = tagCountCell(['count', 'track', 'album', 'artist'] as const)
const albumCell = tagCountCell(['count', 'album', 'artist'] as const)
const filmCell = tagCountCell(['count'] as const)

/** The items behind one number of the panel, a page at a time. */
export const TrackTagCountItemsQuerySchema =
  TrackQuerySchema.extend(trackCell).superRefine(requireTag)
export type TrackTagCountItemsQuery = z.infer<
  typeof TrackTagCountItemsQuerySchema
>
export const AlbumTagCountItemsQuerySchema =
  AlbumQuerySchema.extend(albumCell).superRefine(requireTag)
export type AlbumTagCountItemsQuery = z.infer<
  typeof AlbumTagCountItemsQuerySchema
>
export const FilmTagCountItemsQuerySchema =
  FilmQuerySchema.extend(filmCell).superRefine(requireTag)
export type FilmTagCountItemsQuery = z.infer<
  typeof FilmTagCountItemsQuerySchema
>

/** The IDs behind one number, in the order of the results. */
export const TrackTagCountItemIdsQuerySchema =
  TrackTagCountsQuerySchema.extend(trackCell).superRefine(requireTag)
export type TrackTagCountItemIdsQuery = z.infer<
  typeof TrackTagCountItemIdsQuerySchema
>
export const AlbumTagCountItemIdsQuerySchema =
  AlbumTagCountsQuerySchema.extend(albumCell).superRefine(requireTag)
export type AlbumTagCountItemIdsQuery = z.infer<
  typeof AlbumTagCountItemIdsQuerySchema
>
export const FilmTagCountItemIdsQuerySchema =
  FilmTagCountsQuerySchema.extend(filmCell).superRefine(requireTag)
export type FilmTagCountItemIdsQuery = z.infer<
  typeof FilmTagCountItemIdsQuerySchema
>

/** Why a track lacks tags at a location, only where stored data says so. */
export const TagCountReasonSchema = z.enum([
  'albumNotInLibrary',
  'albumNoTags',
  'artistNoTags',
  'noSpotifyMatch',
  'notLookedUp',
])
export type TagCountReason = z.infer<typeof TagCountReasonSchema>

export const TagCountMatchSchema = z.object({
  name: z.string(),
  /** Null for films, which have one location. */
  location: TagLevelSchema.nullable(),
  /** Display names of the providers that reported it, where known. */
  providers: z.array(z.string()),
})
export type TagCountMatch = z.infer<typeof TagCountMatchSchema>

export const TagCountEvidenceSchema = z.object({
  id: z.string(),
  /** Rows tag, with and outside: the item's tags behind the number. */
  matched: z.array(TagCountMatchSchema).optional(),
  /** Row without: the item's tags at the other locations. */
  others: z
    .object({
      track: z.array(z.string()).optional(),
      album: z.array(z.string()).optional(),
      artist: z.array(z.string()).optional(),
    })
    .optional(),
  reason: TagCountReasonSchema.optional(),
})
export type TagCountEvidence = z.infer<typeof TagCountEvidenceSchema>

function tagCountItems<Row extends z.ZodType>(row: Row) {
  return z.object({
    rows: z.array(row),
    evidence: z.array(TagCountEvidenceSchema),
    /** Equals the panel's number for the cell. */
    total: count,
    page: z.number().int().positive(),
    size: z.number().int().positive(),
  })
}

export const TrackTagCountItemsSchema = tagCountItems(TrackListItemSchema)
export type TrackTagCountItems = z.infer<typeof TrackTagCountItemsSchema>
export const AlbumTagCountItemsSchema = tagCountItems(AlbumListItemSchema)
export type AlbumTagCountItems = z.infer<typeof AlbumTagCountItemsSchema>
export const FilmTagCountItemsSchema = tagCountItems(FilmListItemSchema)
export type FilmTagCountItems = z.infer<typeof FilmTagCountItemsSchema>

export const TagCountItemIdsSchema = z.object({
  ids: z.array(z.string()).max(BROWSE_SELECTION_MAX),
  total: count,
})
export type TagCountItemIds = z.infer<typeof TagCountItemIdsSchema>
