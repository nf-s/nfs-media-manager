import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Card } from '@repo/ui/components/ds/card'
import { RowValue } from '@repo/ui/components/ds/list-row'
import { ScrobbleShare, scrobbleMeter } from './listening-meters'

test('a row keeps the count, then measures it against the full result', () => {
  const row = renderToStaticMarkup(
    <RowValue kind="num" meter={scrobbleMeter(1, 4)}>
      1
    </RowValue>,
  )
  assert.match(row, /class="ds-w-num" data-meter="">1<span role="meter"/)
  assert.match(row, /aria-valuemin="0" aria-valuemax="4" aria-valuenow="1"/)
  assert.match(row, /aria-valuetext="1 scrobble, most played track 4"/)
  assert.match(row, /<span class="ds-meter"><i style="width:25%"/)
  assert.doesNotMatch(row, /<div/)
})

test('card metadata and tags stay on either side of the meter', () => {
  const html = renderToStaticMarkup(
    <Card
      art={<div className="ds-art" />}
      title="Title"
      by="Artist"
      meta={<span>5 scrobbles</span>}
      meter={scrobbleMeter(5, 10, 'album')}
      tags={<span>Tags</span>}
    />,
  )
  assert.match(html, /class="ds-card" data-meter=""/)
  assert.match(html, /5 scrobbles<\/span><\/span><span role="meter"/)
  assert.match(html, /most played album 10.*width:50%.*>Tags</)
})

test('missing or inconsistent measurements reserve no space and zero is explicit', () => {
  for (const meter of [
    scrobbleMeter(undefined, 12),
    scrobbleMeter(2, undefined),
    scrobbleMeter(2, 1),
  ]) {
    assert.equal(meter, null)
    assert.equal(
      renderToStaticMarkup(
        <RowValue kind="num" meter={meter}>
          2
        </RowValue>,
      ),
      '<span class="ds-w-num">2</span>',
    )
  }
  const zero = renderToStaticMarkup(scrobbleMeter(0, 0, 'artist'))
  assert.match(zero, /role="img" aria-label="No artists played".*width:0%/)
  assert.doesNotMatch(zero, /aria-valuemax="0"|NaN/)
  const table = renderToStaticMarkup(
    <ScrobbleShare count={0} most={3} kind="artist" />,
  )
  assert.match(table, /0 scrobbles, most played artist 3/)
})
