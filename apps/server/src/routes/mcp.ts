import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { env } from '@/env'
import { dispatchMcpRequest } from '@/middlewares/auth'
import type { createMcpCatalog } from '@/services/mcp-catalog'
import {
  authenticateMcpRequest,
  getMcpProtectedResourceMetadataUrl,
} from '@/services/mcp-oauth'

export async function handleMcpRequest(
  request: Request,
  catalog: () => ReturnType<typeof createMcpCatalog>,
  dispatch: (request: Request) => Promise<Response> | Response,
) {
  const origin = request.headers.get('origin')
  if (origin !== null && !env.TRUSTED_ORIGINS.includes(origin)) {
    return Response.json({ error: 'Origin is not allowed' }, { status: 403 })
  }
  const auth = await authenticateMcpRequest(request)
  if (auth.status === 'limited') {
    return Response.json(
      { error: 'Request limit reached' },
      {
        status: 429,
        headers: { 'Retry-After': String(auth.retryAfter) },
      },
    )
  }
  const challenge = `Bearer resource_metadata="${getMcpProtectedResourceMetadataUrl()}"`
  if (auth.status !== 'ok') {
    return Response.json(
      { error: 'Authorization required' },
      {
        status: 401,
        headers: { 'WWW-Authenticate': challenge },
      },
    )
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }

  const server = new Server(
    { name: 'media-manager', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Use operations_search to find an endpoint, then operations_describe for its parameters, access and response. Use usage_guide for pagination, job handling and rate limits.',
    },
  )
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: catalog()
      .tools.filter(
        (tool) => tool.name !== 'api_write' || auth.scope === 'library:write',
      )
      .map((tool) => {
        const scope =
          tool.name === 'api_write' ? 'library:write' : 'library:read'
        const securitySchemes = [{ type: 'oauth2', scopes: [scope] }]
        return { ...tool, securitySchemes, _meta: { securitySchemes } }
      }),
  }))
  let called = false
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (called)
      throw new McpError(
        ErrorCode.InvalidRequest,
        'Send one tool call per HTTP request',
      )
    called = true
    if (params.name === 'api_write' && auth.scope !== 'library:write') {
      return {
        isError: true,
        content: [
          { type: 'text', text: 'Write access requires owner approval.' },
        ],
        _meta: {
          'mcp/www_authenticate': [
            `${challenge}, error="insufficient_scope", scope="library:write"`,
          ],
        },
      }
    }
    return catalog().call(
      params.name,
      params.arguments ?? {},
      (inner) => dispatchMcpRequest(inner, auth, dispatch),
      new URL(env.APP_URL).origin,
    )
  })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
