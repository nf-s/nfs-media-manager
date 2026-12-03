import { sql, type SQL } from 'drizzle-orm'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { trackBrowseFields } from '@repo/schemas/browse'
import {
  type BrowseSearchMediaType,
  browseSearchFieldKeys,
  browseSearchMediaTypes,
  browseSearchValueRows,
  storedBrowseSearch,
} from '@/services/browse-search-values'
import {
  checkBrowseSearchDrift,
  drainBrowseSearchMarks,
  rebuildBrowseSearchRows,
  refreshBrowseSearchForMaintenance,
  renderBrowseSearchRows,
} from '@/services/browse-search-index'
import {
  browseTextSearchFields,
  browseTextSearchIds,
  listBrowseFields,
} from '@/services/browse'
import { artistTagLabels } from '@/services/music-tags'
import { createBrowseSearchCatalogue } from './fixtures/browse-search-catalogue'
import { ExplainSchema } from './fixtures/track-performance'

/**
 * Stored Album and Track search rows on the synthetic catalogue: the
 * derivation finds the same library items as the search it stores, the
 * render keeps the stored rows equal to it after every kind of source write,
 * and deriving a few marked items reads only their own rows.
 */

const catalogue = createBrowseSearchCatalogue({ size: 'integration' })
const database = catalogue.database

vi.mock('@/lib/db', () => ({
  get db() {
    return catalogue.database
  },
}))
vi.mock('@/plugins/registry', async (importOriginal) => {
  const { browseSearchPluginFields } =
    await import('./fixtures/browse-search-catalogue')
  return {
    ...(await importOriginal<typeof import('@/plugins/registry')>()),
    listLoadedScrapePlugins: async () => [
      {
        manifest: {
          id: 'fixture-fields',
          displayName: 'Fixture fields',
          mediaTypes: ['album'],
          browseFields: browseSearchPluginFields,
        },
      },
    ],
  }
})

const IdRowsSchema = z.array(z.object({ id: z.string() }))
const CountRowSchema = z.object({ count: z.coerce.number().int() })
const DiffRowSchema = z.object({
  missing: z.coerce.number().int(),
  extra: z.coerce.number().int(),
})

const ids = async (query: SQL) =>
  IdRowsSchema.parse((await database.execute(query)).rows).map(({ id }) => id)
const countOf = async (query: SQL) =>
  CountRowSchema.parse((await database.execute(query)).rows[0]).count

/** As Album Browse turns a search word into a pattern. */
const pattern = (word: string) => `%${word.replace(/[\\%_]/g, '\\$&')}%`

const allAlbums = sql`select id from media_item where media_type = 'album'`

let searchedKeys: string[] = []
let searchFields: Awaited<ReturnType<typeof listBrowseFields>> = []

beforeAll(async () => {
  searchFields = await listBrowseFields('album')
  const keys = browseSearchFieldKeys(
    'album',
    browseTextSearchFields('album', searchFields),
  )
  if (!keys) throw new Error('Every searched album field must be stored')
  searchedKeys = keys
})

/** Albums the derivation matches with `word` in a searched field. */
const derivedMatches = (word: string) =>
  ids(sql`select distinct id from (${browseSearchValueRows('album', allAlbums)}) derived
    where field = any(${sql.param(searchedKeys)}::text[]) and value ilike ${pattern(word)}
    order by id`)

/** Library albums the search as it reads today matches with `word`. */
const searchMatches = (word: string, sharedArtistTags: boolean) =>
  ids(sql`${sharedArtistTags ? sql`with browse_artist_tag_labels as (${artistTagLabels()}) ` : sql``}
    select library_album.id from media_item library_album
    where library_album.media_type = 'album' and library_album.in_library
      and library_album.id in (${browseTextSearchIds('album', searchFields, pattern(word), sharedArtistTags)})
    order by library_album.id`)

/** Stored rows that differ from the derivation of every item, marked or not. */
async function storedDifference() {
  const derived = browseSearchMediaTypes.map(
    (type) => sql`select id, ${type}::text as media_type, field, value
      from (${browseSearchValueRows(type, sql`select id from targets`)}) ${sql.identifier(`${type}_rows`)}`,
  )
  const result = await database.execute(sql`with targets as materialized (
      select id from media_item
      where in_library
        and media_type::text = any(${sql.param([...browseSearchMediaTypes])}::text[])
      union select media_item_id from browse_search_value
    ),
    derived as materialized (${sql.join(derived, sql` union all `)}),
    stored as materialized (
      select media_item_id as id, media_type, field, value from browse_search_value
    )
    select (select count(*) from (select * from derived except all select * from stored) m) as missing,
      (select count(*) from (select * from stored except all select * from derived) e) as extra`)
  return DiffRowSchema.parse(result.rows[0])
}

const markedIds = () =>
  ids(
    sql`select distinct media_item_id as id from browse_search_dirty order by id`,
  )

const drainAll = { limit: 1000, budgetMs: 60_000 }

describe('derivation', () => {
  // Each word, with the albums it must and must not find, so an empty match
  // on both sides cannot pass for a field.
  const probes: Array<[word: string, finds: string[], misses: string[]]> = [
    [
      'Quartzline',
      ['case-title', 'case-archived', 'case-edition'],
      ['case-title-out'],
    ],
    ['QUARTZLINE', ['case-title'], []],
    ['Velmora', ['case-artist'], ['case-artist-out']],
    ['Oskarine', ['case-core-open'], ['case-core-out']],
    ['Pellucid', [], ['case-core-taken']],
    ['Ruskwell', [], ['case-core-malformed', 'case-core-malformed-shape']],
    ['Voice', ['owned-6'], []],
    ['Catalogue', [], []],
    ['Cindral', ['case-album-tag'], ['case-album-tag-out']],
    ['Smolderine', [], ['case-hidden-tag', 'case-artist-tag-hidden']],
    ['Gossamer', ['case-artist-tag-canon'], ['case-artist-tag-out']],
    ['Murmuration', ['case-artist-tag-alias'], []],
    ['Vellichor', [], ['case-artist-tag-alias']],
    ['Nocturne', ['case-artist-tag-identity'], []],
    ['Starfall', [], ['case-artist-tag-identity']],
    ['Ashgrove', [], ['case-artist-tag-hidden']],
    ['Cinderhush', [], ['case-artist-tag-hidden']],
    ['Wyrdling', ['case-artist-tag-raw'], []],
    ['Quillon', ['case-artist-tag-raw', 'case-artist-tag-case'], []],
    ['Brackenfold', ['case-artist-tag-providers'], []],
    ['Saltmarsh', ['case-artist-tag-providers'], []],
    ['Fernquist', [], ['case-artist-tag-providers']],
    ['Thornwake', ['case-film-tag'], []],
    ['Zelvaria', ['case-country'], ['case-country-out']],
    ['GB', ['case-country'], []],
    ['Glimmerdusk', ['case-plugin-string'], ['case-plugin-out']],
    ['Tidewell', ['case-plugin-array'], ['case-plugin-out']],
    ['Imprint', ['owned-1'], []],
    ['Hushmere', [], ['case-undeclared']],
    ['Falsetitle', [], ['case-undeclared']],
    ['731953', [], ['case-number']],
    ['Brindlewood', ['case-playlist-direct'], ['case-playlist-out']],
    ['Corvidae', ['case-playlist-lt'], ['case-playlist-out']],
    ['Duskmantle', ['case-playlist-track'], []],
    ['Everbright', ['case-collection'], ['case-collection-track-only']],
    ['Playlist', ['owned-3', 'owned-4'], []],
    ['Quorvane', ['case-source'], ['case-source-out']],
    ['zephyrine', ['case-provider'], ['case-provider-out']],
    ['musicbrainz', ['owned-2'], []],
    ['spotify', ['owned-3'], []],
    ['100%', ['case-percent'], ['case-percent-decoy']],
    ['%', ['case-percent'], ['case-percent-decoy']],
    ['snake_case', ['case-underscore'], ['case-underscore-decoy']],
    ['_', ['case-underscore'], ['case-underscore-decoy']],
    ['Back\\Slash', ['case-backslash'], ['case-backslash-decoy']],
    ['\\', ['case-backslash'], ['case-backslash-decoy']],
    ['ørvelund', [], []],
    ['Ëvadne', ['case-unicode'], []],
    ['Pallid', ['case-two-fields'], ['case-two-fields-out']],
    ['Lantern', ['owned-1', 'owned-50', 'owned-40'], ['catalogue-1']],
    ['Vantablue', [], ['catalogue-100']],
    ['Marrow', ['owned-10'], []],
    ['Fixture', ['owned-1'], []],
  ]

  it.each(probes)(
    'finds the library albums the search finds for %s',
    async (word, finds, misses) => {
      const derived = await derivedMatches(word)
      expect(derived).toEqual(await searchMatches(word, false))
      expect(derived).toEqual(await searchMatches(word, true))
      expect(derived).toEqual(expect.arrayContaining(finds))
      for (const id of misses) expect(derived).not.toContain(id)
    },
  )

  it('stores every browse key apart from the built-in fields', () => {
    expect(searchedKeys.sort()).toEqual(
      [
        'albumTag',
        'artist',
        'artistTag',
        'browse:country',
        'browse:fixtureLabels',
        'browse:fixtureMood',
        'browse:fixtureNote',
        'collection',
        'playlist',
        'provider',
        'source',
        'title',
      ].sort(),
    )
    expect(
      browseSearchFieldKeys('album', [
        { key: 'summary', label: 'Summary', type: 'text', filterable: true },
      ]),
    ).toBeUndefined()
  })

  it('derives rows for archived and edition library albums and none for unowned ones', async () => {
    const rows = sql`select distinct id from (${browseSearchValueRows('album', allAlbums)}) derived`
    const derived = new Set(await ids(rows))
    for (const id of ['case-archived', 'case-edition', 'owned-50', 'owned-40'])
      expect(derived).toContain(id)
    expect(
      await countOf(sql`select count(*) from (${rows}) derived
        join media_item m on m.id = derived.id where not m.in_library`),
    ).toBe(0)
    expect(
      await ids(
        sql`select distinct field as id from (${browseSearchValueRows('album', sql`select 'case-undeclared'`)}) derived order by 1`,
      ),
    ).toEqual(['browse:fixtureSecret', 'browse:title', 'title'])
  })
})

