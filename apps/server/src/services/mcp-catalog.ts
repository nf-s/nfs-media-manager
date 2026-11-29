import { z } from 'zod'
import {
  ApiMethodSchema,
  isJsonMediaType,
  parameterSegment,
  readOperationCatalog,
  schemaReferences,
  type ApiOperation,
  type McpRegisteredRoute,
} from './mcp-catalog-operations'

const guide = {
  discovery: [
    'Find a route with operations_search. Use a section such as tracks, albums, films, artists, library-playlists, providers or scrape to narrow the list. The auth, oauth and mcp sections describe their HTTP flows. Use nextPage to continue.',
    'Call operations_describe with the returned id to see the full parameter, request and response schemas. Use api_read for operations marked read and api_write for operations marked write, regardless of the HTTP verb. Use the stable id shown by search instead of constructing a URL.',
    'Pass path parameters by name and query values using the documented parameter names. Objects and arrays in query values are JSON-encoded for Browse filters, ranges and other structured parameters. Pass comma-delimited parameters as strings where specified. Send JSON request bodies as body.',
    'HTTP status and the original JSON response are returned together. Successful responses usually contain statusCode, message and data inside body. A 422 response identifies invalid parameters or a route-specific problem.',
  ],
  browsing: [
    'Start with GET /api/v1/tracks/browse-page, GET /api/v1/albums/browse-page or the corresponding Browse route for the library. Specify a small size, stable sort and direction, and the filters at the server. Browse pages expose a continuation indicator. Use browse-count only when you need the exact count.',
    'To find a record by name without knowing its kind, use GET /api/v1/search with q. It returns the best matches of every kind with a count per kind; pass kind with limit and offset for more of one kind.',
    'Use each library’s fields or facets endpoints to obtain valid filter fields and values. Pass the same filters to Browse pages and counts. Library membership is the default scope. Where supported, use libraryScope=outside for discoveries or libraryScope=all for both.',
    'Use the row’s internal identifiers for detail, sources or history. Retrieve detail for the relevant records when list rows already have the other fields you need.',
  ],
  jobs: [
    'Start with one item to verify the intended provider, match and stored evidence. Check the operation’s batch or selection arguments before sending multiple items. Prefer the documented batch or status endpoints when one request can replace several individual calls.',
    'Keep the returned job and batch IDs. GET /api/v1/scrape/jobs/{id} reports one job’s state. GET /api/v1/scrape/jobs/entries supports filtered and paginated monitoring across jobs and batches. GET /api/v1/scrape/jobs/{id}/data/responses lists that job’s retained responses when you need evidence.',
    'A queued or running job can already represent the requested work. Check its current state before retrying or creating another job. When responding to a failed job, inspect its saved response and error first.',
  ],
  limits: [
    'Respect the retryAfter field on a 429 response. Provider cooldowns and access halts can also be reported in a response body, job state or provider status. Wait until the stated retry time and keep concurrency low.',
    'Use increasing intervals when checking a running job. After a timeout or ambiguous failure on a write, read the current state before deciding whether to retry. A 401 means the connector needs valid authorization, and a 403 means the operation is forbidden for the current access.',
    'For results above the MCP response limit, reduce the page size or filter the query. Use the authenticated HTTP API when you need the full response.',
  ],
}

const GuideTopicSchema = z.enum(['discovery', 'browsing', 'jobs', 'limits'])
const EffectSchema = z.enum(['read', 'write'])
const OperationIdSchema = z.string().min(1).max(400)
const DescribeSchema = z.strictObject({ id: OperationIdSchema })
const SearchSchema = z.strictObject({
  query: z.string().trim().max(200).optional(),
  section: z.string().trim().max(80).optional(),
  method: ApiMethodSchema.optional(),
  effect: EffectSchema.optional(),
  callable: z.boolean().optional(),
  page: z.number().int().min(1).max(10000).default(1),
  size: z.number().int().min(1).max(50).default(20),
})
const ScalarSchema = z.union([z.string(), z.number(), z.boolean()])
const RequestSchema = DescribeSchema.extend({
  pathParams: z.record(z.string(), ScalarSchema).default({}),
  query: z.record(z.string(), z.json()).default({}),
  body: z.json().optional(),
})
const GuideSchema = z.strictObject({ topic: GuideTopicSchema.optional() })

function tool(
  name: string,
  description: string,
  schema: z.ZodObject,
  readOnlyHint: boolean,
) {
  const inputSchema = z.toJSONSchema(schema, { io: 'input' })
  return {
    name,
    description,
    inputSchema: {
      type: z.literal('object').parse(inputSchema.type),
      properties: inputSchema.properties ?? {},
      required: inputSchema.required ?? [],
      additionalProperties: false,
      $defs: inputSchema.$defs,
    },
    annotations: {
      readOnlyHint,
      destructiveHint: !readOnlyHint,
      openWorldHint: name === 'api_read' || name === 'api_write',
    },
  }
}

