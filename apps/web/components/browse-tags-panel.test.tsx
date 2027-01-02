import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BrowseFilter } from '@repo/schemas/browse'
import type { TagCounts } from '@repo/schemas/tag-counts'
import { SidePane, WorkArea } from '@repo/ui/components/ds/side-pane'
import {
  CountShare,
  TagModeButtons,
  TagNameButton,
} from '@repo/ui/components/ds/tag-mode'
import { TableCell, TableRow } from '@repo/ui/components/ui/table'
import {
  tagPanelRows,
  type TagExpansion,
  type TagPanelState,
} from '@/utils/browse-tags'
import {
  BrowseTagsHead,
  BrowseTagsTable,
  type BrowseTagsTableState,
} from './browse-tags-panel'

// Synthetic albums: Electronic > Ambient, one loose tag, Jazz in the filter.
const counts: TagCounts = {
  total: 96,
  locations: ['album', 'artist'],
  withTags: { count: 90, album: 92, artist: 65 },
  outside: { count: 3, album: 3, artist: 0 },
  tags: [
    {
      key: 'electronic',
      name: 'Electronic',
      parents: [],
      placed: true,
      subtags: 1,
      count: 61,
      album: 58,
      artist: 37,
    },
    {
      key: 'ambient',
      name: 'Ambient',
      parents: ['electronic'],
      placed: true,
      subtags: 0,
      count: 30,
      album: 30,
      artist: 0,
    },
    {
      key: 'jazz',
      name: 'Jazz',
      parents: [],
      placed: true,
      subtags: 0,
      count: 0,
      album: 2,
      artist: 0,
    },
    {
      key: 'lo-fi',
      name: 'Lo-Fi',
      parents: [],
      placed: false,
      subtags: 0,
      count: 3,
      album: 3,
      artist: 0,
    },
  ],
}

function table(
  options: {
    state?: Partial<TagPanelState>
    sheet?: boolean
    expansion?: TagExpansion
    grouped?: boolean
    loaded?: boolean
    find?: string
    touch?: boolean
  } = {},
) {
  const state: TagPanelState = {
    open: true,
    wide: false,
    sort: 'count',
    direction: 'desc',
    ...options.state,
  }
  const expansion = options.expansion ?? { all: false, toggled: new Set() }
  const filters: BrowseFilter[] = [
    { field: 'genre', value: 'jazz', mode: 'exclude' },
  ]
  const panel: BrowseTagsTableState = {
    state,
    library: 'albums',
    rows:
      options.loaded === false
        ? undefined
        : tagPanelRows({
            counts,
            filters,
            sort: state.sort,
            direction: state.direction,
            expansion,
            find: options.find,
          }),
    total: counts.total,
    counting: false,
    countError: false,
    retry: async () => {},
    grouped: options.grouped,
    filters,
    changeFilters: () => {},
    find: options.find ?? '',
    toggleRow: () => {},
    sort: () => {},
  }
  return renderToStaticMarkup(
    <BrowseTagsTable
      panel={panel}
      sheet={options.sheet ?? false}
      touch={options.touch ?? options.sheet ?? false}
      onEvidence={() => {}}
    />,
  )
}

test('the narrow panel: one table in compact density with its heading row', () => {
  const html = table()
  assert.match(
    html,
    /<table class="ds-table browse-tags-table" data-density="compact" data-layout="fixed" aria-label="Tags of the matching albums"/,
  )
  // Tag takes the width the count leaves, so a name is never cut by it.
  assert.match(html, /style="width:100%;min-width:318px"/)
  assert.match(
    html,
    /<colgroup><col\/><col style="width:min\(104px, var\(--ds-col-max, 104px\)\)"\/><\/colgroup>/,
  )
  assert.equal((html.match(/<col[ /]/g) ?? []).length, 2)
  // Tag is pinned.
  assert.match(html, /<th scope="col" data-sticky="edge"[^>]*>.*?>Tag</)
  assert.match(
    html,
    /<th scope="col" data-align="end" aria-sort="descending"><button type="button" class="ds-th-sort" title="Albums in the current results that a Tags filter on the row would match, subtags included">Albums<svg/,
  )
  assert.doesNotMatch(html, /Album tags|Library/)
})