/**
 * Library and catalogue tracks for each searched track field, named
 * `tcase-<case>`, on albums of their own so that album search rows keep their
 * values. Each has a library track row unless its case says otherwise.
 */
const trackCasesSql = `
  insert into artist (id, name) values
    ('artist-thistlecombe', 'Thistlecombe Ravel'),
    ('artist-oxbury', 'Oxbury Lattimer');
  insert into tag (id, media_type, name, kind, hidden) values
    ('tag-quenchfield', 'album', 'Quenchfield', 'genre', false),
    ('tag-gloamreach', 'album', 'Gloamreach', 'genre', true),
    ('tag-mistral', 'album', 'Mistral Hum', 'genre', false),
    ('tag-pyrewhisk', 'album', 'Pyrewhisk', 'genre', true),
    ('tag-yarrowmist', 'album', 'Yarrowmist', 'genre', false),
    ('tag-hollowell', 'album', 'Hollowell Drone', 'genre', false);
  insert into media_item (id, slug, media_type, title, in_library) values
    ('tcase-album-lib', 'tcase-album-lib', 'album', 'Brightwater Anthology', true),
    ('tcase-album-out', 'tcase-album-out', 'album', 'Farrowdeep Sessions', false);
  insert into album (media_item_id) values ('tcase-album-lib'), ('tcase-album-out');
  insert into media_item_tag (media_item_id, tag_id) values
    ('tcase-album-lib', 'tag-quenchfield'), ('tcase-album-lib', 'tag-gloamreach'),
    ('tcase-album-out', 'tag-quenchfield'), ('tcase-album-out', 'tag-hollowell');
  insert into playlist (id, name, kind, source) values
    ('tplaylist-larkspur', 'Larkspur Mixtape', 'playlist', null),
    ('tcollection-larkspur', 'Larkspur Shelf', 'collection', null),
    ('tplaylist-ombrevale', 'Ombrevale Sync', 'playlist', 'spotify'),
    ('tplaylist-liked', 'Vesperline Favourites', 'playlist', 'spotify-liked');

  insert into media_item (id, slug, media_type, title, in_library, source_label, metadata)
  select id, id, 'track', title, owned, source, metadata::jsonb from (values
    ('tcase-title', 'Wintermoor Lament', true, null, '{}'),
    ('tcase-title-out', 'Wintermoor Lament', false, null, '{}'),
    ('tcase-archived', 'Wintermoor Echo', true, null, '{"legacyHidden": "true"}'),
    ('tcase-artist', 'Plain Song A', true, null, '{}'),
    ('tcase-artist-role', 'Plain Song B', true, null, '{}'),
    ('tcase-album-name', 'Plain Song C', true, null, '{}'),
    ('tcase-album-linked', 'Plain Song D', true, null, '{}'),
    ('tcase-album-outside', 'Plain Song E', true, null, '{}'),
    ('tcase-no-album', 'Plain Song F', true, null, '{}'),
    ('tcase-no-library-track', 'Plain Song G', true, null, '{}'),
    ('tcase-playlist', 'Plain Song H', true, null, '{}'),
    ('tcase-collection', 'Plain Song I', true, null, '{}'),
    ('tcase-track-tag', 'Plain Song J', true, null, '{}'),
    ('tcase-track-tag-hidden', 'Plain Song K', true, null, '{}'),
    ('tcase-track-tag-removed', 'Plain Song L', true, null, '{}'),
    ('tcase-track-tag-film', 'Plain Song M', true, null, '{}'),
    ('tcase-artist-tag', 'Plain Song N', true, null, '{}'),
    ('tcase-source-spotify', 'Plain Song O', true, 'spotify', '{}'),
    ('tcase-source-liked', 'Plain Song P', true, 'spotify', '{}'),
    ('tcase-source-album', 'Plain Song Q', true, null, '{}'),
    ('tcase-source-album-out', 'Plain Song R', true, null, '{}'),
    ('tcase-lastfm', 'Plain Song S', true, 'lastfm', '{}'),
    ('tcase-spotify-search', 'Plain Song T', true, 'spotify-search', '{"spotifyTrackSearch": {}}'),
    ('tcase-percent', 'Tq 100% Pure', true, null, '{}'),
    ('tcase-percent-decoy', 'Tq 1000 Pure', true, null, '{}'),
    ('tcase-underscore', 'Tq snake_case', true, null, '{}'),
    ('tcase-underscore-decoy', 'Tq snakeXcase', true, null, '{}'),
    ('tcase-backslash', 'Tq Back\\Slash', true, null, '{}'),
    ('tcase-backslash-decoy', 'Tq BackSlash', true, null, '{}'),
    ('tcase-unowned', 'Unowned Kestrelmoor', false, 'spotify', '{}')
  ) t(id, title, owned, source, metadata);
  insert into library_track (media_item_id, album_media_item_id, album_name, spotify_track_id)
  select id, album, album_name, spotify from (values
    ('tcase-title', 'tcase-album-lib', null, null),
    ('tcase-title-out', null, null, null),
    ('tcase-archived', null, null, null),
    ('tcase-artist', null, null, null),
    ('tcase-artist-role', null, null, null),
    ('tcase-album-name', 'tcase-album-lib', 'Saffronvale Tapes', null),
    ('tcase-album-linked', 'tcase-album-lib', null, null),
    ('tcase-album-outside', 'tcase-album-out', null, null),
    ('tcase-no-album', null, null, null),
    ('tcase-playlist', null, null, null),
    ('tcase-collection', null, null, null),
    ('tcase-track-tag', null, null, null),
    ('tcase-track-tag-hidden', null, null, null),
    ('tcase-track-tag-removed', null, null, null),
    ('tcase-track-tag-film', null, null, null),
    ('tcase-artist-tag', null, null, null),
    ('tcase-source-spotify', null, null, 'tq-spotify-1'),
    ('tcase-source-liked', null, null, 'tq-spotify-2'),
    ('tcase-source-album', 'tcase-album-lib', null, 'tq-spotify-3'),
    ('tcase-source-album-out', 'tcase-album-out', null, null),
    ('tcase-lastfm', null, null, null),
    ('tcase-spotify-search', null, null, 'tq-spotify-4'),
    ('tcase-percent', null, null, null),
    ('tcase-percent-decoy', null, null, null),
    ('tcase-underscore', null, null, null),
    ('tcase-underscore-decoy', null, null, null),
    ('tcase-backslash', null, null, null),
    ('tcase-backslash-decoy', null, null, null),
    ('tcase-unowned', 'tcase-album-lib', 'Kestrelmoor Album', 'tq-spotify-5')
  ) t(id, album, album_name, spotify);
  insert into track (id, album_media_item_id, track_media_item_id, title, position) values
    ('tcase-row-source-album', 'tcase-album-lib', 'tcase-source-album', 'Plain Song Q', 1),
    ('tcase-row-source-album-out', 'tcase-album-out', 'tcase-source-album-out', 'Plain Song R', 1);
  insert into media_credit (media_item_id, artist_id, role, billing_order) values
    ('tcase-artist', 'artist-thistlecombe', 'artist', 0),
    ('tcase-artist-role', 'artist-oxbury', 'writer', 0),
    ('tcase-artist-role', 'artist-halvard', 'producer', 1),
    ('tcase-artist-tag', 'artist-halvard', 'artist', 0),
    ('tcase-artist-tag', 'artist-ilsabet', 'artist', 1),
    ('tcase-artist-tag', 'artist-ostrander', 'artist', 2),
    ('tcase-unowned', 'artist-thistlecombe', 'artist', 0);
  insert into playlist_item (playlist_id, media_item_id, position) values
    ('tplaylist-larkspur', 'tcase-playlist', 0),
    ('tcollection-larkspur', 'tcase-collection', 0),
    ('tplaylist-ombrevale', 'tcase-source-spotify', 0),
    ('tplaylist-liked', 'tcase-source-liked', 0),
    ('tplaylist-larkspur', 'tcase-unowned', 1);
  insert into track_tag (media_item_id, tag_id, owner) values
    ('tcase-track-tag', 'tag-mistral', 'added'),
    ('tcase-track-tag-hidden', 'tag-pyrewhisk', 'added'),
    ('tcase-track-tag-removed', 'tag-mistral', 'removed'),
    ('tcase-track-tag-film', 'tag-yarrowmist', 'added'),
    ('tcase-unowned', 'tag-mistral', 'added');
  insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id) values
    ('listener', 'plain artist', 'plain song s', 'tcase-lastfm');
  -- Triggers keep a track tag on an album tag; the search still tests the
  -- tag's media type, so a track tag of a film tag must not be found.
  alter table tag disable trigger tag_immutable_scope;
  update tag set media_type = 'film' where id = 'tag-yarrowmist';
  alter table tag enable trigger tag_immutable_scope;
`

