import { describe, expect, it } from 'vitest'
import { externalIdUrl } from '@repo/schemas/external-id-url'
import { musicBrainzUrlIdentity } from './musicbrainz-url-identities'

const spotifyId = '1a2B3c4D5e6F7g8H9i0J1k'
const mbid = '0f0e0d0c-0b0a-4908-8706-050403020100'

const roundTrips: [string, string, string][] = [
  ['spotify', 'album', spotifyId],
  ['spotify', 'artist', spotifyId],
  ['spotify', 'track', spotifyId],
  ['applemusic', 'album', '1234567890'],
  ['applemusic', 'artist', '1234567891'],
  ['applemusic', 'track', '1234567892'],
  ['applemusic', 'video', '1234567893'],
  ['applemusic', 'label', '1234567894'],
  ['deezer', 'album', '1001'],
  ['deezer', 'artist', '1002'],
  ['deezer', 'track', '1003'],
  ['tidal', 'album', '2001'],
  ['tidal', 'artist', '2002'],
  ['tidal', 'track', '2003'],
  ['tidal', 'video', '2004'],
  ['amazon', 'artist', 'B000APZZ01'],
  ['amazon', 'product', 'B000APZZ02'],
  ['amazonmusic', 'album', 'B000APZZ03'],
  ['amazonmusic', 'artist', 'B000APZZ04'],
  ['amazonmusic', 'track', 'B000APZZ05'],
  ['youtube', 'video', 'aB3dE5gH7jK'],
  ['youtube', 'playlist', 'PLaBcDeF-12'],
  ['youtube', 'channel', 'UCaBcDeFgHiJkLmNoPqRsTuV'],
  ['youtubemusic', 'album', 'MPREb_aBcDeF123'],
  ['qobuz', 'album', 'abc123xyz'],
  ['qobuz', 'artist', '3001'],
  ['qobuz', 'track', '3002'],
  ['qobuz', 'label', '3003'],
  ['bleep', 'release', '4001'],
  ['bleep', 'artist', '4002'],
  ['bleep', 'label', '4003'],
  ['bleep', 'track', '4004'],
  ['junodownload', 'release', '1234567-02'],
  ['traxsource', 'release', '5001'],
  ['traxsource', 'artist', '5002'],
  ['traxsource', 'label', '5003'],
  ['traxsource', 'track', '5004'],
  ['discogs', 'master', '6001'],
  ['discogs', 'release', '6002'],
  ['discogs', 'artist', '6003'],
  ['discogs', 'label', '6004'],
  ['musicbrainz', 'release', mbid],
  ['musicbrainz', 'release-group', mbid],
  ['allmusic', 'artist', 'mn0000000001'],
  ['allmusic', 'album', 'mw0000000002'],
  ['allmusic', 'release', 'mr0000000003'],
  ['allmusic', 'track', 'mt0000000004'],
  ['allmusic', 'work', 'mc0000000005'],
  ['allmusic', 'performance', 'mq0000000006'],
  ['vgmdb', 'album', '7001'],
  ['vgmdb', 'artist', '7002'],
  ['vgmdb', 'label', '7003'],
  ['vgmdb', 'product', '7004'],
  ['vgmdb', 'event', '7005'],
  ['metalarchives', 'artist', '8001'],
  ['metalarchives', 'album', '8002'],
  ['metalarchives', 'person', '8003'],
  ['metalarchives', 'label', '8004'],
  ['secondhandsongs', 'artist', '9001'],
  ['secondhandsongs', 'work', '9002'],
  ['secondhandsongs', 'performance', '9003'],
  ['secondhandsongs', 'release', '9004'],
  ['secondhandsongs', 'label', '9005'],
  ['wikidata', 'entity', 'Q123'],
  ['wikipedia', 'article', 'en:Invented_Band_(group)'],
  ['wikipedia', 'article', 'de:Erfundene_Gruppe:_Teil_Ä'],
  ['imdb', 'person', 'nm0000001'],
  ['imdb', 'title', 'tt0000002'],
  ['imdb', 'company', 'co0000003'],
  ['viaf', 'entity', '123456789'],
  ['isni', 'entity', '000000012345678X'],
  ['songkick', 'artist', '10001'],
  ['songkick', 'venue', '10002'],
  ['songkick', 'event', '10003'],
  ['bandsintown', 'artist', '11001'],
  ['bandsintown', 'event', '11002'],
  ['bandsintown', 'venue', '11003'],
  ['residentadvisor', 'artist', 'inventeddj'],
  ['residentadvisor', 'label', '12001'],
  ['residentadvisor', 'event', '12002'],
  ['residentadvisor', 'venue', '12003'],
  ['residentadvisor', 'promoter', '12004'],
  ['residentadvisor', 'track', '12005'],
  ['anghami', 'album', '13001'],
  ['anghami', 'artist', '13002'],
  ['anghami', 'track', '13003'],
  ['anghami', 'video', '13004'],
  ['napster', 'artist', 'art.14001'],
  ['napster', 'album', 'alb.14002'],
  ['napster', 'track', 'tra.14003'],
  ['melon', 'album', '15001'],
  ['melon', 'artist', '15002'],
  ['melon', 'track', '15003'],
  ['melon', 'video', '15004'],
  ['mora', 'artist', '16001'],
  ['mora', 'album', '16002/INVENTED00001'],
  ['mora', 'track', '16002/INVENTED00001/16003'],
  ['ototoy', 'album', '17001'],
  ['ototoy', 'artist', '17002'],
  ['ototoy', 'label', '17003'],
  ['kkbox', 'artist', 'aBcD-123'],
  ['kkbox', 'album', 'eFgH-456'],
  ['kkbox', 'track', 'iJkL-789'],
  ['yandexmusic', 'album', '18001'],
  ['yandexmusic', 'artist', '18002'],
  ['yandexmusic', 'label', '18003'],
  ['yandexmusic', 'track', '18004'],
  ['jamendo', 'album', '19001'],
  ['jamendo', 'artist', '19002'],
  ['jamendo', 'track', '19003'],
  ['archive', 'item', 'invented-item_01'],
  ['imslp', 'work', 'Invented_Sonata_(Composer,_Invented)'],
  ['imslp', 'category', 'Category:Invented,_Composer'],
  ['worldcat', 'record', '20001'],
  ['worldcat', 'identity', 'lccn-n00000001'],
  ['worldcat', 'entity', 'E39PAinvented'],
  ['loc', 'name', 'n00000001'],
  ['bnf', 'record', 'cb12345678b'],
  ['dnb', 'gnd', '123456789'],
  ['dnb', 'record', '123456780X'],
  ['openlibrary', 'author', 'OL1A'],
  ['openlibrary', 'edition', 'OL2M'],
  ['openlibrary', 'work', 'OL3W'],
  ['instagram', 'post', 'aBc-123'],
  ['twitter', 'post', '21001'],
  ['facebook', 'account', '22001'],
  ['facebook', 'event', '22002'],
  ['threads', 'post', 'aBc-123'],
  ['bluesky', 'account', 'invented.bsky.social'],
  ['twitch', 'video', '23001'],
  ['patreon', 'account', '24001'],
  ['vimeo', 'video', '25001'],
  ['dailymotion', 'video', 'x8abc12'],
  ['dailymotion', 'playlist', 'x8abc13'],
]

