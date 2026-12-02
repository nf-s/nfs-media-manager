import { describe, expect, it } from 'vitest'
import { albumLink } from '@/lib/music-provider-discoveries'
import { lastFmArtistUrl } from '@/plugins/builtin/lastfm-artist-recordings'
import {
  musicBrainzUrlIdentity,
  musicBrainzUrlServices,
} from './musicbrainz-url-identities'

const spotifyId = '1a2B3c4D5e6F7g8H9i0J1k'
const videoId = 'aB3dE5gH7jK'
const channelId = 'UCaBcDeFgHiJkLmNoPqRsTuV'
const mbid = '0f0e0d0c-0b0a-4908-8706-050403020100'

function identity(service: string, kind: string, value: string) {
  return { service, kind, value }
}

describe('musicBrainzUrlIdentity', () => {
  it.each([
    [
      `https://open.spotify.com/artist/${spotifyId}`,
      identity('spotify', 'artist', spotifyId),
    ],
    [
      `http://open.spotify.com/intl-de/track/${spotifyId}?si=x`,
      identity('spotify', 'track', spotifyId),
    ],
    [
      'https://music.apple.com/gb/album/invented-record/1234567890',
      identity('applemusic', 'album', '1234567890'),
    ],
    [
      'https://music.apple.com/album/1234567890',
      identity('applemusic', 'album', '1234567890'),
    ],
    [
      'http://itunes.apple.com/us/album/invented-record/id1234567890?uo=4',
      identity('applemusic', 'album', '1234567890'),
    ],
    [
      'https://itunes.apple.com/album/id1234567890',
      identity('applemusic', 'album', '1234567890'),
    ],
    [
      'https://music.apple.com/us/album/invented-record/1234567890?i=1234567891',
      identity('applemusic', 'track', '1234567891'),
    ],
    [
      'https://music.apple.com/us/song/1234567891',
      identity('applemusic', 'track', '1234567891'),
    ],
    [
      'https://music.apple.com/us/artist/invented-artist/111222333',
      identity('applemusic', 'artist', '111222333'),
    ],
    [
      'https://itunes.apple.com/us/author/invented-artist/id111222333',
      identity('applemusic', 'artist', '111222333'),
    ],
    [
      'https://music.apple.com/us/music-video/invented-video/444555666',
      identity('applemusic', 'video', '444555666'),
    ],
    [
      'https://www.deezer.com/fr/album/123456',
      identity('deezer', 'album', '123456'),
    ],
    ['http://deezer.com/artist/654321', identity('deezer', 'artist', '654321')],
    [
      'https://www.deezer.com/track/987654',
      identity('deezer', 'track', '987654'),
    ],
    [
      'https://listen.tidal.com/browse/artist/556677',
      identity('tidal', 'artist', '556677'),
    ],
    ['https://tidal.com/track/556678', identity('tidal', 'track', '556678')],
    [
      'https://tidal.com/browse/album/556600/track/556679',
      identity('tidal', 'track', '556679'),
    ],
    [
      'https://www.tidal.com/video/556680',
      identity('tidal', 'video', '556680'),
    ],
    [
      'https://www.discogs.com/artist/24680-Invented-Artist',
      identity('discogs', 'artist', '24680'),
    ],
    [
      'http://discogs.com/de/label/13579-Invented-Label',
      identity('discogs', 'label', '13579'),
    ],
    [
      'https://www.last.fm/music/Invented+Artist/_/Invented+Song',
      identity(
        'lastfm',
        'track-url',
        'https://www.last.fm/music/Invented+Artist/_/Invented+Song',
      ),
    ],
    [
      'https://rateyourmusic.com/artist/invented_artist/',
      identity(
        'rym',
        'artist',
        'https://rateyourmusic.com/artist/invented_artist',
      ),
    ],
    [
      'https://invented-artist.bandcamp.com/album/invented-record',
      identity(
        'bandcamp',
        'album',
        'https://invented-artist.bandcamp.com/album/invented-record',
      ),
    ],
    [
      'http://invented-artist.bandcamp.com/track/invented-song',
      identity(
        'bandcamp',
        'track',
        'https://invented-artist.bandcamp.com/track/invented-song',
      ),
    ],
    [
      'https://invented-artist.bandcamp.com/',
      identity('bandcamp', 'artist', 'https://invented-artist.bandcamp.com'),
    ],
    [
      `https://www.youtube.com/watch?v=${videoId}`,
      identity('youtube', 'video', videoId),
    ],
    [
      `https://www.youtube.com/channel/${channelId}`,
      identity('youtube', 'channel', channelId),
    ],
    [
      'https://www.youtube.com/@InventedArtist',
      identity('youtube', 'channel', 'https://youtube.com/@inventedartist'),
    ],
    [
      'https://www.youtube.com/user/InventedArtist/videos',
      identity('youtube', 'channel', 'https://youtube.com/user/inventedartist'),
    ],
    [
      'https://www.youtube.com/playlist?list=OLAK5uy_invented0123',
      identity('youtube', 'playlist', 'OLAK5uy_invented0123'),
    ],
    [
      'https://music.youtube.com/browse/MPREb_invented01',
      identity('youtubemusic', 'album', 'MPREb_invented01'),
    ],
    [
      `https://music.youtube.com/watch?v=${videoId}&feature=share`,
      identity('youtube', 'video', videoId),
    ],
    [
      `https://music.youtube.com/channel/${channelId}`,
      identity('youtube', 'channel', channelId),
    ],
    [
      'https://www.amazon.com/gp/product/B00INVENT0',
      identity('amazon', 'product', 'B00INVENT0'),
    ],
    [
      'https://www.amazon.co.uk/Invented-Record/dp/B00INVENT0/ref=sr_1_1',
      identity('amazon', 'product', 'B00INVENT0'),
    ],
    [
      'http://www.amazon.de/exec/obidos/ASIN/B00INVENT0',
      identity('amazon', 'product', 'B00INVENT0'),
    ],
    [
      'https://www.amazon.co.jp/-/e/B00ARTIST0',
      identity('amazon', 'artist', 'B00ARTIST0'),
    ],
    [
      'https://music.amazon.com/albums/B00INVENT0',
      identity('amazonmusic', 'album', 'B00INVENT0'),
    ],
    [
      'https://music.amazon.co.uk/artists/B00ARTIST0',
      identity('amazonmusic', 'artist', 'B00ARTIST0'),
    ],
    [
      'https://www.beatport.com/release/invented-record/1234567',
      identity('beatport', 'release', '1234567'),
    ],
    [
      'https://www.beatport.com/de/release/invented-record/1234567',
      identity('beatport', 'release', '1234567'),
    ],
    [
      'https://www.beatport.com/artist/invented-artist/7654',
      identity('beatport', 'artist', '7654'),
    ],
    [
      'https://www.beatport.com/label/invented-label/321',
      identity('beatport', 'label', '321'),
    ],
    [
      'https://www.beatport.com/track/invented-song/98765432',
      identity('beatport', 'track', '98765432'),
    ],
    [
      'https://soundcloud.com/Invented-Artist',
      identity(
        'soundcloud',
        'artist',
        'https://soundcloud.com/invented-artist',
      ),
    ],
    [
      'https://soundcloud.com/invented-artist/invented-song',
      identity(
        'soundcloud',
        'track',
        'https://soundcloud.com/invented-artist/invented-song',
      ),
    ],
    [
      'https://soundcloud.com/invented-artist/sets/invented-record',
      identity(
        'soundcloud',
        'playlist',
        'https://soundcloud.com/invented-artist/sets/invented-record',
      ),
    ],
    [
      'https://www.qobuz.com/gb-en/album/invented-record/abc123def456',
      identity('qobuz', 'album', 'abc123def456'),
    ],
    [
      'https://www.qobuz.com/gb-en/interpreter/invented-artist/445566',
      identity('qobuz', 'artist', '445566'),
    ],
    [
      'https://open.qobuz.com/album/abc123def456',
      identity('qobuz', 'album', 'abc123def456'),
    ],
    [
      'https://bleep.com/release/112233-invented-artist-invented-record',
      identity('bleep', 'release', '112233'),
    ],
    [
      'https://boomkat.com/products/invented-record',
      identity(
        'boomkat',
        'release',
        'https://boomkat.com/products/invented-record',
      ),
    ],
    [
      'https://www.allmusic.com/album/invented-record-mw0000123456',
      identity('allmusic', 'album', 'mw0000123456'),
    ],
    [
      'https://www.allmusic.com/artist/mn0000654321',
      identity('allmusic', 'artist', 'mn0000654321'),
    ],
    [
      'https://www.allmusic.com/album/release/invented-record-mr0000111222',
      identity('allmusic', 'release', 'mr0000111222'),
    ],
    [
      'https://www.allmusic.com/song/invented-song-mt0000333444',
      identity('allmusic', 'track', 'mt0000333444'),
    ],
    [
      'https://genius.com/artists/Invented-artist',
      identity(
        'genius',
        'artist',
        'https://genius.com/artists/invented-artist',
      ),
    ],
    [
      'https://genius.com/Invented-artist-invented-song-lyrics',
      identity(
        'genius',
        'track',
        'https://genius.com/invented-artist-invented-song-lyrics',
      ),
    ],
    [
      'https://www.wikidata.org/wiki/Q123456',
      identity('wikidata', 'entity', 'Q123456'),
    ],
    ['http://viaf.org/viaf/123456789', identity('viaf', 'entity', '123456789')],
    [
      'https://isni.org/isni/000000012345678X',
      identity('isni', 'entity', '000000012345678X'),
    ],
    [
      'https://www.imdb.com/name/nm0123456/',
      identity('imdb', 'person', 'nm0123456'),
    ],
    [
      'https://www.imdb.com/title/tt0123456/',
      identity('imdb', 'title', 'tt0123456'),
    ],
    [
      'https://en.wikipedia.org/wiki/Invented_Artist',
      identity('wikipedia', 'article', 'en:Invented_Artist'),
    ],
    [
      'https://www.songkick.com/artists/123456-invented-artist',
      identity('songkick', 'artist', '123456'),
    ],
    [
      'https://www.setlist.fm/setlists/invented-artist-3bd6a1c4.html',
      identity('setlistfm', 'artist', '3bd6a1c4'),
    ],
    [
      'https://www.musixmatch.com/artist/Invented-Artist',
      identity(
        'musixmatch',
        'artist',
        'https://musixmatch.com/artist/Invented-Artist',
      ),
    ],
    [
      'https://us.napster.com/artist/art.123456',
      identity('napster', 'artist', 'art.123456'),
    ],
    [
      'https://app.napster.com/artist/invented-artist/album/invented-record',
      identity(
        'napster',
        'album',
        'https://napster.com/artist/invented-artist/album/invented-record',
      ),
    ],
    [
      'https://play.anghami.com/song/123456',
      identity('anghami', 'track', '123456'),
    ],
    [
      'https://audiomack.com/invented-artist/album/invented-record',
      identity(
        'audiomack',
        'album',
        'https://audiomack.com/invented-artist/album/invented-record',
      ),
    ],
    [
      'https://www.junodownload.com/products/invented-record/1234567-02/',
      identity('junodownload', 'release', '1234567-02'),
    ],
    [
      'https://www.traxsource.com/title/123456/invented-record',
      identity('traxsource', 'release', '123456'),
    ],
    [
      'https://www.melon.com/album/detail.htm?albumId=123456',
      identity('melon', 'album', '123456'),
    ],
    [
      'https://www.melon.com/song/detail.htm?songId=654321',
      identity('melon', 'track', '654321'),
    ],
    [
      'https://mora.jp/package/43000001/INVENT00001/',
      identity('mora', 'album', '43000001/INVENT00001'),
    ],
    [
      'https://mora.jp/package/43000001/INVENT00001/?trackMaterialNo=12345678',
      identity('mora', 'track', '43000001/INVENT00001/12345678'),
    ],
    [
      'https://ototoy.jp/_/default/p/123456',
      identity('ototoy', 'album', '123456'),
    ],
    [
      'https://www.kkbox.com/tw/tc/album/InventedAlbum01',
      identity('kkbox', 'album', 'InventedAlbum01'),
    ],
    [
      'https://music.yandex.ru/album/123456/track/654321',
      identity('yandexmusic', 'track', '654321'),
    ],
    [
      'https://www.jamendo.com/album/123456/invented-record',
      identity('jamendo', 'album', '123456'),
    ],
    [
      'https://www.mixcloud.com/InventedArtist/invented-mix/',
      identity(
        'mixcloud',
        'mix',
        'https://mixcloud.com/inventedartist/invented-mix',
      ),
    ],
    [
      'https://ra.co/dj/inventedartist',
      identity('residentadvisor', 'artist', 'inventedartist'),
    ],
    [
      'https://www.whosampled.com/Invented-Artist/',
      identity(
        'whosampled',
        'artist',
        'https://whosampled.com/Invented-Artist',
      ),
    ],
    [
      'https://secondhandsongs.com/work/123456',
      identity('secondhandsongs', 'work', '123456'),
    ],
    [
      'https://www.metal-archives.com/bands/Invented_Band/123456',
      identity('metalarchives', 'artist', '123456'),
    ],
    ['https://vgmdb.net/album/12345', identity('vgmdb', 'album', '12345')],
    [
      'https://www.bandsintown.com/a/123456-invented-artist',
      identity('bandsintown', 'artist', '123456'),
    ],
    [
      'https://archive.org/details/invented-item_2001',
      identity('archive', 'item', 'invented-item_2001'),
    ],
    [
      'https://imslp.org/wiki/Category:Invented,_Composer',
      identity('imslp', 'category', 'Category:Invented,_Composer'),
    ],
    [
      'https://www.worldcat.org/oclc/123456789',
      identity('worldcat', 'record', '123456789'),
    ],
    [
      'http://id.loc.gov/authorities/names/n12345678',
      identity('loc', 'name', 'n12345678'),
    ],
    [
      'https://catalogue.bnf.fr/ark:/12148/cb12345678x',
      identity('bnf', 'record', 'cb12345678x'),
    ],
    ['https://d-nb.info/gnd/123456789', identity('dnb', 'gnd', '123456789')],
    [
      'https://openlibrary.org/authors/OL123456A',
      identity('openlibrary', 'author', 'OL123456A'),
    ],
    [
      'https://www.instagram.com/InventedArtist/',
      identity('instagram', 'account', 'https://instagram.com/inventedartist'),
    ],
    [
      'https://twitter.com/InventedArtist',
      identity('twitter', 'account', 'https://twitter.com/inventedartist'),
    ],
    [
      'https://x.com/inventedartist',
      identity('twitter', 'account', 'https://twitter.com/inventedartist'),
    ],
    [
      'https://www.facebook.com/InventedArtist',
      identity('facebook', 'account', 'https://facebook.com/inventedartist'),
    ],
    [
      'https://www.facebook.com/profile.php?id=100000123456',
      identity('facebook', 'account', '100000123456'),
    ],
    [
      'https://www.tiktok.com/@inventedartist',
      identity('tiktok', 'account', 'https://tiktok.com/@inventedartist'),
    ],
    [
      'https://www.threads.net/@inventedartist',
      identity('threads', 'account', 'https://threads.com/@inventedartist'),
    ],
    [
      'https://bsky.app/profile/inventedartist.bsky.social',
      identity('bluesky', 'account', 'inventedartist.bsky.social'),
    ],
    [
      'https://www.twitch.tv/inventedartist',
      identity('twitch', 'channel', 'https://twitch.tv/inventedartist'),
    ],
    [
      'https://www.patreon.com/inventedartist',
      identity('patreon', 'account', 'https://patreon.com/inventedartist'),
    ],
    [
      'https://myspace.com/inventedartist',
      identity('myspace', 'account', 'https://myspace.com/inventedartist'),
    ],
    ['https://vimeo.com/123456789', identity('vimeo', 'video', '123456789')],
    [
      'https://www.dailymotion.com/video/x7inv3n',
      identity('dailymotion', 'video', 'x7inv3n'),
    ],
  ])('reads %s', (url, expected) => {
    expect(musicBrainzUrlIdentity(url)).toEqual(expected)
  })

  it('returns only listed services', () => {
    const services: readonly string[] = musicBrainzUrlServices
    const identity = musicBrainzUrlIdentity('https://bleep.com/artist/42-x')
    expect(identity && services.includes(identity.service)).toBe(true)
  })

  it.each([
    [
      'Spotify album',
      `http://open.spotify.com/album/${spotifyId}`,
      `https://open.spotify.com/album/${spotifyId}`,
      'spotify',
      'album',
    ],
    [
      'TIDAL album',
      'https://listen.tidal.com/browse/album/556600',
      'https://tidal.com/album/556600',
      'tidal',
      'album',
    ],
    [
      'Discogs master',
      'http://www.discogs.com/master/97531-Invented-Record',
      'https://www.discogs.com/master/97531-Invented-Record',
      'discogs',
      'master',
    ],
    [
      'Discogs release',
      'https://www.discogs.com/release/86420',
      'https://www.discogs.com/release/86420',
      'discogs',
      'release',
    ],
    [
      'MusicBrainz release group',
      `http://musicbrainz.org/release-group/${mbid}`,
      `https://musicbrainz.org/release-group/${mbid}`,
      'musicbrainz',
      'release-group',
    ],
    [
      'Last.fm album',
      'http://www.last.fm/music/Invented+Artist/Invented+Record',
      'https://www.last.fm/music/Invented+Artist/Invented+Record',
      'lastfm',
      'url',
    ],
    [
      'Rate Your Music release',
      'http://rateyourmusic.com/release/album/invented-artist/invented-record/',
      'https://rateyourmusic.com/release/album/invented-artist/invented-record/',
      'rym',
      'rym-url',
    ],
  ])(
    'returns what albumLink stores for a %s',
    (_, url, canonical, service, kind) => {
      const linked = albumLink(canonical, 0, 'test')
      expect(linked?.externalId).toBeTruthy()
      expect(musicBrainzUrlIdentity(url)).toEqual({
        service,
        kind,
        value: linked?.externalId,
      })
    },
  )

  it('gives one value for variants of the same address', () => {
    const groups = [
      [
        `https://open.spotify.com/album/${spotifyId}`,
        `http://open.spotify.com/album/${spotifyId}/`,
        `https://open.spotify.com/intl-fr/album/${spotifyId}?si=abc`,
      ],
      [
        'https://tidal.com/album/556600',
        'http://www.tidal.com/album/556600',
        'https://listen.tidal.com/album/556600/',
      ],
      [
        'https://www.discogs.com/release/86420',
        'http://discogs.com/release/86420-Invented-Record',
        'https://www.discogs.com/fr/release/86420',
      ],
      [
        'https://www.last.fm/music/Invented+Artist/Invented+Record',
        'http://last.fm/music/Invented+Artist/Invented+Record/',
        'https://www.last.fm/de/music/Invented+Artist/Invented+Record',
      ],
      [
        'https://rateyourmusic.com/release/album/invented-artist/invented-record/',
        'http://www.rateyourmusic.com/release/album/invented-artist/invented-record',
      ],
      [
        `https://www.youtube.com/watch?v=${videoId}`,
        `http://youtube.com/watch?feature=share&v=${videoId}`,
        `https://youtu.be/${videoId}`,
        `https://www.youtube.com/shorts/${videoId}`,
        `https://m.youtube.com/embed/${videoId}`,
      ],
      [
        'https://www.youtube.com/InventedArtist',
        'https://youtube.com/c/InventedArtist',
        'https://www.youtube.com/inventedartist/videos',
      ],
      [
        'https://www.amazon.com/gp/product/B00INVENT0',
        'https://amazon.com/dp/B00INVENT0',
        'http://www.amazon.com/Invented-Record/dp/B00INVENT0/',
      ],
      [
        'https://invented-artist.bandcamp.com/album/invented-record',
        'http://invented-artist.bandcamp.com/album/invented-record/',
      ],
      [
        'https://en.wikipedia.org/wiki/Invented_Artist',
        'http://en.m.wikipedia.org/wiki/Invented%20Artist',
        'https://en.wikipedia.org/wiki/invented_Artist',
      ],
      [
        'https://music.apple.com/us/album/invented-record/1234567890',
        'https://itunes.apple.com/album/id1234567890',
        'http://music.apple.com/album/1234567890',
      ],
    ]
    for (const urls of groups) {
      const values = urls.map(musicBrainzUrlIdentity)
      expect(values[0]).toBeDefined()
      for (const value of values) expect(value).toEqual(values[0])
    }
  })

  it('keeps distinct things distinct', () => {
    expect(
      musicBrainzUrlIdentity('https://www.discogs.com/master/86420'),
    ).not.toEqual(
      musicBrainzUrlIdentity('https://www.discogs.com/release/86420'),
    )
    expect(
      musicBrainzUrlIdentity('https://www.deezer.com/album/123456'),
    ).not.toEqual(musicBrainzUrlIdentity('https://www.deezer.com/track/123456'))
    expect(
      musicBrainzUrlIdentity('https://www.youtube.com/user/inventedartist'),
    ).not.toEqual(
      musicBrainzUrlIdentity('https://www.youtube.com/inventedartist'),
    )
  })

  it('reads Last.fm artists as the app stores them', () => {
    const url = 'http://www.last.fm/music/Invented%20Artist/'
    expect(musicBrainzUrlIdentity(url)).toEqual({
      service: 'lastfm',
      kind: 'artist',
      value: lastFmArtistUrl('https://www.last.fm/music/Invented+Artist')?.url,
    })
  })

  it.each([
    `https://open.spotify.com/playlist/${spotifyId}`,
    `https://open.spotify.com/user/invented-user`,
    'https://www.discogs.com/seller/invented-seller/profile',
    'https://www.discogs.com/sell/release/86420',
    'https://invented-artist.bandcamp.com/merch?tab=1',
    'https://invented-artist.bandcamp.com/?label=1&tab=artists',
    'https://daily.bandcamp.com/features/invented-feature',
    'https://bandcamp.com/discover/ambient',
    `https://user:secret@open.spotify.com/artist/${spotifyId}`,
    `https://open.spotify.com:8443/artist/${spotifyId}`,
    `ftp://open.spotify.com/artist/${spotifyId}`,
    'not a url',
    '',
    'https://',
    'https://unknown.example/album/123',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/results?search_query=invented',
    'https://music.apple.com/us/playlist/invented/pl.u-123',
    'https://www.deezer.com/playlist/123',
    'https://www.last.fm/music/Invented+Artist/+wiki',
    'https://www.last.fm/user/invented-user',
    'https://rateyourmusic.com/release/album/invented-artist/invented-record/reviews/2',
    'https://www.amazon.com/s?k=invented',
    'https://en.wikipedia.org/w/index.php?search=invented',
    'https://www.facebook.com/sharer.php?u=x',
    'https://twitter.com/intent/tweet',
    'https://www.instagram.com/explore/tags/invented',
    'https://www.melon.com/album/detail.htm',
    'https://www.wikidata.org/wiki/P123',
  ])('ignores %s', (url) => {
    expect(musicBrainzUrlIdentity(url)).toBeUndefined()
  })
})
