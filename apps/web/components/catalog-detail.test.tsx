import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CatalogNativeKindSchema,
  CatalogObservationPageSchema,
} from '@repo/schemas/catalog'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import { CatalogDiscoveries, CatalogLibraryAction } from './catalog-detail'

test('catalog detail actions appear only for items outside the library', () => {
  const client = new QueryClient()
  try {
    for (const kind of CatalogNativeKindSchema.options) {
      function render(inLibrary: boolean) {
        return renderToStaticMarkup(
          <QueryClientProvider client={client}>
            <CatalogLibraryAction
              id="fixture"
              kind={kind}
              title="Example"
              inLibrary={inLibrary}
            />
          </QueryClientProvider>,
        )
      }
      assert.equal(render(true), '', kind)
      assert.match(
        render(false),
        /aria-label="Add [^"]+ to library · Example"/,
        kind,
      )
    }
  } finally {
    client.clear()
  }
})

test('album collection discoveries describe the scan and relationships in plain words', () => {
  const client = new QueryClient()
  try {
    const roles: [string, string][] = [
      ['collection-member', 'Collection member'],
      ['published-scan', 'Published scan'],
      ['cross-listed-album', 'Cross-listed album'],
    ]
    const filmSource: [string, string] = ['appears_on', 'Appears on']
    const page = CatalogObservationPageSchema.parse({
      items: [...roles, filmSource].map(([relationshipRole], index) => ({
        id: `fixture-${index}`,
        provider: 'fixture',
        operation:
          index < roles.length ? ALBUM_COLLECTION_SCAN_TASK : 'provider-result',
        subjectKind: 'collection',
        subjectId: index < roles.length ? 'fixture-albums' : 'fixture-films',
        relationshipRole,
        page: 1,
        position: index + 1,
        jobId: 'fixture-job',
        responseId: 'fixture-response',
        details: [],
        snapshotId: null,
        importId: null,
        observedAt: '2026-01-01T00:00:00Z',
      })),
      page: 1,
      size: 10,
      totalCount: roles.length + 1,
      pageCount: 1,
    })
    client.setQueryData(['catalog-discoveries', 'collection', 'fixture'], {
      pages: [page],
      pageParams: [1],
    })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CatalogDiscoveries id="fixture" kind="collection" />
      </QueryClientProvider>,
    )
    assert.match(html, />Album collection scan<\//)
    assert.match(html, />Open response<\//)
    assert.match(
      html,
      /href="\/collections\/fixture-albums\?mediaType=album">Open collection<\/a>/,
    )
    assert.match(
      html,
      /href="\/collections\/fixture-films">Open collection<\/a>/,
    )
    for (const [role, label] of roles) {
      assert.match(html, new RegExp(label))
      assert.doesNotMatch(html, new RegExp(role))
    }
  } finally {
    client.clear()
  }
})
