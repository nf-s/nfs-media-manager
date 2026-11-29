import {
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import {
  LOCAL_RESPONSE_BYTES,
  LocalWorkerPermitSchema,
  LocalWorkerPollSchema,
  LocalWorkerResultSchema,
  LocalWorkerTaskSchema,
} from '@repo/media-plugin-sdk/local-worker'
import {
  McpConsentDecisionSchema,
  McpConsentPromptSchema,
  McpConsentRequestSchema,
  McpConsentResultSchema,
  McpGrantIdSchema,
  McpGrantsSchema,
} from '@repo/schemas/mcp-oauth'
import { z } from 'zod'
import { allowedAuthPaths } from '@/lib/owner-auth-paths'
import {
  mcpAuthorizationDetailsSchema,
  mcpAuthorizationSchema,
  mcpClientCredentialsSchema,
  mcpRegistrationSchema,
  mcpRequestedScopeSchema,
  mcpRevocationSchema,
  mcpTokenRequestSchema,
} from '@/schemas/mcp-oauth'
import type {
  ApiOperation,
  ApiOperationOptions,
  McpRegisteredRoute,
} from './mcp-catalog-operations'

type ProtocolOperation = {
  method: ApiOperation['method']
  path: string
  options: ApiOperationOptions
}

type Parameter = ApiOperation['parameters'][number]

function parameter(
  location: Parameter['in'],
  name: string,
  schema: z.ZodType,
  description?: string,
): Parameter {
  return {
    in: location,
    name,
    required: !schema.isOptional(),
    schema: z.toJSONSchema(schema, { io: 'input' }),
    description,
  }
}

function queryParameters(shape: Record<string, z.ZodType>) {
  return Object.entries(shape).map(([name, schema]) =>
    parameter('query', name, schema),
  )
}

function requestBody(
  schema: z.ZodType,
  mediaTypes = ['application/json'],
  description?: string,
) {
  return {
    required: !schema.isOptional(),
    description,
    content: Object.fromEntries(
      mediaTypes.map((type) => [
        type,
        {
          schema: z.toJSONSchema(schema, { io: 'input' }),
        },
      ]),
    ),
  }
}

function jsonResponse(description: string, schema: z.ZodType) {
  return {
    description,
    content: { 'application/json': { schema: z.toJSONSchema(schema) } },
  }
}

const form = ['application/x-www-form-urlencoded']
const authForms = ['application/json', ...form]
const oauthError = z.object({ error: z.string() })
const invalidOAuth = jsonResponse('Invalid OAuth request', oauthError)
const invalidClient = jsonResponse('Client authentication failed', oauthError)
const credentials = {
  ...mcpClientCredentialsSchema.shape,
  ...mcpRequestedScopeSchema.shape,
}

const emailSignInBody = z.object({
  email: z.email(),
  password: z.string(),
  callbackURL: z.string().optional(),
  rememberMe: z.boolean().default(true).optional(),
})

const authOperations: ProtocolOperation[] = [
  {
    method: 'POST',
    path: '/sign-in/email',
    options: {
      summary: 'Sign in to the owner browser session',
      access: 'public',
      transport: 'json',
      requestBody: requestBody(emailSignInBody, authForms),
      responses: {
        200: {
          description:
            'Sets the session cookie and returns redirect, token, user and optional URL fields.',
        },
        400: { description: 'Invalid sign-in input.' },
        401: { description: 'Invalid credentials.' },
        403: {
          description: 'The deployment requires a trusted client address.',
        },
        429: { description: 'Sign-in rate limit reached.' },
      },
    },
  },
  {
    method: 'POST',
    path: '/sign-up/email',
    options: {
      summary: 'Return the disabled email signup response',
      description:
        'The owner account is provisioned offline. This route tests the supplied signup input and returns the configured signup error.',
      access: 'disabled',
      transport: 'json',
      requestBody: requestBody(
        emailSignInBody.extend({
          name: z.string(),
          image: z.string().optional(),
        }),
        authForms,
      ),
      responses: { 400: { description: 'Email signup is disabled.' } },
    },
  },
  {
    method: 'GET',
    path: '/get-session',
    options: {
      summary: 'Read the browser session and its owner',
      access: 'owner-browser-session',
      transport: 'json',
      effect: 'write',
      note: 'May refresh the session and its cookie when the refresh interval elapses.',
      parameters: queryParameters({
        disableCookieCache: z.enum(['true', 'false']).optional(),
        disableRefresh: z.enum(['true', 'false']).optional(),
      }),
      responses: {
        200: {
          description:
            'The session and user for a valid owner session cookie, or null without a session.',
        },
        403: { description: 'The current session belongs to a non-owner.' },
      },
    },
  },
  {
    method: 'POST',
    path: '/sign-out',
    options: {
      summary: 'End the owner browser session',
      access: 'owner-browser-session',
      transport: 'json',
      requestBody: requestBody(
        z
          .object({
            callbackURL: z.string().optional(),
            disableRedirect: z.boolean().optional(),
            state: z.string().optional(),
          })
          .optional(),
      ),
      responses: {
        200: jsonResponse(
          'Clears the session cookie and reports success.',
          z.object({ success: z.boolean() }),
        ),
      },
    },
  },
]

const oauthOperations: ProtocolOperation[] = [
  {
    method: 'POST',
    path: '/register',
    options: {
      summary: 'Register an OAuth client for the MCP connector',
      access: 'public',
      transport: 'json',
      requestBody: requestBody(mcpRegistrationSchema),
      responses: {
        201: {
          description:
            'Client identifier, issuance time, display name, approved redirect URIs, client authentication method, scopes, grant and response types. Confidential clients receive a client secret and its expiry setting.',
        },
        400: invalidOAuth,
      },
    },
  },
  {
    method: 'GET',
    path: '/authorize',
    options: {
      summary: 'Start MCP OAuth authorization and redirect to browser consent',
      access: 'public',
      transport: 'redirect',
      effect: 'write',
      note: 'Creates a pending grant for owner consent after validating the registered client, redirect URI and PKCE challenge.',
      parameters: queryParameters({
        ...mcpAuthorizationSchema.shape,
        ...mcpAuthorizationDetailsSchema.shape,
        ...mcpRequestedScopeSchema.shape,
      }),
      responses: {
        302: {
          description:
            'Redirects to the browser consent screen or returns an OAuth error to the registered redirect URI.',
        },
        400: invalidOAuth,
      },
    },
  },
  {
    method: 'POST',
    path: '/token',
    options: {
      summary: 'Exchange an OAuth authorization code or rotate a refresh token',
      access: 'oauth-client',
      transport: 'json',
      requestBody: requestBody(
        z.union([
          mcpTokenRequestSchema.options[0].extend(
            mcpClientCredentialsSchema.shape,
          ),
          mcpTokenRequestSchema.options[1].extend(credentials),
        ]),
        form,
        'Use the registered client authentication method. Confidential clients can authenticate with HTTP Basic when configured.',
      ),
      responses: {
        200: {
          description:
            'Bearer access token, replacement refresh token, access token lifetime in seconds and granted scope.',
        },
        400: invalidOAuth,
        401: invalidClient,
      },
    },
  },
  {
    method: 'POST',
    path: '/revoke',
    options: {
      summary: 'Revoke an MCP OAuth token',
      access: 'oauth-client',
      transport: 'json',
      requestBody: requestBody(
        mcpRevocationSchema.extend(mcpClientCredentialsSchema.shape),
        form,
        'Use the registered client authentication method.',
      ),
      responses: {
        200: { description: 'Empty revocation acknowledgement.' },
        400: invalidOAuth,
        401: invalidClient,
      },
    },
  },
  {
    method: 'GET',
    path: '/consent',
    options: {
      summary: 'Read the pending browser consent prompt',
      access: 'owner-browser-session',
      transport: 'json',
      parameters: [parameter('query', 'request', McpConsentRequestSchema)],
      responses: {
        200: jsonResponse(
          'Client name and permitted consent choices.',
          McpConsentPromptSchema,
        ),
        400: invalidOAuth,
        404: invalidOAuth,
      },
    },
  },
  {
    method: 'POST',
    path: '/consent',
    options: {
      summary: 'Save the owner’s decision for a pending MCP connection',
      access: 'owner-browser-session',
      transport: 'json',
      requestBody: requestBody(
        McpConsentDecisionSchema,
        undefined,
        'Requires a same-origin browser request.',
      ),
      responses: {
        200: jsonResponse(
          'Redirect URL for the consent decision.',
          McpConsentResultSchema,
        ),
        400: invalidOAuth,
        404: invalidOAuth,
      },
    },
  },
  {
    method: 'GET',
    path: '/grants',
    options: {
      summary: 'List the owner’s MCP connector grants',
      access: 'owner-browser-session',
      transport: 'json',
      responses: { 200: jsonResponse('Active grants.', McpGrantsSchema) },
    },
  },
  {
    method: 'DELETE',
    path: '/grants/{id}',
    options: {
      summary: 'Revoke a browser-managed MCP connector grant',
      description: 'Requires a same-origin browser request.',
      access: 'owner-browser-session',
      transport: 'json',
      parameters: [parameter('path', 'id', McpGrantIdSchema)],
      responses: {
        204: { description: 'Grant removed. No response body.' },
        400: invalidOAuth,
      },
    },
  },
]

const protectedResource = {
  200: {
    description:
      'Resource URL, authorization server URLs, supported bearer authentication and supported scopes.',
  },
}

const metadataOperations: ProtocolOperation[] = [
  {
    method: 'GET',
    path: '/.well-known/oauth-authorization-server',
    options: {
      summary: 'Read OAuth authorization server metadata',
      access: 'public',
      transport: 'json',
      responses: {
        200: {
          description:
            'OAuth issuer, registration, authorization, token and revocation URLs, supported grants, scopes, PKCE methods and client authentication methods.',
        },
      },
    },
  },
  {
    method: 'GET',
    path: '/.well-known/oauth-protected-resource/api/mcp',
    options: {
      summary: 'Read protected resource metadata for MCP',
      access: 'public',
      transport: 'json',
      responses: protectedResource,
    },
  },
  {
    method: 'GET',
    path: '/.well-known/oauth-protected-resource',
    options: {
      summary: 'Read the default protected resource metadata',
      access: 'public',
      transport: 'json',
      responses: protectedResource,
    },
  },
]

const mcpOperation: ProtocolOperation = {
  method: 'POST',
  path: '/api/mcp',
  options: {
    section: 'mcp',
    summary: 'Make a stateless Streamable HTTP MCP request',
    description:
      'Send one JSON-RPC 2.0 request or notification. A connection can initialize, list tools and call one tool per HTTP request. Send the protocol version after negotiation.',
    access: 'mcp-access-token',
    transport: 'other',
    parameters: [
      parameter(
        'header',
        'Authorization',
        z.string(),
        'Bearer MCP access token.',
      ),
      parameter(
        'header',
        'Accept',
        z.string(),
        'Accept application/json and text/event-stream.',
      ),
      parameter('header', 'MCP-Protocol-Version', z.string().optional()),
    ],
    requestBody: requestBody(
      z.union([JSONRPCRequestSchema, JSONRPCNotificationSchema]),
    ),
    responses: {
      200: {
        description:
          'JSON-RPC response with the requested tool or protocol result, or an error.',
      },
      202: { description: 'Notification accepted without a response body.' },
      401: {
        description:
          'Authentication required. WWW-Authenticate points to protected resource metadata.',
      },
      403: { description: 'Browser origin is not trusted.' },
      405: { description: 'This transport accepts POST only.' },
      429: {
        description: 'Request limit reached. Retry-After gives the delay.',
      },
    },
  },
}

export function describeProtocolRoutes(routes: readonly McpRegisteredRoute[]) {
  const isMounted = (method: string, path: string) =>
    routes.some((route) => route.method === method && route.path === path)
  const auth = authOperations
    .filter(
      ({ method, path }) =>
        isMounted(method, '/api/auth/*') && allowedAuthPaths.has(path),
    )
    .map(({ method, path, options }) => ({
      method,
      path: `/api/auth${path}`,
      options: { section: 'auth', ...options },
    }))
  const oauth = oauthOperations.map(({ path, ...entry }) => ({
    ...entry,
    path: `/api/mcp/oauth${path}`,
  }))
  return [
    ...auth,
    ...[...oauth, ...metadataOperations]
      .filter(({ method, path }) => isMounted(method, path))
      .map(({ options, ...entry }) => ({
        ...entry,
        options: { section: 'oauth', ...options },
      })),
    ...(isMounted('ALL', mcpOperation.path) ||
    isMounted(mcpOperation.method, mcpOperation.path)
      ? [mcpOperation]
      : []),
  ]
}

export function localWorkerOperations(): ProtocolOperation[] {
  const label = z.object({ message: z.string() })
  const commonErrors = {
    401: jsonResponse(
      'Worker authentication failed or pairing was revoked.',
      label,
    ),
    422: jsonResponse('Invalid local worker request.', label),
    503: jsonResponse(
      'The local worker operation is temporarily unavailable.',
      label,
    ),
  }
  const optionalBody = requestBody(
    z.json().optional(),
    undefined,
    'Optional JSON body. Limit 1 KiB.',
  )
  const tasks: Record<string, ApiOperationOptions> = {
    poll: {
      summary: 'Wait for work and lease one available task',
      description:
        'Updates the worker heartbeat and waits for up to 20 seconds for work.',
      requestBody: optionalBody,
      responses: {
        200: jsonResponse(
          'Server time, request policy and the leased task. The task is null when none is available.',
          LocalWorkerPollSchema,
        ),
        408: jsonResponse('The worker disconnected.', label),
        409: jsonResponse(
          'Scraping is disabled or an earlier request requires owner review.',
          label,
        ),
      },
    },
    start: {
      summary: 'Confirm permission to make a leased request',
      requestBody: requestBody(
        LocalWorkerTaskSchema.pick({ id: true }),
        undefined,
        'The leased task ID. Limit 1 KiB.',
      ),
      responses: {
        200: jsonResponse(
          'Permit with server time, dispatch deadline and expiry.',
          LocalWorkerPermitSchema,
        ),
        409: jsonResponse(
          'Scraping is disabled, owner review is required or the permit expired or was already consumed.',
          label,
        ),
      },
    },
    result: {
      summary: 'Submit the outcome of a leased request',
      requestBody: requestBody(
        LocalWorkerResultSchema,
        undefined,
        `Report a response or error for the leased task. The response and inline capture share a ${LOCAL_RESPONSE_BYTES / 1024 ** 2} MiB content limit.`,
      ),
      responses: {
        200: jsonResponse(
          'The task outcome was accepted.',
          z.object({ accepted: z.literal(true) }),
        ),
        409: jsonResponse(
          'The task outcome was rejected.',
          z.object({ accepted: z.literal(false) }),
        ),
      },
    },
    offline: {
      summary: 'Mark the local worker offline',
      requestBody: optionalBody,
      responses: {
        200: jsonResponse(
          'Whether the worker disconnected.',
          z.object({ disconnected: z.boolean() }),
        ),
      },
    },
  }
  return Object.entries(tasks).map(([action, options]) => ({
    method: 'POST',
    path: `/api/v1/local-worker/{provider}/${action}`,
    options: {
      access: 'local-worker-token',
      transport: 'worker',
      parameters: [
        parameter('path', 'provider', z.string().regex(/^[a-z][a-z0-9-]*$/)),
        parameter(
          'header',
          'Authorization',
          z.string(),
          'Bearer token for the paired local worker.',
        ),
      ],
      ...options,
      responses: { ...commonErrors, ...options.responses },
    },
  }))
}
