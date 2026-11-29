import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { devNull } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, it, vi } from 'vitest'
import app from '@/app'
import { env } from '@/env'
import * as oauth from '@/services/mcp-oauth'

const endpoint = new URL('/api/mcp', env.APP_URL)
const user = {
  id: 'fixture-owner',
  name: 'Example',
  email: 'owner@example.invalid',
  role: 'admin',
  banned: false,
}

it('generates recursive operation descriptions with the Node server package resolution', () => {
  // Vitest aliases every schema to its source. TSX also loads the built
  // artist schemas used by native plugins; exercise that resolution here.
  const generated = execFileSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve('tsx/cli'),
      '-e',
      `import './src/app';
     import { artists } from './src/routes/creators';
     const doc = artists.getOpenAPIDocument({ openapi: '3.0.0', info: {title: 'test', version: '1'} });
     process.stdout.write(String(Boolean(doc.paths['/enrichment'] && doc.components.schemas.JsonValue)));`,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, MEDIA_MANAGER_ENV_FILE: devNull },
    },
  )
  expect(generated).toBe('true')
})

it('challenges signed-out requests before returning any protocol or tool data', async () => {
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await app.request(endpoint, { method })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(
      '/.well-known/oauth-protected-resource/api/mcp',
    )
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(await response.json()).toEqual({ error: 'Authorization required' })
  }
})

it.each(['library:read', 'library:write'] satisfies (
  | 'library:read'
  | 'library:write'
)[])('negotiates MCP and enforces %s with a standard client', async (scope) => {
  const authenticate = vi
    .spyOn(oauth, 'authenticateMcpRequest')
    .mockResolvedValue({
      status: 'ok',
      user,
      scope,
      grantId: 'fixture-grant',
    })
  const client = new Client({ name: 'fixture', version: '1.0' })
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  })
  try {
    await client.connect(transport)
    expect(client.getServerVersion()?.name).toBe('media-manager')
    const { tools } = await client.listTools()
    expect(tools.some((tool) => tool.name === 'api_write')).toBe(
      scope === 'library:write',
    )
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'usage_guide',
        'operations_search',
        'operations_describe',
        'api_read',
      ]),
    )
    const guide = await client.callTool({ name: 'usage_guide', arguments: {} })
    expect(guide.isError).not.toBe(true)
    if (scope === 'library:read') {
      const denied = await client.callTool({ name: 'api_write', arguments: {} })
      expect(denied.isError).toBe(true)
      expect(denied._meta).toHaveProperty('mcp/www_authenticate')
    }
    expect(authenticate.mock.calls.length).toBeGreaterThanOrEqual(4)
  } finally {
    await client.close()
    authenticate.mockRestore()
  }
})
