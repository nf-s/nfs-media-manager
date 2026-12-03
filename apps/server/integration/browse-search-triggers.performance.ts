import pg from 'pg'
import { beforeAll, expect, it } from 'vitest'
import { z } from 'zod'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { name, connection, pool } = createTrackPerformanceFixture()

const TriggerExplainSchema = z.tuple([
  z.object({
    'QUERY PLAN': z.tuple([
      z.object({
        Triggers: z
          .array(z.object({ 'Trigger Name': z.string(), Time: z.number() }))
          .default([]),
      }),
    ]),
  }),
])

// The fixture's thousand library albums each credit the artist of the same
// number and carry one of a hundred album tags. Twenty unowned catalogue
// albums per library album share those artists and tags, as a catalogue
// import leaves them. Artists up to 900 have a current profile whose tags
// name an album tag and a label of their own; a few name an alias or an
// identity. Library tracks 1001 onwards are listed by an album and held by
// one of a hundred playlists.
beforeAll(async () => {
  await pool.query(`
    insert into media_credit (media_item_id, artist_id, role)
    select 'album-' || n, 'artist-' || n, 'artist' from generate_series(1, 1000) n;
    insert into media_item (id, slug, media_type, title, in_library)
    select 'catalogue-' || n, 'catalogue-' || n, 'album', 'Fixture catalogue album ' || n, false
    from generate_series(1, 20000) n;
    insert into album (media_item_id) select 'catalogue-' || n from generate_series(1, 20000) n;
    insert into media_credit (media_item_id, artist_id, role)
    select 'catalogue-' || n, 'artist-' || (1 + n % 1000), 'artist' from generate_series(1, 20000) n;
    insert into media_item (id, slug, media_type, title)
    select 'film-' || n, 'film-' || n, 'film', 'Fixture film ' || n from generate_series(1, 200) n;
    insert into film (media_item_id) select 'film-' || n from generate_series(1, 200) n;
    insert into media_item (id, slug, media_type, title)
    values ('album-untagged', 'album-untagged', 'album', 'Fixture untagged album');
    insert into media_credit (media_item_id, artist_id, role)
    select 'film-' || n, 'artist-' || n, 'director' from generate_series(1, 200) n;
    insert into tag (id, media_type, name)
    select 'tag-' || n, 'album', 'Fixture tag ' || n from generate_series(1, 100) n;
    insert into tag (id, media_type, name) values
      ('tag-alias-two', 'album', 'Fixture alias two'),
      ('tag-alias-source', 'album', 'Fixture alias source'),
      ('film-tag', 'film', 'Fixture film tag');
    insert into tag_alias (source_tag_id, target_tag_id) values ('tag-alias-two', 'tag-5');
    insert into tag_identity (media_type, normalized_name, kind, tag_id)
    values ('album', 'fixture identity two', 'genre', 'tag-6');
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || n, 'tag-' || (1 + n % 100) from generate_series(1, 1000) n;
    insert into media_item_tag (media_item_id, tag_id)
    select 'catalogue-' || n, 'tag-' || (1 + n % 100) from generate_series(1, 20000) n;
    insert into media_item_tag (media_item_id, tag_id)
    select 'film-' || n, 'film-tag' from generate_series(1, 200) n;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    select 'snapshot-' || n, 'artist-' || n, 'lastfm', '{}', jsonb_build_object('tags',
      jsonb_build_array('Fixture tag ' || (1 + (n + 50) % 100), 'Profile label ' || n)
      || case n when 7 then '["Fixture alias source"]' when 8 then '["Fixture alias two"]'
        when 9 then '["Fixture identity"]' when 10 then '["Fixture identity two"]'
        else '[]' end::jsonb)
    from generate_series(1, 900) n;
    insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
    select 'artist-' || n, 'lastfm', 'snapshot-' || n from generate_series(1, 900) n;
    insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
    values ('snapshot-old-18', 'artist-18', 'lastfm', '{}', '{"tags": ["Old label"]}');
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    values ('entry-1', 'album-500', 'track-5', 'Fixture entry', 1);
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    select 'entry-' || n, 'album-' || (1 + (n * 7) % 1000), 'track-' || n, 'Fixture entry', n
    from generate_series(1001, 20000) n;
    insert into playlist (id, name, kind) values
      ('playlist-a', 'Fixture playlist A', 'playlist'),
      ('collection-a', 'Fixture collection A', 'collection');
    insert into playlist_item (playlist_id, media_item_id) values
      ('playlist-a', 'album-11'), ('playlist-a', 'track-5'), ('playlist-a', 'track-7'),
      ('playlist-a', 'catalogue-1'), ('playlist-a', 'film-1'),
      ('collection-a', 'album-21'), ('collection-a', 'catalogue-2');
    insert into playlist (id, name, kind)
    select 'list-' || n, 'Fixture list ' || n, 'playlist' from generate_series(1, 100) n;
    insert into playlist_item (playlist_id, media_item_id, position)
    select 'list-' || (1 + n % 100), 'track-' || n, n from generate_series(1001, 20000) n;
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'ref-album-' || n, 'album-' || n, 'fixture', 'album', 'fixture-album-' || n
    from generate_series(1, 1000) n;
    insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select 'ref-catalogue-' || n, 'catalogue-' || n, 'fixture', 'album', 'fixture-catalogue-' || n
    from generate_series(1, 20000) n;
    truncate browse_search_dirty;
  `)
  for (const table of [
    'browse_search_dirty',
    'media_item',
    'album',
    'film',
    'media_credit',
    'artist_provider_snapshot',
    'artist_provider_current_state',
    'tag',
    'tag_alias',
    'tag_identity',
    'media_item_tag',
    'track',
    'playlist',
    'playlist_item',
    'provider_reference',
  ])
    await pool.query(`vacuum analyze ${table}`)
})

