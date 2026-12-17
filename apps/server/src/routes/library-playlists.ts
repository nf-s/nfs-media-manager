import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import type { z } from 'zod'
import {
  CreateLibraryPlaylistSchema,
  LibraryPlaylistAdditionUndoneSchema,
  LibraryPlaylistBatchParamsSchema,
  LibraryPlaylistCreatedSchema,
  LibraryPlaylistDetailSchema,
  LibraryPlaylistEligibleInputSchema,
  LibraryPlaylistEligibleSchema,
  LibraryPlaylistEntriesPageSchema,
  LibraryPlaylistEntriesQuerySchema,
  LibraryPlaylistEntryAdditionInputSchema,
  LibraryPlaylistEntryAdditionSchema,
  LibraryPlaylistEntryCheckInputSchema,
  LibraryPlaylistEntryCheckSchema,
  LibraryPlaylistEntryRemovalInputSchema,
  LibraryPlaylistEntryRemovalSchema,
  LibraryPlaylistEntryRestoreInputSchema,
  LibraryPlaylistEntryRestoreSchema,
  LibraryPlaylistListQuerySchema,
  LibraryPlaylistMembershipsQuerySchema,
  LibraryPlaylistMembershipsSchema,
  LibraryPlaylistPageSchema,
  LibraryPlaylistParamsSchema,
  RecentPlaylistsQuerySchema,
  RecentPlaylistsSchema,
  UpdateLibraryPlaylistSchema,
} from '@repo/schemas/library-playlists'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  type AppEnv,
  validationErrorResponse,
} from '@/lib/openapi'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  addLibraryPlaylistEntries,
  checkLibraryPlaylistEntries,
  createLibraryPlaylist,
  deleteLibraryPlaylist,
  eligiblePlaylistIds,
  getLibraryPlaylist,
  listLibraryPlaylistEntries,
  listLibraryPlaylistMemberships,
  listLibraryPlaylists,
  removeLibraryPlaylistEntries,
  restoreLibraryPlaylist,
  restoreLibraryPlaylistEntries,
  reviewCatalogPlaylistSelection,
  undoLibraryPlaylistAddition,
  updateLibraryPlaylist,
} from '@/services/library-playlists'
import { listRecentPlaylists } from '@/services/recent-playlists'
import {
  PlaylistFolderQuerySchema,
  PlaylistFolderTreeSchema,
  PlaylistFolderRequestSchema,
  PlaylistFolderResultSchema,
  PlaylistFolderEvidenceSchema,
  PlaylistFolderEvidenceQuerySchema,
} from '@repo/schemas/playlist-folders'
import {
  changePlaylistFolders,
  readPlaylistFolders,
} from '@/services/playlist-folders'
import { readPlaylistFolderEvidence } from '@/services/playlist-folder-members'

const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: { 'application/json': { schema: createResponseSchema(schema) } },
})
const jsonBody = <T extends z.ZodTypeAny>(schema: T) => ({
  required: true,
  content: { 'application/json': { schema } },
})
const readErrors = {
  401: jsonErrorResponse('Unauthorized'),
  404: jsonErrorResponse('Playlist not found'),
  422: validationErrorResponse,
}
const writeErrors = {
  ...readErrors,
  403: jsonErrorResponse('Forbidden'),
}
const writeMiddleware = [authMiddleware(), mutationOriginMiddleware()]

