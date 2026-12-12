import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  AlbumCandidatePreviewSchema,
  AlbumCandidatePreviewInputSchema,
  MatchAvailabilityResultSchema,
  MatchAvailabilitySchema,
  NeedsMatchPageSchema,
  NeedsMatchQuerySchema,
  ReviewChoiceSchema,
  ReviewTargetsPageSchema,
  ReviewTargetsQuerySchema,
  MatchSearchInputSchema,
  MatchSearchResultSchema,
  UnresolvedMatchListSchema,
  UnresolvedMatchQuerySchema,
} from '@repo/schemas/find-match'
import {
  MusicBrainzCoreScopeSchema,
  MusicBrainzSourceActionSchema,
  MusicBrainzSourcesSchema,
} from '@repo/schemas/musicbrainz-core'
import {
  createOpenAPIApp,
  createResponseSchema,
  jsonErrorResponse,
  validationErrorResponse,
  type AppEnv,
} from '@/lib/openapi'
import { previewAlbumCandidate } from '@/services/album-candidate-preview'
import { ServerError } from '@/lib/error'
import { generateJsonResponse } from '@/lib/response'
import {
  authMiddleware,
  mutationOriginMiddleware,
  requireOwnerUser,
} from '@/middlewares/auth'
import {
  listUnresolvedMatches,
  searchMatchCandidates,
} from '@/services/find-match'
import { listNeedsMatch, setMatchAvailability } from '@/services/match-review'
import {
  chooseReviewTarget,
  listReviewTargets,
} from '@/services/match-review-choices'
import {
  chooseCoreMatch,
  chooseLiveRecording,
  musicBrainzSourceMatches,
  removeCoreMatch,
} from '@/services/musicbrainz-source-matches'

const app: OpenAPIHono<AppEnv> = createOpenAPIApp()
app.use('*', mutationOriginMiddleware())
app.openapi(
  createRoute({
    method: 'get',
    path: '/musicbrainz',
    middleware: [authMiddleware()],
    request: { query: MusicBrainzCoreScopeSchema },
    responses: {
      200: {
        description: 'Stored MusicBrainz match evidence',
        content: {
          'application/json': {
            schema: createResponseSchema(MusicBrainzSourcesSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item not found'),
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await musicBrainzSourceMatches(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/musicbrainz',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: MusicBrainzSourceActionSchema },
        },
      },
    },
    responses: {
      200: {
        description: 'MusicBrainz match updated',
        content: {
          'application/json': {
            schema: createResponseSchema(MusicBrainzSourcesSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item or identity not found'),
      409: jsonErrorResponse('Match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) => {
    const input = c.req.valid('json')
    const userId = requireOwnerUser(c).id
    const result =
      input.action === 'choose-core'
        ? await chooseCoreMatch(input, input.selection, userId)
        : input.action === 'dismiss-core'
          ? await removeCoreMatch(input, input.updatedAt, userId)
          : await chooseLiveRecording(input, input.externalId, userId)
    return generateJsonResponse(c, result, 200)
  },
)
app.openapi(
  createRoute({
    method: 'post',
    path: '/preview',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: {
          'application/json': { schema: AlbumCandidatePreviewInputSchema },
        },
      },
    },
    responses: {
      200: {
        description:
          'Track and release evidence for one album candidate without saving a match',
        content: {
          'application/json': {
            schema: createResponseSchema(AlbumCandidatePreviewSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Album not found'),
      409: jsonErrorResponse('Candidate previously rejected'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await previewAlbumCandidate(c.req.valid('json')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/search',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: MatchSearchInputSchema } },
      },
    },
    responses: {
      200: {
        description:
          'Records one provider lists for an album, film or artist, marking the stored one',
        content: {
          'application/json': {
            schema: createResponseSchema(MatchSearchResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await searchMatchCandidates(c.req.valid('json')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/unresolved',
    middleware: [authMiddleware()],
    request: { query: UnresolvedMatchQuerySchema },
    responses: {
      200: {
        description:
          'Providers whose latest lookup for the item found no match or several; no provider requests',
        content: {
          'application/json': {
            schema: createResponseSchema(UnresolvedMatchListSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      404: jsonErrorResponse('Item not found'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listUnresolvedMatches(c.req.valid('query')),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/needs-match',
    middleware: [authMiddleware()],
    request: { query: NeedsMatchQuerySchema },
    responses: {
      200: {
        description: 'Latest unmatched lookups in this library',
        content: {
          'application/json': {
            schema: createResponseSchema(NeedsMatchPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await listNeedsMatch(c.req.valid('query'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'get',
    path: '/targets',
    middleware: [authMiddleware()],
    request: { query: ReviewTargetsQuerySchema },
    responses: {
      200: {
        description: 'Stored library matches',
        content: {
          'application/json': {
            schema: createResponseSchema(ReviewTargetsPageSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(c, await listReviewTargets(c.req.valid('query')), 200),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/choose',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: ReviewChoiceSchema } },
      },
    },
    responses: {
      200: {
        description: 'Recorded match',
        content: {
          'application/json': {
            schema: createResponseSchema(MatchAvailabilityResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      409: jsonErrorResponse('Match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await chooseReviewTarget(c.req.valid('json'), requireOwnerUser(c).id),
      200,
    ),
)

app.openapi(
  createRoute({
    method: 'post',
    path: '/availability',
    middleware: [authMiddleware()],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: MatchAvailabilitySchema } },
      },
    },
    responses: {
      200: {
        description: 'Provider lookup dismissed or reopened',
        content: {
          'application/json': {
            schema: createResponseSchema(MatchAvailabilityResultSchema),
          },
        },
      },
      401: jsonErrorResponse('Unauthorized'),
      409: jsonErrorResponse('Match changed'),
      422: validationErrorResponse,
    },
  }),
  async (c) =>
    generateJsonResponse(
      c,
      await setMatchAvailability(c.req.valid('json'), requireOwnerUser(c).id),
      200,
    ),
)

app.onError((error, c) =>
  error instanceof ServerError
    ? c.json(error.response, error.response.statusCode)
    : generateJsonResponse(c, null, 500, 'Unable to find matches'),
)

export default app
