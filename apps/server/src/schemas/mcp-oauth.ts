import { z } from 'zod'
import { McpScopeSchema } from '@repo/schemas/mcp-oauth'

export const mcpClientAuthMethodSchema = z.enum([
  'none',
  'client_secret_basic',
  'client_secret_post',
])

const clientId = z.string().regex(/^mcp_cl_[\w-]{43}$/)
const code = z.string().regex(/^mcp_cd_[\w-]{43}$/)
const refresh = z.string().regex(/^mcp_rt_[\w-]{43}$/)
const resource = z.string().max(2048).optional()
const uri = z.url().max(512)

const scope = z
  .string()
  .trim()
  .max(64)
  .transform((value) => (value ? value.split(/ +/) : []))
  .pipe(z.array(McpScopeSchema))
  .optional()

export const mcpRegistrationSchema = z.object({
  redirect_uris: z.array(uri).min(1).max(4),
  token_endpoint_auth_method: mcpClientAuthMethodSchema.default(
    'client_secret_basic',
  ),
  response_types: z.array(z.literal('code')).length(1).optional(),
  grant_types: z
    .array(z.enum(['authorization_code', 'refresh_token']))
    .min(1)
    .max(2)
    .refine((grants) => grants.includes('authorization_code'))
    .optional(),
  scope,
})
export type McpRegistration = z.infer<typeof mcpRegistrationSchema>

export const mcpAuthorizationSchema = z.object({
  client_id: clientId,
  redirect_uri: uri,
})

export const mcpAuthorizationDetailsSchema = z.object({
  response_type: z.literal('code'),
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  state: z.string().max(2048).optional(),
  prompt: z.enum(['consent', 'none']).optional(),
  response_mode: z.literal('query').optional(),
  resource,
})
export type McpAuthorizationDetails = z.infer<
  typeof mcpAuthorizationDetailsSchema
>

export const mcpRequestedScopeSchema = z.object({ scope })

export const mcpClientCredentialsSchema = z.object({
  client_id: clientId.optional(),
  client_secret: z.string().max(256).optional(),
})
export type McpClientCredentials = z.infer<typeof mcpClientCredentialsSchema>

export const mcpTokenRequestSchema = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code,
    code_verifier: z.string().regex(/^[\w.~-]{43,128}$/),
    redirect_uri: uri,
    resource,
  }),
  z.object({
    grant_type: z.literal('refresh_token'),
    refresh_token: refresh,
    resource,
  }),
])
export type McpTokenRequest = z.infer<typeof mcpTokenRequestSchema>

export const mcpRevocationSchema = z.object({
  token: z.string().min(1).max(2048),
})

export const mcpAccessTokenPattern = /^mcp_at_[\w-]{43}$/
export const mcpRefreshTokenPattern = /^mcp_rt_[\w-]{43}$/