describe('externalIdUrl', () => {
  it.each(roundTrips)('round-trips %s %s', (service, kind, value) => {
    const url = externalIdUrl({ service, kind, value })
    expect(url).toBeDefined()
    expect(musicBrainzUrlIdentity(url ?? '')).toEqual({ service, kind, value })
  })

  it.each([
    'artist',
    'recording',
    'work',
    'label',
    'area',
    'place',
    'event',
    'series',
    'instrument',
    'genre',
  ])('builds the MusicBrainz %s address', (kind) => {
    expect(externalIdUrl({ service: 'musicbrainz', kind, value: mbid })).toBe(
      `https://musicbrainz.org/${kind}/${mbid}`,
    )
  })

  it('returns an address value as it is', () => {
    const value = 'https://www.last.fm/music/Invented+Band'
    expect(externalIdUrl({ service: 'lastfm', kind: 'artist', value })).toBe(
      value,
    )
    expect(
      musicBrainzUrlIdentity(
        externalIdUrl({ service: 'lastfm', kind: 'artist', value }) ?? '',
      ),
    ).toEqual({ service: 'lastfm', kind: 'artist', value })
  })

  it('returns undefined for an unknown pair', () => {
    expect(
      externalIdUrl({ service: 'invented', kind: 'album', value: '1' }),
    ).toBeUndefined()
    expect(
      externalIdUrl({ service: 'spotify', kind: 'podcast', value: spotifyId }),
    ).toBeUndefined()
  })

  it('returns undefined for a non-https address value', () => {
    expect(
      externalIdUrl({
        service: 'lastfm',
        kind: 'artist',
        value: 'http://www.last.fm/music/Invented+Band',
      }),
    ).toBeUndefined()
  })

  it('returns undefined for an ID in the wrong form', () => {
    expect(
      externalIdUrl({ service: 'deezer', kind: 'album', value: 'abc' }),
    ).toBeUndefined()
  })

  it('encodes values placed in a path segment', () => {
    expect(
      externalIdUrl({
        service: 'residentadvisor',
        kind: 'artist',
        value: 'a b/c',
      }),
    ).toBe('https://ra.co/dj/a%20b%2Fc')
  })
})