const albums = (keep: (n: number) => boolean) =>
  Array.from({ length: 1000 }, (_, index) => index + 1)
    .filter(keep)
    .map((n) => `album-${n}`)
// The library albums credited to the profiled artists whose album tag label
// is `Fixture tag <tag>` (artists 1 to 900, label 1 + (n + 50) % 100).
const labelled = (tag: number) =>
  albums((n) => n <= 900 && 1 + ((n + 50) % 100) === tag)
// The library albums carrying album tag `tag-<tag>`.
const tagged = (tag: number) => albums((n) => 1 + (n % 100) === tag)

// Each case runs in a transaction that is rolled back. `marks` is the set of
// media item IDs its statements must mark, and no other.
const cases: {
  table: string
  label: string
  statements: string[]
  marks: string[]
}[] = [
  {
    table: 'media_item',
    label: 'library album title',
    statements: [
      "update media_item set title = 'Fixture renamed' where id = 'album-1'",
    ],
    marks: ['album-1'],
  },
  {
    table: 'media_item',
    label: 'titles of a catalogue album, a track and a film',
    statements: [
      "update media_item set title = 'Fixture renamed' where id in ('catalogue-1', 'track-1', 'film-1')",
    ],
    marks: [],
  },
  {
    table: 'media_item',
    label: 'album leaves the library',
    statements: [
      "update media_item set in_library = false where id = 'album-2'",
    ],
    marks: ['album-2'],
  },
  {
    table: 'media_item',
    label: 'catalogue album joins the library',
    statements: [
      "update media_item set in_library = true where id = 'catalogue-2'",
    ],
    marks: ['catalogue-2'],
  },
  {
    table: 'media_item',
    label: 'album changes type',
    statements: [
      "update media_item set media_type = 'film' where id = 'album-untagged'",
    ],
    marks: ['album-untagged'],
  },
  {
    table: 'media_item',
    label: 'browse metadata',
    statements: [
      `update media_item set metadata = '{"browse": {"country": "Fixture country"}}' where id = 'album-4'`,
    ],
    marks: ['album-4'],
  },
  {
    table: 'media_item',
    label: 'retained Core series credits',
    statements: [
      `update media_item set metadata = '{"plugin.musicbrainz-core.seriesCredits": {"credits": []}}' where id = 'album-5'`,
    ],
    marks: ['album-5'],
  },
  {
    table: 'media_item',
    label: 'source label',
    statements: [
      "update media_item set source_label = 'Fixture source' where id = 'album-6'",
    ],
    marks: ['album-6'],
  },
  {
    table: 'media_item',
    label: 'unsearched columns and metadata',
    statements: [
      `update media_item set metadata = '{"scraped": {"title": "Fixture"}}', summary = 'Fixture',
        artwork_url = 'fixture' where id = 'album-1'`,
    ],
    marks: [],
  },
  {
    table: 'media_item',
    label: 'insert a library and a catalogue album',
    statements: [
      `insert into media_item (id, slug, media_type, title, in_library) values
        ('album-new', 'album-new', 'album', 'Fixture new', true),
        ('catalogue-new', 'catalogue-new', 'album', 'Fixture new', false)`,
    ],
    marks: ['album-new'],
  },
  {
    table: 'media_item',
    label: 'delete a library and a catalogue album',
    statements: [
      "delete from media_item where id in ('album-7', 'catalogue-4')",
    ],
    marks: ['album-7'],
  },
  {
    table: 'media_credit',
    label: 'artist credit on a library album',
    statements: [
      "insert into media_credit (media_item_id, artist_id, role) values ('album-8', 'artist-9', 'artist')",
    ],
    marks: ['album-8'],
  },
  {
    table: 'media_credit',
    label: 'other credits',
    statements: [
      `insert into media_credit (media_item_id, artist_id, role) values
        ('album-8', 'artist-9', 'producer'), ('catalogue-5', 'artist-9', 'artist'),
        ('track-1', 'artist-9', 'artist'), ('film-1', 'artist-9', 'artist')`,
    ],
    marks: [],
  },
  {
    table: 'media_credit',
    label: 'billing order',
    statements: [
      "update media_credit set billing_order = 1 where media_item_id = 'album-9'",
    ],
    marks: ['album-9'],
  },
  {
    table: 'media_credit',
    label: 'credited name',
    statements: [
      "update media_credit set credited_as = 'Fixture' where media_item_id = 'album-9'",
    ],
    marks: [],
  },
  {
    table: 'media_credit',
    label: 'delete a credit',
    statements: ["delete from media_credit where media_item_id = 'album-10'"],
    marks: ['album-10'],
  },
  {
    table: 'artist',
    label: 'rename',
    statements: [
      "update artist set name = 'Fixture renamed' where id = 'artist-12'",
    ],
    marks: ['album-12'],
  },
  {
    table: 'artist',
    label: 'unsearched columns and an unchanged name',
    statements: [
      "update artist set scrobble_count = 5, name = name where id = 'artist-12'",
      "insert into artist (id, name) values ('artist-new', 'Fixture new')",
    ],
    marks: [],
  },
  {
    table: 'artist',
    label: 'delete',
    statements: ["delete from artist where id = 'artist-13'"],
    marks: ['album-13'],
  },
  {
    table: 'artist_provider_current_state',
    label: 'profile with other tags',
    statements: [
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-new', 'artist-14', 'lastfm', '{}', '{"tags": ["Fixture other"]}')`,
      "update artist_provider_current_state set latest_snapshot_id = 'snapshot-new' where artist_id = 'artist-14'",
    ],
    marks: ['album-14'],
  },
  {
    table: 'artist_provider_current_state',
    label: 'profile with the same tags',
    statements: [
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        select 'snapshot-new', artist_id, provider, payload, normalized_data || '{"url": "fixture"}'
        from artist_provider_snapshot where id = 'snapshot-14'`,
      "update artist_provider_current_state set latest_snapshot_id = 'snapshot-new' where artist_id = 'artist-14'",
    ],
    marks: [],
  },
  {
    table: 'artist_provider_current_state',
    label: 'first profile',
    statements: [
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-new', 'artist-950', 'lastfm', '{}', '{"tags": ["Fixture other"]}')`,
      "insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id) values ('artist-950', 'lastfm', 'snapshot-new')",
    ],
    marks: ['album-950'],
  },
  {
    table: 'artist_provider_current_state',
    label: 'delete',
    statements: [
      "delete from artist_provider_current_state where artist_id = 'artist-16'",
    ],
    marks: ['album-16'],
  },
  {
    table: 'artist_provider_snapshot',
    label: 'tags of a current profile',
    statements: [
      `update artist_provider_snapshot set normalized_data = '{"tags": ["Fixture other"]}' where id = 'snapshot-17'`,
    ],
    marks: ['album-17'],
  },
  {
    table: 'artist_provider_snapshot',
    label: 'other profile data and a new profile',
    statements: [
      `update artist_provider_snapshot set normalized_data = normalized_data || '{"url": "fixture"}' where id = 'snapshot-17'`,
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-new', 'artist-18', 'lastfm', '{}', '{"tags": ["Fixture other"]}')`,
    ],
    marks: [],
  },
  // Over-marked: a concurrent transaction may be making it current.
  {
    table: 'artist_provider_snapshot',
    label: 'tags of an old profile',
    statements: [
      `update artist_provider_snapshot set normalized_data = '{"tags": ["Fixture other"]}' where id = 'snapshot-old-18'`,
    ],
    marks: ['album-18'],
  },
  {
    table: 'artist_provider_snapshot',
    label: 'delete a current profile',
    statements: [
      "delete from artist_provider_snapshot where id = 'snapshot-19'",
    ],
    marks: ['album-19'],
  },
  {
    table: 'tag',
    label: 'rename',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-1'"],
    marks: [...tagged(1), ...labelled(1)],
  },
  {
    table: 'tag',
    label: 'hide',
    statements: ["update tag set hidden = true where id = 'tag-2'"],
    marks: [...tagged(2), ...labelled(2)],
  },
  {
    table: 'tag',
    label: 'rename an alias target',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-5'"],
    marks: [...tagged(5), ...labelled(5), 'album-8'],
  },
  {
    table: 'tag',
    label: 'rename an identity target',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-6'"],
    marks: [...tagged(6), ...labelled(6), 'album-10'],
  },
  {
    table: 'tag',
    label: 'insert a tag named by profiles',
    statements: [
      "insert into tag (id, media_type, name, kind) values ('tag-new', 'album', 'Fixture tag 3', 'genre')",
    ],
    marks: labelled(3),
  },
  {
    table: 'tag',
    label: 'delete',
    statements: ["delete from tag where id = 'tag-4'"],
    marks: [...tagged(4), ...labelled(4)],
  },
  {
    table: 'tag',
    label: 'kind and a film tag',
    statements: [
      "update tag set kind = 'style' where id = 'tag-3'",
      "update tag set name = 'Fixture renamed' where id = 'film-tag'",
    ],
    marks: [],
  },
  {
    table: 'tag_alias',
    label: 'insert',
    statements: [
      "insert into tag_alias (source_tag_id, target_tag_id) values ('tag-alias-source', 'tag-2')",
    ],
    marks: ['album-7'],
  },
  {
    table: 'tag_alias',
    label: 'retarget',
    statements: [
      "update tag_alias set target_tag_id = 'tag-7' where source_tag_id = 'tag-alias-two'",
    ],
    marks: ['album-8'],
  },
  {
    table: 'tag_alias',
    label: 'delete',
    statements: ["delete from tag_alias where source_tag_id = 'tag-alias-two'"],
    marks: ['album-8'],
  },
  {
    table: 'tag_identity',
    label: 'insert',
    statements: [
      `insert into tag_identity (media_type, normalized_name, kind, tag_id)
        values ('album', 'fixture identity', 'genre', 'tag-6')`,
    ],
    marks: ['album-9'],
  },
  {
    table: 'tag_identity',
    label: 'insert a film identity',
    statements: [
      `insert into tag_identity (media_type, normalized_name, kind, tag_id)
        values ('film', 'fixture identity', 'genre', 'film-tag')`,
    ],
    marks: [],
  },
  {
    table: 'tag_identity',
    label: 'retarget',
    statements: [
      "update tag_identity set tag_id = 'tag-7' where normalized_name = 'fixture identity two'",
    ],
    marks: ['album-10'],
  },
  {
    table: 'tag_identity',
    label: 'delete',
    statements: [
      "delete from tag_identity where normalized_name = 'fixture identity two'",
    ],
    marks: ['album-10'],
  },
  {
    table: 'media_item_tag',
    label: 'tag a library and a catalogue album',
    statements: [
      `insert into media_item_tag (media_item_id, tag_id) values
        ('album-20', 'tag-50'), ('catalogue-6', 'tag-50')`,
    ],
    marks: ['album-20'],
  },
  {
    table: 'media_item_tag',
    label: 'delete',
    statements: ["delete from media_item_tag where media_item_id = 'album-21'"],
    marks: ['album-21'],
  },
  // Playlist A holds album 11, track 5 (of library album 6, listed by album
  // 500), track 7 (of library album 8), a catalogue album and a film.
  {
    table: 'playlist',
    label: 'rename a playlist',
    statements: [
      "update playlist set name = 'Fixture renamed' where id = 'playlist-a'",
    ],
    marks: ['album-11', 'album-6', 'album-500', 'album-8'],
  },
  {
    table: 'playlist',
    label: 'playlist becomes a collection',
    statements: [
      "update playlist set kind = 'collection' where id = 'playlist-a'",
    ],
    marks: ['album-11', 'album-6', 'album-500', 'album-8'],
  },
  {
    table: 'playlist',
    label: 'rename a collection',
    statements: [
      "update playlist set name = 'Fixture renamed' where id = 'collection-a'",
    ],
    marks: ['album-21'],
  },
  {
    table: 'playlist',
    label: 'unsearched columns and a new playlist',
    statements: [
      "update playlist set owner_name = 'Fixture', description = 'Fixture' where id = 'playlist-a'",
      "insert into playlist (id, name, kind) values ('playlist-new', 'Fixture new', 'playlist')",
    ],
    marks: [],
  },
  {
    table: 'playlist',
    label: 'delete',
    statements: ["delete from playlist where id = 'playlist-a'"],
    marks: ['album-11', 'album-6', 'album-500', 'album-8'],
  },
  {
    table: 'playlist_item',
    label: 'add a track of a library album',
    statements: [
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-1000')",
    ],
    marks: ['album-2'],
  },
  {
    table: 'playlist_item',
    label: 'add a library album',
    statements: [
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'album-30')",
    ],
    marks: ['album-30'],
  },
  {
    table: 'playlist_item',
    label: 'add a catalogue album and a film',
    statements: [
      `insert into playlist_item (playlist_id, media_item_id) values
        ('playlist-a', 'catalogue-7'), ('playlist-a', 'film-2')`,
    ],
    marks: [],
  },
  {
    table: 'playlist_item',
    label: 'remove a track',
    statements: [
      "delete from playlist_item where playlist_id = 'playlist-a' and media_item_id = 'track-5'",
    ],
    marks: ['album-6', 'album-500'],
  },
  {
    table: 'playlist_item',
    label: 'position',
    statements: [
      "update playlist_item set position = 9 where playlist_id = 'playlist-a'",
    ],
    marks: [],
  },
  {
    table: 'library_track',
    label: 'relink a track in a playlist',
    statements: [
      "update library_track set album_media_item_id = 'album-40' where media_item_id = 'track-5'",
    ],
    marks: ['album-6', 'album-40'],
  },
  {
    table: 'library_track',
    label: 'unsearched columns',
    statements: [
      "update library_track set scrobble_count = 9 where media_item_id = 'track-5'",
    ],
    marks: [],
  },
  // Over-marked here, a track in no playlist marks its albums: a concurrent
  // transaction may be adding it to one.
  {
    table: 'library_track',
    label: 'relink a track in no playlist',
    statements: [
      "update library_track set album_media_item_id = 'album-41' where media_item_id = 'track-6'",
    ],
    marks: ['album-7', 'album-41'],
  },
  {
    table: 'library_track',
    label: 'delete a track in a playlist',
    statements: ["delete from library_track where media_item_id = 'track-7'"],
    marks: ['album-8'],
  },
  {
    table: 'library_track',
    label: 'delete the media item of a track in a playlist',
    statements: ["delete from media_item where id = 'track-7'"],
    marks: ['album-8'],
  },
  {
    table: 'library_track',
    label: 'delete a track in no playlist',
    statements: ["delete from library_track where media_item_id = 'track-6'"],
    marks: ['album-7'],
  },
  {
    table: 'track',
    label: 'list a track in a playlist',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-new', 'album-42', 'track-5', 'Fixture entry', 9999)`,
    ],
    marks: ['album-42'],
  },
  {
    table: 'track',
    label: 'list a track in no playlist',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-new', 'album-43', 'track-6', 'Fixture entry', 9999)`,
    ],
    marks: ['album-43'],
  },
  {
    table: 'track',
    label: 'list a track on a catalogue album, and an unsearched column',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-other', 'catalogue-8', 'track-5', 'Fixture entry', 9999)`,
      "update track set title = 'Fixture renamed' where id = 'entry-1'",
    ],
    marks: [],
  },
  {
    table: 'track',
    label: 'delete',
    statements: ["delete from track where id = 'entry-1'"],
    marks: ['album-500'],
  },
  {
    table: 'provider_reference',
    label: 'insert',
    statements: [
      `insert into provider_reference (id, media_item_id, provider, reference_type, external_id) values
        ('ref-new', 'album-31', 'other', 'album', 'fixture-new'),
        ('ref-other', 'catalogue-3', 'other', 'album', 'fixture-other')`,
    ],
    marks: ['album-31'],
  },
  {
    table: 'provider_reference',
    label: 'provider',
    statements: [
      "update provider_reference set provider = 'other' where id = 'ref-album-32'",
    ],
    marks: ['album-32'],
  },
  {
    table: 'provider_reference',
    label: 'unsearched columns',
    statements: [
      "update provider_reference set external_id = 'fixture-changed', is_primary = true where id = 'ref-album-32'",
    ],
    marks: [],
  },
  {
    table: 'provider_reference',
    label: 'delete',
    statements: ["delete from provider_reference where id = 'ref-album-32'"],
    marks: ['album-32'],
  },
]

