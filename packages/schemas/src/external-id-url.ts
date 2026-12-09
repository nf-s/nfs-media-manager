export type ExternalIdentity = {
  service: string
  kind: string
  value: string
}

type Template = (value: string) => string | undefined

const segment = encodeURIComponent

/** Build an address from a path template when the value has the expected form. */
function path(origin: string, prefix: string, pattern?: RegExp): Template {
  return (value) =>
    !pattern || pattern.test(value)
      ? `${origin}${prefix}${segment(value)}`
      : undefined
}

/** Build an address that carries the value in a query parameter. */
function query(address: string, name: string, pattern: RegExp): Template {
  return (value) =>
    pattern.test(value)
      ? `${address}?${name}=${encodeURIComponent(value)}`
      : undefined
}

function mediaWikiPage(origin: string): Template {
  return (value) => (value ? `${origin}/wiki/${segment(value)}` : undefined)
}

function wikipediaArticle(value: string) {
  const separator = value.indexOf(':')
  const language = value.slice(0, separator)
  const title = value.slice(separator + 1)
  return separator > 0 && /^[a-z][a-z-]*$/.test(language) && title
    ? `https://${language}.wikipedia.org/wiki/${segment(title)}`
    : undefined
}

function moraTrack(value: string) {
  const match = /^(\d+\/[\w-]+)\/(\d+)$/.exec(value)
  return match
    ? `https://mora.jp/package/${match[1]}?trackMaterialNo=${match[2]}`
    : undefined
}

const digits = /^\d+$/
const spotifyId = /^[A-Za-z0-9]{22}$/
const asin = /^(?:B[0-9A-Z]{9}|\d{9}[\dX])$/
const mbid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const musicBrainzEntities = [
  'area',
  'artist',
  'event',
  'genre',
  'instrument',
  'label',
  'place',
  'recording',
  'release',
  'release-group',
  'series',
  'work',
]

