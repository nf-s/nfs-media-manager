import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { McpConsentRequestSchema } from '@repo/schemas/mcp-oauth'
import { Notice } from '@repo/ui/components/ds/feedback'
import { McpConsentForm } from '@/components/mcp-consent-form'
import { getUserServerSession } from '@/utils/getUserServerSession'
import { mcpSignInHref } from '@/utils/mcp-oauth'

export const metadata: Metadata = {
  title: 'Connect to Media Manager',
  referrer: 'strict-origin',
}

export default async function McpAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<{ request?: string | string[] }>
}) {
  const request = McpConsentRequestSchema.safeParse(
    (await searchParams).request,
  )
  if (request.success) {
    const { user, session } = await getUserServerSession()
    if (!user || !session || session.userId !== user.id) {
      redirect(mcpSignInHref(request.data))
    }
  }

  return (
    <main className="sec-login">
      <div className="sec-login-panel">
        <h1 className="ds-detail-title">Connect to Media Manager</h1>
        {request.success ? (
          <McpConsentForm key={request.data} request={request.data} />
        ) : (
          <Notice tone="danger">
            Invalid connection request. Start again in the client.
          </Notice>
        )}
      </div>
    </main>
  )
}
