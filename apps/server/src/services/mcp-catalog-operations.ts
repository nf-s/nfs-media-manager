import {
  CloudDispatchControlSchema,
  CloudDispatchStatusSchema,
} from '@repo/schemas/job'
import {
  ProviderLocalWorkerControlResultSchema,
  ProviderLocalWorkerControlSchema,
  ProviderLocalWorkerStatusSchema,
} from '@repo/schemas/provider'
import { z } from 'zod'
import { createResponseSchema } from '@/lib/openapi'
import {
  describeProtocolRoutes,
  localWorkerOperations,
} from './mcp-catalog-protocol'

export type McpRegisteredRoute = { method: string; path: string }

export const ApiMethodSchema = z.enum([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'TRACE',
])

const SecuritySchema = z.array(z.record(z.string(), z.unknown()))
const ParameterSchema = z.looseObject({
  name: z.string(),
  in: z.enum(['query', 'path', 'header', 'cookie']),
  required: z.boolean().optional(),
})
const DocumentSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.record(z.string(), z.unknown()).optional(),
  security: SecuritySchema.optional(),
})
const MediaTypesSchema = z.record(z.string(), z.unknown())
const BodySchema = z.looseObject({
  required: z.boolean().optional(),
  content: MediaTypesSchema.optional(),
})
const ResponseSchema = z.looseObject({
  description: z.string().optional(),
  content: MediaTypesSchema.optional(),
})
const OperationSchema = z.object({
  operationId: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  deprecated: z.boolean().optional(),
  security: SecuritySchema.optional(),
  parameters: z.array(z.unknown()).optional(),
  requestBody: z.unknown().optional(),
  responses: z.record(z.string(), z.unknown()).optional(),
})

type Access =
  | 'owner-api-key'
  | 'owner-browser-session'
  | 'public'
  | 'device-pairing-code'
  | 'local-worker-token'
  | 'mcp-access-token'
  | 'oauth-client'
  | 'disabled'
  | 'unknown'

export type ApiOperation = {
  id: string
  method: z.infer<typeof ApiMethodSchema>
  path: string
  section: string
  summary: string
  effect: 'read' | 'write'
  access: Access
  transport: 'json' | 'html' | 'redirect' | 'worker' | 'other' | 'unknown'
  callable: boolean
  reason?: string
  deprecated?: boolean
  description?: string
  note?: string
  operationId?: string
  tags: string[]
  parameters: z.infer<typeof ParameterSchema>[]
  requestBody?: z.infer<typeof BodySchema>
  responses: Record<string, unknown>
}

export type ApiOperationOptions = Partial<
  Omit<ApiOperation, 'id' | 'method' | 'path' | 'callable' | 'reason'>
>

const getWrites = new Map([
  [
    '/api/v1/device/changes',
    'Direct HTTP changes requests can request publication after returning a terminal page. The MCP call reads committed rows.',
  ],
  ['/api/v1/sonos/rooms', 'May persist account references and refresh tokens.'],
  [
    '/api/v1/sonos/playback',
    'May persist account references and refresh tokens.',
  ],
  [
    '/api/v1/sonos/groups/{groupId}/state',
    'May refresh and persist account tokens.',
  ],
  [
    '/api/v1/tidal/similar/{kind}/{id}',
    'May save occurrence evidence and provider references for newly linked records.',
  ],
  ['/api/v1/spotify/complete', 'Completes account authorization.'],
  ['/api/v1/youtube/complete', 'Completes account authorization.'],
  ['/api/v1/sonos/complete', 'Completes account authorization.'],
  [
    '/api/v1/lastfm/scrobbling/callback/{state}',
    'Completes account authorization.',
  ],
])

