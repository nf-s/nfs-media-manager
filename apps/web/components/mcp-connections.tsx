'use client'

import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { McpGrantsSchema } from '@repo/schemas/mcp-oauth'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { formatDateTime } from '@repo/ui/lib/format'
import { fetchMcpOAuth, mcpPath } from '@/utils/mcp-oauth'
import { ConfirmAction } from './confirm-action'
import ExternalLink from './external-link'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

const grantsQueryKey = ['user-mcp-connections']

export function McpConnections() {
  const { appUrl } = useConfig()
  const serverUrl = appUrl ? new URL(mcpPath, appUrl).href : mcpPath
  const [copyFeedback, setCopyFeedback] = useState<ButtonFeedback>()
  const urlInput = useRef<HTMLInputElement>(null)
  const urlId = useId()
  const client = useQueryClient()
  const connections = useQuery({
    queryKey: grantsQueryKey,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const response = await fetchMcpOAuth('/grants', { signal })
      return McpGrantsSchema.parse(await response.json()).grants
    },
  })
  const revoke = useMutation({
    mutationFn: async (id: string) => {
      await fetchMcpOAuth(`/grants/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      })
      return id
    },
    onSuccess: (id) => {
      client.setQueryData<typeof connections.data>(grantsQueryKey, (previous) =>
        previous?.filter((grant) => grant.id !== id),
      )
      return client.invalidateQueries({ queryKey: grantsQueryKey })
    },
  })

  async function copyUrl() {
    setCopyFeedback({ phase: 'pending', label: 'Copying…' })
    try {
      await navigator.clipboard.writeText(serverUrl)
      setCopyFeedback({ phase: 'done', label: 'Copied' })
    } catch {
      urlInput.current?.focus()
      urlInput.current?.select()
      setCopyFeedback({ phase: 'failed', label: 'Copy blocked' })
    }
  }

  return (
    <Section
      title="MCP connections"
      aside={
        <span role="status">{revoke.isSuccess && 'Connection revoked.'}</span>
      }
    >
      <div className="sec-form-row">
        <div className="ds-field">
          <Label htmlFor={urlId}>MCP server URL</Label>
          <Input
            ref={urlInput}
            id={urlId}
            controlSize="md"
            readOnly
            value={serverUrl}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
        <Button
          size="md"
          type="button"
          feedback={copyFeedback}
          disabled={copyFeedback?.phase === 'pending'}
          onClick={() => void copyUrl()}
        >
          Copy URL
        </Button>
      </div>
      {copyFeedback?.phase === 'failed' && (
        <p className="ds-help" role="status">
          Copy the selected URL manually.
        </p>
      )}
      <p className="ds-help">
        Connect with read access by default. You can allow changes when the
        client requests them.
      </p>
      <div className="sec-stack">
        <div>
          <Button asChild variant="link">
            <ExternalLink href="https://chatgpt.com/plugins">
              ChatGPT
            </ExternalLink>
          </Button>
          <p className="ds-help">
            Choose Add custom MCP server, paste the URL, and select OAuth.
            Create the plugin and install it to use it in a chat.
          </p>
        </div>
        <div>
          <Button asChild variant="link">
            <ExternalLink href="https://claude.ai/customize/connectors">
              Claude
            </ExternalLink>
          </Button>
          <p className="ds-help">
            Choose Add custom connector, paste the URL, then select Sign in now
            and Register automatically.
          </p>
        </div>
      </div>
      {connections.isPending && <Skeleton width="40%" height={12} />}
      {connections.isError && (
        <Notice
          tone="danger"
          action={
            <ReadButton size="xs" read={() => connections.refetch()}>
              Retry
            </ReadButton>
          }
        >
          Could not load MCP connections.
        </Notice>
      )}
      {revoke.isError && (
        <Notice tone="danger">
          Could not revoke the connection. Try again.
        </Notice>
      )}
      {connections.data?.length === 0 && (
        <p className="ds-help">No active connections.</p>
      )}
      {Boolean(connections.data?.length) && (
        <List compact role="list" aria-label="Active MCP connections">
          {connections.data?.map((grant) => (
            <ListRow
              key={grant.id}
              role="listitem"
              thumb={<ProviderMark name={grant.clientName} hidden />}
              title={
                <RowTitle>
                  <span title={grant.clientName}>{grant.clientName}</span>
                </RowTitle>
              }
              by={
                <span
                  title={`Connected ${formatDateTime(grant.createdAt)} · Last used ${grant.lastUsedAt ? formatDateTime(grant.lastUsedAt) : 'never'}`}
                >
                  {grant.scope === 'library:write' ? 'Read/write' : 'Read only'}
                  {' · '}
                  <span className="sr-only">Connected </span>
                  <time dateTime={grant.createdAt}>
                    {formatDateTime(grant.createdAt)}
                  </time>
                </span>
              }
              action={
                <ConfirmAction
                  size="sm"
                  confirmVariant="danger"
                  ariaLabel={`Revoke ${grant.clientName} connection`}
                  question={`Revoke ${grant.clientName} connection?`}
                  details="This connection loses access immediately."
                  confirmLabel="Revoke"
                  disabled={revoke.isPending}
                  feedback={
                    revoke.variables === grant.id && revoke.isPending
                      ? { phase: 'pending', label: 'Revoking…' }
                      : undefined
                  }
                  onConfirm={() => revoke.mutate(grant.id)}
                >
                  Revoke
                </ConfirmAction>
              }
            />
          ))}
        </List>
      )}
    </Section>
  )
}
