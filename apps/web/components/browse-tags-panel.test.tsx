import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BrowseFilter } from '@repo/schemas/browse'
import type { TagCounts } from '@repo/schemas/tag-counts'
import { SidePane, WorkArea } from '@repo/ui/components/ds/side-pane'
import { TagModeButtons } from '@repo/ui/components/ds/tag-mode'
import { TableRow } from '@repo/ui/components/ui/table'
import {
  tagPanelRows,
  type TagExpansion,
  type TagPanelState,
} from '@/utils/browse-tags'
import { BrowseTagsTable, type BrowseTagsTableState } from './browse-tags-panel'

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
          }),
    total: counts.total,
    counting: false,
    countError: false,
    retry: async () => {},
    grouped: options.grouped,
    filters,
    changeFilters: () => {},
    expansion,
    setExpansion: () => {},
    sort: () => {},
    widen: () => {},
  }
  return renderToStaticMarkup(
    <BrowseTagsTable
      panel={panel}
      sheet={options.sheet ?? false}
      pinned={!options.sheet}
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
  assert.match(
    html,
    /<col style="width:min\(212px, var\(--ds-col-max, 212px\)\)"\/>/,
  )
  assert.match(
    html,
    /<col style="width:min\(150px, var\(--ds-col-max, 150px\)\)"\/>/,
  )
  assert.equal((html.match(/<col /g) ?? []).length, 2)
  // Tag is pinned; it holds the sort, Expand all and the widen button.
  assert.match(html, /<th scope="col" data-sticky="edge"[^>]*>.*?>Tag</)
  assert.match(html, />Expand all</)
  assert.match(
    html,
    /aria-pressed="false" aria-label="Counts per tag location and in the library" title="Counts per tag location and in the library"/,
  )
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
    /<tr data-summary=""><td data-sticky="edge"[^>]*><span class="ds-cell-id"><span class="sec-tree-spacer" aria-hidden="true"><\/span><span class="ds-cell-title">With tags<\/span>/,
  )
  // The share: the number, its meter and the percentage.
  assert.match(
    html,
    /<span class="browse-tags-share"><button[^>]*aria-label="90 albums with tags · the current results. Show them."[^>]*>90<\/button><div class="ds-meter"><i style="width:93.8%"><\/i><\/div><span class="ds-cell-note ds-num">94%<\/span>/,
  )
  assert.match(html, /aria-label="Show subtags of Electronic"/)
  assert.match(
    html,
    /title="Match any: show albums with Electronic">Electronic<\/button><span class="ds-muted ds-num" title="1 subtags in these results">1<\/span>/,
  )
  assert.match(html, /aria-label="Require Electronic"/)
  // Jazz is excluded: its chip, minus pressed, and a dash for none.
  assert.match(
    html,
    /<button type="button" title="Remove this filter" class="ds-pill" data-mode="exclude" data-size="md"><svg[^>]*class="lucide lucide-minus ds-i"[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span class="ds-pill-label">Jazz<\/span>/,
  )
  assert.match(html, /aria-pressed="true" aria-label="Exclude Jazz"/)
  assert.match(html, /<span class="ds-muted browse-tags-none">—<\/span>/)
  assert.match(
    html,
    /<span class="ds-cell-title">Outside the hierarchy<\/span>/,
  )
  assert.doesNotMatch(html, /Require Outside|Ambient/)
})

test('expanded rows nest by depth', () => {
  const html = table({ expansion: { all: true, toggled: new Set() } })
  assert.match(html, />Collapse all</)
  assert.match(
    html,
    /<tr data-child="" style="--ds-depth:1">.*?>Ambient<\/button>/,
  )
  assert.match(
    html,
    /aria-expanded="true" aria-label="Hide subtags of Electronic"/,
  )
  assert.match(html, />Lo-Fi<\/button>/)
})

test('the wide form and the sheet add the location and Library columns', () => {
  const wide = table({ state: { wide: true } })
  assert.match(wide, /aria-pressed="true" aria-label="Counts per tag location/)
  assert.match(wide, />Album tags</)
  assert.match(wide, />Artist tags</)
  assert.match(wide, />Library</)
  assert.equal((wide.match(/<col /g) ?? []).length, 5)
  const sheet = table({ sheet: true })
  // The tag and first count columns fit a 375px phone.
  assert.match(
    sheet,
    /<colgroup><col style="width:min\(212px, var\(--ds-col-max, 212px\)\)"\/><col style="width:min\(150px, var\(--ds-col-max, 150px\)\)"\/>/,
  )
  assert.match(sheet, />Library</)
  // The sheet pins nothing and has no widen button.
  assert.doesNotMatch(sheet, /data-sticky|Counts per tag location/)
})

test('loading and grouped recordings', () => {
  assert.match(table({ loaded: false }), /class="table-state".*ds-skel/)
  const grouped = table({ grouped: true })
  assert.match(grouped, /Tags are not counted while recordings are grouped\./)
  assert.doesNotMatch(grouped, /With tags/)
})

test('the design-system pieces: work area, side pane, summary row, tag modes', () => {
  assert.equal(
    renderToStaticMarkup(
      <WorkArea>
        <SidePane aria-label="Tags of these results" wide>
          pane
        </SidePane>
        <div>results</div>
      </WorkArea>,
    ),
    '<div class="ds-workarea"><aside class="ds-sidepane" data-wide="" aria-label="Tags of these results">pane</aside><div>results</div></div>',
  )
  assert.equal(
    renderToStaticMarkup(<SidePane aria-label="Tags">pane</SidePane>),
    '<aside class="ds-sidepane" aria-label="Tags">pane</aside>',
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
    /^<span class="ds-cell-actions ds-tag-modes"><button[^>]*aria-pressed="true" aria-label="Require Rock" title="Require Rock">.*lucide-plus.*<\/button><button[^>]*aria-pressed="false" aria-label="Exclude Rock" title="Exclude Rock">.*lucide-minus/,
  )
})
