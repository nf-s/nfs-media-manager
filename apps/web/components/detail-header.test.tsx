import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { PlayHeaderButtons } from '@repo/ui/components/ds/play'

const play = (
  <PlayHeaderButtons
    title="Synthetic album"
    onPlay={() => undefined}
    onQueue={() => undefined}
  />
)

test('the artwork sits beside the text and one action row starts with the play pair', () => {
  const html = renderToStaticMarkup(
    <DetailHeader
      art={<span className="ds-art" />}
      kind="Album"
      title="Synthetic album"
      facts={['2019', '11 tracks']}
      play={play}
      links={<span className="service-links">logos</span>}
      actions={
        <>
          <button type="button">Add to playlist</button>
          <DetailActionsSpacer />
          <button type="button">More</button>
        </>
      }
    />,
  )
  // Artwork, then the text column, then the action row across the header.
  assert.match(
    html,
    /^<header class="ds-detail-head"><div class="ds-detail-art"><span class="ds-art"><\/span><\/div><div class="ds-detail-text"><div class="ds-kicker">Album<\/div>/,
  )
  const facts = html.indexOf('class="ds-detail-facts"')
  const links = html.indexOf('class="ds-detail-links"')
  const actions = html.indexOf('<div class="ds-detail-actions">')
  assert.ok(facts > 0 && links > facts && actions > links)
  // The row is outside the text column: Play, Add to queue, Add to playlist,
  // then More last.
  assert.match(
    html,
    /<\/div><\/div><div class="ds-detail-actions"><button[^>]*aria-label="Play Synthetic album">/,
  )
  const row = html.slice(actions)
  const order = [
    'aria-label="Play Synthetic album"',
    'aria-label="Add Synthetic album to queue"',
    '>Add to playlist<',
    'class="ds-spacer"',
    '>More<',
  ].map((needle) => row.indexOf(needle))
  assert.ok(order.every((at, index) => at > (order[index - 1] ?? -1)))
  // Queue is a square icon button named for its item.
  assert.match(
    row,
    /<button class="ds-btn" data-size="md" data-icon="" title="Add to queue" aria-label="Add Synthetic album to queue">/,
  )
})

test('without artwork the header is one column, and no actions leave no row', () => {
  const bare = renderToStaticMarkup(
    <DetailHeader kind="Track" title="Synthetic track" play={play} />,
  )
  assert.match(bare, /data-art="none"/)
  assert.doesNotMatch(bare, /ds-detail-art"/)
  assert.match(
    bare,
    /<div class="ds-detail-actions"><button[^>]*aria-label="Play Synthetic album"/,
  )
  const quiet = renderToStaticMarkup(
    <DetailHeader
      art={<span className="ds-art" />}
      kind="Person"
      title="Synthetic person"
    />,
  )
  assert.doesNotMatch(quiet, /ds-detail-actions|ds-detail-links/)
})

test('headline figures follow the facts on the same line', () => {
  const html = renderToStaticMarkup(
    <DetailHeader
      kind="Album"
      title="Synthetic album"
      facts={['11 tracks']}
      figures={[
        {
          label: 'scrobbles',
          value: '412',
          open: {
            href: '/albums/synthetic?tab=listening',
            label: 'Open Listening',
            onOpen: () => undefined,
          },
        },
        {
          label: 'Rate Your Music',
          value: '3.71',
          labelFirst: true,
          href: 'https://example.com/album',
          title: 'RYM rating: 3.71 out of 5.',
        },
        { label: 'last played', value: '2 Dec 2026', labelFirst: true },
      ]}
    />,
  )
  const facts = html.slice(html.indexOf('class="ds-detail-facts"'))
  assert.match(facts, /^class="ds-detail-facts"><span>11 tracks<\/span>/)
  // Scrobbles is a link to the Listening tab, value first.
  assert.match(
    facts,
    /<a class="ds-fact-figure" data-workspace-href="\/albums\/synthetic\?tab=listening" data-workspace-label="Open Listening"[^>]*href="\/albums\/synthetic\?tab=listening"[^>]*>412 scrobbles<\/a>/,
  )
  // A rating opens its page in a new tab, its label first.
  assert.match(
    facts,
    /<a class="ds-fact-figure"[^>]*href="https:\/\/example.com\/album" target="_blank"[^>]*>Rate Your Music 3.71<\/a>/,
  )
  // A date leads with its label, capitalised.
  assert.match(
    facts,
    /<span class="ds-fact-figure">Last played 2 Dec 2026<\/span>/,
  )
})

test('a provider mark is its logo in grey, or a globe without one', () => {
  assert.equal(
    renderToStaticMarkup(
      <ProviderMark name="Spotify" src="/icons/services/spotify.svg" />,
    ),
    '<span class="ds-logo" style="--ds-logo:url(&quot;/icons/services/spotify.svg&quot;)" role="img" aria-label="Spotify" title="Spotify"></span>',
  )
  const hidden = renderToStaticMarkup(
    <ProviderMark
      name="Last.fm"
      src="/icons/logos/lastfm.png"
      size="sm"
      hidden
    />,
  )
  assert.match(hidden, /data-size="sm"/)
  assert.match(hidden, /aria-hidden="true"/)
  assert.doesNotMatch(hidden, /role=|aria-label=|title=/)
  const globe = renderToStaticMarkup(<ProviderMark name="Fixture provider" />)
  assert.match(
    globe,
    /^<span class="ds-logo" data-none="" role="img" aria-label="Fixture provider" title="Fixture provider"><svg/,
  )
  assert.doesNotMatch(globe, /--ds-logo/)
})
