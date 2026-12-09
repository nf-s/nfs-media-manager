import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ProviderSummarySchema } from '@repo/schemas/provider'
import { ProviderIconsProvider } from './provider-icons'
import { ProviderLink } from './provider-link'
import { ServiceAnchor } from './service-icon-links'

const iconUrl = 'data:image/png;base64,iVBORw0KGgo='
const logo = `--ds-logo:url(&quot;${iconUrl}&quot;)`
const plugin = ProviderSummarySchema.parse({
  id: 'fixture-plugin',
  displayName: 'Plugin fixture',
  description: '',
  iconUrl,
  surface: 'provider',
  mediaTypes: ['film'],
  rateLimit: { maxConcurrent: 1, minTimeMs: 0 },
  supportsScrape: true,
  supportsLegacyImport: false,
  secrets: [],
  pluginPath: null,
})
const link = {
  provider: 'fixture-plugin',
  label: 'Plugin fixture',
  url: 'https://example.com/film/1',
}

function render(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  })
  client.setQueryData(['providers'], [plugin])
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ProviderIconsProvider>{children}</ProviderIconsProvider>
    </QueryClientProvider>,
  )
}

test('item links and Jobs show the logo a plugin declares', () => {
  for (const html of [
    render(<ServiceAnchor link={link} />),
    render(<ProviderLink id="fixture-plugin" name="Plugin fixture" />),
  ]) {
    assert.ok(html.includes(logo))
    assert.doesNotMatch(html, /data-none/)
  }
})

test('a provider without a declared logo keeps the globe', () => {
  const other = { ...link, provider: 'other-plugin' }
  assert.match(render(<ServiceAnchor link={other} />), /data-none/)
  assert.match(renderToStaticMarkup(<ServiceAnchor link={link} />), /data-none/)
})
