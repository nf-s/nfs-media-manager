import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NestedMediaCards } from './nested-media-view'

type Cards = ComponentProps<typeof NestedMediaCards<string>>

/** A one-row List; `compactList` is what a narrow window reports. */
function list(compactList: boolean, props: Partial<Cards> = {}) {
  return renderToStaticMarkup(
    <NestedMediaCards<string>
      window={{
        slots: [{ index: 0, item: 'Paper Moons' }],
        total: 1,
        padTop: 0,
        height: 48,
        rowHeight: 48,
        columns: 1,
        density: 'standard',
        gap: 0,
        compactList,
        scroller: () => undefined,
        onScroll: () => undefined,
      }}
      view="list"
      mediaType="album"
      label="Albums"
      renderItem={(item) => (
        <div className="ds-row">
          <span className="ds-row-meta">{item}</span>
        </div>
      )}
      head={<span>Column labels</span>}
      {...props}
    />,
  )
}

test('collection and creator lists keep full rows and no labels at any width', () => {
  // A phone or narrow drawer makes the window compact; only Browse lists follow it.
  for (const compactList of [true, false]) {
    const html = list(compactList)
    assert.doesNotMatch(html, /data-compact/)
    assert.doesNotMatch(html, /bi-listhead|Column labels/)
    assert.match(html, /class="ds-row-meta">Paper Moons</)
  }
})

test('a Browse list is compact where the window is, and shows its labels elsewhere', () => {
  const narrow = list(true, { browseList: true })
  assert.match(narrow, /data-compact=""/)
  assert.doesNotMatch(narrow, /bi-listhead/)
  const wide = list(false, { browseList: true })
  assert.doesNotMatch(wide, /data-compact/)
  assert.match(
    wide,
    /<div class="bi-listhead"><span>Column labels<\/span><\/div>/,
  )
})
