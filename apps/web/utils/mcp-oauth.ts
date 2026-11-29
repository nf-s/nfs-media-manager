export const mcpPath = '/api/mcp'

export function mcpConsentHref(request: string): string {
  return `/mcp/authorize?${new URLSearchParams({ request })}`
}

export function mcpSignInHref(request: string): string {
  return `/login?${new URLSearchParams({ mcpRequest: request })}`
}

export class McpOAuthRequestError extends Error {
  constructor(readonly status: number) {
    super('MCP OAuth request failed')
  }
}

export async function fetchMcpOAuth(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(`${mcpPath}/oauth${path}`, {
    ...init,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
  })
  if (!response.ok) throw new McpOAuthRequestError(response.status)
  return response
}