const bulk = (count: number) => `select n from generate_series(1, ${count}) n`
// A catalogue import: unowned albums, then their credits, tags and links.
const catalogueImport = `insert into media_item (id, slug, media_type, title, in_library)
  select 'import-' || n, 'import-' || n, 'album', 'Fixture import ' || n, false from (${bulk(2000)}) s`

// Each write is one statement on a table with search triggers: a one-row
// write, and a bulk write of up to two thousand rows (all rows of a smaller
// table), after `setup` when it has one. The time is that of the search
// triggers alone.
const writes: {
  table: string
  one: string
  many: string
  setup?: string
}[] = [
  {
    table: 'media_item',
    one: "update media_item set title = title || ' (edit)' where id = 'album-1'",
    many: `update media_item set title = title || ' (edit)'
      where id in (select 'album-' || n from (${bulk(1000)}) s union all select 'track-' || n from (${bulk(1000)}) s)`,
  },
  {
    table: 'media_item',
    one: "update media_item set in_library = false where id = 'album-1'",
    many: catalogueImport,
  },
  {
    table: 'media_item',
    one: "delete from media_item where id = 'album-1'",
    many: `update media_item set metadata = '{"browse": {"country": "Fixture"}}'
      where id in (select 'catalogue-' || n from (${bulk(2000)}) s)`,
  },
  {
    table: 'media_credit',
    one: "insert into media_credit (media_item_id, artist_id, role) values ('album-1', 'artist-2', 'artist')",
    setup: catalogueImport,
    many: `insert into media_credit (media_item_id, artist_id, role)
      select 'import-' || n, 'artist-' || (1 + n % 1000), 'artist' from (${bulk(2000)}) s`,
  },
  {
    table: 'media_credit',
    one: "update media_credit set billing_order = 1 where media_item_id = 'album-1'",
    many: `update media_credit set billing_order = 1
      where media_item_id in (select 'album-' || n from (${bulk(1000)}) s union all select 'track-' || n from (${bulk(1000)}) s)`,
  },
  {
    table: 'artist',
    one: "update artist set name = 'Fixture renamed artist' where id = 'artist-1'",
    many: "update artist set name = name || ' (edit)'",
  },
  {
    table: 'artist_provider_current_state',
    one: "update artist_provider_current_state set latest_snapshot_id = 'snapshot-old-18' where artist_id = 'artist-18'",
    setup: `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
      select 'snapshot-next-' || n, 'artist-' || n, 'lastfm', '{}', '{"tags": ["Fixture other"]}'
      from generate_series(1, 900) n`,
    many: "update artist_provider_current_state set latest_snapshot_id = 'snapshot-next-' || substring(artist_id from 8)",
  },
  {
    table: 'artist_provider_snapshot',
    one: `update artist_provider_snapshot set normalized_data = '{"tags": ["Fixture other"]}' where id = 'snapshot-1'`,
    many: `update artist_provider_snapshot set normalized_data = '{"tags": ["Fixture other"]}'`,
  },
  {
    table: 'tag',
    one: "update tag set name = 'Fixture renamed tag' where id = 'tag-1'",
    many: "update tag set name = name || ' (edit)'",
  },
  {
    table: 'tag_alias',
    one: "insert into tag_alias (source_tag_id, target_tag_id) values ('tag-alias-source', 'tag-2')",
    many: `insert into tag_alias (source_tag_id, target_tag_id)
      select 'tag-' || n, 'tag-100' from generate_series(6, 99) n`,
  },
  {
    table: 'tag_identity',
    one: `insert into tag_identity (media_type, normalized_name, kind, tag_id)
      values ('album', 'fixture identity', 'genre', 'tag-6')`,
    many: `insert into tag_identity (media_type, normalized_name, kind, tag_id)
      select 'album', 'fixture tag ' || (1 + (n + 50) % 100), 'kind-' || n, 'tag-' || (1 + n % 100) from (${bulk(2000)}) s`,
  },
  {
    table: 'media_item_tag',
    one: "insert into media_item_tag (media_item_id, tag_id) values ('album-1', 'tag-50')",
    setup: catalogueImport,
    many: `insert into media_item_tag (media_item_id, tag_id)
      select 'import-' || n, 'tag-' || (1 + n % 100) from (${bulk(2000)}) s`,
  },
  {
    table: 'playlist',
    one: "update playlist set name = 'Fixture renamed playlist' where id = 'list-1'",
    many: "update playlist set name = name || ' (edit)'",
  },
  {
    table: 'playlist_item',
    one: "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-1000')",
    many: `delete from playlist_item where playlist_id in (select 'list-' || n from (${bulk(10)}) s)`,
  },
  {
    table: 'library_track',
    one: "update library_track set album_media_item_id = 'album-3' where media_item_id = 'track-5'",
    many: `update library_track set album_media_item_id = 'album-3'
      where media_item_id in (select 'track-' || (1000 + n) from (${bulk(2000)}) s)`,
  },
  {
    table: 'track',
    one: "delete from track where id = 'entry-1'",
    many: `delete from track where id in (select 'entry-' || (1000 + n) from (${bulk(2000)}) s)`,
  },
  {
    table: 'provider_reference',
    one: `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
      values ('ref-new', 'album-1', 'other', 'album', 'fixture-new')`,
    setup: catalogueImport,
    many: `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
      select 'ref-import-' || n, 'import-' || n, 'fixture', 'album', 'fixture-import-' || n from (${bulk(2000)}) s`,
  },
]

