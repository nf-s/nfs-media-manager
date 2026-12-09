import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BrowseFilter } from '@repo/schemas/browse'
import { BrowseFilterMenu, browseFilterMenuItems } from './browse-filter-menu'

const filter: BrowseFilter = {
  field: 'playlist',
  value: 'Synthetic mix',
  mode: 'required',
}
const show = { label: 'Show in Tracks', href: '/tracks?filters=fixture' }

test('the filter button opens Show in Tracks and Add as filter', () => {
  const html = renderToStaticMarkup(
    <BrowseFilterMenu show={show} filter={filter} addFilter={() => {}} />,
  )
  assert.match(
    html,
    /<button class="ds-btn" data-variant="ghost" data-size="xs" data-icon="" type="button" aria-label="Filter options" title="Filter options" aria-haspopup="menu"/,
  )
  assert.match(
    html,
    /<a role="menuitem" class="ds-menu-item" href="\/tracks\?filters=fixture">Show in Tracks<\/a>/,
  )
  assert.match(
    html,
    /<button type="button" role="menuitem" class="ds-menu-item">Add as filter<\/button>/,
  )
  assert.ok(html.indexOf('Show in Tracks') < html.indexOf('Add as filter'))
  // Placed beside its button as the header's More menu is, not where the
  // browser's own popover margins would centre it.
  assert.match(
    html,
    /<div id="[^"]+" popover="auto" role="menu" aria-label="Filter options" class="ds-pop dtl-more-pop">/,
  )
})

test('Add as filter adds the given filter and is offered only with a Browse behind', () => {
  const addFilter = mock.fn((value: BrowseFilter) => value)
  const items = browseFilterMenuItems({ show, filter, addFilter })
  assert.deepEqual(
    items.map((item) => item.label),
    ['Show in Tracks', 'Add as filter'],
  )
  const add = items[1]
  assert.ok(add && 'onSelect' in add)
  add.onSelect()
  assert.deepEqual(
    addFilter.mock.calls.map((call) => call.arguments),
    [[filter]],
  )
  assert.deepEqual(
    browseFilterMenuItems({ show, filter }).map((item) => item.label),
    ['Show in Tracks'],
  )
})

test('the button is left out when it has nothing to offer', () => {
  assert.equal(renderToStaticMarkup(<BrowseFilterMenu filter={filter} />), '')
  const html = renderToStaticMarkup(
    <BrowseFilterMenu filter={filter} addFilter={() => {}} />,
  )
  assert.match(html, /Add as filter/)
  assert.doesNotMatch(html, /Show in/)
})