describe('track derivation', () => {
  beforeAll(async () => {
    await catalogue.pool.query(trackCasesSql)
    await catalogue.pool.query('vacuum analyze')
  })

  const trackKeys = () => {
    const keys = browseSearchFieldKeys(
      'track',
      browseTextSearchFields('track', trackBrowseFields),
    )
    if (!keys) throw new Error('Every searched track field must be stored')
    return keys
  }
  const allTracks = sql`select id from media_item where media_type = 'track'`

  /** Tracks the derivation matches with `word` in a searched field. */
  const derivedTrackMatches = (word: string) =>
    ids(sql`select distinct id from (${browseSearchValueRows('track', allTracks)}) derived
      where field = any(${sql.param(trackKeys())}::text[]) and value ilike ${pattern(word)}
      order by id`)

  /**
   * Library tracks the search as it reads today matches with `word`, in each
   * of its forms; the outer query of Browse keeps library tracks.
   */
  const trackSearchMatches = (
    word: string,
    sharedArtistTags: boolean,
    matchWithinTracks: boolean,
  ) =>
    ids(sql`${sharedArtistTags ? sql`with browse_artist_tag_labels as (${artistTagLabels()}) ` : sql``}
      select library_track_item.id from media_item library_track_item
      where library_track_item.media_type = 'track' and library_track_item.in_library
        and library_track_item.id in (${browseTextSearchIds('track', trackBrowseFields, pattern(word), sharedArtistTags, matchWithinTracks)})
      order by library_track_item.id`)

  const probes: Array<[word: string, finds: string[], misses: string[]]> = [
    ['Wintermoor', ['tcase-title', 'tcase-archived'], ['tcase-title-out']],
    ['wINTERMOOR', ['tcase-title'], []],
    ['Thistlecombe', ['tcase-artist'], ['tcase-unowned']],
    ['Oxbury', [], ['tcase-artist-role']],
    ['Saffronvale', ['tcase-album-name'], []],
    [
      'Brightwater',
      ['tcase-title', 'tcase-album-linked', 'tcase-source-album'],
      ['tcase-album-name'],
    ],
    ['Farrowdeep', ['tcase-album-outside'], []],
    ['Kestrelmoor', [], ['tcase-unowned']],
    ['Larkspur', ['tcase-playlist'], ['tcase-collection', 'tcase-unowned']],
    ['Shelf', [], ['tcase-collection']],
    ['Ombrevale', ['tcase-source-spotify'], []],
    ['Mistral', ['tcase-track-tag'], ['tcase-track-tag-removed']],
    ['Pyrewhisk', [], ['tcase-track-tag-hidden']],
    ['Yarrowmist', [], ['tcase-track-tag-film']],
    [
      'Quenchfield',
      ['tcase-title', 'tcase-album-name', 'tcase-album-outside'],
      ['tcase-no-album'],
    ],
    ['Gloamreach', [], ['tcase-title']],
    ['Hollowell', ['tcase-album-outside', 'tcase-source-album-out'], []],
    ['Gossamer', ['tcase-artist-tag'], ['tcase-artist-role']],
    ['Murmuration', ['tcase-artist-tag'], []],
    ['Vellichor', [], ['tcase-artist-tag']],
    ['Ashgrove', [], ['tcase-artist-tag']],
    ['Smolderine', [], ['tcase-artist-tag']],
    ['Spotify', ['tcase-source-spotify', 'tcase-spotify-search'], []],
    ['playlists', ['tcase-source-spotify'], ['tcase-source-liked']],
    ['Liked', ['tcase-source-liked', 'tcase-source-spotify'], ['tcase-lastfm']],
    ['Last.fm', ['tcase-lastfm'], ['tcase-no-album']],
    ['search', ['tcase-spotify-search'], ['tcase-lastfm']],
    ['/', ['tcase-source-spotify', 'tcase-source-liked'], ['tcase-lastfm']],
    [
      'Unmatched',
      ['tcase-lastfm', 'tcase-no-album'],
      ['tcase-source-spotify', 'tcase-source-album', 'tcase-no-library-track'],
    ],
    ['list', ['tcase-source-album'], ['tcase-source-album-out']],
    ['Not', ['tcase-no-album', 'tcase-no-library-track'], ['tcase-title']],
    ['library', ['tcase-title', 'tcase-no-album'], []],
    ['Fixture', ['track-3-1'], []],
    ['100%', ['tcase-percent'], ['tcase-percent-decoy']],
    ['%', ['tcase-percent'], ['tcase-percent-decoy']],
    ['snake_case', ['tcase-underscore'], ['tcase-underscore-decoy']],
    ['_', ['tcase-underscore'], ['tcase-underscore-decoy']],
    ['Back\\Slash', ['tcase-backslash'], ['tcase-backslash-decoy']],
    ['\\', ['tcase-backslash'], ['tcase-backslash-decoy']],
    ['Corvidae', ['track-corvidae'], []],
    ['Vantablue', [], []],
  ]

  it.each(probes)(
    'finds the library tracks the search finds for %s',
    async (word, finds, misses) => {
      const derived = await derivedTrackMatches(word)
      for (const shared of [false, true])
        for (const withinTracks of [false, true])
          expect(derived).toEqual(
            await trackSearchMatches(word, shared, withinTracks),
          )
      expect(derived).toEqual(expect.arrayContaining(finds))
      for (const id of misses) expect(derived).not.toContain(id)
    },
  )

  it('stores each searched track field under its key', () => {
    expect(trackKeys().sort()).toEqual(
      [
        'album',
        'albumLink',
        'albumTag',
        'artist',
        'artistTag',
        'playlist',
        'source',
        'spotifyMatch',
        'title',
        'trackTag',
      ].sort(),
    )
    expect(
      browseSearchFieldKeys('track', [
        { key: 'musicalKey', label: 'Key', type: 'text', filterable: true },
      ]),
    ).toBeUndefined()
  })

  it('reads library Track searches from stored rows', async () => {
    const searched = browseTextSearchFields('track', trackBrowseFields)
    const uncapped = Number.MAX_SAFE_INTEGER
    expect(
      await storedBrowseSearch(database, 'track', {}, searched, uncapped),
    ).toMatchObject({ mediaType: 'track' })
    expect(
      await storedBrowseSearch(
        database,
        'track',
        { libraryScope: 'all' },
        searched,
        uncapped,
      ),
    ).toBeUndefined()
    expect(
      await storedBrowseSearch(
        database,
        'album',
        {},
        browseTextSearchFields('album', searchFields),
        uncapped,
      ),
    ).toMatchObject({ mediaType: 'album' })
  })

  it('derives rows for archived library tracks and none for unowned ones', async () => {
    const rows = sql`select distinct id from (${browseSearchValueRows('track', allTracks)}) derived`
    const derived = new Set(await ids(rows))
    for (const id of [
      'tcase-archived',
      'tcase-lastfm',
      'tcase-no-library-track',
    ])
      expect(derived).toContain(id)
    expect(
      await countOf(sql`select count(*) from (${rows}) derived
        join media_item m on m.id = derived.id where not m.in_library`),
    ).toBe(0)
    const values = await ids(
      sql`select field || '=' || value as id from (${browseSearchValueRows('track', sql`select 'tcase-album-name'`)}) derived`,
    )
    expect(values.sort()).toEqual([
      'album=Saffronvale Tapes',
      'albumLink=In library',
      'albumTag=Quenchfield',
      'spotifyMatch=Unmatched',
      'title=Plain Song C',
    ])
    expect(
      await ids(
        sql`select distinct id from (${browseSearchValueRows('track', sql`select id from media_item where media_type = 'album'`)}) derived`,
      ),
    ).toEqual([])
  })
})

