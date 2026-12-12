import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { CatalogObservationPageSchema } from '@repo/schemas/catalog'
import { ALBUM_COLLECTION_SCAN_TASK } from '@repo/schemas/album-collections'
import {
  CatalogDiscoveries,
  CatalogItemMore,
  LibraryAdditionFailures,
} from './catalog-detail'
import { publicPlaylistAdditionKey } from './public-playlist-detail'

test('a catalog row offers Add to Library and Add to playlist in More only outside the library', () => {
  const client = new QueryClient()
  try {
    const kinds = [
      ['album', 'albums'],
      ['track', 'tracks'],
      ['film', 'films'],
      ['subscription-item', 'subscriptions'],
    ] as const
    for (const [kind, library] of kinds) {
      function render(inLibrary: boolean) {
        return renderToStaticMarkup(
          <QueryClientProvider client={client}>
            <CatalogItemMore
              library={library}
              kind={kind}
              item={{ id: `${kind}-fixture`, title: 'Example', inLibrary }}
            />
          </QueryClientProvider>,
        )
      }
      const outside = render(false)
      assert.match(outside, /aria-label="More actions for Example"/, kind)
      assert.match(outside, /role="menuitem"[^>]*>.*Add to Library</, kind)
      assert.match(outside, /Add to playlist…/, kind)
      assert.doesNotMatch(outside, /Open details/, kind)
      assert.ok(
        outside.indexOf('Add to Library') < outside.indexOf('Add to playlist…'),
        kind,
      )
      const saved = render(true)
      assert.doesNotMatch(saved, /Add to Library/, kind)
      assert.match(saved, /Add to playlist…/, kind)
      assert.match(saved, /Open details/, kind)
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
        libraryChangeId: null,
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
      /href="\/playlists\/collections\/fixture-albums\?mediaType=album">Open collection<\/a>/,
    )
    assert.match(
      html,
      /href="\/playlists\/collections\/fixture-films\?mediaType=film">Open collection<\/a>/,
    )
    for (const [role, label] of roles) {
      assert.match(html, new RegExp(label))
      assert.doesNotMatch(html, new RegExp(role))
    }
  } finally {
    client.clear()
  }
})

test('a credit that follows a merged name opens its merge in History', () => {
  const client = new QueryClient()
  try {
    const page = CatalogObservationPageSchema.parse({
      items: [
        {
          id: 'fixture-merge',
          provider: 'social-fetch',
          operation: 'playlist-contents',
          subjectKind: 'track',
          subjectId: 'fixture-track',
          relationshipRole: 'artist',
          page: null,
          position: 1,
          jobId: 'fixture-job',
          responseId: 'fixture-response',
          details: [
            { label: 'source', value: 'artist-merge' },
            { label: 'listedName', value: 'Synthetic Name' },
            { label: 'Merged artist', value: 'Synthetic Merged Artist' },
          ],
          snapshotId: null,
          importId: null,
          libraryChangeId: 'fixture-change',
          observedAt: '2026-01-01T00:00:00Z',
        },
      ],
      page: 1,
      size: 10,
      totalCount: 1,
      pageCount: 1,
    })
    client.setQueryData(['catalog-discoveries', 'artist', 'fixture'], {
      pages: [page],
      pageParams: [1],
    })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CatalogDiscoveries id="fixture" kind="artist" />
      </QueryClientProvider>,
    )
    assert.match(
      html,
      /href="\/artists\/changes\?changeId=fixture-change">Open merge<\/a>/,
    )
    assert.match(html, /Synthetic Name/)
    assert.match(
      html,
      /<dt>Merged artist<\/dt><dd>Synthetic Merged Artist<\/dd>/,
    )
    // The listing's own response stays the evidence.
    assert.match(html, />Open response<\//)
  } finally {
    client.clear()
  }
})

test("a public playlist shows why a track's Add to Library failed above its list", async () => {
  const client = new QueryClient()
  try {
    const failed = client.getMutationCache().build(client, {
      mutationKey: [...publicPlaylistAdditionKey('playlist-a'), 'track-1'],
      meta: { title: 'Example Track' },
      retry: false,
      mutationFn: async () => {
        throw new Error('The catalog track has no provider match.')
      },
    })
    await failed.execute(undefined).catch(() => undefined)
    const render = (playlistId: string) =>
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <LibraryAdditionFailures
            mutationKey={publicPlaylistAdditionKey(playlistId)}
          />
        </QueryClientProvider>,
      )
    assert.match(
      render('playlist-a'),
      /role="alert"[^>]*>.*The catalog track has no provider match\./s,
    )
    assert.doesNotMatch(render('playlist-b'), /no provider match/)
  } finally {
    client.clear()
  }
})
