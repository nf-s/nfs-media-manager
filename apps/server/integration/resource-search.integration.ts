import '@hono/zod-openapi'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  ResourceSearchResponseSchema,
  type ResourceSearchGroupKind,
} from '@repo/schemas/resource-search'
import { env } from '@/env'
import * as schema from '@/schemas/db'

/**
 * SEARCH-10 to SEARCH-17 through `GET /api/v1/search` on an invented
 * library indexed with `rebuildResourceSearchIndex`.
 */

const database = `resource_search_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))
vi.mock('@/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/env')>()
  return {
    env: {
      ...actual.env,
      APP_URL: 'https://web.example.test',
      AUTH_BASE_URL: 'https://api.example.test',
      TRUSTED_ORIGINS: ['https://web.example.test', 'https://api.example.test'],
    },
  }
})
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        if (!headers.has('cookie')) return null
        return {
          user: { id: 'fixture-owner', email: 'owner@example.test' },
          session: { userId: 'fixture-owner' },
        }
      },
    },
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

const spotifyAlbum = 'A1b2C3d4E5f6G7h8I9j0K1'
const spotifyTrack = 'T1b2C3d4E5f6G7h8I9j0K1'

const librarySql = `
  insert into artist (id, name, sort_name, scrobble_count, merged_into_id) values
    ('art-aster', 'Aster Vale', 'Vale, Aster', 7, null),
    ('art-astre', 'Astre Vale', null, 0, 'art-aster'),
    ('art-prince', 'Prince', 'Nelson, Prince Rogers', 0, null),
    ('art-acdc', 'AC/DC', null, 0, null),
    ('art-rem', 'R.E.M.', null, 0, null),
    ('art-beyonce', 'Beyoncé', null, 0, null),
    ('art-outer', 'Outer Player', null, 0, null),
    ('art-creepers', 'Creepers Band', null, 0, null),
    ('art-dana', 'Dana Reel', null, 0, null),
    ('art-hayao', 'Hayao Tester', null, 0, null);

  insert into media_item (id, slug, media_type, title, original_title, artwork_url, release_date, in_library, metadata) values
    ('alb-north', 'alb-north', 'album', 'Northern Lights', 'Nordlicht', 'https://img.example.test/north.jpg', '2001-05-04', true, '{"browse": {"scrobbles": 12}}'),
    ('alb-north-dx', 'alb-north-dx', 'album', 'Northern Lights (Deluxe)', null, null, null, true, '{}'),
    ('alb-voltage', 'alb-voltage', 'album', 'High Voltage', null, null, null, true, '{}'),
    ('alb-murmur', 'alb-murmur', 'album', 'Murmur', null, null, null, true, '{}'),
    ('alb-lemonade', 'alb-lemonade', 'album', 'Lemonade', null, null, null, true, '{}'),
    ('alb-cafe', 'alb-cafe', 'album', 'Café Bleu', null, null, null, true, '{}'),
    ('alb-purple', 'alb-purple', 'album', 'Purple Rain', null, null, null, true, '{}'),
    ('alb-outside', 'alb-outside', 'album', 'Outside Songs', null, null, null, false, '{}'),
    ('alb-creep', 'alb-creep', 'album', 'Creep', null, null, null, true, '{}'),
    ('alb-nine', 'alb-nine', 'album', 'One Two Three Four Five Six Seven Eight Nine', null, null, null, true, '{}'),
    ('alb-twenty', 'alb-twenty', 'album', 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet Kilo Lima Mike November Oscar Papa Quebec Romeo Sierra Tango', null, null, null, true, '{}'),
    ('flm-spirited', 'flm-spirited', 'film', 'Spirited Away', 'Sen to Chihiro', null, null, true, '{}'),
    ('trk-road', 'trk-road', 'track', 'Open Road', null, null, null, true, '{}'),
    ('trk-ember-lib0', 'trk-ember-lib0', 'track', 'Ember', null, null, null, true, '{}'),
    ('trk-ember-lib10', 'trk-ember-lib10', 'track', 'Ember', null, null, null, true, '{}'),
    ('trk-ember-out200', 'trk-ember-out200', 'track', 'Ember', null, null, null, false, '{}'),
    ('trk-ember-out300', 'trk-ember-out300', 'track', 'Ember', null, null, null, false, '{}'),
    ('trk-aurora', 'trk-aurora', 'track', 'Aurora', null, null, null, true, '{}'),
    ('trk-radio', 'trk-radio', 'track', 'Radio Free Europe', null, null, null, true, '{}'),
    ('trk-piano', 'trk-piano', 'track', 'Piano Man', null, null, null, true, '{}'),
    ('trk-harbor', 'trk-harbor', 'track', 'Harbor Freight', null, null, null, true, '{}'),
    ('trk-creep-50', 'trk-creep-50', 'track', 'Creep', null, null, null, true, '{}'),
    ('trk-creep-5', 'trk-creep-5', 'track', 'Creep', null, null, null, true, '{}'),
    ('trk-creep-out', 'trk-creep-out', 'track', 'Creep', null, null, null, false, '{}'),
    ('trk-creeping', 'trk-creeping', 'track', 'Creeping Death', null, null, null, true, '{}'),
    ('trk-creep-show', 'trk-creep-show', 'track', 'The Creep Show', null, null, null, true, '{}'),
    ('trk-lightcreeper', 'trk-lightcreeper', 'track', 'Lightcreeper', null, null, null, true, '{}'),
    ('trk-quiet', 'trk-quiet', 'track', 'Quiet Song', null, null, null, true, '{}'),
    ('flm-night', 'flm-night', 'film', 'Night Train', 'Night Train Express', 'https://img.example.test/night.jpg', '1999-01-01', true, '{}'),
    ('flm-polar', 'flm-polar', 'film', 'Polar Express', null, null, null, true, '{}'),
    ('flm-society', 'flm-society', 'film', 'Cafe Society', null, null, null, true, '{}'),
    ('flm-lantern', 'flm-lantern', 'film', 'Lantern Festival', null, null, null, true, '{}'),
    ('flm-harbour', 'flm-harbour', 'film', 'Harbour Lights', null, null, null, true, '{}'),
    ('flm-shore', 'flm-shore', 'film', 'Far Shore', null, null, null, false, '{}');
  insert into album (media_item_id, edition_of_id, track_count, spotify_url) values
    ('alb-north', null, 9, 'https://open.spotify.com/album/${spotifyAlbum}'),
    ('alb-north-dx', 'alb-north', 12, null),
    ('alb-voltage', null, 0, null), ('alb-murmur', null, 0, null),
    ('alb-lemonade', null, 0, null), ('alb-cafe', null, 0, null),
    ('alb-purple', null, 0, null), ('alb-outside', null, 0, null),
    ('alb-creep', null, 0, null), ('alb-nine', null, 0, null),
    ('alb-twenty', null, 0, null);
  insert into film (media_item_id) values
    ('flm-night'), ('flm-polar'), ('flm-society'), ('flm-lantern'), ('flm-harbour'),
    ('flm-spirited'),
    ('flm-shore');
  insert into library_track (media_item_id, album_media_item_id, scrobble_count, spotify_track_id, spotify_album_id) values
    ('trk-aurora', 'alb-north', 3, '${spotifyTrack}', 'spotify:album:${spotifyAlbum}'),
    ('trk-radio', 'alb-murmur', 0, null, null),
    ('trk-piano', null, 0, null, null),
    ('trk-harbor', null, 0, null, null),
    ('trk-creep-50', null, 50, null, null),
    ('trk-creep-5', null, 5, null, null),
    ('trk-creep-out', null, 100, null, null),
    ('trk-creeping', null, 0, null, null),
    ('trk-creep-show', null, 0, null, null),
    ('trk-lightcreeper', null, 0, null, null),
    ('trk-quiet', null, 0, null, null),
    ('trk-road', null, 0, null, null),
    ('trk-ember-lib0', null, 0, null, null),
    ('trk-ember-lib10', null, 10, null, null),
    ('trk-ember-out200', null, 200, null, null),
    ('trk-ember-out300', null, 300, null, null);
  insert into media_credit (media_item_id, artist_id, role, billing_order) values
    ('alb-north', 'art-aster', 'artist', 0),
    ('alb-north-dx', 'art-aster', 'artist', 0),
    ('alb-voltage', 'art-acdc', 'artist', 0),
    ('alb-murmur', 'art-rem', 'artist', 0),
    ('trk-radio', 'art-rem', 'artist', 0),
    ('alb-lemonade', 'art-beyonce', 'artist', 0),
    ('alb-purple', 'art-prince', 'artist', 0),
    ('alb-outside', 'art-outer', 'artist', 0),
    ('trk-aurora', 'art-aster', 'artist', 0),
    ('trk-quiet', 'art-creepers', 'artist', 0),
    ('flm-night', 'art-dana', 'director', 0),
    ('flm-spirited', 'art-hayao', 'director', 0),
    ('flm-shore', 'art-dana', 'actor', 0);
  insert into external_link (id, media_item_id, provider, label, url) values
    ('link-spotify', 'alb-north', 'spotify', 'Spotify', 'https://open.spotify.com/album/${spotifyAlbum}'),
    ('link-other', 'alb-north', 'example', 'Example', 'https://example.test/north');
  insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
    ('ref-spotify', 'alb-north', 'spotify', 'spotify', '${spotifyAlbum}'),
    ('ref-other', 'alb-north', 'example', 'album', 'example-1');

  insert into playlist (id, name, kind, added_to_library, source, owner_name, artwork_url, catalog_provider) values
    ('pl-morning', 'Morning Mix', 'playlist', true, null, 'Fixture Owner', 'https://img.example.test/morning.jpg', null),
    ('col-films', 'Film Picks', 'collection', true, null, null, null, null),
    ('col-albums', 'Album Shelf', 'collection', false, null, null, null, null);
  insert into playlist_item (playlist_id, media_item_id, position) values
    ('pl-morning', 'trk-aurora', 0),
    ('pl-morning', 'trk-piano', 1),
    ('col-films', 'flm-night', 0),
    ('col-albums', 'alb-north', 0),
    ('col-albums', 'alb-outside', 1);

  insert into library_playlist (id, library, type, name, view) values
    ('lp-road', 'tracks', 'playlist', 'Road Trip', null),
    ('lp-recent', 'albums', 'smart', 'Recent Adds', '{"sortBy": "dateAdded"}');
  insert into library_playlist_entry (id, playlist_id, position, media_item_id, batch_id) values
    ('entry-1', 'lp-road', 0, 'trk-aurora', 'batch-1'),
    ('entry-2', 'lp-road', 1, 'trk-piano', 'batch-1');

  insert into subscription_source (id, type, title, handle, thumbnail_url, subscribed, added_to_library) values
    ('UCfixturechannel000000001', 'youtube', 'Channel One', '@channelone', 'https://img.example.test/channel.jpg', true, false),
    ('nts.night-show', 'nts', 'Night Show', 'night-show', null, true, false);
  insert into subscription_item (id, source_id, type, title, artists, published_at, published_precision, search, artwork_url) values
    ('fixtureVid1', 'UCfixturechannel000000001', 'youtube', 'First Video', '[]', '2024-01-01 10:00:00', 'time', to_tsvector('simple', 'First Video'), null),
    ('nts.late-mix', 'nts.night-show', 'nts', 'Late Mix', '["DJ Example"]', '2024-02-01 00:00:00', 'month', to_tsvector('simple', 'Late Mix'), 'https://img.example.test/mix.jpg');
`

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Network forbidden')
    }),
  )
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await pool.query(librarySql)
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

async function search(query: Record<string, string>) {
  const { default: app } = await import('@/app')
  const response = await app.request(
    `/api/v1/search?${new URLSearchParams(query)}`,
    {
      headers: {
        cookie: 'session=fixture',
        origin: 'https://web.example.test',
      },
    },
  )
  expect(response.status).toBe(200)
  const body: { data: unknown } = await response.json()
  return ResourceSearchResponseSchema.parse(body.data)
}
const all = (q: string, extra: Record<string, string> = {}) =>
  search({ q, libraryScope: 'all', ...extra })

type Response = Awaited<ReturnType<typeof search>>
const group = (response: Response, kind: ResourceSearchGroupKind) =>
  response.groups.find((entry) => entry.kind === kind)
const ids = (response: Response, kind: ResourceSearchGroupKind) =>
  group(response, kind)?.results.map((result) => result.id) ?? []
const kinds = (response: Response) => response.groups.map((entry) => entry.kind)

describe('resource search', () => {
  it('reports the index as building until the first complete sweep', async () => {
    expect((await search({ q: 'aurora' })).indexing).toBe(true)
    const { rebuildResourceSearchIndex, drainResourceSearchMarks } =
      await import('@/services/resource-search-index')
    await rebuildResourceSearchIndex(fixture)
    let pending = true
    while (pending)
      ({ pending } = await drainResourceSearchMarks(fixture, {
        limit: 500,
        budgetMs: 5_000,
      }))
    expect((await search({ q: 'aurora' })).indexing).toBe(false)
  })

  it('finds every kind with the fields its row shows', async () => {
    expect(group(await search({ q: 'northern lights' }), 'album')).toEqual({
      kind: 'album',
      total: 1,
      outsideTotal: 0,
      results: [
        {
          kind: 'album',
          id: 'alb-north',
          title: 'Northern Lights',
          creators: [{ id: 'art-aster', name: 'Aster Vale' }],
          artworkUrl: 'https://img.example.test/north.jpg',
          inLibrary: true,
          matchedName: null,
          releaseDate: '2001-05-04T00:00:00.000Z',
          trackCount: 9,
          spotifyUrl: `https://open.spotify.com/album/${spotifyAlbum}`,
          links: [{ url: `https://open.spotify.com/album/${spotifyAlbum}` }],
          providerReferences: [
            { referenceType: 'spotify', externalId: spotifyAlbum },
          ],
        },
      ],
    })
    expect(group(await search({ q: 'aurora' }), 'track')?.results).toEqual([
      {
        kind: 'track',
        id: 'trk-aurora',
        title: 'Aurora',
        creators: [{ id: 'art-aster', name: 'Aster Vale' }],
        artworkUrl: 'https://img.example.test/north.jpg',
        inLibrary: true,
        matchedName: null,
        artists: ['Aster Vale'],
        artistCredits: [{ id: 'art-aster', name: 'Aster Vale' }],
        albumName: 'Northern Lights',
        album: { id: 'alb-north', title: 'Northern Lights', inLibrary: true },
        spotifyTrackId: spotifyTrack,
        spotifyAlbumId: spotifyAlbum,
        durationSec: null,
        scrobbles: 3,
        dateAdded: null,
      },
    ])
    expect(group(await search({ q: 'aster vale' }), 'artist')?.results).toEqual(
      [
        {
          kind: 'artist',
          id: 'art-aster',
          title: 'Aster Vale',
          creators: [],
          artworkUrl: null,
          inLibrary: true,
          matchedName: null,
          // The Artists list counts the edition as an album too.
          albumCount: 2,
          trackCount: 1,
        },
      ],
    )
    expect(
      group(await search({ q: 'morning mix' }), 'playlist')?.results,
    ).toEqual([
      {
        kind: 'playlist',
        id: 'pl-morning',
        title: 'Morning Mix',
        creators: [{ id: null, name: 'Fixture Owner' }],
        artworkUrl: 'https://img.example.test/morning.jpg',
        inLibrary: true,
        matchedName: null,
        playlistType: 'imported',
        library: null,
        view: null,
        ownerName: 'Fixture Owner',
        source: null,
        itemCount: 2,
      },
    ])
    expect(
      group(await search({ q: 'road trip' }), 'playlist')?.results,
    ).toEqual([
      expect.objectContaining({
        id: 'lp-road',
        playlistType: 'library',
        library: 'tracks',
        view: null,
        artworkUrl: null,
        itemCount: 2,
      }),
    ])
    expect(
      group(await search({ q: 'recent adds' }), 'playlist')?.results,
    ).toEqual([
      expect.objectContaining({
        id: 'lp-recent',
        playlistType: 'smart',
        library: 'albums',
        view: { sortBy: 'dateAdded' },
        itemCount: null,
      }),
    ])
    expect(
      group(await search({ q: 'film picks' }), 'collection')?.results,
    ).toEqual([
      {
        kind: 'collection',
        id: 'col-films',
        title: 'Film Picks',
        creators: [],
        artworkUrl: null,
        inLibrary: true,
        matchedName: null,
        mediaType: 'film',
        itemCount: 1,
      },
    ])
    // The collection's count follows the scope, as its list does.
    expect(
      group(await search({ q: 'album shelf' }), 'collection')?.results,
    ).toEqual([expect.objectContaining({ mediaType: 'album', itemCount: 1 })])
    expect(group(await all('album shelf'), 'collection')?.results).toEqual([
      expect.objectContaining({ mediaType: 'album', itemCount: 2 }),
    ])
    expect(group(await search({ q: 'night train' }), 'film')?.results).toEqual([
      {
        kind: 'film',
        id: 'flm-night',
        title: 'Night Train',
        creators: [{ id: 'art-dana', name: 'Dana Reel' }],
        artworkUrl: 'https://img.example.test/night.jpg',
        inLibrary: true,
        matchedName: null,
        releaseDate: '1999-01-01T00:00:00.000Z',
      },
    ])
    expect(group(await search({ q: 'dana reel' }), 'person')?.results).toEqual([
      {
        kind: 'person',
        id: 'art-dana',
        title: 'Dana Reel',
        creators: [],
        artworkUrl: null,
        inLibrary: true,
        matchedName: null,
        roles: ['director'],
        filmCount: 1,
      },
    ])
    // The outside film they act in counts at the All known scope, as in People.
    expect(group(await all('dana reel'), 'person')?.results).toEqual([
      expect.objectContaining({ roles: ['director', 'actor'], filmCount: 2 }),
    ])
    expect(
      group(await search({ q: 'first video' }), 'subscription')?.results,
    ).toEqual([
      {
        kind: 'subscription',
        id: 'fixtureVid1',
        title: 'First Video',
        creators: [{ id: 'UCfixturechannel000000001', name: 'Channel One' }],
        artworkUrl: 'https://i.ytimg.com/vi/fixtureVid1/mqdefault.jpg',
        inLibrary: true,
        matchedName: null,
        type: 'youtube',
        publishedAt: '2024-01-01T10:00:00.000Z',
        publishedPrecision: 'time',
      },
    ])
    expect(
      group(await search({ q: 'channel one' }), 'channel')?.results,
    ).toEqual([
      {
        kind: 'channel',
        id: 'UCfixturechannel000000001',
        title: 'Channel One',
        creators: [],
        artworkUrl: 'https://img.example.test/channel.jpg',
        inLibrary: true,
        matchedName: null,
        type: 'youtube',
        handle: '@channelone',
      },
    ])
    expect(group(await search({ q: 'late mix' }), 'mix')?.results).toEqual([
      {
        kind: 'mix',
        id: 'nts.late-mix',
        title: 'Late Mix',
        creators: [{ id: 'nts.night-show', name: 'Night Show' }],
        artworkUrl: 'https://img.example.test/mix.jpg',
        inLibrary: true,
        matchedName: null,
        type: 'nts',
        publishedAt: '2024-02-01T00:00:00.000Z',
        publishedPrecision: 'month',
      },
    ])
    expect(group(await search({ q: 'night show' }), 'show')?.results).toEqual([
      {
        kind: 'show',
        id: 'nts.night-show',
        title: 'Night Show',
        creators: [],
        artworkUrl: null,
        inLibrary: true,
        matchedName: null,
        type: 'nts',
        handle: 'night-show',
      },
    ])
  })

  it('ignores case, accents and punctuation and matches word starts', async () => {
    expect(ids(await search({ q: 'NORTH' }), 'album')).toEqual(['alb-north'])
    expect(ids(await search({ q: 'beyonce' }), 'artist')).toEqual([
      'art-beyonce',
    ])
    expect(ids(await search({ q: 'Beyoncé' }), 'album')).toEqual([
      'alb-lemonade',
    ])
    expect(ids(await search({ q: 'cafe' }), 'album')).toEqual(['alb-cafe'])
    expect(ids(await search({ q: 'café' }), 'film')).toEqual(['flm-society'])
    for (const q of ['acdc', 'ac dc', 'AC/DC']) {
      const response = await search({ q })
      expect(ids(response, 'artist'), q).toEqual(['art-acdc'])
      expect(ids(response, 'album'), q).toEqual(['alb-voltage'])
    }
    expect(ids(await search({ q: 'rem' }), 'artist')).toEqual(['art-rem'])
  })

  it('requires every word, in the title or the creator', async () => {
    expect(ids(await search({ q: 'aurora aster' }), 'track')).toEqual([
      'trk-aurora',
    ])
    expect(ids(await search({ q: 'vale northern' }), 'album')).toEqual([
      'alb-north',
    ])
    expect((await search({ q: 'aurora northern' })).groups).toEqual([])
    expect((await search({ q: 'northern zebra' })).groups).toEqual([])
  })

  it('does not find a track by its album name', async () => {
    const response = await search({ q: 'murmur' })
    expect(kinds(response)).toEqual(['album'])
    expect(ids(response, 'album')).toEqual(['alb-murmur'])
  })

  it('finds one wrong, missing, extra or swapped letter only when nothing matches as typed', async () => {
    for (const q of ['lanturn', 'lanern', 'lanttern', 'latnern', 'xantern']) {
      const response = await search({ q })
      expect(ids(response, 'film'), q).toEqual(['flm-lantern'])
    }
    // Harbour Lights is one letter from `harbor`, which Harbor Freight has.
    const exact = await search({ q: 'harbor' })
    expect(kinds(exact)).toEqual(['track'])
    expect(ids(exact, 'track')).toEqual(['trk-harbor'])
    expect(ids(await search({ q: 'harbuor' }), 'film')).toEqual(['flm-harbour'])
  })

  it('finds a four-letter word with one typo', async () => {
    // `rad`, one letter fewer, also starts Radio Free Europe.
    expect(ids(await search({ q: 'raod' }), 'track')).toEqual([
      'trk-road',
      'trk-radio',
    ])
    expect(ids(await search({ q: 'road' }), 'track')).toEqual(['trk-road'])
  })

  it('requires every word however many are typed', async () => {
    const nine = 'one two three four five six seven eight nine'
    expect(ids(await search({ q: nine }), 'album')).toEqual(['alb-nine'])
    expect(
      (await search({ q: 'one two three four five six seven eight zzzzzz' }))
        .groups,
    ).toEqual([])
    const twenty =
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango'
    expect(ids(await search({ q: twenty }), 'album')).toEqual(['alb-twenty'])
    expect(
      (await search({ q: twenty.replace('tango', 'zulu') })).groups,
    ).toEqual([])
    // Repeated words count once.
    expect(ids(await search({ q: `${nine} one two nine` }), 'album')).toEqual([
      'alb-nine',
    ])
  })

  it('ranks title levels, creator matches, plays and membership', async () => {
    const tracks = await all('creep', { kind: 'track' })
    expect(ids(tracks, 'track')).toEqual([
      'trk-creep-50',
      'trk-creep-5',
      'trk-creep-out',
      'trk-creeping',
      'trk-creep-show',
      'trk-lightcreeper',
      'trk-quiet',
    ])
    expect(
      group(tracks, 'track')?.results.find(
        (result) => result.id === 'trk-creep-out',
      )?.inLibrary,
    ).toBe(false)
    // Being in the library counts as 250 plays.
    expect(ids(await all('ember', { kind: 'track' }), 'track')).toEqual([
      'trk-ember-out300',
      'trk-ember-lib10',
      'trk-ember-lib0',
      'trk-ember-out200',
    ])
    const library = await search({ q: 'creep', kind: 'track' })
    expect(ids(library, 'track')).not.toContain('trk-creep-out')
    expect(group(library, 'track')).toMatchObject({ total: 6, outsideTotal: 0 })
  })

  it('orders groups by their best result and shows four of each with a total', async () => {
    const response = await all('creep')
    // Both lead with an exact title; the track is played more. The artist
    // name only starts with the text.
    expect(kinds(response)).toEqual(['track', 'album', 'artist'])
    expect(group(response, 'track')).toMatchObject({
      total: 7,
      outsideTotal: 1,
    })
    expect(group(response, 'album')).toMatchObject({
      total: 1,
      outsideTotal: 0,
    })
    expect(ids(response, 'track')).toEqual([
      'trk-creep-50',
      'trk-creep-5',
      'trk-creep-out',
      'trk-creeping',
    ])
    expect(ids(response, 'album')).toEqual(['alb-creep'])
    expect(ids(response, 'artist')).toEqual(['art-creepers'])
  })

  it('pages all of one kind', async () => {
    const page = await all('creep', { kind: 'track', limit: '3', offset: '2' })
    expect(kinds(page)).toEqual(['track'])
    expect(group(page, 'track')).toMatchObject({ total: 7, outsideTotal: 1 })
    expect(ids(page, 'track')).toEqual([
      'trk-creep-out',
      'trk-creeping',
      'trk-creep-show',
    ])
    // A page without the outside row still counts it.
    const last = await all('creep', { kind: 'track', limit: '2', offset: '5' })
    expect(ids(last, 'track')).toEqual(['trk-lightcreeper', 'trk-quiet'])
    expect(group(last, 'track')).toMatchObject({ total: 7, outsideTotal: 1 })
  })

  it('counts the matches outside the library, the typo matches too', async () => {
    expect(group(await all('ember'), 'track')).toMatchObject({
      total: 4,
      outsideTotal: 2,
    })
    expect(group(await search({ q: 'ember' }), 'track')).toMatchObject({
      total: 2,
      outsideTotal: 0,
    })
    // `embr` matches nothing as typed, so Ember matches one letter away.
    expect(group(await all('embr'), 'track')).toMatchObject({
      total: 4,
      outsideTotal: 2,
    })
    expect(group(await search({ q: 'embr' }), 'track')).toMatchObject({
      total: 2,
      outsideTotal: 0,
    })
    expect(group(await all('shroe'), 'film')).toMatchObject({
      total: 1,
      outsideTotal: 1,
      results: [expect.objectContaining({ id: 'flm-shore' })],
    })
  })

  it('hides outside-library items in the library scope', async () => {
    expect(group(await search({ q: 'outside songs' }), 'album')).toBeUndefined()
    expect(group(await all('outside songs'), 'album')?.results).toEqual([
      expect.objectContaining({ id: 'alb-outside', inLibrary: false }),
    ])
  })

  it('names the alternate that matched only when the title does not', async () => {
    const matched = async (q: string, kind: ResourceSearchGroupKind) =>
      group(await search({ q }), kind)?.results.map(({ id, matchedName }) => ({
        id,
        matchedName,
      }))
    expect(await matched('express', 'film')).toEqual([
      { id: 'flm-polar', matchedName: null },
      { id: 'flm-night', matchedName: 'Night Train Express' },
    ])
    expect(await matched('night train', 'film')).toEqual([
      { id: 'flm-night', matchedName: null },
    ])
    expect(await matched('nelson', 'artist')).toEqual([
      { id: 'art-prince', matchedName: 'Nelson, Prince Rogers' },
    ])
    expect(await matched('prince', 'artist')).toEqual([
      { id: 'art-prince', matchedName: null },
    ])
    expect(await matched('astre', 'artist')).toEqual([
      { id: 'art-aster', matchedName: 'Astre Vale' },
    ])
    expect(await matched('deluxe', 'album')).toEqual([
      { id: 'alb-north', matchedName: 'Northern Lights (Deluxe)' },
    ])
    expect(await matched('nordlicht', 'album')).toEqual([
      { id: 'alb-north', matchedName: 'Nordlicht' },
    ])
    expect(await matched('northern', 'album')).toEqual([
      { id: 'alb-north', matchedName: null },
    ])
    // A word only an alternate holds names it, beside a creator or title word.
    for (const q of ['chihiro', 'chihiro hayao', 'spirited chihiro'])
      expect(await matched(q, 'film'), q).toEqual([
        { id: 'flm-spirited', matchedName: 'Sen to Chihiro' },
      ])
    for (const q of ['spirited away', 'spirited hayao'])
      expect(await matched(q, 'film'), q).toEqual([
        { id: 'flm-spirited', matchedName: null },
      ])
  })

  it('matches one and two letters at the start of a word', async () => {
    const two = await search({ q: 'no' })
    expect(ids(two, 'album')).toContain('alb-north')
    expect(ids(two, 'track')).not.toContain('trk-piano')
    const one = await search({ q: 'p' })
    expect(ids(one, 'track')).toContain('trk-piano')
    expect(ids(one, 'film')).toContain('flm-polar')
    expect(ids(await search({ q: 'n' }), 'track')).not.toContain('trk-piano')
  })

  it('renders pending changes before it answers', async () => {
    // The mark a trigger appends for the rename.
    await pool.query(`update media_item set title = 'Purple Haze' where id = 'alb-purple';
      insert into resource_search_dirty (source, id) values ('media', 'alb-purple')`)
    expect(ids(await search({ q: 'purple haze' }), 'album')).toEqual([
      'alb-purple',
    ])
  })

  it('leaves out a result whose item is no longer listed', async () => {
    expect(ids(await search({ q: 'cafe bleu' }), 'album')).toEqual(['alb-cafe'])
    // Archived without its mark: the index row stays, the result does not.
    await pool.query(`update media_item set metadata = '{"legacyHidden": "true"}'
      where id = 'alb-cafe'; delete from resource_search_dirty`)
    expect(group(await search({ q: 'cafe bleu' }), 'album')).toBeUndefined()
    expect(
      (
        await pool.query(
          `select count(*)::int as count from resource_search where id = 'alb-cafe'`,
        )
      ).rows,
    ).toEqual([{ count: 1 }])
  })

  it('answers an empty query without reading the database', async () => {
    const query = vi.spyOn(pool, 'query')
    try {
      for (const q of ['', '   ', '!!!']) {
        expect(await search({ q })).toEqual({
          query: q.trim(),
          libraryScope: 'library',
          groups: [],
          indexing: false,
        })
      }
      expect(query).not.toHaveBeenCalled()
    } finally {
      query.mockRestore()
    }
  })
})