/** Mounted at `/library-playlists`. */
const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
  .openapi(
    createRoute({
      method: 'get',
      path: '/folders',
      middleware: [authMiddleware()],
      request: { query: PlaylistFolderQuerySchema },
      responses: {
        200: ok(
          'Playlist folders and placements in this library',
          PlaylistFolderTreeSchema,
        ),
        ...readErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await readPlaylistFolders(c.req.valid('query').library),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/folders/evidence',
      middleware: [authMiddleware()],
      request: { query: PlaylistFolderEvidenceQuerySchema },
      responses: {
        200: ok(
          'Folder contents and distinct item count',
          PlaylistFolderEvidenceSchema,
        ),
        ...readErrors,
      },
    }),
    async (c) => {
      const { library, folderId } = c.req.valid('query')
      return generateJsonResponse(
        c,
        await readPlaylistFolderEvidence(library, folderId),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/folders',
      middleware: writeMiddleware,
      request: { body: jsonBody(PlaylistFolderRequestSchema) },
      responses: {
        200: ok('Updated playlist folders', PlaylistFolderResultSchema),
        ...writeErrors,
        409: jsonErrorResponse('Conflicting folder change'),
      },
    }),
    async (c) => {
      requireOwnerUser(c)
      const { library, change } = c.req.valid('json')
      return generateJsonResponse(
        c,
        await changePlaylistFolders(library, change),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/eligible',
      middleware: writeMiddleware,
      request: { body: jsonBody(LibraryPlaylistEligibleInputSchema) },
      responses: {
        200: ok(
          'Selected IDs eligible for this library’s playlists',
          LibraryPlaylistEligibleSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) => {
      const input = c.req.valid('json')
      return generateJsonResponse(
        c,
        input.includeOutside
          ? await reviewCatalogPlaylistSelection(input.library, input.ids)
          : await eligiblePlaylistIds(input.library, input.ids),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/',
      middleware: [authMiddleware()],
      request: { query: LibraryPlaylistListQuerySchema },
      responses: {
        200: ok(
          "A page of one library's playlists and smart playlists by name",
          LibraryPlaylistPageSchema,
        ),
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listLibraryPlaylists(c.req.valid('query')),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/',
      middleware: writeMiddleware,
      request: { body: jsonBody(CreateLibraryPlaylistSchema) },
      responses: {
        200: ok(
          'The new playlist and what its selection added',
          LibraryPlaylistCreatedSchema,
        ),
        ...writeErrors,
        409: jsonErrorResponse('A playlist with this name exists.'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await createLibraryPlaylist(
          c.req.valid('json'),
          requireOwnerUser(c).id,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/memberships',
      middleware: [authMiddleware()],
      request: { query: LibraryPlaylistMembershipsQuerySchema },
      responses: {
        200: ok(
          'The playlists that hold the item, with their entry counts',
          LibraryPlaylistMembershipsSchema,
        ),
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listLibraryPlaylistMemberships(c.req.valid('query')),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/recent',
      middleware: [authMiddleware()],
      request: { query: RecentPlaylistsQuerySchema },
      responses: {
        200: ok('Recently used playlist destinations', RecentPlaylistsSchema),
        401: jsonErrorResponse('Unauthorized'),
        422: validationErrorResponse,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listRecentPlaylists(c.req.valid('query'), requireOwnerUser(c).id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id',
      middleware: [authMiddleware()],
      request: { params: LibraryPlaylistParamsSchema },
      responses: {
        200: ok(
          'The playlist with its entry and repeat counts',
          LibraryPlaylistDetailSchema,
        ),
        ...readErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await getLibraryPlaylist(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'patch',
      path: '/:id',
      middleware: writeMiddleware,
      request: {
        params: LibraryPlaylistParamsSchema,
        body: jsonBody(UpdateLibraryPlaylistSchema),
      },
      responses: {
        200: ok(
          'The renamed playlist or its new view',
          LibraryPlaylistDetailSchema,
        ),
        ...writeErrors,
        409: jsonErrorResponse('A playlist with this name exists.'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await updateLibraryPlaylist(
          c.req.valid('param').id,
          c.req.valid('json'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'delete',
      path: '/:id',
      middleware: writeMiddleware,
      request: { params: LibraryPlaylistParamsSchema },
      responses: {
        200: ok(
          'The deleted playlist, restorable for 24 hours',
          LibraryPlaylistDetailSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await deleteLibraryPlaylist(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/restore',
      middleware: writeMiddleware,
      request: { params: LibraryPlaylistParamsSchema },
      responses: {
        200: ok('The restored playlist', LibraryPlaylistDetailSchema),
        ...writeErrors,
        409: jsonErrorResponse('A playlist with this name exists.'),
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await restoreLibraryPlaylist(c.req.valid('param').id),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'get',
      path: '/:id/entries',
      middleware: [authMiddleware()],
      request: {
        params: LibraryPlaylistParamsSchema,
        query: LibraryPlaylistEntriesQuerySchema,
      },
      responses: {
        200: ok(
          "A page of entries in position order with each item's Browse row",
          LibraryPlaylistEntriesPageSchema,
        ),
        ...readErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await listLibraryPlaylistEntries(
          c.req.valid('param').id,
          c.req.valid('query'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/entries/check',
      middleware: writeMiddleware,
      request: {
        params: LibraryPlaylistParamsSchema,
        body: jsonBody(LibraryPlaylistEntryCheckInputSchema),
      },
      responses: {
        200: ok(
          'How many selected items the playlist already holds',
          LibraryPlaylistEntryCheckSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await checkLibraryPlaylistEntries(
          c.req.valid('param').id,
          c.req.valid('json').selection,
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/entries',
      middleware: writeMiddleware,
      request: {
        params: LibraryPlaylistParamsSchema,
        body: jsonBody(LibraryPlaylistEntryAdditionInputSchema),
      },
      responses: {
        200: ok(
          'What the addition added, skipped and repeated',
          LibraryPlaylistEntryAdditionSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) => {
      const { selection, duplicates, includeIds } = c.req.valid('json')
      return generateJsonResponse(
        c,
        await addLibraryPlaylistEntries(
          c.req.valid('param').id,
          selection,
          duplicates,
          includeIds,
        ),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'delete',
      path: '/:id/entries/batches/:batchId',
      middleware: writeMiddleware,
      request: { params: LibraryPlaylistBatchParamsSchema },
      responses: {
        200: ok(
          'How many entries the undone addition had added',
          LibraryPlaylistAdditionUndoneSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) => {
      const { id, batchId } = c.req.valid('param')
      return generateJsonResponse(
        c,
        await undoLibraryPlaylistAddition(id, batchId),
        200,
      )
    },
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/entries/remove',
      middleware: writeMiddleware,
      request: {
        params: LibraryPlaylistParamsSchema,
        body: jsonBody(LibraryPlaylistEntryRemovalInputSchema),
      },
      responses: {
        200: ok(
          'How many entries were removed and the removal to restore',
          LibraryPlaylistEntryRemovalSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await removeLibraryPlaylistEntries(
          c.req.valid('param').id,
          c.req.valid('json'),
        ),
        200,
      ),
  )
  .openapi(
    createRoute({
      method: 'post',
      path: '/:id/entries/restore',
      middleware: writeMiddleware,
      request: {
        params: LibraryPlaylistParamsSchema,
        body: jsonBody(LibraryPlaylistEntryRestoreInputSchema),
      },
      responses: {
        200: ok(
          'How many removed entries were put back',
          LibraryPlaylistEntryRestoreSchema,
        ),
        ...writeErrors,
      },
    }),
    async (c) =>
      generateJsonResponse(
        c,
        await restoreLibraryPlaylistEntries(
          c.req.valid('param').id,
          c.req.valid('json').batchId,
        ),
        200,
      ),
  )

export default app
