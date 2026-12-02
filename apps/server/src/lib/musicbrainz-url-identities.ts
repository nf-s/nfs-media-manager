import { albumLink } from '@/lib/music-provider-discoveries'
import { lastFmArtistUrl } from '@/plugins/builtin/lastfm-artist-recordings'

export const musicBrainzUrlServices = [
  'allmusic',
  'amazon',
  'amazonmusic',
  'anghami',
  'applemusic',
  'archive',
  'audiomack',
  'bandcamp',
  'bandsintown',
  'beatport',
  'bleep',
  'bluesky',
  'bnf',
  'boomkat',
  'dailymotion',
  'deezer',
  'discogs',
  'dnb',
  'facebook',
  'genius',
  'imdb',
  'imslp',
  'instagram',
  'isni',
  'jamendo',
  'junodownload',
  'kkbox',
  'lastfm',
  'loc',
  'melon',
  'metalarchives',
  'mixcloud',
  'mora',
  'musicbrainz',
  'musixmatch',
  'myspace',
  'napster',
  'openlibrary',
  'ototoy',
  'patreon',
  'qobuz',
  'residentadvisor',
  'rym',
  'secondhandsongs',
  'setlistfm',
  'songkick',
  'soundcloud',
  'spotify',
  'threads',
  'tidal',
  'tiktok',
  'traxsource',
  'twitch',
  'twitter',
  'vgmdb',
  'viaf',
  'vimeo',
  'whosampled',
  'wikidata',
  'wikipedia',
  'worldcat',
  'yandexmusic',
  'youtube',
  'youtubemusic',
] as const

export type MusicBrainzUrlService = (typeof musicBrainzUrlServices)[number]

export type MusicBrainzUrlIdentity = {
  service: MusicBrainzUrlService
  kind: string
  value: string
}

type Match = {
  id: string
  host: string
  groups: Readonly<Record<string, string | undefined>>
}

type Pattern = {
  path: RegExp
  kind: string | Readonly<Record<string, string>>
  service?: MusicBrainzUrlService
  query?: string
  id?: RegExp
  value?: (match: Match) => string | undefined
}

type AlbumAddress = {
  host: string
  path: RegExp
  kind?: string
  trailingSlash?: true
}

type Family = {
  service: MusicBrainzUrlService
  hosts?: readonly string[]
  suffixes?: readonly string[]
  urlHost?: string
  lowercase?: true
  album?: AlbumAddress
  patterns: readonly Pattern[]
}

const amazonDomains = [
  'ae',
  'ca',
  'cn',
  'co.jp',
  'co.uk',
  'com',
  'com.au',
  'com.be',
  'com.br',
  'com.mx',
  'com.tr',
  'de',
  'eg',
  'es',
  'fr',
  'in',
  'it',
  'jp',
  'nl',
  'pl',
  'sa',
  'se',
  'sg',
]
const asin = String.raw`(?<id>B[0-9A-Z]{9}|\d{9}[\dX])`
const lower = ({ id }: Match) => id.toLowerCase()
const lowerUrl =
  (origin: string) =>
  ({ id }: Match) =>
    `${origin}/${id.toLowerCase()}`
const notReserved = (words: readonly string[]) =>
  `(?!(?:${words.join('|')})(?:/|$))`

function mediaWikiTitle(raw: string) {
  try {
    const title = decodeURIComponent(raw).replaceAll(' ', '_')
    return title ? title.charAt(0).toUpperCase() + title.slice(1) : undefined
  } catch {
    return undefined
  }
}

function wikipediaArticle({ id, host }: Match) {
  const language = /^([a-z][a-z-]*)\.(?:m\.)?wikipedia\.org$/.exec(host)?.[1]
  const title = mediaWikiTitle(id)
  return language && language !== 'www' && title
    ? `${language}:${title}`
    : undefined
}

function imslpPage({ id }: Match) {
  const title = mediaWikiTitle(id)
  return title && !/^(?!Category:)[^:]*:/.test(title) ? title : undefined
}

const soundcloudUser = notReserved([
  'search',
  'tags',
  'discover',
  'stream',
  'you',
  'charts',
  'upload',
  'pages',
  'terms-of-use',
  'settings',
  'messages',
  'notifications',
  'jobs',
  'popular',
  'people',
  'mobile',
  'for',
  'premium',
  'pro',
  'artists',
  'imprint',
  'connect',
  'signin',
  'logout',
  'login',
  'feed',
])
const mixcloudUser = notReserved([
  'discover',
  'upload',
  'search',
  'categories',
  'select',
  'live',
  'about',
  'pro',
  'settings',
  'dashboard',
  'developers',
  'tag',
  'for',
  'privacy',
  'terms',
  'login',
  'signup',
  'notifications',
  'messages',
])
const whosampledArtist = notReserved([
  'album',
  'search',
  'genre',
  'sample',
  'cover',
  'remix',
  'browse',
  'news',
  'about',
  'contact',
  'discover',
  'login',
  'register',
  'user',
  'ajax',
  'static',
  'tv',
  'movie',
  'game',
])
const youtubeChannelUrl = lowerUrl('https://youtube.com')
const youtubeVideo: Pattern = {
  path: /^\/watch$/,
  kind: 'video',
  query: 'v',
  id: /^[\w-]{11}$/,
}
const youtubePlaylist: Pattern = {
  path: /^\/playlist$/,
  kind: 'playlist',
  query: 'list',
  id: /^[\w-]{2,}$/,
}