const tools = [
  tool(
    'operations_search',
    'Search the Media Manager API by keyword, section, HTTP method, effect or MCP availability. Omit the query to browse the paginated catalog.',
    SearchSchema,
    true,
  ),
  tool(
    'operations_describe',
    'Describe an API operation by the exact id from operations_search. Includes access, route parameters, request and response schemas and their referenced components.',
    DescribeSchema,
    true,
  ),
  tool(
    'api_read',
    'Run a read operation by its catalog id. Pass documented pathParams, query and JSON body as applicable.',
    RequestSchema,
    true,
  ),
  tool(
    'api_write',
    'Run an operation that may change state or initiate provider work. Use the catalog id and documented pathParams, query and JSON body.',
    RequestSchema,
    false,
  ),
  tool(
    'usage_guide',
    'Read guidance for discovering, filtering and paging through API data and for using batches, monitoring jobs and handling rate limits.',
    GuideSchema,
    true,
  ),
]

type McpResult = {
  content: [{ type: 'text'; text: string }]
  structuredContent: Record<string, unknown>
  isError?: boolean
}

function result(data: Record<string, unknown>, isError = false): McpResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    ...(isError ? { isError } : {}),
  }
}

function fail(message: string, data: Record<string, unknown> = {}) {
  return result({ message, ...data }, true)
}

function inputError(error: z.ZodError) {
  return fail('Invalid tool arguments.', {
    issues: error.issues.map(({ path, message }) => ({ path, message })),
  })
}

function operationSummary(operation: ApiOperation) {
  const {
    id,
    method,
    path,
    section,
    summary,
    effect,
    access,
    transport,
    callable,
    reason,
    note,
    deprecated,
  } = operation
  return {
    id,
    method,
    path,
    section,
    summary,
    effect,
    access,
    transport,
    callable,
    reason,
    note,
    deprecated,
  }
}

function searchOperations(
  operations: Iterable<ApiOperation>,
  search: z.infer<typeof SearchSchema>,
) {
  const terms = search.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? []
  const matches = []
  for (const operation of operations) {
    if (
      (search.section && operation.section !== search.section.toLowerCase()) ||
      (search.method && operation.method !== search.method) ||
      (search.effect && operation.effect !== search.effect) ||
      (search.callable !== undefined && operation.callable !== search.callable)
    )
      continue
    const route = `${operation.id} ${operation.operationId ?? ''}`.toLowerCase()
    const description = [
      operation.summary,
      operation.description,
      ...operation.tags,
    ]
      .join(' ')
      .toLowerCase()
    const scores = terms.map((term) =>
      route.includes(term) ? 2 : description.includes(term) ? 1 : 0,
    )
    if (scores.includes(0)) continue
    matches.push({
      operation,
      score: scores.reduce<number>((sum, score) => sum + score, 0),
    })
  }
  matches.sort(
    (left, right) =>
      right.score - left.score ||
      left.operation.path.localeCompare(right.operation.path) ||
      left.operation.method.localeCompare(right.operation.method),
  )
  const { page, size } = search
  const start = (page - 1) * size
  return result({
    page,
    size,
    total: matches.length,
    nextPage: start + size < matches.length ? page + 1 : null,
    operations: matches
      .slice(start, start + size)
      .map(({ operation }) => operationSummary(operation)),
  })
}

function isSafeSegment(value: string) {
  return (
    value.trim().length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/%\p{Cc}]/u.test(value)
  )
}

function buildPath(
  operation: ApiOperation,
  pathParams: z.infer<typeof RequestSchema>['pathParams'],
  operations: Iterable<ApiOperation>,
) {
  const parameterNames = new Set<string>()
  const template = operation.path.split('/')
  const segments: string[] = []
  for (const segment of template) {
    const name = parameterSegment.exec(segment)?.[1]
    if (!name) {
      segments.push(segment)
      continue
    }
    parameterNames.add(name)
    const value = Object.hasOwn(pathParams, name)
      ? String(pathParams[name])
      : ''
    if (!isSafeSegment(value))
      return { error: `Supply a valid path parameter for ${name}.` }
    segments.push(value)
  }
  const unknown = Object.keys(pathParams).find(
    (name) => !parameterNames.has(name),
  )
  if (unknown) return { error: `Undocumented path parameter ${unknown}.` }

  // A parameter such as an id must not select a different static operation.
  if (parameterNames.size) {
    const specificity = template.filter(
      (segment) => !parameterSegment.test(segment),
    ).length
    for (const other of operations) {
      if (other.id === operation.id || other.method !== operation.method)
        continue
      const otherTemplate = other.path.split('/')
      if (otherTemplate.length !== segments.length) continue
      if (
        otherTemplate.filter((segment) => !parameterSegment.test(segment))
          .length < specificity
      )
        continue
      if (
        otherTemplate.every(
          (segment, index) =>
            parameterSegment.test(segment) || segment === segments[index],
        )
      )
        return {
          error:
            'The supplied path parameters resolve to a different operation.',
        }
    }
  }

  try {
    return { path: segments.map(encodeURIComponent).join('/') }
  } catch {
    return {
      error: 'The supplied path parameters contain an invalid character.',
    }
  }
}