describe('render', () => {
  it('stores the derivation of every library album and writes nothing the second time', async () => {
    expect((await markedIds()).length).toBeGreaterThan(0)
    const started = performance.now()
    const rebuilt = await rebuildBrowseSearchRows(database)
    process.stdout.write(
      `rebuild: ${rebuilt.swept} items swept, ${rebuilt.written} rows written in ${Math.round(performance.now() - started)} ms\n`,
    )
    expect(rebuilt.written).toBeGreaterThan(0)
    expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
    expect(await markedIds()).toEqual([])
    const drift = await checkBrowseSearchDrift(database)
    expect(drift).toMatchObject({
      markedItems: 0,
      driftItems: 0,
      unmarkedDrift: 0,
    })
    const covered = sql`media_type in ('album', 'track') and in_library`
    expect(drift.libraryItems).toBe(
      await countOf(sql`select count(*) from media_item where ${covered}`),
    )
    const library = await ids(sql`select id from media_item where ${covered}`)
    expect(await renderBrowseSearchRows(database, library)).toEqual({
      items: library.length,
      removed: 0,
      added: 0,
    })
    expect((await rebuildBrowseSearchRows(database)).written).toBe(0)
  })

  const creditsPath = sql`array[${coreSeriesCreditsMetadataKey}::text, 'credits', '0', 'name']`
  const writes: Array<[label: string, write: SQL, marked: string[]]> = [
    [
      'a title',
      sql`update media_item set title = 'Quartzline Dawn' where id = 'case-title'`,
      ['case-title'],
    ],
    [
      'a source label',
      sql`update media_item set source_label = 'Brumewick Import' where id = 'case-source'`,
      ['case-source'],
    ],
    [
      'a browse value',
      sql`update media_item set metadata = jsonb_set(metadata, '{browse,country}', '["Ostrevia"]')
        where id = 'case-country'`,
      ['case-country'],
    ],
    [
      'a retained Core credit',
      sql`update media_item set metadata = jsonb_set(metadata, ${creditsPath}, '"Oskarine Brell"')
        where id = 'case-core-open'`,
      ['case-core-open'],
    ],
    [
      'a billing order that takes a Core credit slot',
      sql`update media_credit set billing_order = 1
        where media_item_id = 'case-core-open' and artist_id = 'artist-2'`,
      ['case-core-open'],
    ],
    [
      'a new artist credit',
      sql`insert into media_credit (media_item_id, artist_id, role, billing_order)
        values ('case-title', 'artist-velmora', 'artist', 3)`,
      ['case-title'],
    ],
    [
      'a removed artist credit',
      sql`delete from media_credit where media_item_id = 'case-artist' and artist_id = 'artist-1'`,
      ['case-artist'],
    ],
    [
      'an artist name',
      sql`update artist set name = 'Velmora Tessane' where id = 'artist-velmora'`,
      ['case-artist', 'case-title'],
    ],
    [
      'an album tag link',
      sql`insert into media_item_tag (media_item_id, tag_id) values ('case-source', 'tag-cindral')`,
      ['case-source'],
    ],
    [
      'a tag name',
      sql`update tag set name = 'Cindral Swell' where id = 'tag-cindral'`,
      ['case-album-tag', 'case-source'],
    ],
    [
      'a hidden tag shown',
      sql`update tag set hidden = false where id = 'tag-smolderine'`,
      ['case-hidden-tag', 'case-artist-tag-hidden'],
    ],
    [
      'a new tag for a raw artist label',
      sql`insert into tag (id, media_type, name, kind)
        values ('tag-wyrdling', 'album', 'Wyrdling folk', 'genre')`,
      ['case-artist-tag-raw'],
    ],
    [
      'a tag alias',
      sql`insert into tag_alias (source_tag_id, target_tag_id) values ('tag-wyrdling', 'tag-lumenfall')`,
      ['case-artist-tag-raw'],
    ],
    [
      'a tag identity',
      sql`insert into tag_identity (media_type, normalized_name, kind, tag_id)
        values ('album', 'vellichor', 'genre', 'tag-lumenfall')`,
      ['case-artist-tag-alias'],
    ],
    [
      'a current artist profile',
      sql`with snapshot as (
          insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
          values ('snapshot-halvard-2', 'artist-halvard', 'musicbrainz', '{}', '{"tags": ["Hollowmere"]}')
          returning id
        )
        update artist_provider_current_state set latest_snapshot_id = (select id from snapshot)
        where artist_id = 'artist-halvard'`,
      ['case-artist-tag-canon'],
    ],
    [
      'the tags of a current profile snapshot',
      sql`update artist_provider_snapshot set normalized_data = '{"tags": ["Brackenfold", "Peatmoss"]}'
        where id = 'snapshot-wendeline-lastfm'`,
      ['case-artist-tag-providers'],
    ],
    [
      'a playlist name reached through a library track',
      sql`update playlist set name = 'Corvidae Reels' where id = 'playlist-corvidae'`,
      ['case-playlist-lt'],
    ],
    [
      'a playlist entry for a track',
      sql`insert into playlist_item (playlist_id, media_item_id, position)
        values ('playlist-brindlewood', 'track-everbright', 5)`,
      ['case-collection-track-only'],
    ],
    [
      'the album of a library track in a playlist',
      sql`update library_track set album_media_item_id = 'case-title' where media_item_id = 'track-corvidae'`,
      ['case-playlist-lt', 'case-title'],
    ],
    [
      'a track row of a track in a playlist',
      sql`insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('track-row-duskmantle-2', 'case-source', 'track-duskmantle', 'Mantle Song', 1)`,
      ['case-source'],
    ],
    [
      'a collection name',
      sql`update playlist set name = 'Everbright Compendium' where id = 'collection-everbright'`,
      ['case-collection'],
    ],
    [
      'a collection entry',
      sql`delete from playlist_item where playlist_id = 'collection-everbright' and media_item_id = 'case-collection'`,
      ['case-collection'],
    ],
    [
      'a provider reference',
      sql`insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
        values ('case-title-quillfeather', 'case-title', 'quillfeather', 'album', 'case-title')`,
      ['case-title'],
    ],
    [
      'an album leaving the library',
      sql`update media_item set in_library = false where id = 'case-provider'`,
      ['case-provider'],
    ],
    [
      'an album joining the library',
      sql`update media_item set in_library = true where id = 'case-title-out'`,
      ['case-title-out'],
    ],
    [
      'a media type',
      sql`update media_item set media_type = 'film' where id = 'case-percent-decoy'`,
      ['case-percent-decoy'],
    ],
    [
      'a deleted album',
      sql`delete from media_item where id = 'case-underscore-decoy'`,
      ['case-underscore-decoy'],
    ],
  ]

  async function marksAndRenders(write: SQL, marked: string[]) {
    await database.execute(write)
    expect(await markedIds()).toEqual(expect.arrayContaining(marked))
    // The write changed what is derived, and only marked items differ.
    const before = await storedDifference()
    expect(before.missing + before.extra).toBeGreaterThan(0)
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      unmarkedDrift: 0,
    })
    const drained = await drainBrowseSearchMarks(database, {
      limit: 1000,
      budgetMs: 60_000,
    })
    expect(drained).toMatchObject({ pending: false })
    expect(drained.rendered).toBeGreaterThanOrEqual(marked.length)
    expect(await markedIds()).toEqual([])
    expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
  }

  it.each(writes)('marks and renders %s', async (_label, write, marked) =>
    marksAndRenders(write, marked),
  )

  // Each kind of write a track's rows read, on the track cases.
  const trackWrites: Array<[label: string, write: SQL, marked: string[]]> = [
    [
      'a track title',
      sql`update media_item set title = 'Wintermoor Dirge' where id = 'tcase-title'`,
      ['tcase-title'],
    ],
    [
      'a track artist credit',
      sql`insert into media_credit (media_item_id, artist_id, role, billing_order)
        values ('tcase-playlist', 'artist-thistlecombe', 'artist', 0)`,
      ['tcase-playlist'],
    ],
    [
      'the name of an artist credited on tracks',
      sql`update artist set name = 'Thistlecombe Ravelle' where id = 'artist-thistlecombe'`,
      ['tcase-artist', 'tcase-playlist'],
    ],
    [
      'an album name of a library track',
      sql`update library_track set album_name = 'Saffronvale Reels' where media_item_id = 'tcase-album-name'`,
      ['tcase-album-name'],
    ],
    [
      'the title of an album tracks link',
      sql`update media_item set title = 'Brightwater Compendium' where id = 'tcase-album-lib'`,
      ['tcase-title', 'tcase-album-linked', 'tcase-source-album'],
    ],
    [
      'an album link of a library track',
      sql`update library_track set album_media_item_id = 'tcase-album-lib' where media_item_id = 'tcase-no-album'`,
      ['tcase-no-album'],
    ],
    [
      'a playlist entry of a track',
      sql`insert into playlist_item (playlist_id, media_item_id, position)
        values ('tplaylist-larkspur', 'tcase-no-album', 2)`,
      ['tcase-no-album'],
    ],
    [
      'the name of a playlist holding tracks',
      sql`update playlist set name = 'Larkspur Reels' where id = 'tplaylist-larkspur'`,
      ['tcase-playlist', 'tcase-no-album'],
    ],
    [
      'the source of a playlist holding tracks',
      sql`update playlist set source = 'spotify-liked' where id = 'tplaylist-ombrevale'`,
      ['tcase-source-spotify'],
    ],
    [
      'a track tag',
      sql`insert into track_tag (media_item_id, tag_id, owner) values ('tcase-artist', 'tag-mistral', 'added')`,
      ['tcase-artist'],
    ],
    [
      'a track tag leaving Browse',
      sql`update track_tag set owner = 'removed'
        where media_item_id = 'tcase-track-tag' and tag_id = 'tag-mistral'`,
      ['tcase-track-tag'],
    ],
    [
      'the name of a track tag',
      sql`update tag set name = 'Mistral Drone' where id = 'tag-mistral'`,
      ['tcase-artist'],
    ],
    [
      'a hidden track tag shown',
      sql`update tag set hidden = false where id = 'tag-pyrewhisk'`,
      ['tcase-track-tag-hidden'],
    ],
    [
      'a tag of an album tracks link',
      sql`insert into media_item_tag (media_item_id, tag_id) values ('tcase-album-lib', 'tag-hollowell')`,
      [
        'tcase-title',
        'tcase-album-name',
        'tcase-no-album',
        'tcase-source-album',
      ],
    ],
    [
      'the name of a tag of albums tracks link',
      sql`update tag set name = 'Quenchfield Glow' where id = 'tag-quenchfield'`,
      ['tcase-title', 'tcase-album-outside', 'tcase-source-album-out'],
    ],
    [
      'the profile tags of an artist credited on a track',
      sql`update artist_provider_snapshot set normalized_data = '{"tags": ["Vellichor", "Peatmoss"]}'
        where id = 'snapshot-ostrander'`,
      ['tcase-artist-tag'],
    ],
    [
      'a tag identity for an artist label of a track',
      sql`insert into tag_identity (media_type, normalized_name, kind, tag_id)
        values ('album', 'peatmoss', 'genre', 'tag-hollowell')`,
      ['tcase-artist-tag'],
    ],
    [
      'an album listing a track',
      sql`insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('tcase-row-lastfm', 'tcase-album-lib', 'tcase-lastfm', 'Plain Song S', 2)`,
      ['tcase-lastfm'],
    ],
    [
      'an album listing tracks joining the library',
      sql`update media_item set in_library = true where id = 'tcase-album-out'`,
      ['tcase-source-album-out', 'tcase-album-out'],
    ],
    [
      'a Last.fm source of a track',
      sql`delete from lastfm_track_source where track_media_item_id = 'tcase-lastfm'`,
      ['tcase-lastfm'],
    ],
    [
      'a Spotify track search of a track',
      sql`update media_item set metadata = metadata || '{"spotifyTrackSearch": {}}'::jsonb
        where id = 'tcase-artist'`,
      ['tcase-artist'],
    ],
    [
      'a Spotify track ID',
      sql`update library_track set spotify_track_id = 'tq-spotify-9' where media_item_id = 'tcase-lastfm'`,
      ['tcase-lastfm'],
    ],
    [
      'a track source label',
      sql`update media_item set source_label = 'spotify-search' where id = 'tcase-source-album'`,
      ['tcase-source-album'],
    ],
    [
      'an album link removed',
      sql`update library_track set album_media_item_id = null where media_item_id = 'tcase-album-linked'`,
      ['tcase-album-linked'],
    ],
    [
      'a library track row of a library item',
      sql`insert into library_track (media_item_id) values ('tcase-no-library-track')`,
      ['tcase-no-library-track'],
    ],
    [
      'a playlist becoming a collection',
      sql`update playlist set kind = 'collection' where id = 'tplaylist-larkspur'`,
      ['tcase-playlist', 'tcase-no-album'],
    ],
    [
      'a track leaving the library',
      sql`update media_item set in_library = false where id = 'tcase-percent-decoy'`,
      ['tcase-percent-decoy'],
    ],
    [
      'a track joining the library',
      sql`update media_item set in_library = true where id = 'tcase-title-out'`,
      ['tcase-title-out'],
    ],
    [
      'a deleted track',
      sql`delete from media_item where id = 'tcase-underscore-decoy'`,
      ['tcase-underscore-decoy'],
    ],
  ]

  it.each(trackWrites)('marks and renders %s', async (_label, write, marked) =>
    marksAndRenders(write, marked),
  )

  it('leaves the marks while a write stays in flight past the wait and renders them after it commits', async () => {
    const writer = await catalogue.pool.connect()
    let during: Awaited<ReturnType<typeof drainBrowseSearchMarks>>
    try {
      await database.execute(
        sql`update media_item set title = 'Copper Atlas Reprise' where id = 'case-artist'`,
      )
      await writer.query('begin')
      await writer.query(
        `update media_item set title = 'Quartzline Noon' where id = 'case-edition'`,
      )
      const started = performance.now()
      during = await drainBrowseSearchMarks(database, drainAll)
      // The batch waited for the writer before skipping.
      expect(performance.now() - started).toBeGreaterThanOrEqual(200)
      expect(await markedIds()).toEqual(['case-artist'])
      await writer.query('commit')
    } finally {
      await writer.query('rollback')
      writer.release()
    }
    expect(during).toEqual({
      rendered: 0,
      written: 0,
      pending: true,
      writersInFlight: true,
    })
    expect(await markedIds()).toEqual(['case-artist', 'case-edition'])
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      markedItems: 2,
      unmarkedDrift: 0,
    })
    expect(await drainBrowseSearchMarks(database, drainAll)).toMatchObject({
      rendered: 2,
      pending: false,
      writersInFlight: false,
    })
    expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
  })

  it('reports and repairs stored rows changed without a mark', async () => {
    await database.execute(sql`update browse_search_value set value = 'Quartzline Tampered'
      where media_item_id = 'case-title' and field = 'title'`)
    await database.execute(sql`insert into browse_search_value
      select * from browse_search_value where media_item_id = 'case-artist' and field = 'title'`)
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      markedItems: 0,
      driftItems: 2,
      missingRows: 1,
      extraRows: 2,
      orphanRows: 0,
      unmarkedDrift: 3,
    })
    expect(
      await renderBrowseSearchRows(database, ['case-title', 'case-artist']),
    ).toEqual({ items: 2, removed: 2, added: 1 })
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      unmarkedDrift: 0,
    })
  })

  it('reports and removes stored rows of an unowned album', async () => {
    await database.execute(sql`insert into browse_search_value (media_item_id, media_type, field, value)
      values ('case-provider-out', 'album', 'title', 'Slate Ford')`)
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      orphanRows: 1,
      unmarkedDrift: 1,
    })
    expect(
      await renderBrowseSearchRows(database, ['case-provider-out']),
    ).toEqual({ items: 1, removed: 1, added: 0 })
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      unmarkedDrift: 0,
    })
  })

  it('reads one statement when maintenance has nothing to do, and sweeps a due pass', async () => {
    catalogue.logQuery.mockClear()
    expect(await refreshBrowseSearchForMaintenance(database)).toBe(false)
    expect(catalogue.logQuery).toHaveBeenCalledOnce()

    await database.execute(sql`insert into browse_search_value (media_item_id, media_type, field, value)
      values ('catalogue-7', 'album', 'title', 'Stale Row')`)
    await database.execute(
      sql`update browse_search_state set swept_at = now() - interval '2 days' where id`,
    )
    expect(await refreshBrowseSearchForMaintenance(database)).toBe(true)
    expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
    expect(await refreshBrowseSearchForMaintenance(database)).toBe(false)
  })
})