const families: readonly Family[] = [
  {
    service: 'spotify',
    hosts: ['open.spotify.com', 'play.spotify.com'],
    album: {
      host: 'open.spotify.com',
      path: /^(?:\/intl-[a-z-]+)?(?<album>\/album\/[^/]+)$/,
      kind: 'album',
    },
    patterns: [
      {
        path: /^(?:\/intl-[a-z-]+)?\/(?<kind>artist|track)\/(?<id>[A-Za-z0-9]{22})$/,
        kind: { artist: 'artist', track: 'track' },
      },
    ],
  },
  {
    service: 'applemusic',
    hosts: [
      'music.apple.com',
      'beta.music.apple.com',
      'geo.music.apple.com',
      'classical.music.apple.com',
      'itunes.apple.com',
      'geo.itunes.apple.com',
    ],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/album\/(?:[^/]+\/)?(?:id)?\d+$/,
        kind: 'track',
        query: 'i',
        id: /^\d+$/,
      },
      {
        path: /^(?:\/[a-z]{2})?\/(?<kind>album|artist|author|song|music-video|label)\/(?:[^/]+\/)?(?:id)?(?<id>\d+)$/,
        kind: {
          album: 'album',
          artist: 'artist',
          author: 'artist',
          song: 'track',
          'music-video': 'video',
          label: 'label',
        },
      },
    ],
  },
  {
    service: 'deezer',
    hosts: ['deezer.com', 'www.deezer.com'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/(?<kind>album|artist|track)\/(?<id>\d+)$/,
        kind: { album: 'album', artist: 'artist', track: 'track' },
      },
    ],
  },
  {
    service: 'tidal',
    hosts: [
      'tidal.com',
      'www.tidal.com',
      'listen.tidal.com',
      'desktop.tidal.com',
    ],
    album: {
      host: 'tidal.com',
      path: /^(?:\/[a-z]{2})?(?:\/browse)?(?<album>\/album\/\d+)$/,
      kind: 'album',
    },
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?(?:\/browse)?\/album\/\d+\/track\/(?<id>\d+)$/,
        kind: 'track',
      },
      {
        path: /^(?:\/[a-z]{2})?(?:\/browse)?\/(?<kind>artist|track|video)\/(?<id>\d+)$/,
        kind: { artist: 'artist', track: 'track', video: 'video' },
      },
    ],
  },
  {
    service: 'discogs',
    hosts: ['discogs.com', 'www.discogs.com'],
    album: {
      host: 'www.discogs.com',
      path: /^(?:\/[a-z]{2}(?:_[A-Z]{2})?)?(?<album>\/(?:master|release)\/\d+(?:-[^/]*)?)$/,
    },
    patterns: [
      {
        path: /^(?:\/[a-z]{2}(?:_[A-Z]{2})?)?\/(?<kind>artist|label)\/(?<id>\d+)(?:-[^/]*)?$/,
        kind: { artist: 'artist', label: 'label' },
      },
    ],
  },
  {
    service: 'musicbrainz',
    hosts: ['musicbrainz.org', 'beta.musicbrainz.org'],
    album: {
      host: 'musicbrainz.org',
      path: /^(?<album>\/(?:release|release-group)\/[^/]+)$/,
    },
    patterns: [],
  },
  {
    service: 'lastfm',
    hosts: ['last.fm', 'www.last.fm', 'm.last.fm', 'cn.last.fm'],
    album: {
      host: 'www.last.fm',
      path: /^(?:\/[a-z]{2})?(?<album>\/music\/[^/+][^/]*\/[^/+_][^/]*)$/,
    },
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/music\/(?<id>[^/+][^/]*\/_\/[^/]+)$/,
        kind: 'track-url',
        value: ({ id }) => `https://www.last.fm/music/${id}`,
      },
      {
        path: /^(?:\/[a-z]{2})?\/music\/(?:\+noredirect\/)?(?<id>[^/+][^/]*)$/,
        kind: 'artist',
        value: ({ id }) =>
          lastFmArtistUrl(`https://www.last.fm/music/${id}`)?.url,
      },
    ],
  },
  {
    service: 'rym',
    hosts: ['rateyourmusic.com', 'www.rateyourmusic.com'],
    album: {
      host: 'rateyourmusic.com',
      path: /^(?<album>\/release\/[a-z-]+\/[^/]+\/[^/]+)$/,
      trailingSlash: true,
    },
    patterns: [
      {
        path: /^\/(?<kind>artist|label)\/[^/]+$/,
        kind: { artist: 'artist', label: 'label' },
      },
    ],
  },
  {
    service: 'bandcamp',
    suffixes: ['bandcamp.com'],
    patterns: [
      {
        path: /^\/(?<kind>album|track)\/[^/]+$/,
        kind: { album: 'album', track: 'track' },
      },
      { path: /^$/, kind: 'artist' },
    ],
  },
  {
    service: 'bandcamp',
    hosts: [
      'bandcamp.com',
      'www.bandcamp.com',
      'daily.bandcamp.com',
      'blog.bandcamp.com',
    ],
    patterns: [],
  },
  {
    service: 'youtube',
    hosts: [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'youtube-nocookie.com',
      'www.youtube-nocookie.com',
    ],
    patterns: [
      youtubeVideo,
      {
        path: /^\/(?:embed|shorts|live|v|e)\/(?<id>[\w-]{11})$/,
        kind: 'video',
      },
      youtubePlaylist,
      { path: /^\/channel\/(?<id>UC[\w-]{22})(?:\/[a-z]+)?$/, kind: 'channel' },
      {
        path: /^\/(?<id>@[^/]+|user\/[^/]+)(?:\/[a-z]+)?$/,
        kind: 'channel',
        value: youtubeChannelUrl,
      },
      {
        path: new RegExp(
          `^/(?:c/)?${notReserved(['watch', 'playlist', 'results', 'feed', 'embed', 'shorts', 'live', 'channel', 'user', 'c', 'v', 'e', 'redirect', 'attribution_link', 't', 'about', 'premium', 'music', 'gaming', 'kids', 'account', 'signin', 'logout', 'upload', 'hashtag', 'post', 'source', 'trending', 'ads', 'creators', 'yt', 'new', 'index', 'podcasts', 'courses', 'movies', 'show', 'playables'])}(?<id>[\\w.-]+)(?:/[a-z]+)?$`,
        ),
        kind: 'channel',
        value: youtubeChannelUrl,
      },
    ],
  },
  {
    service: 'youtube',
    hosts: ['youtu.be', 'www.youtu.be'],
    patterns: [{ path: /^\/(?<id>[\w-]{11})$/, kind: 'video' }],
  },
  {
    service: 'youtubemusic',
    hosts: ['music.youtube.com'],
    patterns: [
      { path: /^\/browse\/(?<id>MPREb_[\w-]+)$/, kind: 'album' },
      { ...youtubeVideo, service: 'youtube' },
      { ...youtubePlaylist, service: 'youtube' },
      {
        path: /^\/(?:channel|browse)\/(?<id>UC[\w-]{22})$/,
        kind: 'channel',
        service: 'youtube',
      },
      {
        path: /^\/(?<id>@[^/]+)$/,
        kind: 'channel',
        service: 'youtube',
        value: youtubeChannelUrl,
      },
    ],
  },
  {
    service: 'amazon',
    hosts: amazonDomains.flatMap((domain) => [
      `amazon.${domain}`,
      `www.amazon.${domain}`,
      `smile.amazon.${domain}`,
    ]),
    patterns: [
      { path: /^(?:\/[^/]+)?\/e\/(?<id>[A-Z0-9]{10})$/, kind: 'artist' },
      {
        path: new RegExp(
          `^(?:/[^/]+)?/(?:gp/product|gp/aw/d|dp|exec/obidos/ASIN|exec/obidos/tg/detail/-|o/ASIN)/${asin}(?:/.*)?$`,
        ),
        kind: 'product',
      },
    ],
  },
  {
    service: 'amazonmusic',
    hosts: amazonDomains.map((domain) => `music.amazon.${domain}`),
    patterns: [
      {
        path: new RegExp(`^/(?<kind>albums|artists|tracks)/${asin}$`),
        kind: { albums: 'album', artists: 'artist', tracks: 'track' },
      },
    ],
  },
  {
    service: 'beatport',
    hosts: [
      'beatport.com',
      'www.beatport.com',
      'classic.beatport.com',
      'pro.beatport.com',
    ],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/(?<kind>release|artist|label|track)\/[^/]+\/0*(?<id>[1-9]\d*)$/,
        kind: {
          release: 'release',
          artist: 'artist',
          label: 'label',
          track: 'track',
        },
      },
    ],
  },
  {
    service: 'soundcloud',
    hosts: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'],
    lowercase: true,
    patterns: [
      { path: new RegExp(`^/${soundcloudUser}[^/]+$`), kind: 'artist' },
      {
        path: new RegExp(`^/${soundcloudUser}[^/]+/sets/[^/]+$`),
        kind: 'playlist',
      },
      {
        path: new RegExp(
          `^/${soundcloudUser}[^/]+/${notReserved(['sets', 'tracks', 'albums', 'likes', 'followers', 'following', 'reposts', 'popular-tracks', 'comments', 'spotlight', 'toptracks', 'recommended'])}[^/]+$`,
        ),
        kind: 'track',
      },
    ],
  },
  {
    service: 'qobuz',
    hosts: ['qobuz.com', 'www.qobuz.com'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2}-[a-z]{2})?\/album\/[^/]+\/(?<id>[A-Za-z0-9]+)$/,
        kind: 'album',
        value: lower,
      },
      {
        path: /^(?:\/[a-z]{2}-[a-z]{2})?\/(?<kind>interpreter|label)\/[^/]+\/(?<id>\d+)$/,
        kind: { interpreter: 'artist', label: 'label' },
      },
    ],
  },
  {
    service: 'qobuz',
    hosts: ['open.qobuz.com', 'play.qobuz.com'],
    patterns: [
      {
        path: /^\/(?<kind>album|artist|track|label)\/(?<id>[A-Za-z0-9]+)$/,
        kind: {
          album: 'album',
          artist: 'artist',
          track: 'track',
          label: 'label',
        },
        value: lower,
      },
    ],
  },
  {
    service: 'bleep',
    hosts: ['bleep.com', 'www.bleep.com'],
    patterns: [
      {
        path: /^\/(?<kind>release|artist|label|track)\/(?<id>\d+)(?:-[^/]*)?$/,
        kind: {
          release: 'release',
          artist: 'artist',
          label: 'label',
          track: 'track',
        },
      },
    ],
  },
  {
    service: 'boomkat',
    hosts: ['boomkat.com', 'www.boomkat.com'],
    patterns: [
      {
        path: /^\/(?<kind>products|artists|labels)\/[^/]+$/,
        kind: { products: 'release', artists: 'artist', labels: 'label' },
      },
    ],
  },
  {
    service: 'allmusic',
    hosts: ['allmusic.com', 'www.allmusic.com'],
    patterns: [
      {
        path: /^\/(?:album\/release|album|artist|song|composition|performance)\/(?:[^/]*-)?(?<id>(?<kind>m[nwrtcq])\d+)(?:\/[^/]*)?$/,
        kind: {
          mn: 'artist',
          mw: 'album',
          mr: 'release',
          mt: 'track',
          mc: 'work',
          mq: 'performance',
        },
      },
    ],
  },
  {
    service: 'genius',
    hosts: ['genius.com', 'www.genius.com'],
    lowercase: true,
    patterns: [
      { path: /^\/artists\/[^/]+$/, kind: 'artist' },
      { path: /^\/albums\/[^/]+\/[^/]+$/, kind: 'album' },
      { path: /^\/[^/]+-lyrics$/, kind: 'track' },
    ],
  },
  {
    service: 'wikidata',
    hosts: ['wikidata.org', 'www.wikidata.org', 'm.wikidata.org'],
    patterns: [
      {
        path: /^\/(?:wiki|entity|wiki\/Special:EntityPage)\/(?<id>Q[1-9]\d*)$/,
        kind: 'entity',
      },
    ],
  },
  {
    service: 'viaf',
    hosts: ['viaf.org', 'www.viaf.org'],
    patterns: [{ path: /^(?:\/[a-z]{2})?\/viaf\/(?<id>\d+)$/, kind: 'entity' }],
  },
  {
    service: 'isni',
    hosts: ['isni.org', 'www.isni.org'],
    patterns: [{ path: /^\/(?:isni\/)?(?<id>\d{15}[\dX])$/, kind: 'entity' }],
  },
  {
    service: 'imdb',
    hosts: ['imdb.com', 'www.imdb.com', 'm.imdb.com'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/(?:name|title|company)\/(?<id>(?<kind>nm|tt|co)\d+)(?:\/.*)?$/,
        kind: { nm: 'person', tt: 'title', co: 'company' },
      },
    ],
  },
  {
    service: 'wikipedia',
    suffixes: ['wikipedia.org'],
    patterns: [
      { path: /^\/wiki\/(?<id>.+)$/, kind: 'article', value: wikipediaArticle },
    ],
  },
  {
    service: 'songkick',
    hosts: ['songkick.com', 'www.songkick.com'],
    patterns: [
      {
        path: /^\/(?<kind>artists|venues|concerts)\/(?<id>\d+)(?:-[^/]*)?$/,
        kind: { artists: 'artist', venues: 'venue', concerts: 'event' },
      },
    ],
  },
  {
    service: 'setlistfm',
    hosts: ['setlist.fm', 'www.setlist.fm'],
    patterns: [
      {
        path: /^\/(?<kind>setlists|venue)\/(?:[^/]*-)?(?<id>[0-9a-f]{4,8})\.html$/,
        kind: { setlists: 'artist', venue: 'venue' },
      },
      {
        path: /^\/setlist\/(?:[^/]+\/)+(?:[^/]*-)?(?<id>[0-9a-f]{4,8})\.html$/,
        kind: 'event',
      },
    ],
  },
  {
    service: 'musixmatch',
    hosts: ['musixmatch.com', 'www.musixmatch.com'],
    patterns: [
      { path: /^\/artist\/[^/]+$/, kind: 'artist' },
      { path: /^\/album\/[^/]+\/[^/]+$/, kind: 'album' },
      { path: /^\/lyrics\/[^/]+\/[^/]+$/, kind: 'track' },
    ],
  },
  {
    service: 'napster',
    hosts: [
      'napster.com',
      'www.napster.com',
      'us.napster.com',
      'app.napster.com',
      'play.napster.com',
      'web.napster.com',
    ],
    urlHost: 'napster.com',
    lowercase: true,
    patterns: [
      {
        path: /^(?:\/[^/]+)*\/(?<id>(?<kind>[Aa]rt|[Aa]lb|[Tt]ra)\.\d+)$/,
        kind: {
          art: 'artist',
          Art: 'artist',
          alb: 'album',
          Alb: 'album',
          tra: 'track',
          Tra: 'track',
        },
        value: lower,
      },
      { path: /^\/artist\/[^/.]+$/, kind: 'artist' },
      { path: /^\/artist\/[^/.]+\/album\/[^/.]+$/, kind: 'album' },
      {
        path: /^\/artist\/[^/.]+\/album\/[^/.]+\/track\/[^/.]+$/,
        kind: 'track',
      },
    ],
  },
  {
    service: 'anghami',
    hosts: ['anghami.com', 'www.anghami.com', 'play.anghami.com'],
    patterns: [
      {
        path: /^\/(?<kind>album|artist|song|video)\/(?<id>\d+)$/,
        kind: {
          album: 'album',
          artist: 'artist',
          song: 'track',
          video: 'video',
        },
      },
    ],
  },
  {
    service: 'audiomack',
    hosts: ['audiomack.com', 'www.audiomack.com'],
    lowercase: true,
    patterns: [
      {
        path: /^\/[^/]+\/(?<kind>album|song)\/[^/]+$/,
        kind: { album: 'album', song: 'track' },
      },
      {
        path: new RegExp(
          `^/${notReserved(['search', 'trending-now', 'songs', 'albums', 'playlists', 'world', 'dashboard', 'premium', 'about', 'login', 'join', 'upload', 'top-songs', 'top-albums', 'recent', 'charts', 'browse', 'embed', 'oauth', 'creators', 'artists', 'account', 'notifications', 'feed', 'library', 'podcasts', 'song', 'album', 'playlist'])}[^/]+$`,
        ),
        kind: 'artist',
      },
    ],
  },
  {
    service: 'junodownload',
    hosts: ['junodownload.com', 'www.junodownload.com'],
    patterns: [
      { path: /^\/products\/(?:[^/]+\/)?(?<id>\d+-\d+)$/, kind: 'release' },
      {
        path: /^\/(?<kind>artists|labels)\/[^/]+$/,
        kind: { artists: 'artist', labels: 'label' },
      },
    ],
  },
  {
    service: 'traxsource',
    hosts: ['traxsource.com', 'www.traxsource.com'],
    patterns: [
      {
        path: /^\/(?<kind>title|artist|label|track)\/(?<id>\d+)(?:\/[^/]*)?$/,
        kind: {
          title: 'release',
          artist: 'artist',
          label: 'label',
          track: 'track',
        },
      },
    ],
  },
  {
    service: 'melon',
    hosts: ['melon.com', 'www.melon.com', 'm2.melon.com'],
    patterns: [
      {
        path: /^\/album\/(?:detail|music)\.htm$/,
        kind: 'album',
        query: 'albumId',
        id: /^\d+$/,
      },
      {
        path: /^\/artist\/(?:timeline|detail|song|album|video|photo)\.htm$/,
        kind: 'artist',
        query: 'artistId',
        id: /^\d+$/,
      },
      {
        path: /^\/song\/detail\.htm$/,
        kind: 'track',
        query: 'songId',
        id: /^\d+$/,
      },
      {
        path: /^\/video\/detail2?\.htm$/,
        kind: 'video',
        query: 'mvId',
        id: /^\d+$/,
      },
    ],
  },
  {
    service: 'mora',
    hosts: ['mora.jp', 'www.mora.jp'],
    patterns: [
      { path: /^\/artist\/(?<id>\d+)$/, kind: 'artist' },
      {
        path: /^\/package\/(?<package>\d+\/[\w-]+)$/,
        kind: 'track',
        query: 'trackMaterialNo',
        id: /^\d+$/,
        value: ({ id, groups }) =>
          groups.package ? `${groups.package}/${id}` : undefined,
      },
      { path: /^\/package\/(?<id>\d+\/[\w-]+)$/, kind: 'album' },
    ],
  },
  {
    service: 'ototoy',
    hosts: ['ototoy.jp', 'www.ototoy.jp'],
    patterns: [
      {
        path: /^\/_\/default\/(?<kind>p|a)\/(?<id>\d+)$/,
        kind: { p: 'album', a: 'artist' },
      },
      { path: /^\/labels\/(?<id>\d+)$/, kind: 'label' },
    ],
  },
  {
    service: 'kkbox',
    hosts: ['kkbox.com', 'www.kkbox.com'],
    patterns: [
      {
        path: /^\/[a-z]{2}\/(?:[a-z]{2}\/)?(?<kind>artist|album|song)\/(?<id>[\w.-]+?)(?:\.html)?$/,
        kind: { artist: 'artist', album: 'album', song: 'track' },
      },
    ],
  },
  {
    service: 'yandexmusic',
    hosts: ['com', 'ru', 'by', 'kz', 'uz'].map(
      (domain) => `music.yandex.${domain}`,
    ),
    patterns: [
      { path: /^\/album\/\d+\/track\/(?<id>\d+)$/, kind: 'track' },
      {
        path: /^\/(?<kind>album|artist|label|track)\/(?<id>\d+)$/,
        kind: {
          album: 'album',
          artist: 'artist',
          label: 'label',
          track: 'track',
        },
      },
    ],
  },
  {
    service: 'jamendo',
    hosts: ['jamendo.com', 'www.jamendo.com'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/(?<kind>album|artist|track)\/(?<id>\d+)(?:\/[^/]*)?$/,
        kind: { album: 'album', artist: 'artist', track: 'track' },
      },
    ],
  },
  {
    service: 'mixcloud',
    hosts: [
      'mixcloud.com',
      'www.mixcloud.com',
      'm.mixcloud.com',
      'beta.mixcloud.com',
    ],
    urlHost: 'mixcloud.com',
    lowercase: true,
    patterns: [
      { path: new RegExp(`^/${mixcloudUser}[^/]+$`), kind: 'artist' },
      {
        path: new RegExp(
          `^/${mixcloudUser}[^/]+/${notReserved(['uploads', 'favorites', 'listens', 'playlists', 'followers', 'following', 'stream', 'hosts', 'posts', 'stats', 'reposts', 'activity', 'history', 'shows'])}[^/]+$`,
        ),
        kind: 'mix',
      },
    ],
  },
  {
    service: 'residentadvisor',
    hosts: ['ra.co', 'www.ra.co'],
    patterns: [
      {
        path: /^\/(?<kind>dj|labels|events|clubs|promoters|tracks)\/(?<id>[^/]+)$/,
        kind: {
          dj: 'artist',
          labels: 'label',
          events: 'event',
          clubs: 'venue',
          promoters: 'promoter',
          tracks: 'track',
        },
      },
    ],
  },
  {
    service: 'whosampled',
    hosts: ['whosampled.com', 'www.whosampled.com'],
    patterns: [
      { path: /^\/album\/[^/]+\/[^/]+$/, kind: 'album' },
      { path: new RegExp(`^/${whosampledArtist}[^/]+$`), kind: 'artist' },
      {
        path: new RegExp(
          `^/${whosampledArtist}[^/]+/${notReserved(['samples', 'sampled', 'covered', 'covers', 'remixed', 'remixes', 'albums', 'tracks', 'producers', 'discography'])}[^/]+$`,
        ),
        kind: 'track',
      },
    ],
  },
  {
    service: 'secondhandsongs',
    hosts: ['secondhandsongs.com', 'www.secondhandsongs.com'],
    patterns: [
      {
        path: /^\/(?<kind>artist|work|performance|release|label)\/(?<id>\d+)$/,
        kind: {
          artist: 'artist',
          work: 'work',
          performance: 'performance',
          release: 'release',
          label: 'label',
        },
      },
    ],
  },
  {
    service: 'metalarchives',
    hosts: ['metal-archives.com', 'www.metal-archives.com'],
    patterns: [
      {
        path: /^\/(?<kind>bands|albums|artists|labels)\/(?:[^/]+\/)*(?<id>\d+)$/,
        kind: {
          bands: 'artist',
          albums: 'album',
          artists: 'person',
          labels: 'label',
        },
      },
    ],
  },
  {
    service: 'vgmdb',
    hosts: ['vgmdb.net', 'www.vgmdb.net', 'vgmdb.com'],
    patterns: [
      {
        path: /^\/(?<kind>album|artist|org|product|event)\/(?<id>\d+)$/,
        kind: {
          album: 'album',
          artist: 'artist',
          org: 'label',
          product: 'product',
          event: 'event',
        },
      },
    ],
  },
  {
    service: 'bandsintown',
    hosts: ['bandsintown.com', 'www.bandsintown.com', 'm.bandsintown.com'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/(?<kind>a|artist|e|event|v|venue)\/0*(?<id>[1-9]\d*)(?:-[^/]*)?$/,
        kind: {
          a: 'artist',
          artist: 'artist',
          e: 'event',
          event: 'event',
          v: 'venue',
          venue: 'venue',
        },
      },
    ],
  },
  {
    service: 'archive',
    hosts: ['archive.org', 'www.archive.org'],
    patterns: [{ path: /^\/details\/(?<id>[A-Za-z0-9._-]+)$/, kind: 'item' }],
  },
  {
    service: 'imslp',
    hosts: ['imslp.org', 'www.imslp.org'],
    patterns: [
      {
        path: /^\/wiki\/(?<id>Category(?::|%3A).+)$/,
        kind: 'category',
        value: imslpPage,
      },
      { path: /^\/wiki\/(?<id>.+)$/, kind: 'work', value: imslpPage },
    ],
  },
  {
    service: 'worldcat',
    hosts: ['worldcat.org', 'www.worldcat.org'],
    patterns: [
      { path: /^(?:\/title\/[^/]+)?\/oclc\/(?<id>\d+)$/, kind: 'record' },
      { path: /^\/(?:wc)?identities\/(?<id>[^/]+)$/, kind: 'identity' },
    ],
  },
  {
    service: 'worldcat',
    hosts: ['id.oclc.org', 'entities.oclc.org'],
    patterns: [
      {
        path: /^\/worldcat\/entity\/(?<id>[^/.]+)(?:\.[a-z]+)?$/,
        kind: 'entity',
      },
    ],
  },
  {
    service: 'loc',
    hosts: ['id.loc.gov'],
    patterns: [
      {
        path: /^\/authorities\/names\/(?<id>[a-z]+\d+)(?:\.html)?$/,
        kind: 'name',
      },
    ],
  },
  {
    service: 'bnf',
    hosts: ['catalogue.bnf.fr', 'data.bnf.fr', 'ark.bnf.fr', 'n2t.net'],
    patterns: [
      {
        path: /^(?:\/[a-z]{2})?\/ark:\/12148\/(?<id>cb[1-4]\d{7}[0-9b-z])(?:[./].*)?$/,
        kind: 'record',
      },
    ],
  },
  {
    service: 'dnb',
    hosts: ['d-nb.info'],
    patterns: [
      { path: /^\/gnd\/(?<id>[0-9X-]+)$/, kind: 'gnd' },
      { path: /^\/(?<id>\d+X?)$/, kind: 'record' },
    ],
  },
  {
    service: 'openlibrary',
    hosts: ['openlibrary.org', 'www.openlibrary.org'],
    patterns: [
      {
        path: /^\/(?:authors|books|works)\/(?<id>OL\d+(?<kind>[AMW]))(?:\/.*)?$/,
        kind: { A: 'author', M: 'edition', W: 'work' },
      },
    ],
  },
  {
    service: 'instagram',
    hosts: ['instagram.com', 'www.instagram.com', 'm.instagram.com'],
    lowercase: true,
    patterns: [
      { path: /^\/(?:p|reel|tv)\/(?<id>[\w-]+)$/, kind: 'post' },
      {
        path: new RegExp(
          `^/${notReserved(['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts', 'about', 'developer', 'direct', 'legal', 'web', 'privacy'])}[\\w.]+$`,
        ),
        kind: 'account',
      },
    ],
  },
  {
    service: 'twitter',
    hosts: [
      'twitter.com',
      'www.twitter.com',
      'mobile.twitter.com',
      'x.com',
      'www.x.com',
      'mobile.x.com',
    ],
    patterns: [
      { path: /^\/@?\w{1,15}\/status(?:es)?\/(?<id>\d+)$/, kind: 'post' },
      {
        path: new RegExp(
          `^/@?${notReserved(['i', 'intent', 'home', 'search', 'hashtag', 'share', 'explore', 'settings', 'messages', 'notifications', 'login', 'signup', 'tos', 'privacy', 'compose'])}(?<id>\\w{1,15})$`,
        ),
        kind: 'account',
        value: lowerUrl('https://twitter.com'),
      },
    ],
  },
  {
    service: 'facebook',
    hosts: [
      'facebook.com',
      'www.facebook.com',
      'm.facebook.com',
      'mobile.facebook.com',
      'web.facebook.com',
      'business.facebook.com',
      'fb.com',
      'www.fb.com',
    ],
    patterns: [
      { path: /^\/profile\.php$/, kind: 'account', query: 'id', id: /^\d+$/ },
      {
        path: /^\/(?:pg\/)?(?:pages\/[^/]+\/)?(?<id>\d{5,})$/,
        kind: 'account',
      },
      { path: /^\/events\/(?<id>\d+)$/, kind: 'event' },
      {
        path: new RegExp(
          `^/(?:pg/)?${notReserved(['pages', 'pg', 'events', 'groups', 'watch', 'people', 'public', 'sharer', 'sharer\\.php', 'story\\.php', 'permalink\\.php', 'photo\\.php', 'photo', 'photos', 'login', 'help', 'policies', 'hashtag', 'profile\\.php', 'home\\.php', 'search', 'marketplace', 'gaming', 'business', 'privacy', 'legal', 'notes', 'media', 'video\\.php', 'videos', 'reel', 'share'])}(?<id>[\\w.-]+)$`,
        ),
        kind: 'account',
        value: lowerUrl('https://facebook.com'),
      },
    ],
  },
  {
    service: 'tiktok',
    hosts: ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'],
    patterns: [
      { path: /^\/@[\w.]+\/video\/(?<id>\d+)$/, kind: 'video' },
      {
        path: /^\/(?<id>@[\w.]+)$/,
        kind: 'account',
        value: lowerUrl('https://tiktok.com'),
      },
    ],
  },
  {
    service: 'threads',
    hosts: ['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com'],
    patterns: [
      { path: /^\/(?:@[\w.]+\/post|t)\/(?<id>[\w-]+)$/, kind: 'post' },
      {
        path: /^\/(?<id>@[\w.]+)$/,
        kind: 'account',
        value: lowerUrl('https://threads.com'),
      },
    ],
  },
  {
    service: 'bluesky',
    hosts: ['bsky.app', 'www.bsky.app'],
    patterns: [
      { path: /^\/profile\/(?<id>[^/]+)$/, kind: 'account', value: lower },
    ],
  },
  {
    service: 'twitch',
    hosts: [
      'twitch.tv',
      'www.twitch.tv',
      'm.twitch.tv',
      'twitch.com',
      'www.twitch.com',
    ],
    patterns: [
      { path: /^\/videos\/(?<id>\d+)$/, kind: 'video' },
      {
        path: new RegExp(
          `^/${notReserved(['directory', 'videos', 'p', 'search', 'settings', 'downloads', 'jobs', 'turbo', 'subscriptions', 'inventory', 'wallet', 'drops', 'friends', 'messages', 'login', 'signup'])}(?<id>\\w{3,25})$`,
        ),
        kind: 'channel',
        value: lowerUrl('https://twitch.tv'),
      },
    ],
  },
  {
    service: 'patreon',
    hosts: ['patreon.com', 'www.patreon.com'],
    patterns: [
      {
        path: /^\/user(?:\/(?:posts|community|about))?$/,
        kind: 'account',
        query: 'u',
        id: /^\d+$/,
      },
      {
        path: new RegExp(
          `^/(?:cw?/)?${notReserved(['posts', 'user', 'login', 'signup', 'search', 'explore', 'home', 'messages', 'settings', 'about', 'creators', 'pricing', 'policy', 'legal', 'join', 'checkout', 'c', 'cw', 'notifications', 'library'])}(?<id>\\w+)$`,
        ),
        kind: 'account',
        value: lowerUrl('https://patreon.com'),
      },
    ],
  },
  {
    service: 'myspace',
    hosts: ['myspace.com'],
    suffixes: ['myspace.com'],
    patterns: [
      {
        path: new RegExp(
          `^/${notReserved(['music', 'discover', 'search', 'signin', 'signup', 'pages', 'video', 'videos', 'mixes', 'radio', 'games', 'help', 'privacy', 'terms', 'artists', 'explore', 'blog', 'ad'])}(?<id>[\\w.-]+)$`,
        ),
        kind: 'account',
        value: lowerUrl('https://myspace.com'),
      },
    ],
  },
  {
    service: 'vimeo',
    hosts: ['vimeo.com', 'www.vimeo.com'],
    lowercase: true,
    patterns: [
      {
        path: /^\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(?<id>\d+)$/,
        kind: 'video',
      },
      {
        path: new RegExp(
          `^/${notReserved(['channels', 'groups', 'categories', 'ondemand', 'search', 'watch', 'features', 'upgrade', 'join', 'log_in', 'blog', 'help', 'about', 'stock', 'create', 'live', 'enterprise', 'solutions', 'showcase', 'album', 'user', 'manage', 'settings'])}[\\w-]+$`,
        ),
        kind: 'account',
      },
    ],
  },
  {
    service: 'vimeo',
    hosts: ['player.vimeo.com'],
    patterns: [{ path: /^\/video\/(?<id>\d+)$/, kind: 'video' }],
  },
  {
    service: 'dailymotion',
    hosts: ['dailymotion.com', 'www.dailymotion.com'],
    patterns: [
      { path: /^\/video\/(?<id>x[a-z0-9]+)(?:_[^/]*)?$/, kind: 'video' },
      { path: /^\/playlist\/(?<id>x[a-z0-9]+)(?:_[^/]*)?$/, kind: 'playlist' },
      {
        path: new RegExp(
          `^/(?:user/)?${notReserved(['video', 'playlist', 'user', 'embed', 'search', 'live', 'signin', 'signup', 'library', 'partner', 'legal', 'settings', 'tv'])}(?<id>[\\w.-]+)$`,
        ),
        kind: 'channel',
        value: lowerUrl('https://dailymotion.com'),
      },
    ],
  },
  {
    service: 'dailymotion',
    hosts: ['dai.ly'],
    patterns: [{ path: /^\/(?<id>x[a-z0-9]+)$/, kind: 'video' }],
  },
]

