import type { Metadata } from 'next'
import { McpConsentRequestSchema } from '@repo/schemas/mcp-oauth'
import LoginForm from '@/components/login-form'

export const metadata: Metadata = { referrer: 'strict-origin' }

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ mcpRequest?: string | string[] }>
}) {
  const mcpRequest = McpConsentRequestSchema.safeParse(
    (await searchParams).mcpRequest,
  )
  return (
    <div className="sec-login">
      <div className="sec-login-panel">
        <h1 className="ds-detail-title">Sign in</h1>
        <LoginForm mcpRequest={mcpRequest.data} />
      </div>
    </div>
  )
}
