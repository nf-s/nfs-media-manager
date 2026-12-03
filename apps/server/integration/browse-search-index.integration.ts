import { sql, type SQL } from 'drizzle-orm'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  browseSearchFieldKeys,
  browseSearchValueRows,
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
 * Stored Album search rows on the synthetic catalogue: the derivation finds
 * the same library albums as the search it stores, the render keeps the
 * stored rows equal to it after every kind of source write, and deriving a
 * few marked albums reads only their own rows.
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

/** Stored rows that differ from the derivation of every album, marked or not. */
async function storedDifference() {
  const result = await database.execute(sql`with targets as materialized (
      select id from media_item where media_type = 'album'
      union select media_item_id from browse_search_value
    ),
    derived as materialized (
      select id, 'album'::text as media_type, field, value
      from (${browseSearchValueRows('album', sql`select id from targets`)}) rows
    ),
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
    expect(drift.libraryItems).toBe(
      await countOf(
        sql`select count(*) from media_item where media_type = 'album' and in_library`,
      ),
    )
    const library = await ids(
      sql`select id from media_item where media_type = 'album' and in_library`,
    )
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

  it.each(writes)('marks and renders %s', async (_label, write, marked) => {
    await database.execute(write)
    expect(await markedIds()).toEqual(expect.arrayContaining(marked))
    // The write changed what is derived, and only marked albums differ.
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
  })

  it('keeps a mark committed after the batch was read', async () => {
    const writer = await catalogue.pool.connect()
    try {
      await database.execute(
        sql`update media_item set title = 'Copper Atlas Reprise' where id = 'case-artist'`,
      )
      await writer.query('begin')
      await writer.query(
        `update media_item set title = 'Quartzline Noon' where id = 'case-edition'`,
      )
      const drained = await drainBrowseSearchMarks(database, {
        limit: 1000,
        budgetMs: 60_000,
      })
      expect(drained).toMatchObject({ rendered: 1, pending: false })
      await writer.query('commit')
    } finally {
      writer.release()
    }
    expect(await markedIds()).toEqual(['case-edition'])
    expect(await checkBrowseSearchDrift(database)).toMatchObject({
      markedItems: 1,
      unmarkedDrift: 0,
    })
    await drainBrowseSearchMarks(database, { limit: 1000, budgetMs: 60_000 })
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

  async function mark(set: MarkSet) {
    await database.execute(sql`delete from browse_search_dirty`)
    await database.execute(
      sql`insert into browse_search_dirty (media_item_id) ${markSets[set]}`,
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
      catalogue.logQuery.mockClear()
      const started = performance.now()
      const rows = await database.execute(
        sql`select id, field, value from (${browseSearchValueRows(
          'album',
          sql`select media_item_id from browse_search_dirty`,
        )}) derived`,
      )
      const elapsed = performance.now() - started
      expect(rows.rows.length > 0).toBe(marks > 0)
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
      const blocks =
        explain.Plan['Shared Hit Blocks'] + explain.Plan['Shared Read Blocks']
      const scans = sequentialScans(explain.Plan)
      const rejected = rejectedJoinRows(explain.Plan)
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

  // Statements per batch of 1,000 marks: begin, the lock, the render of the
  // batch and commit; one more lock statement ends a drain whose last batch
  // was full. Render blocks are those of the first batch: measured 102 for
  // 1 mark, 11,581 for 200 and 65,464 for a batch of 1,000.
  it.each<[MarkSet, number, number]>([
    ['none', 3, 0],
    ['one', 4, 250],
    ['owned200', 4, 15_000],
    ['scale5000', 23, 100_000],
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
})