const familiesByHost = new Map<string, Family>()
const familiesBySuffix = new Map<string, Family>()
for (const family of families) {
  for (const host of family.hosts ?? []) familiesByHost.set(host, family)
  for (const suffix of family.suffixes ?? [])
    familiesBySuffix.set(suffix, family)
}

function familyFor(host: string) {
  const exact = familiesByHost.get(host)
  if (exact) return exact
  for (
    let dot = host.indexOf('.');
    dot !== -1;
    dot = host.indexOf('.', dot + 1)
  ) {
    const family = familiesBySuffix.get(host.slice(dot + 1))
    if (family) return family
  }
}

function patternKind(pattern: Pattern, groups: Match['groups']) {
  if (typeof pattern.kind === 'string') return pattern.kind
  const key = groups.kind
  return key !== undefined && Object.hasOwn(pattern.kind, key)
    ? pattern.kind[key]
    : undefined
}

function readPattern(
  family: Family,
  pattern: Pattern,
  address: URL,
  path: string,
): MusicBrainzUrlIdentity | undefined {
  const match = pattern.path.exec(path)
  if (!match) return
  const groups: Match['groups'] = match.groups ?? {}
  const kind = patternKind(pattern, groups)
  if (!kind) return
  let id = groups.id
  if (pattern.query) {
    id = address.searchParams.get(pattern.query) ?? undefined
    if (!id || (pattern.id && !pattern.id.test(id))) return
  }
  const host = address.hostname
  let value: string | undefined
  if (pattern.value)
    value = id ? pattern.value({ id, host, groups }) : undefined
  else if (id) value = id
  else if (!address.search)
    value = `https://${family.urlHost ?? host.replace(/^www\./, '')}${family.lowercase ? path.toLowerCase() : path}`
  return value
    ? { service: pattern.service ?? family.service, kind, value }
    : undefined
}

