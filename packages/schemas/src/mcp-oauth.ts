import { z } from 'zod'

export const McpScopeSchema = z.enum(['library:read', 'library:write'])
export type McpScope = z.infer<typeof McpScopeSchema>

export const McpConsentRequestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export const McpConsentPromptSchema = z.object({
  clientName: z.string(),
  canWrite: z.boolean(),
})

export const McpConsentDecisionSchema = z.strictObject({
  request: McpConsentRequestSchema,
  decision: z.enum(['deny', 'read', 'write']),
})
export type McpConsentDecision = z.infer<typeof McpConsentDecisionSchema>

export const McpConsentResultSchema = z.object({
  redirectTo: z.url(),
})

export const McpGrantIdSchema = z.string().regex(/^[A-Za-z0-9_-]{21}$/)

export const McpGrantsSchema = z.object({
  grants: z.array(
    z.object({
      id: McpGrantIdSchema,
      clientName: z.string(),
      scope: McpScopeSchema,
      createdAt: z.iso.datetime(),
      lastUsedAt: z.iso.datetime().nullable(),
    }),
  ),
})