// A write's trigger finds the items it marks in the rows committed when it
// runs. Two concurrent writes each mark what the other's commit changes, so
// a render must not run between their commits.
describe('writes concurrent with a render', () => {
  const values = (id: string, field: string) =>
    ids(sql`select value as id from browse_search_value
      where media_item_id = ${id} and field = ${field} order by value`)

  async function waitingOn(event: 'advisory' | 'transactionid') {
    for (let attempt = 0; attempt < 250; attempt++) {
      const waiting = await countOf(sql`select count(*) from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and wait_event = ${event}`)
      if (waiting > 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`No session waited on a ${event} lock`)
  }

  async function withRaceItems(setup: string, run: () => Promise<void>) {
    await catalogue.pool.query(setup)
    await drainBrowseSearchMarks(database, drainAll)
    try {
      await run()
    } finally {
      await catalogue.pool.query(`delete from media_item where id like 'race-%';
        delete from tag where id like 'race-%'; delete from playlist where id like 'race-%'`)
      await drainBrowseSearchMarks(database, drainAll)
    }
  }

  const twoAlbumsAndATrack = `insert into media_item (id, slug, media_type, title) values
      ('race-album-a', 'race-album-a', 'album', 'Race Album One'),
      ('race-album-b', 'race-album-b', 'album', 'Race Album Two'),
      ('race-track', 'race-track', 'track', 'Race Song');
    insert into album (media_item_id) values ('race-album-a'), ('race-album-b');
    insert into library_track (media_item_id, album_media_item_id) values ('race-track', 'race-album-a');`

  // The write's statement runs while the track links another album, and the
  // relink commits before the write does.
  async function writeAcrossRelink(write: string) {
    const writer = await catalogue.pool.connect()
    try {
      await writer.query('begin')
      await writer.query(write)
      await database.execute(sql`update library_track set album_media_item_id = 'race-album-b'
        where media_item_id = 'race-track'`)
      const during = await drainBrowseSearchMarks(database, drainAll)
      await writer.query('commit')
      return during
    } finally {
      await writer.query('rollback')
      writer.release()
    }
  }

  it("stores the album tag of a track's new album tagged while it was relinked", async () =>
    withRaceItems(
      `${twoAlbumsAndATrack}
      insert into tag (id, media_type, name, kind, hidden) values ('race-tag', 'album', 'Zyzzogeton', 'genre', false);`,
      async () => {
        const during = await writeAcrossRelink(
          `insert into media_item_tag (media_item_id, tag_id) values ('race-album-b', 'race-tag')`,
        )
        expect(await checkBrowseSearchDrift(database)).toMatchObject({
          unmarkedDrift: 0,
        })
        await drainBrowseSearchMarks(database, drainAll)
        expect(await values('race-track', 'albumTag')).toEqual(['Zyzzogeton'])
        expect(during).toMatchObject({ rendered: 0, writersInFlight: true })
      },
    ))

  it("stores the playlist of a track on its new album's rows when added while it was relinked", async () =>
    withRaceItems(
      `${twoAlbumsAndATrack}
      insert into playlist (id, name, kind) values ('race-playlist', 'Quomodocunquize', 'playlist');`,
      async () => {
        const during = await writeAcrossRelink(
          `insert into playlist_item (playlist_id, media_item_id, position) values ('race-playlist', 'race-track', 0)`,
        )
        expect(await checkBrowseSearchDrift(database)).toMatchObject({
          unmarkedDrift: 0,
        })
        await drainBrowseSearchMarks(database, drainAll)
        expect(await values('race-album-b', 'playlist')).toEqual([
          'Quomodocunquize',
        ])
        expect(during).toMatchObject({ rendered: 0, writersInFlight: true })
      },
    ))

  it('holds a write behind a rendering batch, then keeps the marks it adds', async () =>
    withRaceItems(
      `${twoAlbumsAndATrack}
      insert into tag (id, media_type, name, kind, hidden) values ('race-tag', 'album', 'Zyzzogeton', 'genre', false);`,
      async () => {
        await database.execute(
          sql`update media_item set title = 'Race Song Renamed' where id = 'race-track'`,
        )
        const locker = await catalogue.pool.connect()
        const writer = await catalogue.pool.connect()
        try {
          // The batch waits to delete the track's mark, holding its lock.
          await locker.query('begin')
          await locker.query(
            `select 1 from browse_search_dirty where media_item_id = 'race-track' for update`,
          )
          const drained = drainBrowseSearchMarks(database, drainAll)
          await waitingOn('transactionid')
          await writer.query('begin')
          const write = writer.query(
            `insert into media_item_tag (media_item_id, tag_id) values ('race-album-a', 'race-tag')`,
          )
          await waitingOn('advisory')
          await locker.query('commit')
          expect(await drained).toMatchObject({ rendered: 1, pending: false })
          await write
          await writer.query('commit')
        } finally {
          await locker.query('rollback')
          await writer.query('rollback')
          locker.release()
          writer.release()
        }
        expect(await markedIds()).toEqual(['race-album-a', 'race-track'])
        expect(await checkBrowseSearchDrift(database)).toMatchObject({
          unmarkedDrift: 0,
        })
        await drainBrowseSearchMarks(database, drainAll)
        expect(await values('race-track', 'albumTag')).toEqual(['Zyzzogeton'])
        expect(await values('race-track', 'title')).toEqual([
          'Race Song Renamed',
        ])
      },
    ))

  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms))
  const renameAlbum = sql`update media_item set title = 'Race Album Renamed' where id = 'race-album-b'`

  it('renders between writers whose transactions overlap', async () =>
    withRaceItems(twoAlbumsAndATrack, async () => {
      await database.execute(renameAlbum)
      const writers = [
        await catalogue.pool.connect(),
        await catalogue.pool.connect(),
      ]
      let writing = true
      // Each writer keeps a 300 ms transaction open, one starting 150 ms
      // after the other, so one is always in flight.
      const write = async (index: number) => {
        const writer = writers[index]
        if (!writer) return
        await pause(150 * index)
        while (writing) {
          await writer.query('begin')
          await writer.query(`update media_item set title = title
            where id = ${index === 0 ? "'race-album-a'" : "'race-track'"}`)
          await pause(300)
          await writer.query('commit')
        }
      }
      const running = [write(0), write(1)]
      let rendered = 0
      try {
        await pause(400)
        const started = performance.now()
        while (rendered === 0 && performance.now() - started < 5000)
          rendered += (await drainBrowseSearchMarks(database, drainAll))
            .rendered
      } finally {
        writing = false
        await Promise.all(running)
        for (const writer of writers) writer.release()
      }
      expect(rendered).toBeGreaterThan(0)
      expect(await values('race-album-b', 'title')).toEqual([
        'Race Album Renamed',
      ])
    }))

  it("does not hold a writer's later statement behind a batch waiting for it", async () =>
    withRaceItems(twoAlbumsAndATrack, async () => {
      await database.execute(renameAlbum)
      const writer = await catalogue.pool.connect()
      let laterMs = Infinity
      let batchStillWaiting = 0
      try {
        await writer.query('begin')
        await writer.query(
          `update media_item set title = 'Race Song Two' where id = 'race-track'`,
        )
        const drained = drainBrowseSearchMarks(database, drainAll)
        await waitingOn('advisory')
        const started = performance.now()
        await writer.query(
          `update media_item set title = 'Race Album Three' where id = 'race-album-a'`,
        )
        laterMs = performance.now() - started
        batchStillWaiting =
          await countOf(sql`select count(*) from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`)
        await writer.query('commit')
        await drained
      } finally {
        await writer.query('rollback')
        writer.release()
      }
      expect(laterMs).toBeLessThan(100)
      expect(batchStillWaiting).toBe(1)
      await drainBrowseSearchMarks(database, drainAll)
      expect(await checkBrowseSearchDrift(database)).toMatchObject({
        markedItems: 0,
        unmarkedDrift: 0,
      })
      expect(await values('race-album-a', 'title')).toEqual([
        'Race Album Three',
      ])
    }))
})