async function readMarks(session: pg.Client) {
  return z
    .array(z.object({ id: z.string() }))
    .parse(
      (
        await session.query(
          'select distinct media_item_id as id from browse_search_dirty',
        )
      ).rows,
    )
    .map((row) => row.id)
    .sort()
}

async function installedTables(session: pg.Client) {
  return z
    .array(z.object({ table: z.string() }))
    .parse(
      (
        await session.query(`select distinct event_object_table as table
          from information_schema.triggers where trigger_name like 'browse_search_mark_%'`)
      ).rows,
    )
    .map((row) => row.table)
    .sort()
}

// The search triggers a statement fired and their summed time.
async function searchTriggerTime(session: pg.Client, statement: string) {
  const result = await session.query(
    `explain (analyze, format json) ${statement}`,
  )
  const triggers = TriggerExplainSchema.parse(result.rows)[0][
    'QUERY PLAN'
  ][0].Triggers.filter((trigger) =>
    trigger['Trigger Name'].startsWith('browse_search_mark_'),
  )
  const ms = triggers.reduce((total, trigger) => total + trigger.Time, 0)
  return { triggers, ms }
}

async function withSession(run: (session: pg.Client) => Promise<void>) {
  const session = new pg.Client({
    ...connection,
    database: name,
    options: '-c jit=off',
  })
  await session.connect()
  try {
    await run(session)
  } finally {
    await session.end()
  }
}

