import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeviceStoreState } from './device-store-setting'

test('the fill shows a progress bar only when its total is known', () => {
  const withTotal = renderToStaticMarkup(
    <DeviceStoreState
      setting="on"
      status={{ state: 'filling', rows: 120_000, total: 275_000 }}
    />,
  )
  assert.match(withTotal, /role="progressbar"/)
  assert.match(withTotal, /aria-valuenow="120000"/)
  assert.match(withTotal, /aria-valuemax="275000"/)
  assert.match(withTotal, />44%</)

  const withoutTotal = renderToStaticMarkup(
    <DeviceStoreState
      setting="on"
      status={{ state: 'filling', rows: 120_000, total: null }}
    />,
  )
  assert.doesNotMatch(withoutTotal, /progressbar/)
  assert.match(withoutTotal, /Filling: 120,000 rows saved\./)
})

test('saved rows above the total fill the bar without passing it', () => {
  const html = renderToStaticMarkup(
    <DeviceStoreState
      setting="on"
      status={{ state: 'filling', rows: 300, total: 200 }}
    />,
  )
  assert.match(html, /aria-valuemax="300"/)
  assert.match(html, />100%</)
})

test('a failed fill keeps its progress bar and offers Retry', () => {
  const html = renderToStaticMarkup(
    <DeviceStoreState
      setting="on"
      status={{
        state: 'error',
        error: 'unreachable',
        fill: { rows: 120_000, total: 275_000 },
      }}
    />,
  )
  assert.match(html, /role="progressbar"/)
  assert.match(html, />Retry</)

  const withoutFigures = renderToStaticMarkup(
    <DeviceStoreState
      setting="on"
      status={{ state: 'error', error: 'unreachable' }}
    />,
  )
  assert.doesNotMatch(withoutFigures, /progressbar/)
  assert.match(withoutFigures, />Retry</)
})

test('with the setting off no fill progress shows', () => {
  const html = renderToStaticMarkup(
    <DeviceStoreState
      setting="off"
      status={{ state: 'filling', rows: 120_000, total: 275_000 }}
    />,
  )
  assert.doesNotMatch(html, /progressbar/)
})