test('rows: summaries, the tree, the filter chip and the loose group', () => {
  const html = table()
  assert.match(
    html,
    /<tr data-summary=""><td data-level="0" data-sticky="edge"[^>]*><span class="ds-cell-id"><span class="sec-tree-spacer" aria-hidden="true"><\/span><span class="ds-tag-name">With tags<\/span>/,
  )
  // The number, then the slot with the percentage; no actions on a total.
  assert.match(
    html,
    /<span class="ds-count-share"><span class="ds-count-share-number"><button[^>]*aria-label="90 albums with tags · the current results. Show them."[^>]*>90<\/button><\/span><span class="ds-count-share-slot"><span class="ds-count-share-value ds-num">94%<\/span><\/span><\/span>/,
  )
  assert.match(html, /aria-label="Show subtags of Electronic"/)
  assert.match(
    html,
    /title="Match any: show albums with Electronic">Electronic<\/button><span class="ds-cell-note ds-num" title="1 subtags in these results">1<\/span>/,
  )
  assert.match(html, /aria-label="Require Electronic"/)
  // Jazz is excluded: its chip, minus pressed, and a dash for none.
  assert.match(
    html,
    /<button type="button" class="ds-pill" data-mode="exclude" data-size="md" data-wrap="" title="Remove this filter"><svg[^>]*class="lucide lucide-minus ds-i"[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span class="ds-pill-label">Jazz<\/span>/,
  )
  assert.match(html, /aria-pressed="true" aria-label="Exclude Jazz"/)
  assert.match(html, /<span class="ds-muted browse-tags-none">—<\/span>/)
  assert.match(html, /<span class="ds-tag-name">Outside the hierarchy<\/span>/)
  assert.doesNotMatch(html, /Require Outside|Ambient/)
})

test('expanded rows nest by depth', () => {
  const html = table({ expansion: { all: true, toggled: new Set() } })
  assert.match(
    html,
    /<td data-level="1" data-sticky="edge" style="--ds-depth:1;--ds-sticky-left:0px">.*?>Ambient<\/button>/,
  )
  assert.match(
    html,
    /aria-expanded="true" aria-label="Hide subtags of Electronic"/,
  )
  assert.match(html, />Lo-Fi<\/button>/)
})

test('the wide form and the sheet add the location and Library columns', () => {
  const wide = table({ state: { wide: true } })
  assert.match(wide, />Album tags</)
  assert.match(wide, />Artist tags</)
  assert.match(wide, />Library</)
  assert.equal((wide.match(/<col[ /]/g) ?? []).length, 5)
  const sheet = table({ sheet: true })
  // The tag and first count columns take the screen; the others follow.
  assert.match(sheet, /style="width:calc\(100% \+ 262px\);min-width:580px/)
  assert.match(sheet, />Library</)
  // The sheet pins nothing, and the percentage goes under the count.
  assert.doesNotMatch(sheet, /data-sticky/)
  assert.match(sheet, /<table class="ds-table[^>]*data-touch=""/)
  assert.match(
    sheet,
    />90<\/button><span class="ds-count-share-value ds-num">94%<\/span><\/span>/,
  )
})

test('Find a tag: matches, the tags above them muted, and no summary rows', () => {
  const html = table({ find: 'AMBI' })
  assert.doesNotMatch(html, /With tags|Without tags|Jazz|Lo-Fi|Outside/)
  assert.match(html, /<tr data-context="">.*?>Electronic<\/button>/)
  assert.match(html, /<tr><td data-level="1".*?>Ambient<\/button>/)
  assert.match(table({ find: 'zither' }), /<strong>No tags match\.<\/strong>/)
})

test('the panel head: Find a tag, Expand all and the wide form', () => {
  const head = (options: { sheet?: boolean; find?: string; all?: boolean }) =>
    renderToStaticMarkup(
      <BrowseTagsHead
        panel={{
          state: { open: true, wide: true, sort: 'count', direction: 'desc' },
          find: options.find ?? '',
          setFind: () => {},
          expandedAll: options.all ?? false,
          toggleAll: () => {},
          widen: () => {},
        }}
        sheet={options.sheet ?? false}
      />,
    )
  assert.match(head({}), /type="search" aria-label="Find a tag"/)
  assert.match(head({}), />Expand all</)
  assert.match(head({ all: true }), />Collapse all</)
  assert.match(
    head({}),
    /aria-pressed="true" aria-label="Counts per tag location and in the library" title="Counts per tag location and in the library"/,
  )
  // Finding opens the tree down to each match, so Expand all waits.
  assert.match(
    head({ find: 'rock' }),
    /<button[^>]*disabled=""[^>]*>Expand all</,
  )
  assert.doesNotMatch(head({ sheet: true }), /Counts per tag location/)
})

test('loading and grouped recordings', () => {
  assert.match(table({ loaded: false }), /class="table-state".*ds-skel/)
  const grouped = table({ grouped: true })
  assert.match(grouped, /Tags are not counted while recordings are grouped\./)
  assert.doesNotMatch(grouped, /With tags/)
})

test('the design-system pieces: side pane, tree cell, tag name, count and share', () => {
  const pane = renderToStaticMarkup(
    <WorkArea>
      <SidePane
        aria-label="Tags of these results"
        width={420}
        dividerLabel="Resize tags panel"
        onWidthChange={() => {}}
      >
        pane
      </SidePane>
      <div>results</div>
    </WorkArea>,
  )
  assert.match(
    pane,
    /^<div class="ds-workarea"><aside aria-label="Tags of these results" class="ds-sidepane" style="width:420px;min-width:320px;max-width:max\(320px, 100% - 300px\)">pane<\/aside><div class="ds-sidepane-divider" role="separator" aria-label="Resize tags panel" aria-orientation="vertical" aria-valuemin="320"[^>]*tabindex="0"[^>]*><\/div><div>results<\/div><\/div>$/,
  )
  assert.equal(
    renderToStaticMarkup(<TagNameButton name="Rock" />),
    '<button type="button" class="ds-tag-name">Rock</button>',
  )
  assert.match(
    renderToStaticMarkup(<TagNameButton name="Rock" mode="required" />),
    /^<button type="button" class="ds-pill" data-mode="required" data-size="md" data-wrap="">.*lucide-plus.*>Rock<\/span>.*lucide-x/,
  )
  assert.equal(
    renderToStaticMarkup(<CountShare count={12} share="3%" actions="+" />),
    '<span class="ds-count-share" data-actions=""><span class="ds-count-share-number">12</span><span class="ds-count-share-slot"><span class="ds-count-share-value ds-num">3%</span>+</span></span>',
  )
  assert.match(
    renderToStaticMarkup(
      <table>
        <tbody>
          <TableRow context>
            <TableCell level={3}>Rock</TableCell>
          </TableRow>
        </tbody>
      </table>,
    ),
    /<tr data-context=""><td data-level="3" style="--ds-depth:3">Rock<\/td><\/tr>/,
  )
  assert.match(
    renderToStaticMarkup(
      <table>
        <tbody>
          <TableRow summary depth={0} />
        </tbody>
      </table>,
    ),
    /<tr data-summary=""><\/tr>/,
  )
  const modes = renderToStaticMarkup(
    <TagModeButtons
      name="Rock"
      mode="required"
      onRequire={() => {}}
      onExclude={() => {}}
    />,
  )
  assert.match(
    modes,
    /^<span class="ds-cell-actions"><button[^>]*aria-pressed="true" aria-label="Require Rock" title="Require Rock">.*lucide-plus.*<\/button><button[^>]*aria-pressed="false" aria-label="Exclude Rock" title="Exclude Rock">.*lucide-minus/,
  )
})