describe('cost', () => {
  const ExplainNodeSchema = z.object({
    'Node Type': z.string(),
    'Relation Name': z.string().optional(),
    'Actual Loops': z.number(),
    'Rows Removed by Join Filter': z.number().default(0),
    Plans: z.array(z.unknown()).default([]),
  })
  function sequentialScans(plan: unknown): string[] {
    const node = ExplainNodeSchema.parse(plan)
    const own =
      node['Node Type'] === 'Seq Scan' && node['Actual Loops'] > 0
        ? [node['Relation Name'] ?? '']
        : []
    return [...own, ...node.Plans.flatMap(sequentialScans)]
  }
  /** Rows join filters rejected, over every loop (as checkBudget reads them). */
  function rejectedJoinRows(plan: unknown): number {
    const node = ExplainNodeSchema.parse(plan)
    return (
      node['Rows Removed by Join Filter'] * node['Actual Loops'] +
      node.Plans.reduce<number>(
        (sum, child) => sum + rejectedJoinRows(child),
        0,
      )
    )
  }

  // Rows the marked albums do not reach, at the scale where a scan of a whole
  // table costs more than reading the albums' own rows: artist profiles,
  // tags with aliases and identities, and a long playlist of catalogue albums.
  // Then 5,000 more library albums, each crediting an artist with a profile
  // and holding four tracks that are each in five playlists, rendered once.
  beforeAll(async () => {
    await catalogue.pool.query(`
      insert into artist (id, name)
      select 'scale-artist-' || n, 'Scale Performer ' || n from generate_series(1, 5000) n;
      insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
      select 'scale-snapshot-' || n, 'scale-artist-' || n, 'lastfm', '{}',
        jsonb_build_object('tags', jsonb_build_array('Scale Genre ' || n % 50, 'Scale Style ' || n))
      from generate_series(1, 5000) n;
      insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
      select 'scale-artist-' || n, 'lastfm', 'scale-snapshot-' || n from generate_series(1, 5000) n;
      insert into tag (id, media_type, name, kind)
      select 'scale-tag-' || n, 'album', 'Scale Style ' || n, 'style' from generate_series(1, 5000) n;
      insert into tag_alias (source_tag_id, target_tag_id)
      select 'scale-tag-' || n, 'scale-tag-' || (n + 1) from generate_series(1, 4999, 5) n;
      insert into tag_identity (media_type, normalized_name, kind, tag_id)
      select 'album', 'scale identity ' || n, 'style', 'scale-tag-' || n from generate_series(1, 5000, 5) n;
      insert into playlist (id, name, kind) values ('playlist-scale', 'Scale Playlist', 'playlist');
      insert into playlist_item (playlist_id, media_item_id, position)
      select 'playlist-scale', 'catalogue-' || n, n from generate_series(1, 15000) n;

      insert into media_item (id, slug, media_type, title, in_library, metadata)
      select 'scale-album-' || n, 'scale-album-' || n, 'album', 'Scale Album ' || n, true,
        jsonb_build_object('browse', jsonb_build_object('country', 'GB', 'fixtureMood', 'calm'))
      from generate_series(1, 5000) n;
      insert into album (media_item_id) select 'scale-album-' || n from generate_series(1, 5000) n;
      insert into media_credit (media_item_id, artist_id, role, billing_order)
      select 'scale-album-' || n, 'scale-artist-' || n, 'artist', 0 from generate_series(1, 5000) n;
      insert into media_item_tag (media_item_id, tag_id)
      select 'scale-album-' || n, 'scale-tag-' || n from generate_series(1, 5000) n;
      insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
      select 'scale-ref-' || n, 'scale-album-' || n, 'spotify', 'album', 'scale-' || n
      from generate_series(1, 5000) n;
      insert into media_item (id, slug, media_type, title)
      select 'scale-track-' || n || '-' || p, 'scale-track-' || n || '-' || p, 'track', 'Scale Song ' || p
      from generate_series(1, 5000) n cross join generate_series(1, 4) p;
      insert into library_track (media_item_id, album_media_item_id)
      select 'scale-track-' || n || '-' || p, 'scale-album-' || n
      from generate_series(1, 5000) n cross join generate_series(1, 4) p;
      insert into track (id, album_media_item_id, track_media_item_id, title, position)
      select 'scale-track-row-' || n || '-' || p, 'scale-album-' || n, 'scale-track-' || n || '-' || p,
        'Scale Song ' || p, p
      from generate_series(1, 5000) n cross join generate_series(1, 4) p;
      insert into playlist (id, name, kind)
      select 'playlist-scale-' || k, 'Scale Tracks ' || k, 'playlist' from generate_series(1, 100) k;
      insert into playlist_item (playlist_id, media_item_id, position)
      select 'playlist-scale-' || ((n * 4 + p + k * 17) % 100 + 1), 'scale-track-' || n || '-' || p,
        n * 20 + p * 5 + k
      from generate_series(1, 5000) n cross join generate_series(1, 4) p cross join generate_series(1, 5) k`)
    await catalogue.pool.query('vacuum analyze')
    const started = performance.now()
    const rebuilt = await rebuildBrowseSearchRows(database)
    process.stdout.write(
      `rebuild with 5,000 more albums: ${rebuilt.swept} items swept, ${rebuilt.written} rows written in ${Math.round(performance.now() - started)} ms\n`,
    )
  }, 300_000)

  /** Tables the derivation of a few marked albums reads only through an index. */
  const unscannedTables = new Set([
    'media_item',
    'media_credit',
    'media_item_tag',
    'artist_provider_current_state',
    'artist_provider_snapshot',
    'playlist_item',
    'library_track',
    'track',
    'provider_reference',
    'browse_search_value',
  ])

  const markSets = {
    none: sql`select id from media_item where false`,
    one: sql`select 'owned-1'`,
    owned200: sql`select 'owned-' || n from generate_series(1, 200) n`,
    scale5000: sql`select 'scale-album-' || n from generate_series(1, 5000) n`,
    library: sql`select id from media_item where media_type = 'album' and in_library`,
  }
  type MarkSet = keyof typeof markSets

  async function mark(set: MarkSet | SQL) {
    await database.execute(sql`delete from browse_search_dirty`)
    await database.execute(
      sql`insert into browse_search_dirty (media_item_id) ${typeof set === 'string' ? markSets[set] : set}`,
    )
    await catalogue.pool.query('vacuum analyze browse_search_dirty')
    await catalogue.pool.query('vacuum analyze browse_search_value')
    return countOf(sql`select count(*) from browse_search_dirty`)
  }

  // Shared blocks and rejected join rows measured on this catalogue with the
  // rows above: 0 marks read 0 blocks, 1 mark 90, 200 marks 9,309, 5,000
  // marks 175,049 and every library album (5,338) 183,020, with about one
  // rejected join row per album. A few marks read only the marked albums'
  // rows through indexes; many read the playlist memberships once as a
  // hashed set. Before that, 5,000 marks rejected 500 million join rows.
  /**
   * Derives the marked items of `mediaType` and replays the statement with
   * `explain`: the rows, shared blocks, sequential scans and rejected join
   * rows, and the time of the derivation itself.
   */
  async function measureDerivation(mediaType: BrowseSearchMediaType) {
    catalogue.logQuery.mockClear()
    const started = performance.now()
    const rows = await database.execute(
      sql`select id, field, value from (${browseSearchValueRows(
        mediaType,
        sql`select media_item_id from browse_search_dirty`,
      )}) derived`,
    )
    const elapsed = performance.now() - started
    const [statement] = catalogue.logQuery.mock.calls
    if (!statement) throw new Error('The derivation was not logged')
    const [query, params] = statement
    const explain = ExplainSchema.parse(
      (
        await catalogue.pool.query(
          `explain (analyze, buffers, timing off, format json) ${query}`,
          params,
        )
      ).rows,
    )[0]['QUERY PLAN'][0]
    return {
      rows: rows.rows.length,
      elapsed,
      blocks:
        explain.Plan['Shared Hit Blocks'] + explain.Plan['Shared Read Blocks'],
      scans: sequentialScans(explain.Plan),
      rejected: rejectedJoinRows(explain.Plan),
    }
  }

  it.each<[MarkSet, number, number, boolean]>([
    ['none', 40, 0, true],
    ['one', 250, 1_000, true],
    ['owned200', 15_000, 10_000, true],
    ['scale5000', 260_000, 20_000, false],
    ['library', 275_000, 20_000, false],
  ])(
    'derives the %s marked albums within %i shared blocks',
    async (set, maxSharedBlocks, maxRejectedRows, indexOnly) => {
      const marks = await mark(set)
      const { rows, elapsed, blocks, scans, rejected } =
        await measureDerivation('album')
      expect(rows > 0).toBe(marks > 0)
      process.stdout.write(
        `derivation of ${marks} marked albums: ${blocks}/${maxSharedBlocks} shared blocks, ${rejected}/${maxRejectedRows} rejected join rows, ${Math.round(elapsed)} ms, sequential scans: ${scans.join(', ') || 'none'}\n`,
      )
      if (indexOnly)
        expect(scans.filter((table) => unscannedTables.has(table))).toEqual([])
      expect(rejected).toBeLessThanOrEqual(maxRejectedRows)
      expect(blocks).toBeLessThanOrEqual(maxSharedBlocks)
    },
    60_000,
  )

  // The render of a batch replayed in a transaction that is rolled back.
  async function renderBlocks(query: string, params: unknown[]) {
    const client = await catalogue.pool.connect()
    try {
      await client.query('begin')
      const explain = ExplainSchema.parse(
        (
          await client.query(
            `explain (analyze, buffers, timing off, format json) ${query}`,
            params,
          )
        ).rows,
      )[0]['QUERY PLAN'][0]
      return {
        blocks:
          explain.Plan['Shared Hit Blocks'] +
          explain.Plan['Shared Read Blocks'],
        scans: sequentialScans(explain.Plan),
        rejected: rejectedJoinRows(explain.Plan),
      }
    } finally {
      await client.query('rollback')
      client.release()
    }
  }

  // Statements per batch of 400 marks: begin, the lock, the writes lock, the
  // render of the batch and commit; begin, the lock and commit end a drain
  // whose last batch was full. Render blocks are those of the first batch:
  // measured 102 for 1 mark, 11,581 for 200 and 35,662 for a batch of 400.
  it.each<[MarkSet, number, number]>([
    ['none', 3, 0],
    ['one', 5, 250],
    ['owned200', 5, 15_000],
    ['scale5000', 65, 100_000],
  ])(
    'drains the %s marks in at most %i statements',
    async (set, maxStatements, maxRenderBlocks) => {
      const marks = await mark(set)
      catalogue.logQuery.mockClear()
      const started = performance.now()
      const drained = await drainBrowseSearchMarks(database, {
        limit: 1000,
        budgetMs: 120_000,
      })
      const elapsed = performance.now() - started
      expect(drained).toMatchObject({ rendered: marks, pending: false })
      const statements = [...catalogue.logQuery.mock.calls]
      expect(statements.length).toBeLessThanOrEqual(maxStatements)
      expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
      const renderStatement = statements.find(([query]) =>
        query.includes('insert into browse_search_value'),
      )
      if (marks === 0) {
        expect(renderStatement).toBeUndefined()
        return
      }
      if (!renderStatement) throw new Error('The render was not logged')
      await mark(set)
      const { blocks, scans, rejected } = await renderBlocks(...renderStatement)
      process.stdout.write(
        `drain of ${marks} marks: ${statements.length}/${maxStatements} statements in ${Math.round(elapsed)} ms, first render ${blocks}/${maxRenderBlocks} shared blocks, ${rejected} rejected join rows\n`,
      )
      if (marks <= 200)
        expect(scans.filter((table) => unscannedTables.has(table))).toEqual([])
      expect(rejected).toBeLessThanOrEqual(20_000)
      expect(blocks).toBeLessThanOrEqual(maxRenderBlocks)
    },
    120_000,
  )

  /**
   * 20,000 more library tracks on 2,000 library albums: one artist credited
   * on 5,000 of them, one album tag on the albums of 10,000, a thousand
   * artists with profiles, own tags, playlist entries, Last.fm sources and
   * album track lists, so that the library holds well over 20,000 tracks.
   */
  describe('tracks', () => {
    const tracks = `from generate_series(1, 20000) n`
    beforeAll(async () => {
      await catalogue.pool.query(`
        insert into artist (id, name)
        select 'tscale-artist-' || m, 'Tscale Performer ' || m from generate_series(1, 1000) m
        union all select 'tscale-artist-heavy', 'Tscale Headliner';
        insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        select 'tscale-snapshot-' || m, 'tscale-artist-' || m, 'lastfm', '{}'::jsonb,
          jsonb_build_object('tags', jsonb_build_array('Tscale Genre ' || m % 40, 'Tscale Style ' || m, 'Scale Style ' || m))
        from generate_series(1, 1000) m
        union all select 'tscale-snapshot-heavy', 'tscale-artist-heavy', 'lastfm', '{}'::jsonb,
          '{"tags": ["Tscale Genre 1", "Tscale Anthem", "Tscale Pulse", "Scale Style 3", "Tscale Drift"]}'::jsonb;
        insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
        select artist_id, 'lastfm', id from artist_provider_snapshot where id like 'tscale-snapshot-%';
        insert into tag (id, media_type, name, kind)
        select 'tscale-tag-' || j, 'album', 'Tscale Tag ' || j, 'style' from generate_series(1, 50) j;
        insert into tag (id, media_type, name, kind)
        values ('tscale-tag-heavy', 'album', 'Tscale Everywhere', 'genre');
        insert into playlist (id, name, kind, source)
        select 'tscale-playlist-' || j, 'Tscale List ' || j, 'playlist',
          case j % 4 when 0 then 'spotify' when 1 then 'spotify-liked' end
        from generate_series(1, 40) j;

        insert into media_item (id, slug, media_type, title, in_library)
        select 'tscale-album-' || k, 'tscale-album-' || k, 'album', 'Tscale Record ' || k, true
        from generate_series(1, 2000) k;
        insert into album (media_item_id) select 'tscale-album-' || k from generate_series(1, 2000) k;
        insert into media_item_tag (media_item_id, tag_id)
        select 'tscale-album-' || k, 'tscale-tag-' || (k % 50 + 1) from generate_series(1, 2000) k
        union all select 'tscale-album-' || k, 'tscale-tag-heavy' from generate_series(1, 1000) k;

        insert into media_item (id, slug, media_type, title, source_label, metadata)
        select 'tscale-track-' || n, 'tscale-track-' || n, 'track', 'Tscale Tune ' || n,
          case n % 3 when 0 then 'spotify' when 1 then 'spotify-search' end,
          case when n % 11 = 0 then '{"spotifyTrackSearch": {}}'::jsonb else '{}'::jsonb end
        ${tracks};
        insert into library_track (media_item_id, album_media_item_id, album_name, spotify_track_id)
        select 'tscale-track-' || n, case when n % 13 <> 0 then 'tscale-album-' || (n % 2000 + 1) end,
          case when n % 2 = 1 then 'Tscale Record Name ' || (n % 2000 + 1) end,
          case when n % 2 = 0 then 'tscale-spotify-' || n end
        ${tracks};
        insert into track (id, album_media_item_id, track_media_item_id, title, position)
        select 'tscale-track-row-' || n, 'tscale-album-' || (n % 2000 + 1), 'tscale-track-' || n,
          'Tscale Tune ' || n, n / 2000 + 1
        ${tracks};
        insert into media_credit (media_item_id, artist_id, role, billing_order)
        select 'tscale-track-' || n, 'tscale-artist-' || (n % 1000 + 1), 'artist', 0 ${tracks}
        union all
        select 'tscale-track-' || n, 'tscale-artist-heavy', 'artist', 1 ${tracks} where n % 4 = 0;
        insert into track_tag (media_item_id, tag_id, owner)
        select 'tscale-track-' || n, 'tscale-tag-' || (n % 50 + 1), 'added' ${tracks} where n % 3 = 0
        union all
        select 'tscale-track-' || n, 'tscale-tag-' || (n % 50 + 1), 'removed' ${tracks} where n % 3 = 1;
        insert into playlist_item (playlist_id, media_item_id, position)
        select 'tscale-playlist-' || (n % 40 + 1), 'tscale-track-' || n, n ${tracks}
        union all
        select 'tscale-playlist-' || ((n + 7) % 40 + 1), 'tscale-track-' || n, n ${tracks} where n % 2 = 0;
        insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
        select 'listener', 'tscale artist', 'tscale tune ' || n, 'tscale-track-' || n ${tracks}
        where n % 7 = 0`)
      await catalogue.pool.query('vacuum analyze')
      const started = performance.now()
      const rebuilt = await rebuildBrowseSearchRows(database)
      process.stdout.write(
        `rebuild with 20,000 more tracks: ${rebuilt.swept} items swept, ${rebuilt.written} rows written in ${Math.round(performance.now() - started)} ms\n`,
      )
    }, 600_000)

    const trackMarkSets = {
      none: sql`select id from media_item where false`,
      one: sql`select 'tscale-track-4'`,
      tracks200: sql`select 'tscale-track-' || n from generate_series(1, 200) n`,
      heavyArtist5000: sql`select 'tscale-track-' || n from generate_series(4, 20000, 4) n`,
      library: sql`select id from media_item where media_type = 'track' and in_library`,
    }
    type TrackMarkSet = keyof typeof trackMarkSets

    /** Tables the derivation of a few marked tracks reads only through an index. */
    const unscannedTrackTables = new Set([
      ...unscannedTables,
      'track_tag',
      'lastfm_track_source',
      'tag',
    ])

    it('holds more than 20,000 library tracks', async () => {
      expect(
        await countOf(
          sql`select count(*) from media_item where media_type = 'track' and in_library`,
        ),
      ).toBeGreaterThan(20_000)
    })

    // Measured on this fixture: 0 marks read 0 blocks, 1 mark 211, 200
    // marks 28,267, the 5,000 tracks of the heavy artist 435,640 and every
    // library track (about 42,000) 3.7 million, about 90 blocks a track: each
    // field reads its own rows of the marked tracks through indexes. No join
    // filter rejects a row.
    it.each<[TrackMarkSet, number, number, boolean]>([
      ['none', 40, 0, true],
      ['one', 400, 1_000, true],
      ['tracks200', 35_000, 1_000, true],
      ['heavyArtist5000', 550_000, 1_000, false],
      ['library', 4_500_000, 1_000, false],
    ])(
      'derives the %s marked tracks within %i shared blocks',
      async (set, maxSharedBlocks, maxRejectedRows, indexOnly) => {
        const marks = await mark(trackMarkSets[set])
        const { rows, elapsed, blocks, scans, rejected } =
          await measureDerivation('track')
        expect(rows > 0).toBe(marks > 0)
        process.stdout.write(
          `derivation of ${marks} marked tracks: ${rows} rows, ${blocks}/${maxSharedBlocks} shared blocks, ${rejected}/${maxRejectedRows} rejected join rows, ${Math.round(elapsed)} ms, sequential scans: ${scans.join(', ') || 'none'}\n`,
        )
        if (indexOnly)
          expect(
            scans.filter((table) => unscannedTrackTables.has(table)),
          ).toEqual([])
        expect(rejected).toBeLessThanOrEqual(maxRejectedRows)
        expect(blocks).toBeLessThanOrEqual(maxSharedBlocks)
      },
      120_000,
    )

    // Measured first renders: 221 blocks for 1 mark, 29,775 for 200 and
    // 48,414 for a batch of 400.
    it.each<[TrackMarkSet, number, number]>([
      ['one', 5, 400],
      ['tracks200', 5, 35_000],
      ['heavyArtist5000', 65, 150_000],
    ])(
      'drains the %s marked tracks in at most %i statements',
      async (set, maxStatements, maxRenderBlocks) => {
        const marks = await mark(trackMarkSets[set])
        // Stale rows for the marked tracks, so that the render writes.
        await database.execute(sql`delete from browse_search_value
          where media_item_id in (select media_item_id from browse_search_dirty) and field = 'title'`)
        catalogue.logQuery.mockClear()
        const started = performance.now()
        const drained = await drainBrowseSearchMarks(database, {
          limit: 1000,
          budgetMs: 120_000,
        })
        const elapsed = performance.now() - started
        expect(drained).toMatchObject({ rendered: marks, pending: false })
        expect(drained.written).toBe(marks)
        const statements = [...catalogue.logQuery.mock.calls]
        expect(statements.length).toBeLessThanOrEqual(maxStatements)
        const renderStatement = statements.find(([query]) =>
          query.includes('insert into browse_search_value'),
        )
        if (!renderStatement) throw new Error('The render was not logged')
        await mark(trackMarkSets[set])
        const { blocks, scans, rejected } = await renderBlocks(
          ...renderStatement,
        )
        process.stdout.write(
          `drain of ${marks} marked tracks: ${statements.length}/${maxStatements} statements in ${Math.round(elapsed)} ms, first render ${blocks}/${maxRenderBlocks} shared blocks, ${rejected} rejected join rows\n`,
        )
        if (marks <= 200)
          expect(
            scans.filter((table) => unscannedTrackTables.has(table)),
          ).toEqual([])
        expect(rejected).toBeLessThanOrEqual(1_000)
        expect(blocks).toBeLessThanOrEqual(maxRenderBlocks)
        await database.execute(sql`delete from browse_search_dirty`)
      },
      120_000,
    )

    it('checks every covered item for drift', async () => {
      const started = performance.now()
      const drift = await checkBrowseSearchDrift(database)
      process.stdout.write(
        `drift check: ${drift.libraryItems} items, ${drift.storedRows} stored rows in ${Math.round(performance.now() - started)} ms\n`,
      )
      expect(drift).toMatchObject({ markedItems: 0, unmarkedDrift: 0 })
      expect(await storedDifference()).toEqual({ missing: 0, extra: 0 })
    }, 300_000)
  })
})
