import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import AlbumTitle from './album-title'
import ServiceIconLinks, {
  AlbumSpotifyLink,
  FilteredProviderLinks,
  serviceLinks,
} from './service-icon-links'
import DetailProviderLinks from './detail-provider-links'
import {
  albumBrowseFields,
  filmBrowseFields,
  selectedBrowseProviders,
} from '@repo/schemas/browse'
import { albumSpotifyDestination } from '../utils/album-links'
import { providerLogoUrl } from '../utils/provider-logos'
import { mediaBrowseLinkCandidates } from '../utils/media-browse-links'
import type { FilmListItem } from '@repo/schemas/media'

const album = {
  title: 'Fixture album',
  spotifyUrl: 'https://open.spotify.com/album/1234567890ABCDEFGHIJKL',
  providerReferences: [],
  links: [
    {
      provider: 'search',
      label: 'Spotify result',
      url: 'https://open.spotify.com/album/1234567890ABCDEFGHIJKL',
    },
    {
      provider: 'lastfm',
      label: 'Last.fm',
      url: 'https://www.last.fm/music/Fixture/Album',
    },
  ],
}

test('an album has one compact Spotify service link beside its local title', () => {
  const html = renderToStaticMarkup(
    <>
      <AlbumTitle item={album} onOpenDetails={() => {}} />
      <AlbumSpotifyLink item={album} />
      <ServiceIconLinks
        links={album.links}
        hideSpotify={Boolean(albumSpotifyDestination(album))}
      />
    </>,
  )
  assert.equal(
    (html.match(/href="https:\/\/open.spotify.com/g) ?? []).length,
    1,
  )
  assert.match(html, /Open details for Fixture album/)
  assert.match(html, /Open Spotify \(opens in a new tab\)/)
  assert.match(html, /Open Last.fm/)
})

test('detail service links still include Spotify by default', () => {
  const html = renderToStaticMarkup(<ServiceIconLinks links={album.links} />)
  assert.match(html, /Open Spotify/)
  assert.match(html, /Open Last.fm/)
})

test('included and required filters link once per service in selection order', () => {
  const providers = selectedBrowseProviders([
    { field: 'provider', value: 'Serply', mode: 'required' },
    { field: 'provider', value: 'spotify' },
    { field: 'provider', value: 'serply' },
    { field: 'provider', value: 'lastfm', mode: 'exclude' },
    { field: 'genre', value: 'discogs' },
  ])
  const url = 'https://rateyourmusic.com/release/album/example/record/'
  const links = [
    ...album.links,
    { provider: 'serply', label: 'Rate Your Music', url },
  ]
  const html = renderToStaticMarkup(
    <FilteredProviderLinks
      providers={providers}
      links={links}
      itemTitle={album.title}
    />,
  )
  assert.deepEqual(providers, ['serply', 'spotify'])
  assert.match(
    html,
    /Open on RYM: Fixture album.*Open on Spotify: Fixture album/,
  )
  assert.equal(html.match(/<a /g)?.length, 2)
  assert.doesNotMatch(html, /last\.fm/i)
})

test('a missing, unsafe or homepage-only destination leaves no shortcut', () => {
  const links = [
    { provider: 'discogs', label: 'Discogs', url: 'https://www.discogs.com/' },
    {
      provider: 'discogs',
      label: 'Discogs',
      url: 'https://discogs.invalid/release/1',
    },
    { provider: 'discogs', label: 'Discogs', url: 'javascript:void(0)' },
  ]
  assert.equal(
    renderToStaticMarkup(
      <FilteredProviderLinks
        providers={['discogs']}
        links={links}
        itemTitle={album.title}
        place="tile"
      />,
    ),
    '',
  )
})

test('the current release identifier takes precedence over a stale saved link', () => {
  const candidates = mediaBrowseLinkCandidates({
    mediaType: 'album',
    spotifyUrl: null,
    links: [
      {
        provider: 'discogs',
        label: 'Discogs',
        url: 'https://www.discogs.com/master/444',
      },
    ],
    providerReferences: [
      {
        provider: 'discogs',
        referenceType: 'master',
        externalId: '555',
        isPrimary: false,
        metadata: null,
      },
      {
        provider: 'discogs',
        referenceType: 'release',
        externalId: '123',
        isPrimary: true,
        metadata: null,
      },
    ],
  })
  assert.deepEqual(
    serviceLinks(candidates, { providers: ['discogs'] }).map(({ url }) => url),
    ['https://www.discogs.com/release/123'],
  )
})

test('IMDb Watchlist uses the accepted film and skips rejected IDs even in saved links', () => {
  const blocked = {
    provider: 'omdb',
    referenceType: 'imdb',
    externalId: 'tt1000000',
    isPrimary: true,
    metadata: { rejected: true },
  }
  const film = {
    mediaType: 'film',
    providerReferences: [blocked],
    links: [
      {
        provider: 'omdb',
        label: 'IMDb',
        url: 'https://imdb.com/title/tt1000000/?ref_=fixture',
      },
    ],
  } satisfies Pick<FilmListItem, 'mediaType' | 'providerReferences' | 'links'>
  const rejected = mediaBrowseLinkCandidates(film)
  assert.deepEqual(serviceLinks(rejected, { providers: ['omdb'] }), [])
  const accepted = mediaBrowseLinkCandidates({
    ...film,
    providerReferences: [
      ...film.providerReferences,
      {
        ...blocked,
        provider: 'imdb-watchlist',
        externalId: 'tt1000001',
        metadata: null,
      },
    ],
  })
  assert.deepEqual(
    serviceLinks(accepted, { providers: ['imdb-watchlist'] }).map(
      ({ url }) => url,
    ),
    ['https://www.imdb.com/title/tt1000001/'],
  )
})

test('the provider group displays rated and unrated services together and omits the title Spotify icon', () => {
  const links = [
    ...album.links,
    {
      provider: 'rym',
      label: 'RYM',
      url: 'https://rateyourmusic.com/release/album/example/record/',
    },
  ]
  const html = renderToStaticMarkup(
    <>
      <AlbumTitle item={album} />
      <AlbumSpotifyLink item={album} />
      <DetailProviderLinks
        fields={albumBrowseFields}
        values={{ ratingRymValue: 3.65 }}
        links={links}
        spotifyUrl={album.spotifyUrl}
        hideSpotify={Boolean(albumSpotifyDestination(album))}
      />
    </>,
  )
  assert.equal(
    (html.match(/href="https:\/\/open.spotify.com/g) ?? []).length,
    1,
  )
  assert.match(
    html,
    /class="ds-ratings"[^>]*aria-label="Provider ratings and links"[^>]*>.*RYM rating: 3\.65.*Open Last.fm/,
  )
  // The RYM rating opens RYM, and RYM keeps its logo link beside the others.
  assert.equal(
    (html.match(/href="https:\/\/rateyourmusic.com/g) ?? []).length,
    2,
  )
  assert.match(html, /aria-label="Open RYM \(opens in a new tab\)"/)
})

test('compact provider groups preserve links for providers whose rating is only shown in details', () => {
  const html = renderToStaticMarkup(
    <DetailProviderLinks
      fields={filmBrowseFields}
      values={{ ratingTmdb: 7.4 }}
      links={[
        {
          provider: 'tmdb',
          label: 'TMDb',
          url: 'https://www.themoviedb.org/movie/1234',
        },
      ]}
      context="table"
    />,
  )
  assert.match(html, /aria-label="Open TMDb \(opens in a new tab\)"/)
})

test('a non-album Spotify link retains its icon and local title navigation', () => {
  const item = {
    ...album,
    spotifyUrl: null,
    links: [
      {
        provider: 'spotify',
        label: 'Spotify',
        url: 'https://open.spotify.com/artist/1234567890ABCDEFGHIJKL',
      },
    ],
  }
  const html = renderToStaticMarkup(
    <>
      <AlbumTitle item={item} onOpenDetails={() => {}} />
      <ServiceIconLinks
        links={item.links}
        hideSpotify={Boolean(albumSpotifyDestination(item))}
      />
    </>,
  )
  assert.match(html, /<button/)
  assert.match(html, /Open details for Fixture album/)
  assert.match(html, /Open Spotify/)
})

test('a TIDAL link is named TIDAL and drawn with the TIDAL mark', () => {
  const tidal = 'https://tidal.com/browse/album/100001'
  assert.equal(providerLogoUrl('tidal'), '/icons/logos/tidal.svg')
  assert.deepEqual(
    serviceLinks([{ provider: 'fixture', label: 'Fixture', url: tidal }]),
    [{ provider: 'tidal', label: 'TIDAL', url: tidal }],
  )
  const html = renderToStaticMarkup(
    <ServiceIconLinks
      links={[{ provider: 'tidal', label: 'TIDAL', url: tidal }]}
    />,
  )
  assert.match(html, /aria-label="Open TIDAL \(opens in a new tab\)"/)
  assert.match(html, /--ds-logo:url\(&quot;\/icons\/logos\/tidal\.svg&quot;\)/)
})

test('a trailer is its own YouTube logo after the service logos', () => {
  const html = renderToStaticMarkup(
    <ServiceIconLinks
      links={[
        {
          provider: 'youtube',
          label: 'YouTube',
          url: 'https://www.youtube.com/channel/UCfixture',
        },
      ]}
      itemTitle="Fixture film"
      trailerUrl="https://www.youtube.com/watch?v=Abc_123-xyz"
    />,
  )
  assert.match(
    html,
    /aria-label="Open on YouTube: Fixture film \(opens in a new tab\)".*href="https:\/\/www.youtube.com\/watch\?v=Abc_123-xyz"[^>]*aria-label="Watch trailer on YouTube: Fixture film \(opens in a new tab\)"/,
  )
  const logo = providerLogoUrl('youtube')
  assert.ok(logo)
  assert.equal(html.split(logo).length - 1, 2)
  assert.equal(
    renderToStaticMarkup(
      <ServiceIconLinks trailerUrl="https://youtu.be/Abc_123-xyz" />,
    ).match(/<a /g)?.length,
    1,
  )
  assert.equal(
    renderToStaticMarkup(<ServiceIconLinks trailerUrl="javascript:alert(1)" />),
    '',
  )
})