// These POSTs take a structured query or preview input and only read stored data.
const postReads = new Set([
  '/api/v1/imports/preview',
  '/api/v1/library-changes/album-merges/plan',
  '/api/v1/library-changes/album-names/plan',
  '/api/v1/library-changes/artist-merges/plan',
  '/api/v1/library-changes/track-merges/plan',
  '/api/v1/library-playlists/{id}/entries/check',
  '/api/v1/manual-add/membership',
  '/api/v1/ratings/ranking',
  '/api/v1/ratings/sources',
  '/api/v1/scrape/jobs/refresh/preview',
  '/api/v1/sonovault/tracks/candidates/status',
  '/api/v1/sonovault/tracks/lookup/status',
  '/api/v1/spotify/tracks/search/status',
  '/api/v1/tidal/tracks/match/status',
])

const apiPrefix = '/api/v1'
const dispatchPath = '/api/v1/cloud/providers/{provider}/dispatch'
const localWorkerPath = '/api/v1/cloud/providers/{provider}/local-worker'
const providerParameter = ParameterSchema.parse({
  name: 'provider',
  in: 'path',
  required: true,
  schema: { type: 'string' },
})

function normalizePath(path: string) {
  return path.replace(/:([A-Za-z][\w-]*)(?=\/|$)/g, '{$1}').replace(/\/$/, '')
}

export const parameterSegment = /^\{([A-Za-z][\w-]*)\}$/

function isDispatchablePath(path: string) {
  return (
    path.startsWith(`${apiPrefix}/`) &&
    path
      .split('/')
      .slice(3)
      .every(
        (segment) =>
          parameterSegment.test(segment) || /^[A-Za-z0-9][\w-]*$/.test(segment),
      )
  )
}

export function schemaReferences(
  value: unknown,
  components: Record<string, unknown>,
): Record<string, unknown> {
  const seen = new Set<string>()
  const matched = new Map<string, Map<string, unknown>>()

  function collect(node: unknown) {
    if (Array.isArray(node)) {
      for (const child of node) collect(child)
      return
    }
    if (node === null || typeof node !== 'object') return
    for (const [key, child] of Object.entries(node)) {
      if (key !== '$ref' || typeof child !== 'string' || seen.has(child)) {
        collect(child)
        continue
      }
      const ref = lookupReference(child, components)
      if (!ref) continue
      seen.add(child)
      const group = matched.get(ref.group) ?? new Map<string, unknown>()
      group.set(ref.name, ref.value)
      matched.set(ref.group, group)
      collect(ref.value)
    }
  }

  collect(value)
  return Object.fromEntries(
    [...matched].map(([group, entries]) => [
      group,
      Object.fromEntries(entries),
    ]),
  )
}

function lookupReference(ref: string, components: Record<string, unknown>) {
  const [, group, name] = /^#\/components\/([\w-]+)\/([\w.-]+)$/.exec(ref) ?? []
  if (!group || !name || !Object.hasOwn(components, group)) return undefined
  const entries = components[group]
  if (!entries || typeof entries !== 'object' || !Object.hasOwn(entries, name))
    return undefined
  const value = Object.entries(entries).find(([key]) => key === name)?.[1]
  return { group, name, value }
}

function resolveReference(value: unknown, components: Record<string, unknown>) {
  const ref = z.object({ $ref: z.string() }).safeParse(value)
  return ref.success ? lookupReference(ref.data.$ref, components)?.value : value
}

function documentedAccess(
  path: string,
  security: z.infer<typeof SecuritySchema> | undefined,
): Access {
  if (path === '/api/v1/device/pairings/exchange') return 'device-pairing-code'
  if (security?.some((scheme) => Object.keys(scheme).join() === 'bearerAuth'))
    return 'owner-api-key'
  if (security?.some((scheme) => Object.keys(scheme).join() === 'ownerSession'))
    return 'owner-browser-session'
  if (
    security?.length === 0 ||
    security?.some((scheme) => !Object.keys(scheme).length)
  )
    return 'public'
  return 'unknown'
}

