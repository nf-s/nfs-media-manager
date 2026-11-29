'use client'

import { useId, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  McpConsentDecisionSchema,
  McpConsentPromptSchema,
  McpConsentResultSchema,
  type McpConsentDecision,
} from '@repo/schemas/mcp-oauth'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import {
  fetchMcpOAuth,
  McpOAuthRequestError,
  mcpSignInHref,
} from '@/utils/mcp-oauth'
import { ReadButton } from './read-button'

export function McpConsentForm({ request }: { request: string }) {
  const [write, setWrite] = useState(false)
  const writeDescription = useId()
  const prompt = useQuery({
    queryKey: ['mcp-consent', request],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetchMcpOAuth(
        `/consent?${new URLSearchParams({ request })}`,
        { signal },
      )
      return McpConsentPromptSchema.parse(await response.json())
    },
  })
  const decision = useMutation({
    mutationFn: async (choice: McpConsentDecision['decision']) => {
      const body = McpConsentDecisionSchema.parse({ request, decision: choice })
      const response = await fetchMcpOAuth('/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const { redirectTo } = McpConsentResultSchema.parse(await response.json())
      const destination = new URL(redirectTo)
      if (destination.protocol !== 'https:') {
        throw new Error('Invalid connection destination')
      }
      return destination.href
    },
    onSuccess: (destination) => window.location.replace(destination),
  })

  const failure = decision.error ?? prompt.error
  const status = failure instanceof McpOAuthRequestError ? failure.status : null
  if (status === 401) {
    return (
      <Notice
        tone="attention"
        action={
          <Button asChild size="xs">
            <a href={mcpSignInHref(request)}>Sign in</a>
          </Button>
        }
      >
        Sign in to review this connection request.
      </Notice>
    )
  }
  if (status === 400 || status === 404 || status === 410) {
    return (
      <Notice tone="danger">
        This connection request is no longer valid. Start again in the client.
      </Notice>
    )
  }
  if (prompt.isError) {
    return (
      <Notice
        tone="danger"
        action={
          <ReadButton size="xs" read={() => prompt.refetch()}>
            Retry
          </ReadButton>
        }
      >
        Could not open the connection request.
      </Notice>
    )
  }
  if (!prompt.data) return <Skeleton width="70%" height={12} />

  const busy = decision.isPending || decision.isSuccess
  const canWrite = prompt.data.canWrite
  return (
    <form
      className="sec-stack"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) decision.mutate(canWrite && write ? 'write' : 'read')
      }}
    >
      <p>
        <strong>{prompt.data.clientName}</strong> wants to read your library.
      </p>
      {canWrite && (
        <div className="ds-field">
          <label className="ds-checkrow">
            <input
              className="ds-check"
              type="checkbox"
              aria-describedby={writeDescription}
              checked={write}
              disabled={busy}
              onChange={(event) => setWrite(event.target.checked)}
            />
            Allow changes to the library
          </label>
          <p className="ds-help" id={writeDescription}>
            Includes editing and deleting items and running actions such as
            starting jobs.
          </p>
        </div>
      )}
      {decision.isError && (
        <Notice tone="danger">Could not save your decision. Try again.</Notice>
      )}
      <div className="sec-line">
        <Button
          type="submit"
          size="md"
          variant="primary"
          disabled={busy}
          feedback={
            busy && decision.variables !== 'deny'
              ? { phase: 'pending', label: 'Connecting…' }
              : undefined
          }
        >
          Allow access
        </Button>
        <Button
          type="button"
          size="md"
          disabled={busy}
          onClick={() => decision.mutate('deny')}
          feedback={
            busy && decision.variables === 'deny'
              ? { phase: 'pending', label: 'Declining…' }
              : undefined
          }
        >
          Decline
        </Button>
      </div>
    </form>
  )
}
