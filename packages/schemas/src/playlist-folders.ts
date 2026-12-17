import { z } from 'zod'
import { LibraryPlaylistLibrarySchema } from './browse'
import {
  LibraryPlaylistIdSchema as id,
  LibraryPlaylistNameSchema as name,
} from './library-playlists'

export const PlaylistFolderQuerySchema = z.object({
  library: LibraryPlaylistLibrarySchema,
})
export const PlaylistFolderEvidenceQuerySchema =
  PlaylistFolderQuerySchema.extend({ folderId: id })
export const PlaylistFolderSchema = PlaylistFolderQuerySchema.extend({
  id,
  name,
  parentId: id.nullable(),
  updatedAt: z.string().datetime(),
})
export type PlaylistFolder = z.infer<typeof PlaylistFolderSchema>
const playlistRef = z.object({
  playlistId: id,
  origin: z.enum(['library', 'imported']),
})
export const PlaylistFolderMemberSchema = playlistRef.extend({ folderId: id })
export type PlaylistFolderMember = z.infer<typeof PlaylistFolderMemberSchema>
export const PlaylistFolderTreeSchema = z.object({
  folders: z.array(PlaylistFolderSchema),
  members: z.array(PlaylistFolderMemberSchema),
})
export type PlaylistFolderTree = z.infer<typeof PlaylistFolderTreeSchema>
export const PlaylistFolderChangeSchema = z.discriminatedUnion('action', [
  z
    .object({ action: z.literal('create'), name, parentId: id.nullable() })
    .strict(),
  z.object({ action: z.literal('rename'), id, name }).strict(),
  z
    .object({
      action: z.literal('move'),
      folders: z.array(id).max(10000),
      playlists: z.array(playlistRef).max(10000),
      parentId: id.nullable(),
    })
    .strict(),
  z.object({ action: z.literal('remove'), id }).strict(),
  z.object({ action: z.literal('undo'), token: id }).strict(),
])
export type PlaylistFolderChange = z.infer<typeof PlaylistFolderChangeSchema>
export const PlaylistFolderRequestSchema = PlaylistFolderQuerySchema.extend({
  change: PlaylistFolderChangeSchema,
}).strict()
export const PlaylistFolderResultSchema = z.object({
  tree: PlaylistFolderTreeSchema,
  undo: PlaylistFolderChangeSchema.nullable(),
})
export type PlaylistFolderResult = z.infer<typeof PlaylistFolderResultSchema>
const count = z.number().int().nonnegative()
export const PlaylistFolderEvidenceSchema = z.object({
  itemCount: count,
  entryCount: count,
  playlists: z.array(
    playlistRef.extend({
      name: z.string(),
      type: z.enum(['playlist', 'smart']),
      itemCount: count,
    }),
  ),
})
export type PlaylistFolderEvidence = z.infer<
  typeof PlaylistFolderEvidenceSchema
>
