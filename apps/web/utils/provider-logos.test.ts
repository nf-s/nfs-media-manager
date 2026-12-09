import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { providerLogoUrl } from './provider-logos'

test('every built-in provider and linked service has a local logo file', () => {
  for (const id of [
    // Providers listed on Providers and Jobs.
    'discogs',
    'google-custom-search',
    'groundsocial',
    'imdb-personal',
    'nfo',
    'lastfm',
    'mdblist',
    'metacritic',
    'musicbrainz',
    'musicbrainz-core',
    'nts',
    'omdb',
    'rinse',
    'serply',
    'social-fetch',
    'sonos',
    'sonovault',
    'soundcharts',
    'spotify',
    'lotradio',
    'tidal',
    'tmdb',
    'youtube',
    // Services an item links to.
    'applemusic',
    'apple-music',
    'bandcamp',
    'beatport',
    'deezer',
    'rym',
  ]) {
    const logo = providerLogoUrl(id)
    assert.ok(logo, `${id} has a logo`)
    assert.ok(
      existsSync(new URL(`../public${logo}`, import.meta.url)),
      `${id}: ${logo} exists`,
    )
  }
})

test('a provider without a logo falls back to the globe, or its plugin icon', () => {
  assert.equal(providerLogoUrl('legacy-record'), undefined)
  const icon = 'data:image/png;base64,AAAA'
  assert.equal(providerLogoUrl('fixture', icon), icon)
})