const templates = new Map<string, Template>([
  ['spotify:album', path('https://open.spotify.com', '/album/', spotifyId)],
  ['spotify:artist', path('https://open.spotify.com', '/artist/', spotifyId)],
  ['spotify:track', path('https://open.spotify.com', '/track/', spotifyId)],
  ['applemusic:album', path('https://music.apple.com', '/album/', digits)],
  ['applemusic:artist', path('https://music.apple.com', '/artist/', digits)],
  ['applemusic:track', path('https://music.apple.com', '/song/', digits)],
  [
    'applemusic:video',
    path('https://music.apple.com', '/music-video/', digits),
  ],
  ['applemusic:label', path('https://music.apple.com', '/label/', digits)],
  ['deezer:album', path('https://www.deezer.com', '/album/', digits)],
  ['deezer:artist', path('https://www.deezer.com', '/artist/', digits)],
  ['deezer:track', path('https://www.deezer.com', '/track/', digits)],
  ['tidal:album', path('https://tidal.com', '/browse/album/', digits)],
  ['tidal:artist', path('https://tidal.com', '/browse/artist/', digits)],
  ['tidal:track', path('https://tidal.com', '/browse/track/', digits)],
  ['tidal:video', path('https://tidal.com', '/browse/video/', digits)],
  ['amazon:artist', path('https://www.amazon.com', '/e/', /^[A-Z0-9]{10}$/)],
  ['amazon:product', path('https://www.amazon.com', '/dp/', asin)],
  ['amazonmusic:album', path('https://music.amazon.com', '/albums/', asin)],
  ['amazonmusic:artist', path('https://music.amazon.com', '/artists/', asin)],
  ['amazonmusic:track', path('https://music.amazon.com', '/tracks/', asin)],
  ['youtube:video', query('https://www.youtube.com/watch', 'v', /^[\w-]{11}$/)],
  [
    'youtube:playlist',
    query('https://www.youtube.com/playlist', 'list', /^[\w-]{2,}$/),
  ],
  [
    'youtube:channel',
    path('https://www.youtube.com', '/channel/', /^UC[\w-]{22}$/),
  ],
  [
    'youtubemusic:album',
    path('https://music.youtube.com', '/browse/', /^MPREb_[\w-]+$/),
  ],
  ['qobuz:album', path('https://open.qobuz.com', '/album/', /^[a-z0-9]+$/)],
  ['qobuz:artist', path('https://open.qobuz.com', '/artist/', digits)],
  ['qobuz:track', path('https://open.qobuz.com', '/track/', digits)],
  ['qobuz:label', path('https://open.qobuz.com', '/label/', digits)],
  ['beatport:release', path('https://www.beatport.com', '/release/-/', digits)],
  ['bleep:release', path('https://bleep.com', '/release/', digits)],
  ['bleep:artist', path('https://bleep.com', '/artist/', digits)],
  ['bleep:label', path('https://bleep.com', '/label/', digits)],
  ['bleep:track', path('https://bleep.com', '/track/', digits)],
  [
    'junodownload:release',
    path('https://www.junodownload.com', '/products/', /^\d+-\d+$/),
  ],
  ['traxsource:release', path('https://www.traxsource.com', '/title/', digits)],
  ['traxsource:artist', path('https://www.traxsource.com', '/artist/', digits)],
  ['traxsource:label', path('https://www.traxsource.com', '/label/', digits)],
  ['traxsource:track', path('https://www.traxsource.com', '/track/', digits)],
  ['discogs:master', path('https://www.discogs.com', '/master/', digits)],
  ['discogs:release', path('https://www.discogs.com', '/release/', digits)],
  ['discogs:artist', path('https://www.discogs.com', '/artist/', digits)],
  ['discogs:label', path('https://www.discogs.com', '/label/', digits)],
  ...musicBrainzEntities.map((entity): [string, Template] => [
    `musicbrainz:${entity}`,
    path('https://musicbrainz.org', `/${entity}/`, mbid),
  ]),
  ['allmusic:artist', path('https://www.allmusic.com', '/artist/', /^mn\d+$/)],
  ['allmusic:album', path('https://www.allmusic.com', '/album/', /^mw\d+$/)],
  [
    'allmusic:release',
    path('https://www.allmusic.com', '/album/release/', /^mr\d+$/),
  ],
  ['allmusic:track', path('https://www.allmusic.com', '/song/', /^mt\d+$/)],
  [
    'allmusic:work',
    path('https://www.allmusic.com', '/composition/', /^mc\d+$/),
  ],
  [
    'allmusic:performance',
    path('https://www.allmusic.com', '/performance/', /^mq\d+$/),
  ],
  ['vgmdb:album', path('https://vgmdb.net', '/album/', digits)],
  ['vgmdb:artist', path('https://vgmdb.net', '/artist/', digits)],
  ['vgmdb:label', path('https://vgmdb.net', '/org/', digits)],
  ['vgmdb:product', path('https://vgmdb.net', '/product/', digits)],
  ['vgmdb:event', path('https://vgmdb.net', '/event/', digits)],
  [
    'metalarchives:artist',
    path('https://www.metal-archives.com', '/bands/_/', digits),
  ],
  [
    'metalarchives:album',
    path('https://www.metal-archives.com', '/albums/_/_/', digits),
  ],
  [
    'metalarchives:person',
    path('https://www.metal-archives.com', '/artists/_/', digits),
  ],
  [
    'metalarchives:label',
    path('https://www.metal-archives.com', '/labels/_/', digits),
  ],
  ...['artist', 'work', 'performance', 'release', 'label'].map(
    (entity): [string, Template] => [
      `secondhandsongs:${entity}`,
      path('https://secondhandsongs.com', `/${entity}/`, digits),
    ],
  ),
  [
    'wikidata:entity',
    path('https://www.wikidata.org', '/wiki/', /^Q[1-9]\d*$/),
  ],
  ['wikipedia:article', wikipediaArticle],
  ['imdb:person', path('https://www.imdb.com', '/name/', /^nm\d+$/)],
  ['imdb:title', path('https://www.imdb.com', '/title/', /^tt\d+$/)],
  ['imdb:company', path('https://www.imdb.com', '/company/', /^co\d+$/)],
  ['viaf:entity', path('https://viaf.org', '/viaf/', digits)],
  ['isni:entity', path('https://isni.org', '/isni/', /^\d{15}[\dX]$/)],
  ['songkick:artist', path('https://www.songkick.com', '/artists/', digits)],
  ['songkick:venue', path('https://www.songkick.com', '/venues/', digits)],
  ['songkick:event', path('https://www.songkick.com', '/concerts/', digits)],
  ['bandsintown:artist', path('https://www.bandsintown.com', '/a/', digits)],
  ['bandsintown:event', path('https://www.bandsintown.com', '/e/', digits)],
  ['bandsintown:venue', path('https://www.bandsintown.com', '/v/', digits)],
  ['residentadvisor:artist', path('https://ra.co', '/dj/')],
  ['residentadvisor:label', path('https://ra.co', '/labels/')],
  ['residentadvisor:event', path('https://ra.co', '/events/')],
  ['residentadvisor:venue', path('https://ra.co', '/clubs/')],
  ['residentadvisor:promoter', path('https://ra.co', '/promoters/')],
  ['residentadvisor:track', path('https://ra.co', '/tracks/')],
  ['anghami:album', path('https://play.anghami.com', '/album/', digits)],
  ['anghami:artist', path('https://play.anghami.com', '/artist/', digits)],
  ['anghami:track', path('https://play.anghami.com', '/song/', digits)],
  ['anghami:video', path('https://play.anghami.com', '/video/', digits)],
  ['napster:artist', path('https://napster.com', '/artist/', /^art\.\d+$/)],
  ['napster:album', path('https://napster.com', '/album/', /^alb\.\d+$/)],
  ['napster:track', path('https://napster.com', '/track/', /^tra\.\d+$/)],
  [
    'melon:album',
    query('https://www.melon.com/album/detail.htm', 'albumId', digits),
  ],
  [
    'melon:artist',
    query('https://www.melon.com/artist/timeline.htm', 'artistId', digits),
  ],
  [
    'melon:track',
    query('https://www.melon.com/song/detail.htm', 'songId', digits),
  ],
  [
    'melon:video',
    query('https://www.melon.com/video/detail.htm', 'mvId', digits),
  ],
  ['mora:artist', path('https://mora.jp', '/artist/', digits)],
  [
    'mora:album',
    (value) =>
      /^\d+\/[\w-]+$/.test(value)
        ? `https://mora.jp/package/${value}`
        : undefined,
  ],
  ['mora:track', moraTrack],
  ['ototoy:album', path('https://ototoy.jp', '/_/default/p/', digits)],
  ['ototoy:artist', path('https://ototoy.jp', '/_/default/a/', digits)],
  ['ototoy:label', path('https://ototoy.jp', '/labels/', digits)],
  ['kkbox:artist', path('https://www.kkbox.com', '/tw/tc/artist/', /^[\w-]+$/)],
  ['kkbox:album', path('https://www.kkbox.com', '/tw/tc/album/', /^[\w-]+$/)],
  ['kkbox:track', path('https://www.kkbox.com', '/tw/tc/song/', /^[\w-]+$/)],
  ['yandexmusic:album', path('https://music.yandex.com', '/album/', digits)],
  ['yandexmusic:artist', path('https://music.yandex.com', '/artist/', digits)],
  ['yandexmusic:label', path('https://music.yandex.com', '/label/', digits)],
  ['yandexmusic:track', path('https://music.yandex.com', '/track/', digits)],
  ['jamendo:album', path('https://www.jamendo.com', '/album/', digits)],
  ['jamendo:artist', path('https://www.jamendo.com', '/artist/', digits)],
  ['jamendo:track', path('https://www.jamendo.com', '/track/', digits)],
  [
    'archive:item',
    path('https://archive.org', '/details/', /^[A-Za-z0-9._-]+$/),
  ],
  ['imslp:work', mediaWikiPage('https://imslp.org')],
  ['imslp:category', mediaWikiPage('https://imslp.org')],
  ['worldcat:record', path('https://www.worldcat.org', '/oclc/', digits)],
  ['worldcat:identity', path('https://www.worldcat.org', '/identities/')],
  [
    'worldcat:entity',
    path('https://id.oclc.org', '/worldcat/entity/', /^[^/.]+$/),
  ],
  [
    'loc:name',
    path('https://id.loc.gov', '/authorities/names/', /^[a-z]+\d+$/),
  ],
  [
    'bnf:record',
    path('https://catalogue.bnf.fr', '/ark:/12148/', /^cb[1-4]\d{7}[0-9b-z]$/),
  ],
  ['dnb:gnd', path('https://d-nb.info', '/gnd/', /^[0-9X-]+$/)],
  ['dnb:record', path('https://d-nb.info', '/', /^\d+X?$/)],
  [
    'openlibrary:author',
    path('https://openlibrary.org', '/authors/', /^OL\d+A$/),
  ],
  [
    'openlibrary:edition',
    path('https://openlibrary.org', '/books/', /^OL\d+M$/),
  ],
  ['openlibrary:work', path('https://openlibrary.org', '/works/', /^OL\d+W$/)],
  ['instagram:post', path('https://www.instagram.com', '/p/', /^[\w-]+$/)],
  ['twitter:post', path('https://x.com', '/i/status/', digits)],
  [
    'facebook:account',
    query('https://www.facebook.com/profile.php', 'id', digits),
  ],
  ['facebook:event', path('https://www.facebook.com', '/events/', digits)],
  ['threads:post', path('https://www.threads.com', '/t/', /^[\w-]+$/)],
  ['bluesky:account', path('https://bsky.app', '/profile/')],
  ['twitch:video', path('https://www.twitch.tv', '/videos/', digits)],
  ['patreon:account', query('https://www.patreon.com/user', 'u', digits)],
  ['vimeo:video', path('https://vimeo.com', '/', digits)],
  [
    'dailymotion:video',
    path('https://www.dailymotion.com', '/video/', /^x[a-z0-9]+$/),
  ],
  [
    'dailymotion:playlist',
    path('https://www.dailymotion.com', '/playlist/', /^x[a-z0-9]+$/),
  ],
])

function httpsAddress(value: string) {
  try {
    return new URL(value).protocol === 'https:' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The web address of an external ID read from MusicBrainz. Values that are
 * already addresses are returned as they are; ID values are placed in the
 * service's canonical address. Returns undefined when no address can be built.
 */
export function externalIdUrl(identity: ExternalIdentity): string | undefined {
  const { service, kind, value } = identity
  const address = httpsAddress(value)
  if (address) return address
  return templates.get(`${service}:${kind}`)?.(value)
}