it('marks exactly the library albums whose search values a write can change', async () => {
  await withSession(async (session) => {
    for (const write of cases) {
      await session.query('begin')
      try {
        for (const statement of write.statements) await session.query(statement)
        expect(
          await readMarks(session),
          `${write.table}: ${write.label}`,
        ).toEqual([...new Set(write.marks)].sort())
      } finally {
        await session.query('rollback')
      }
    }
    expect([...new Set(cases.map((write) => write.table))].sort()).toEqual(
      await installedTables(session),
    )
  })
})

it('bounds the search triggers of a one-row and a bulk write on each table', async () => {
  // One connection plans every statement, so a one-row write before a bulk
  // one would expose a reused plan.
  await withSession(async (session) => {
    for (const write of writes) {
      for (const [size, statement, budgetMs] of [
        ['one-row', write.one, 50],
        ['bulk', write.many, 750],
      ] as const) {
        await session.query('begin')
        try {
          if (size === 'bulk' && write.setup) await session.query(write.setup)
          const { triggers, ms } = await searchTriggerTime(session, statement)
          const marks = (await readMarks(session)).length
          process.stdout.write(
            `browse search triggers, ${size} ${write.table} write: ${ms.toFixed(1)}/${budgetMs} ms, ${marks} albums marked\n`,
          )
          expect(triggers.length, `${size} ${write.table}`).toBeGreaterThan(0)
          expect(ms, `${size} ${write.table}`).toBeLessThanOrEqual(budgetMs)
        } finally {
          await session.query('rollback')
        }
      }
    }
    expect([...new Set(writes.map((write) => write.table))].sort()).toEqual(
      await installedTables(session),
    )
  })
})

