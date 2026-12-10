import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { mediaGridGeometry, type GridDensity } from '@/utils/media-grid'
import {
  listRowHeight,
  tableHeaderHeight,
  useVirtualTable,
  viewHeaderHeight,
  type CardTagsLine,
} from './useVirtualTable'

type Presentation = NonNullable<
  Parameters<typeof useVirtualTable>[0]['presentation']
>

/** The window's geometry for a presentation, before anything is measured. */
function geometry(presentation: Presentation) {
  let result: ReturnType<typeof useVirtualTable> | undefined
  function Probe() {
    result = useVirtualTable({
      queryKey: ['geometry'],
      enabled: false,
      presentation,
      loadPage: async () => ({ items: [], totalCount: 0 }),
    })
    return null
  }
  const client = new QueryClient()
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  )
  client.clear()
  assert.ok(result)
  return result
}

/** A grid row's height, with or without the cards' tags line. */
function cardRow(density: GridDensity, tags: boolean) {
  return mediaGridGeometry({
    // The window's width before it is measured.
    width: 480,
    mediaType: 'album',
    density,
    tagsBelowArtwork: tags,
  }).rowHeight
}

test('grid rows leave room for a tags line only where the cards have one', () => {
  const cases: [CardTagsLine | undefined, GridDensity, boolean][] = [
    [undefined, 'compact', true],
    [undefined, 'standard', true],
    ['always', 'compact', true],
    ['above-compact', 'compact', false],
    ['above-compact', 'standard', true],
    ['above-compact', 'roomy', true],
    ['never', 'compact', false],
    ['never', 'standard', false],
  ]
  for (const [tagsLine, density, tags] of cases)
    assert.equal(
      geometry({ view: 'grid', mediaType: 'album', density, tagsLine })
        .rowHeight,
      cardRow(density, tags),
      `${tagsLine ?? 'default'} at ${density}`,
    )
  assert.notEqual(cardRow('standard', true), cardRow('standard', false))
})

test("a List counts Browse's column labels above its rows where it shows them", () => {
  const base = { tableHeader: 32, compactList: false }
  assert.equal(
    viewHeaderHeight({ ...base, view: 'list', listHead: true }),
    tableHeaderHeight,
  )
  assert.equal(viewHeaderHeight({ ...base, view: 'list' }), 0, 'no labels')
  assert.equal(
    viewHeaderHeight({
      ...base,
      view: 'list',
      listHead: true,
      compactList: true,
    }),
    0,
    'compact rows have no labels',
  )
  assert.equal(
    viewHeaderHeight({ ...base, view: 'grid', listHead: true }),
    0,
    'grids have no labels',
  )
  assert.equal(viewHeaderHeight({ ...base, view: 'table' }), 32)
})

test('the window before it is measured has compact List rows and so no labels', () => {
  const list = geometry({ view: 'list', mediaType: 'album', listHead: true })
  assert.equal(list.rowHeight, listRowHeight)
  // The unmeasured window is 480px wide, which is compact (BROWSE-13).
  assert.equal(list.compactList, true)
  assert.equal(list.headerHeight, 0)
  assert.equal(
    geometry({ view: 'table', mediaType: 'album' }).headerHeight,
    tableHeaderHeight,
  )
})