function documentedTransport(
  responses: Record<string, unknown>,
  components: Record<string, unknown>,
): ApiOperation['transport'] {
  const success = Object.entries(responses).filter(([status]) =>
    /^2\d\d$|^2XX$/.test(status),
  )
  if (
    !success.length &&
    Object.keys(responses).some((status) => /^3\d\d$/.test(status))
  )
    return 'redirect'
  if (
    success.some(
      ([status, value]) =>
        status === '204' ||
        Object.keys(
          ResponseSchema.safeParse(resolveReference(value, components)).data
            ?.content ?? {},
        ).some(isJsonMediaType),
    )
  )
    return 'json'
  return success.length ? 'other' : 'unknown'
}

export function isJsonMediaType(mediaType: string) {
  return /^application\/(?:json|[\w.+-]+\+json)$/i.test(mediaType)
}

function unavailableReason(operation: ApiOperation) {
  if (!operation.path.startsWith(`${apiPrefix}/`))
    return 'Use this endpoint through its HTTP authentication or protocol flow.'
  if (operation.path === '/api/v1/doc')
    return 'Use operations_search and operations_describe inside MCP, or download the complete OpenAPI document through the authenticated HTTP API.'
  if (operation.transport === 'redirect')
    return 'Use the HTTP endpoint for this redirect.'
  if (operation.access === 'owner-browser-session')
    return 'Requires an owner browser session.'
  if (operation.access === 'device-pairing-code')
    return 'Use the device pairing flow to exchange a one-time code.'
  if (operation.access === 'local-worker-token')
    return 'Requires a paired local worker.'
  if (operation.access === 'unknown')
    return 'This operation has no API-key access contract in the catalog.'
  if (operation.access === 'public' && operation.path !== '/api/v1/healthcheck')
    return 'Use the documented public flow for this operation.'
  if (operation.transport !== 'json')
    return 'Use the HTTP endpoint for this response format.'
  if (!isDispatchablePath(operation.path))
    return 'This route template requires the HTTP endpoint.'
  if (
    operation.parameters.some(
      ({ in: location, required }) =>
        required && location !== 'path' && location !== 'query',
    )
  )
    return 'This operation requires HTTP headers or cookies.'
  if (
    operation.requestBody &&
    !Object.hasOwn(operation.requestBody.content ?? {}, 'application/json')
  )
    return 'Use the HTTP endpoint for this request format.'
  if (['HEAD', 'OPTIONS', 'TRACE'].includes(operation.method))
    return 'Use the HTTP endpoint for this protocol method.'
  return undefined
}

function describeOperation(
  method: ApiOperation['method'],
  path: string,
  options: ApiOperationOptions,
): ApiOperation {
  const note = method === 'GET' ? getWrites.get(path) : undefined
  const operation: ApiOperation = {
    id: `${method} ${path}`,
    method,
    path,
    section: path.split('/')[3] ?? 'api',
    summary: `${method} ${path}`,
    effect:
      (method === 'GET' && !note) ||
      method === 'HEAD' ||
      (method === 'POST' && postReads.has(path))
        ? 'read'
        : 'write',
    access: 'unknown',
    transport: 'unknown',
    tags: [],
    parameters: [],
    responses: {},
    note,
    ...options,
    callable: false,
  }
  operation.reason = unavailableReason(operation)
  operation.callable = operation.reason === undefined
  return operation
}

function runtimeOperation(method: ApiOperation['method'], path: string) {
  if (path === '/api/v1/doc' && method === 'GET')
    return describeOperation(method, path, {
      access: 'owner-api-key',
      transport: 'json',
      summary: 'Read the full authenticated OpenAPI document',
    })
  if (path === '/api/v1/scalar' && method === 'GET')
    return describeOperation(method, path, {
      access: 'owner-api-key',
      transport: 'html',
      summary: 'Open the interactive API reference',
    })
  if (
    (path === dispatchPath || path === localWorkerPath) &&
    (method === 'GET' || method === 'POST')
  ) {
    const worker = path === localWorkerPath
    const input = worker
      ? ProviderLocalWorkerControlSchema
      : CloudDispatchControlSchema
    const output = worker
      ? method === 'GET'
        ? ProviderLocalWorkerStatusSchema
        : ProviderLocalWorkerControlResultSchema
      : method === 'GET'
        ? CloudDispatchStatusSchema.nullable()
        : CloudDispatchControlSchema
    const summary =
      method === 'GET'
        ? worker
          ? 'Read paired local worker status'
          : 'Read hosted provider dispatch status'
        : worker
          ? 'Configure or pair a local worker'
          : 'Pause, resume or select jobs for hosted provider dispatch'
    return describeOperation(method, path, {
      access: worker ? 'owner-browser-session' : 'owner-api-key',
      transport: 'json',
      summary,
      parameters: [providerParameter],
      requestBody:
        method === 'POST'
          ? {
              required: true,
              content: {
                'application/json': {
                  schema: z.toJSONSchema(input, { io: 'input' }),
                },
              },
            }
          : undefined,
      responses: {
        200: {
          description: summary,
          content: {
            'application/json': {
              schema: z.toJSONSchema(createResponseSchema(output)),
            },
          },
        },
      },
    })
  }
  return describeOperation(method, path, {})
}