// The most frequent production writes are one-row updates that change
// nothing search reads, and inserts of unowned catalogue rows.
const frequentWrites: { label: string; statement: string }[] = [
  {
    label: 'unread metadata key of a track',
    statement: `update media_item set metadata = coalesce(metadata, '{}') || '{"fixture": 1}' where id = 'track-1'`,
  },
  {
    label: 'unread metadata key of a library album',
    statement: `update media_item set metadata = coalesce(metadata, '{}') || '{"fixture": 1}' where id = 'album-1'`,
  },
  {
    label: 'library album title',
    statement:
      "update media_item set title = 'Fixture renamed' where id = 'album-1'",
  },
  {
    label: 'play count of a library track',
    statement:
      "update library_track set scrobble_count = scrobble_count + 1 where media_item_id = 'track-1'",
  },
  {
    label: 'tag update time',
    statement: "update tag set updated_at = now() where id = 'tag-3'",
  },
  {
    label: 'credit on a catalogue album',
    statement:
      "insert into media_credit (media_item_id, artist_id, role) values ('catalogue-5', 'artist-9', 'artist')",
  },
  {
    label: 'provider reference of a catalogue album',
    statement: `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
      values ('ref-new', 'catalogue-3', 'other', 'album', 'fixture-new')`,
  },
]