const MAX_RESPONSE_BYTES = 512 * 1024

async function readBoundedBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return chunks.join('') + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(decoder.decode(chunk.value, { stream: true }))
    }
  } finally {
    reader.releaseLock()
  }
}

async function invokeOperation(
  operation: ApiOperation,
  input: z.infer<typeof RequestSchema>,
  operations: Iterable<ApiOperation>,
  dispatch: (request: Request) => Promise<Response>,
  origin: string,
) {
  const route = buildPath(operation, input.pathParams, operations)
  if (route.error !== undefined) return fail(route.error)
  const url = new URL(route.path, origin)
  const queryParameters = new Map(
    operation.parameters
      .filter((parameter) => parameter.in === 'query')
      .map((parameter) => [parameter.name, parameter]),
  )
  for (const [key, value] of Object.entries(input.query)) {
    if (!queryParameters.has(key))
      return fail(`Undocumented query parameter ${key}.`)
    url.searchParams.append(
      key,
      typeof value === 'string' ? value : JSON.stringify(value),
    )
  }
  for (const parameter of queryParameters.values()) {
    if (parameter.required && !url.searchParams.has(parameter.name))
      return fail(`Supply the required query parameter ${parameter.name}.`)
  }

  if (input.body !== undefined && !operation.requestBody)
    return fail('This operation does not accept a request body.')
  if (input.body === undefined && operation.requestBody?.required)
    return fail('Supply the required JSON request body.')

  const headers = new Headers({ Accept: 'application/json' })
  if (input.body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await dispatch(
    new Request(url, {
      method: operation.method,
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
      redirect: 'manual',
    }),
  )
  const status = response.status
  const retryAfter = response.headers.get('Retry-After')
  const metadata = { status, ...(retryAfter ? { retryAfter } : {}) }
  const mediaType =
    response.headers.get('Content-Type')?.split(';')[0]?.trim() ?? ''
  const unsupported =
    status >= 300 && status < 400
      ? 'The API returned a redirect. Use the HTTP endpoint for this operation.'
      : response.headers.has('Content-Disposition')
        ? 'The API returned a download. Use the HTTP endpoint for this operation.'
        : response.body && !isJsonMediaType(mediaType)
          ? 'The API returned a non-JSON response.'
          : undefined
  if (unsupported) {
    await response.body?.cancel().catch(() => undefined)
    return fail(unsupported, metadata)
  }
  if (!response.body) return result({ ...metadata, body: null }, !response.ok)
  const payload = await readBoundedBody(response.body)
  if (payload === null)
    return fail(
      'The API response exceeds the MCP limit. Use a narrower filter or smaller page, or call the HTTP API for the full response.',
      metadata,
    )
  try {
    const body: unknown = JSON.parse(payload)
    return result({ ...metadata, body }, !response.ok)
  } catch {
    return fail('The API returned invalid JSON.', metadata)
  }
}

export function createMcpCatalog(
  openapi: unknown,
  runtimeRoutes: readonly McpRegisteredRoute[] = [],
) {
  const { operations, components } = readOperationCatalog(
    openapi,
    runtimeRoutes,
  )
  return {
    tools,
    async call(
      name: string,
      args: unknown,
      dispatch: (request: Request) => Promise<Response>,
      origin: string,
    ): Promise<McpResult> {
      if (name === 'operations_search') {
        const search = SearchSchema.safeParse(args ?? {})
        return search.success
          ? searchOperations(operations.values(), search.data)
          : inputError(search.error)
      }
      if (name === 'usage_guide') {
        const input = GuideSchema.safeParse(args ?? {})
        if (!input.success) return inputError(input.error)
        const topic = input.data.topic
        return result(
          topic ? { topic, guidance: guide[topic] } : { guidance: guide },
        )
      }
      if (name === 'operations_describe') {
        const input = DescribeSchema.safeParse(args)
        if (!input.success) return inputError(input.error)
        const operation = operations.get(input.data.id)
        if (!operation)
          return fail('Unknown operation id. Use operations_search to find it.')
        const references = schemaReferences(operation, components)
        return result({
          operation,
          ...(Object.keys(references).length ? { components: references } : {}),
        })
      }
      if (name !== 'api_read' && name !== 'api_write')
        return fail('Unknown tool.')
      const input = RequestSchema.safeParse(args)
      if (!input.success) return inputError(input.error)
      const operation = operations.get(input.data.id)
      if (!operation)
        return fail('Unknown operation id. Use operations_search to find it.')
      if (!operation.callable)
        return fail(
          operation.reason ?? 'Use the HTTP endpoint for this operation.',
          { id: operation.id },
        )
      if (name === 'api_read' && operation.effect === 'write')
        return fail('This operation may change state. Use api_write.', {
          id: operation.id,
        })
      if (name === 'api_write' && operation.effect === 'read')
        return fail('This is a read operation. Use api_read.', {
          id: operation.id,
        })
      return invokeOperation(
        operation,
        input.data,
        operations.values(),
        dispatch,
        origin,
      )
    },
  }
}