export function readOperationCatalog(
  openapi: unknown,
  runtimeRoutes: readonly McpRegisteredRoute[],
) {
  const document = DocumentSchema.parse(openapi)
  const components = document.components ?? {}
  const operations = new Map<string, ApiOperation>()
  for (const [key, pathItem] of Object.entries(document.paths)) {
    if (!key.startsWith('/') || key.startsWith('//')) continue
    if (key.startsWith('/api/') && !key.startsWith(`${apiPrefix}/`)) continue
    const path = normalizePath(
      key.startsWith(`${apiPrefix}/`) ? key : apiPrefix + key,
    )
    for (const [verb, rawOperation] of Object.entries(pathItem)) {
      const method = ApiMethodSchema.safeParse(verb.toUpperCase())
      if (!method.success) continue
      const entry = OperationSchema.parse(rawOperation)
      const inherited = Array.isArray(pathItem.parameters)
        ? pathItem.parameters
        : []
      const parameters = new Map<string, z.infer<typeof ParameterSchema>>()
      for (const value of [...inherited, ...(entry.parameters ?? [])]) {
        const param = ParameterSchema.parse(resolveReference(value, components))
        parameters.set(`${param.in}:${param.name}`, param)
      }
      const responses = entry.responses ?? {}
      const [, firstResponse] =
        Object.entries(responses).find(([status]) =>
          /^2\d\d$|^3\d\d$/.test(status),
        ) ?? []
      const fallback = ResponseSchema.safeParse(
        resolveReference(firstResponse, components),
      ).data?.description
      const operation = describeOperation(method.data, path, {
        summary: entry.summary ?? fallback ?? `${method.data} ${path}`,
        description: entry.description,
        operationId: entry.operationId,
        deprecated: entry.deprecated,
        tags: entry.tags ?? [],
        parameters: [...parameters.values()],
        requestBody:
          entry.requestBody === undefined
            ? undefined
            : BodySchema.parse(resolveReference(entry.requestBody, components)),
        responses,
        access: documentedAccess(path, entry.security ?? document.security),
        transport: documentedTransport(responses, components),
      })
      operations.set(operation.id, operation)
    }
  }

  for (const { method: verb, path: rawPath } of runtimeRoutes) {
    const method = ApiMethodSchema.safeParse(verb.toUpperCase())
    if (!method.success || !rawPath.startsWith(`${apiPrefix}/`)) continue
    const path = normalizePath(rawPath)
    const id = `${method.data} ${path}`
    if (!operations.has(id))
      operations.set(id, runtimeOperation(method.data, path))
  }

  const protocolRoutes = describeProtocolRoutes(
    runtimeRoutes.map(({ method, path }) => ({
      method: method.toUpperCase(),
      path: normalizePath(path),
    })),
  )
  const workerRoutes = operations.has(`GET ${localWorkerPath}`)
    ? localWorkerOperations()
    : []
  for (const { method, path, options } of [
    ...protocolRoutes,
    ...workerRoutes,
  ]) {
    const operation = describeOperation(method, path, options)
    operations.set(operation.id, operation)
  }

  return { operations, components }
}