// Medians measured on this fixture were 0.24 to 0.40 ms, and 0.78 ms for the
// tag, whose larger statement takes longer to plan. Executing the statement
// takes under 0.05 ms; the rest is building and planning it. The ceiling is
// about twice the slowest median. The first run on a connection, which
// compiles the function, takes several milliseconds and is not counted.
const frequentWriteCeilingMs = 1.5

it('keeps frequent one-row writes cheap', async () => {
  await withSession(async (session) => {
    for (const write of frequentWrites) {
      const times: number[] = []
      // The first run compiles the trigger function on this connection.
      for (let run = 0; run < 8; run++) {
        await session.query('begin')
        try {
          const { ms } = await searchTriggerTime(session, write.statement)
          if (run > 0) times.push(ms)
        } finally {
          await session.query('rollback')
        }
      }
      times.sort((a, b) => a - b)
      const median = times[Math.floor(times.length / 2)] ?? Infinity
      process.stdout.write(
        `browse search triggers, ${write.label}: median ${median.toFixed(2)}/${frequentWriteCeilingMs} ms\n`,
      )
      expect(median, write.label).toBeLessThanOrEqual(frequentWriteCeilingMs)
    }
  })
})

// Two transactions each write a row the other's trigger reads: neither sees
// the other's uncommitted row. The album must be marked once both commit.
// These commit, so the file's other tests run first and each case is undone.
const interleavings: {
  label: string
  first: string
  second: string
  undo: string[]
  marked: string
}[] = [
  {
    label: 'a track relinked while added to a playlist',
    first:
      "update library_track set album_media_item_id = 'album-45' where media_item_id = 'track-6'",
    second:
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-6')",
    undo: [
      "update library_track set album_media_item_id = 'album-7' where media_item_id = 'track-6'",
      "delete from playlist_item where playlist_id = 'playlist-a' and media_item_id = 'track-6'",
    ],
    marked: 'album-45',
  },
  {
    label: 'a track listed by an album while added to a playlist',
    first: `insert into track (id, album_media_item_id, track_media_item_id, title, position)
      values ('entry-race', 'album-46', 'track-6', 'Fixture entry', 9999)`,
    second:
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-6')",
    undo: [
      "delete from track where id = 'entry-race'",
      "delete from playlist_item where playlist_id = 'playlist-a' and media_item_id = 'track-6'",
    ],
    marked: 'album-46',
  },
]

it('marks the album when two transactions write what each other reads', async () => {
  await withSession(async (first) => {
    await withSession(async (second) => {
      for (const write of interleavings) {
        await first.query('truncate browse_search_dirty')
        try {
          await first.query('begin')
          await second.query('begin')
          await first.query(write.first)
          await second.query(write.second)
          await first.query('commit')
          await second.query('commit')
          expect(await readMarks(first), write.label).toContain(write.marked)
        } finally {
          await first.query('rollback')
          await second.query('rollback')
          for (const statement of write.undo) await first.query(statement)
          await first.query('truncate browse_search_dirty')
        }
      }
    })
  })
})