function readAlbum(
  family: Family,
  album: AlbumAddress,
  path: string,
): MusicBrainzUrlIdentity | undefined {
  const part = album.path.exec(path)?.groups?.album
  if (!part) return
  const linked = albumLink(
    `https://${album.host}${part}${album.trailingSlash ? '/' : ''}`,
    0,
    'musicbrainz-url',
  )
  if (!linked?.externalId || linked.provider !== family.service) return
  return {
    service: family.service,
    kind: album.kind ?? linked.referenceType,
    value: linked.externalId,
  }
}

/** Read the typed external ID a MusicBrainz URL row names, in the form the app stores it. */
export function musicBrainzUrlIdentity(
  url: string,
): MusicBrainzUrlIdentity | undefined {
  let address: URL
  try {
    address = new URL(url)
  } catch {
    return undefined
  }
  if (
    (address.protocol !== 'https:' && address.protocol !== 'http:') ||
    address.username ||
    address.password ||
    address.port
  )
    return
  const family = familyFor(address.hostname)
  if (!family) return
  const path = address.pathname.replace(/\/+$/, '')
  for (const pattern of family.patterns) {
    const identity = readPattern(family, pattern, address, path)
    if (identity) return identity
  }
  return family.album ? readAlbum(family, family.album, path) : undefined
}
