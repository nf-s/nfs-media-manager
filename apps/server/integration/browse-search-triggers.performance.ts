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
// one of a hundred playlists. Each library track links the album of the
// fixture's formula under its name and credits the artist of its number
// modulo a thousand. The first two thousand carry a track tag in Browse, and
// the first ten a Last.fm source. Two tracks of album 70 show its title, a
// library track shows the title of a catalogue album, and a track outside the
// library is linked, listed, tagged, credited and held like a library track.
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
    insert into track_tag (media_item_id, tag_id, owner)
    select 'track-' || n, 'tag-' || (1 + n % 100), 'added' from generate_series(1, 2000) n;
    insert into track_tag (media_item_id, tag_id, sonovault)
    values ('track-2001', 'tag-1', true);
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    select 'fixture', 'artist ' || n, 'track ' || n, 'track-' || n from generate_series(1, 10) n;
    update library_track set album_name = null where media_item_id in ('track-69', 'track-1068');
    insert into media_item (id, slug, media_type, title) values
      ('track-catalogue-link', 'track-catalogue-link', 'track', 'Fixture track');
    insert into library_track (media_item_id, album_media_item_id)
    values ('track-catalogue-link', 'catalogue-11');
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    values ('entry-catalogue', 'catalogue-9', 'track-9', 'Fixture entry', 1);
    insert into playlist (id, name, kind, source)
    values ('playlist-spotify', 'Fixture Spotify playlist', 'playlist', 'spotify');
    insert into media_item (id, slug, media_type, title, in_library) values
      ('track-unowned', 'track-unowned', 'track', 'Fixture unowned track', false);
    insert into library_track (media_item_id, album_media_item_id) values ('track-unowned', 'album-70');
    insert into media_credit (media_item_id, artist_id, role) values ('track-unowned', 'artist-12', 'artist');
    insert into track (id, album_media_item_id, track_media_item_id, title, position)
    values ('entry-unowned', 'album-2', 'track-unowned', 'Fixture entry', 20001);
    insert into track_tag (media_item_id, tag_id, owner) values ('track-unowned', 'tag-1', 'added');
    insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
    values ('fixture', 'unowned', 'unowned', 'track-unowned');
    insert into playlist_item (playlist_id, media_item_id) values
      ('playlist-spotify', 'track-50'), ('playlist-spotify', 'track-unowned');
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
    'library_track',
    'track_tag',
    'lastfm_track_source',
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

const albumOfTrack = (n: number) => 1 + ((n + Math.floor(n / 1000)) % 1000)
const artistOfTrack = (n: number) => ((n - 1) % 1000) + 1
const tracks = (keep: (n: number) => boolean) =>
  Array.from({ length: 20000 }, (_, index) => index + 1)
    .filter(keep)
    .map((n) => `track-${n}`)
// The library tracks linking library album `album-<album>`.
const linkedTo = (album: number) => tracks((n) => albumOfTrack(n) === album)
// The library tracks an album lists: entry 1, and entries 1001 onwards.
const listedOn = (album: number) => [
  ...(album === 500 ? ['track-5'] : []),
  ...tracks((n) => n > 1000 && 1 + ((n * 7) % 1000) === album),
]
// The library tracks credited to artist `artist-<artist>`.
const creditedTo = (artist: number) =>
  tracks((n) => artistOfTrack(n) === artist)
// The library albums and tracks whose artist tag labels read a tag
// (`labelled`), and those whose album or track tags name it.
const labelledItems = (tag: number) => [
  ...labelled(tag),
  ...tracks((n) => {
    const artist = artistOfTrack(n)
    return artist <= 900 && 1 + ((artist + 50) % 100) === tag
  }),
]
const taggedItems = (tag: number) => [
  ...tagged(tag),
  ...tracks((n) => 1 + (albumOfTrack(n) % 100) === tag),
  ...tracks((n) => n <= 2000 && 1 + (n % 100) === tag),
]
// An artist's library albums and tracks.
const artistItems = (artist: number) => [
  `album-${artist}`,
  ...creditedTo(artist),
]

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
    label:
      'titles of a catalogue album, a track outside the library and a film',
    statements: [
      "update media_item set title = 'Fixture renamed' where id in ('catalogue-1', 'track-unowned', 'film-1')",
    ],
    marks: [],
  },
  {
    table: 'media_item',
    label: 'library track title',
    statements: [
      "update media_item set title = 'Fixture renamed' where id = 'track-1'",
    ],
    marks: ['track-1'],
  },
  // Tracks 69 and 1068 link album 70 without an album name of their own.
  {
    table: 'media_item',
    label: 'title of an album that tracks show',
    statements: [
      "update media_item set title = 'Fixture renamed' where id = 'album-70'",
    ],
    marks: ['album-70', 'track-69', 'track-1068'],
  },
  {
    table: 'media_item',
    label: 'title of a catalogue album that a track shows',
    statements: [
      "update media_item set title = 'Fixture renamed' where id = 'catalogue-11'",
    ],
    marks: ['track-catalogue-link'],
  },
  {
    table: 'media_item',
    label: 'album leaves the library',
    statements: [
      "update media_item set in_library = false where id = 'album-2'",
    ],
    marks: ['album-2', ...listedOn(2)],
  },
  {
    table: 'media_item',
    label: 'catalogue album listing a track joins the library',
    statements: [
      "update media_item set in_library = true where id = 'catalogue-9'",
    ],
    marks: ['catalogue-9', 'track-9'],
  },
  {
    table: 'media_item',
    label: 'track leaves the library',
    statements: [
      "update media_item set in_library = false where id = 'track-2'",
    ],
    marks: ['track-2'],
  },
  {
    table: 'media_item',
    label: 'track joins the library',
    statements: [
      "update media_item set in_library = true where id = 'track-unowned'",
    ],
    marks: ['track-unowned'],
  },
  {
    table: 'media_item',
    label: 'Spotify track search of a track',
    statements: [
      `update media_item set metadata = '{"spotifyTrackSearch": {"query": "Fixture"}}' where id = 'track-3'`,
    ],
    marks: ['track-3'],
  },
  {
    table: 'media_item',
    label: 'Spotify track search of an album, and another key of a track',
    statements: [
      `update media_item set metadata = '{"spotifyTrackSearch": {"query": "Fixture"}}' where id = 'album-3'`,
      `update media_item set metadata = '{"fixture": 1}' where id = 'track-3'`,
    ],
    marks: [],
  },
  {
    table: 'media_item',
    label: 'source label of a track',
    statements: [
      "update media_item set source_label = 'spotify' where id = 'track-4'",
    ],
    marks: ['track-4'],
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
      `update media_item set metadata = '{"browse": {"country": "Fixture"}}', summary = 'Fixture',
        release_date = now() where id = 'track-1'`,
    ],
    marks: [],
  },
  {
    table: 'media_item',
    label: 'insert a library and a catalogue album and track',
    statements: [
      `insert into media_item (id, slug, media_type, title, in_library) values
        ('album-new', 'album-new', 'album', 'Fixture new', true),
        ('catalogue-new', 'catalogue-new', 'album', 'Fixture new', false),
        ('track-new', 'track-new', 'track', 'Fixture new', true),
        ('track-unowned-new', 'track-unowned-new', 'track', 'Fixture new', false)`,
    ],
    marks: ['album-new', 'track-new'],
  },
  // The album's links are cleared and its track list deleted.
  {
    table: 'media_item',
    label: 'delete a library and a catalogue album',
    statements: [
      "delete from media_item where id in ('album-7', 'catalogue-4')",
    ],
    marks: ['album-7', ...linkedTo(7), ...listedOn(7)],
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
    label: 'artist credit on a library track',
    statements: [
      "insert into media_credit (media_item_id, artist_id, role) values ('track-1', 'artist-9', 'artist')",
    ],
    marks: ['track-1'],
  },
  {
    table: 'media_credit',
    label: 'other credits',
    statements: [
      `insert into media_credit (media_item_id, artist_id, role) values
        ('album-8', 'artist-9', 'producer'), ('catalogue-5', 'artist-9', 'artist'),
        ('track-1', 'artist-9', 'producer'), ('track-unowned', 'artist-9', 'artist'),
        ('film-1', 'artist-9', 'artist')`,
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
    label: 'credited name, and the billing order of a track',
    statements: [
      "update media_credit set credited_as = 'Fixture' where media_item_id in ('album-9', 'track-9')",
      "update media_credit set billing_order = 1 where media_item_id = 'track-9'",
    ],
    marks: [],
  },
  {
    table: 'media_credit',
    label: 'delete a credit',
    statements: [
      "delete from media_credit where media_item_id in ('album-10', 'track-10')",
    ],
    marks: ['album-10', 'track-10'],
  },
  {
    table: 'artist',
    label: 'rename',
    statements: [
      "update artist set name = 'Fixture renamed' where id = 'artist-12'",
    ],
    marks: artistItems(12),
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
    marks: artistItems(13),
  },
  {
    table: 'artist_provider_current_state',
    label: 'profile with other tags',
    statements: [
      `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-new', 'artist-14', 'lastfm', '{}', '{"tags": ["Fixture other"]}')`,
      "update artist_provider_current_state set latest_snapshot_id = 'snapshot-new' where artist_id = 'artist-14'",
    ],
    marks: artistItems(14),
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
    marks: artistItems(950),
  },
  {
    table: 'artist_provider_current_state',
    label: 'delete',
    statements: [
      "delete from artist_provider_current_state where artist_id = 'artist-16'",
    ],
    marks: artistItems(16),
  },
  {
    table: 'artist_provider_snapshot',
    label: 'tags of a current profile',
    statements: [
      `update artist_provider_snapshot set normalized_data = '{"tags": ["Fixture other"]}' where id = 'snapshot-17'`,
    ],
    marks: artistItems(17),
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
    marks: artistItems(18),
  },
  {
    table: 'artist_provider_snapshot',
    label: 'delete a current profile',
    statements: [
      "delete from artist_provider_snapshot where id = 'snapshot-19'",
    ],
    marks: artistItems(19),
  },
  {
    table: 'tag',
    label: 'rename',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-1'"],
    marks: [...taggedItems(1), ...labelledItems(1)],
  },
  {
    table: 'tag',
    label: 'hide',
    statements: ["update tag set hidden = true where id = 'tag-2'"],
    marks: [...taggedItems(2), ...labelledItems(2)],
  },
  {
    table: 'tag',
    label: 'rename an alias target',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-5'"],
    marks: [...taggedItems(5), ...labelledItems(5), ...artistItems(8)],
  },
  {
    table: 'tag',
    label: 'rename an identity target',
    statements: ["update tag set name = 'Fixture renamed' where id = 'tag-6'"],
    marks: [...taggedItems(6), ...labelledItems(6), ...artistItems(10)],
  },
  {
    table: 'tag',
    label: 'insert a tag named by profiles',
    statements: [
      "insert into tag (id, media_type, name, kind) values ('tag-new', 'album', 'Fixture tag 3', 'genre')",
    ],
    marks: labelledItems(3),
  },
  {
    table: 'tag',
    label: 'delete',
    statements: ["delete from tag where id = 'tag-4'"],
    marks: [...taggedItems(4), ...labelledItems(4)],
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
    marks: artistItems(7),
  },
  {
    table: 'tag_alias',
    label: 'retarget',
    statements: [
      "update tag_alias set target_tag_id = 'tag-7' where source_tag_id = 'tag-alias-two'",
    ],
    marks: artistItems(8),
  },
  {
    table: 'tag_alias',
    label: 'delete',
    statements: ["delete from tag_alias where source_tag_id = 'tag-alias-two'"],
    marks: artistItems(8),
  },
  {
    table: 'tag_identity',
    label: 'insert',
    statements: [
      `insert into tag_identity (media_type, normalized_name, kind, tag_id)
        values ('album', 'fixture identity', 'genre', 'tag-6')`,
    ],
    marks: artistItems(9),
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
    marks: artistItems(10),
  },
  {
    table: 'tag_identity',
    label: 'delete',
    statements: [
      "delete from tag_identity where normalized_name = 'fixture identity two'",
    ],
    marks: artistItems(10),
  },
  {
    table: 'media_item_tag',
    label: 'tag a library and a catalogue album',
    statements: [
      `insert into media_item_tag (media_item_id, tag_id) values
        ('album-20', 'tag-50'), ('catalogue-6', 'tag-50')`,
    ],
    marks: ['album-20', ...linkedTo(20)],
  },
  {
    table: 'media_item_tag',
    label: 'tag a catalogue album that a track links',
    statements: [
      "insert into media_item_tag (media_item_id, tag_id) values ('catalogue-11', 'tag-50')",
    ],
    marks: ['track-catalogue-link'],
  },
  {
    table: 'media_item_tag',
    label: 'delete',
    statements: ["delete from media_item_tag where media_item_id = 'album-21'"],
    marks: ['album-21', ...linkedTo(21)],
  },
  {
    table: 'track_tag',
    label: 'tag a track in Browse',
    statements: [
      "insert into track_tag (media_item_id, tag_id, owner) values ('track-1', 'tag-50', 'added')",
    ],
    marks: ['track-1'],
  },
  {
    table: 'track_tag',
    label: 'tags outside Browse and of a track outside the library',
    statements: [
      `insert into track_tag (media_item_id, tag_id, sonovault, owner) values
        ('track-1', 'tag-50', true, null), ('track-2', 'tag-50', false, 'removed'),
        ('track-unowned', 'tag-50', false, 'added')`,
    ],
    marks: [],
  },
  {
    table: 'track_tag',
    label: 'a tag joins Browse',
    statements: [
      "update track_tag set verified = true where media_item_id = 'track-2001'",
    ],
    marks: ['track-2001'],
  },
  {
    table: 'track_tag',
    label: 'a tag leaves Browse',
    statements: [
      "update track_tag set owner = 'removed' where media_item_id = 'track-100'",
    ],
    marks: ['track-100'],
  },
  {
    table: 'track_tag',
    label: 'unsearched columns and a tag staying outside Browse',
    statements: [
      "update track_tag set fetched_at = now(), owner_changed_at = now() where media_item_id = 'track-100'",
      "update track_tag set owner = 'removed' where media_item_id = 'track-2001'",
    ],
    marks: [],
  },
  {
    table: 'track_tag',
    label: 'delete',
    statements: [
      "delete from track_tag where media_item_id in ('track-100', 'track-2001')",
    ],
    marks: ['track-100'],
  },
  // Playlist A holds album 11, track 5 (of library album 6, listed by album
  // 500), track 7 (of library album 8), a catalogue album and a film.
  {
    table: 'playlist',
    label: 'rename a playlist',
    statements: [
      "update playlist set name = 'Fixture renamed' where id = 'playlist-a'",
    ],
    marks: [
      'album-11',
      'album-6',
      'album-500',
      'album-8',
      'track-5',
      'track-7',
    ],
  },
  {
    table: 'playlist',
    label: 'playlist becomes a collection',
    statements: [
      "update playlist set kind = 'collection' where id = 'playlist-a'",
    ],
    marks: [
      'album-11',
      'album-6',
      'album-500',
      'album-8',
      'track-5',
      'track-7',
    ],
  },
  {
    table: 'playlist',
    label: 'source',
    statements: [
      "update playlist set source = 'spotify-liked' where id in ('playlist-a', 'playlist-spotify')",
    ],
    marks: ['track-5', 'track-7', 'track-50'],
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
    marks: [
      'album-11',
      'album-6',
      'album-500',
      'album-8',
      'track-5',
      'track-7',
    ],
  },
  {
    table: 'playlist_item',
    label: 'add a track of a library album',
    statements: [
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-1000')",
    ],
    marks: ['album-2', 'track-1000'],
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
    marks: ['album-6', 'album-500', 'track-5'],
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
    marks: ['album-6', 'album-40', 'track-5'],
  },
  {
    table: 'library_track',
    label:
      'unsearched columns, and searched columns of a track outside the library',
    statements: [
      `update library_track set scrobble_count = 9, last_listened_at = now(), duration_sec = 1,
        isrc = 'ZZFIX2699999', spotify_album_id = 'fixture', date_added = now(), has_own_tags = true,
        version_group_id = 'fixture', album_link_strategy = 'album-title'
        where media_item_id = 'track-5'`,
      `update library_track set album_name = 'Fixture renamed', spotify_track_id = 'fixture-unowned'
        where media_item_id = 'track-unowned'`,
    ],
    marks: [],
  },
  {
    table: 'library_track',
    label: 'album name',
    statements: [
      "update library_track set album_name = 'Fixture renamed' where media_item_id = 'track-1'",
    ],
    marks: ['track-1'],
  },
  {
    table: 'library_track',
    label: 'Spotify track ID',
    statements: [
      "update library_track set spotify_track_id = 'fixture-spotify' where media_item_id = 'track-1'",
    ],
    marks: ['track-1'],
  },
  {
    table: 'library_track',
    label: 'insert',
    statements: [
      "insert into media_item (id, slug, media_type, title) values ('track-new', 'track-new', 'track', 'Fixture new')",
      'delete from browse_search_dirty',
      "insert into library_track (media_item_id) values ('track-new')",
    ],
    marks: ['track-new'],
  },
  {
    table: 'library_track',
    label: 'upsert that inserts nothing and changes no searched column',
    statements: [
      `insert into library_track (media_item_id, album_media_item_id, album_name) values ('track-1', 'album-3', 'Fixture album 3')
        on conflict (media_item_id) do update set scrobble_count = library_track.scrobble_count + 1`,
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
    marks: ['album-7', 'album-41', 'track-6'],
  },
  {
    table: 'library_track',
    label: 'delete a track in a playlist',
    statements: ["delete from library_track where media_item_id = 'track-7'"],
    marks: ['album-8', 'track-7'],
  },
  {
    table: 'library_track',
    label: 'delete the media item of a track in a playlist',
    statements: ["delete from media_item where id = 'track-7'"],
    marks: ['album-8', 'track-7'],
  },
  {
    table: 'library_track',
    label: 'delete a track in no playlist',
    statements: ["delete from library_track where media_item_id = 'track-6'"],
    marks: ['album-7', 'track-6'],
  },
  {
    table: 'track',
    label: 'list a track in a playlist',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-new', 'album-42', 'track-5', 'Fixture entry', 9999)`,
    ],
    marks: ['album-42', 'track-5'],
  },
  {
    table: 'track',
    label: 'list a track in no playlist',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-new', 'album-43', 'track-6', 'Fixture entry', 9999)`,
    ],
    marks: ['album-43', 'track-6'],
  },
  // Over-marked: the album may be joining the library in a concurrent
  // transaction.
  {
    table: 'track',
    label: 'list a track on a catalogue album',
    statements: [
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-other', 'catalogue-8', 'track-5', 'Fixture entry', 9999)`,
    ],
    marks: ['track-5'],
  },
  {
    table: 'track',
    label: 'unsearched columns, and a track outside the library',
    statements: [
      "update track set title = 'Fixture renamed', duration_sec = 1, position = 0 where id = 'entry-1'",
      `insert into track (id, album_media_item_id, track_media_item_id, title, position)
        values ('entry-other', 'catalogue-8', 'track-unowned', 'Fixture entry', 9999)`,
    ],
    marks: [],
  },
  {
    table: 'track',
    label: 'delete',
    statements: ["delete from track where id = 'entry-1'"],
    marks: ['album-500', 'track-5'],
  },
  // Over-marked like a listing: any source row gives the label.
  {
    table: 'lastfm_track_source',
    label: 'insert',
    statements: [
      `insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id) values
        ('fixture', 'other', 'other', 'track-1'), ('fixture', 'other', 'unowned', 'track-unowned')`,
    ],
    marks: ['track-1'],
  },
  {
    table: 'lastfm_track_source',
    label: 'link another track',
    statements: [
      "update lastfm_track_source set track_media_item_id = 'track-20' where track_key = 'track 2'",
    ],
    marks: ['track-2', 'track-20'],
  },
  {
    table: 'lastfm_track_source',
    label: 'unsearched column',
    statements: [
      "update lastfm_track_source set manually_matched = true where track_key = 'track 2'",
    ],
    marks: [],
  },
  {
    table: 'lastfm_track_source',
    label: 'delete',
    statements: [
      "delete from lastfm_track_source where track_key in ('track 3', 'unowned')",
    ],
    marks: ['track-3'],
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
    label: 'unsearched columns, and a track',
    statements: [
      "update provider_reference set external_id = 'fixture-changed', is_primary = true where id = 'ref-album-32'",
      `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
        values ('ref-track', 'track-1', 'other', 'track', 'fixture-track')`,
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
// A library import: new library tracks, then their library tracks and
// credits. The setups that mark items clear the marks, so the counts are
// those of the measured statement.
const trackImport = `insert into media_item (id, slug, media_type, title)
  select 'import-track-' || n, 'import-track-' || n, 'track', 'Fixture import ' || n from (${bulk(2000)}) s`
const libraryTrackImport = `insert into library_track (media_item_id, album_media_item_id, album_name)
  select 'import-track-' || n, 'album-' || (1 + n % 1000), 'Fixture album ' || (1 + n % 1000) from (${bulk(2000)}) s`
const firstTracks = `select 'track-' || n from (${bulk(2000)}) s`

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
    table: 'media_item',
    one: "update media_item set title = 'Fixture renamed' where id = 'album-70'",
    many: trackImport,
  },
  {
    table: 'media_item',
    one: "update media_item set in_library = false where id = 'album-2'",
    many: `update media_item set metadata = coalesce(metadata, '{}') || '{"spotifyTrackSearch": {}}'
      where id in (${firstTracks})`,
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
    one: "insert into media_credit (media_item_id, artist_id, role) values ('track-1', 'artist-2', 'artist')",
    setup: `${trackImport}; ${libraryTrackImport}; delete from browse_search_dirty`,
    many: `insert into media_credit (media_item_id, artist_id, role)
      select 'import-track-' || n, 'artist-' || (1 + n % 1000), 'artist' from (${bulk(2000)}) s`,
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
  // An artist credited on two thousand library tracks.
  {
    table: 'artist',
    one: "update artist set name = 'Fixture renamed artist' where id = 'artist-2'",
    setup: `insert into media_credit (media_item_id, artist_id, role)
      select 'track-' || n, 'artist-1', 'artist' from (${bulk(2000)}) s on conflict do nothing;
      delete from browse_search_dirty`,
    many: "update artist set name = 'Fixture renamed artist' where id = 'artist-1'",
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
  // An album tag of albums linked by two thousand library tracks.
  {
    table: 'tag',
    one: "update tag set hidden = true where id = 'tag-2'",
    setup: `update library_track set album_media_item_id = 'album-' || (100 * (1 + n % 10))
      from (${bulk(2000)}) s where media_item_id = 'track-' || n;
      delete from browse_search_dirty`,
    many: "update tag set name = 'Fixture renamed tag' where id = 'tag-1'",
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
    table: 'track_tag',
    one: "insert into track_tag (media_item_id, tag_id, owner) values ('track-1', 'tag-50', 'added')",
    many: `insert into track_tag (media_item_id, tag_id, owner)
      select 'track-' || n, 'tag-50', 'added' from (${bulk(4000)}) s where n > 2000`,
  },
  {
    table: 'track_tag',
    one: "update track_tag set fetched_at = now() where media_item_id = 'track-1'",
    many: "update track_tag set owner = 'removed'",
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
    table: 'playlist',
    one: "update playlist set source = 'spotify' where id = 'list-1'",
    many: "update playlist set source = 'spotify'",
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
    table: 'library_track',
    one: "update library_track set scrobble_count = scrobble_count + 1, last_listened_at = now() where media_item_id = 'track-1'",
    many: `update library_track set scrobble_count = scrobble_count + 1, last_listened_at = now()
      where media_item_id in (${firstTracks})`,
  },
  {
    table: 'library_track',
    one: "update library_track set spotify_track_id = 'fixture-spotify' where media_item_id = 'track-1'",
    setup: `${trackImport}; delete from browse_search_dirty`,
    many: libraryTrackImport,
  },
  {
    table: 'track',
    one: "delete from track where id = 'entry-1'",
    many: `delete from track where id in (select 'entry-' || (1000 + n) from (${bulk(2000)}) s)`,
  },
  {
    table: 'lastfm_track_source',
    one: `insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
      values ('fixture', 'other', 'other', 'track-1')`,
    many: `insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
      select 'fixture', 'import', 'import ' || n, 'track-' || n from (${bulk(2000)}) s`,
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

it('marks exactly the library albums and tracks whose search values a write can change', async () => {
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
        // A one-row write is timed three times, each in its own transaction,
        // and the quickest kept: a single run on a shared runner has measured
        // ten times its usual time.
        const runs = size === 'one-row' ? 3 : 1
        let ms = Infinity
        let fired = 0
        let marks = 0
        for (let run = 0; run < runs; run++) {
          await session.query('begin')
          try {
            if (size === 'bulk' && write.setup) await session.query(write.setup)
            const timed = await searchTriggerTime(session, statement)
            ms = Math.min(ms, timed.ms)
            fired = timed.triggers.length
            marks = (await readMarks(session)).length
          } finally {
            await session.query('rollback')
          }
        }
        process.stdout.write(
          `browse search triggers, ${size} ${write.table} write: ${ms.toFixed(1)}/${budgetMs} ms, ${marks} items marked\n`,
        )
        expect(fired, `${size} ${write.table}`).toBeGreaterThan(0)
        expect(ms, `${size} ${write.table}`).toBeLessThanOrEqual(budgetMs)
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
    label: 'last listened time of a library track',
    statement:
      "update library_track set last_listened_at = now(), scrobble_count = scrobble_count + 1 where media_item_id = 'track-1'",
  },
  {
    label: 'library track title',
    statement:
      "update media_item set title = 'Fixture renamed' where id = 'track-1'",
  },
  {
    label: 'track tag fetch time',
    statement:
      "update track_tag set fetched_at = now() where media_item_id = 'track-1'",
  },
  {
    label: 'Last.fm source match flag',
    statement:
      "update lastfm_track_source set manually_matched = true where track_key = 'track 1'",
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

// Medians measured on this fixture were 0.29 to 0.40 ms, 0.76 to 0.87 ms for
// media items, whose three rules make a larger statement, and 1.02 to 1.09 ms
// for the tag, whose statement is the largest. Executing the statement takes
// under 0.05 ms; the rest is building and planning it. The first run on a
// connection, which compiles the function, takes several milliseconds and is
// not counted. Shared CI runners have measured medians up to 1.53 ms.
const frequentWriteCeilingMs = 2.5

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
// the other's uncommitted row. The item must be marked once both commit.
// A tag write and a track tag write wait for each other on a Tracks facet
// mark, so they cannot interleave; a track tag marks its track without
// reading its tag in any case.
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
  {
    label: 'an album leaving the library while it lists a track',
    first: "update media_item set in_library = false where id = 'album-47'",
    second: `insert into track (id, album_media_item_id, track_media_item_id, title, position)
      values ('entry-race', 'album-47', 'track-6', 'Fixture entry', 9999)`,
    undo: [
      "delete from track where id = 'entry-race'",
      "update media_item set in_library = true where id = 'album-47'",
    ],
    marked: 'track-6',
  },
  {
    label: 'an album renamed while a track of it clears its album name',
    first:
      "update media_item set title = 'Fixture renamed' where id = 'album-48'",
    second:
      "update library_track set album_name = null where media_item_id = 'track-47'",
    undo: [
      "update media_item set title = 'Fixture album 48' where id = 'album-48'",
      "update library_track set album_name = 'Fixture album 48' where media_item_id = 'track-47'",
    ],
    marked: 'track-47',
  },
  {
    label: 'an album tagged while a track is linked to it',
    first:
      "insert into media_item_tag (media_item_id, tag_id) values ('album-49', 'tag-60')",
    second:
      "update library_track set album_media_item_id = 'album-49' where media_item_id = 'track-6'",
    undo: [
      "delete from media_item_tag where media_item_id = 'album-49' and tag_id = 'tag-60'",
      "update library_track set album_media_item_id = 'album-7' where media_item_id = 'track-6'",
    ],
    marked: 'track-6',
  },
  {
    label: 'a playlist given a source while a track is added to it',
    first: "update playlist set source = 'spotify' where id = 'playlist-a'",
    second:
      "insert into playlist_item (playlist_id, media_item_id) values ('playlist-a', 'track-8')",
    undo: [
      "update playlist set source = null where id = 'playlist-a'",
      "delete from playlist_item where playlist_id = 'playlist-a' and media_item_id = 'track-8'",
    ],
    marked: 'track-8',
  },
]

it('marks the item when two transactions write what each other reads', async () => {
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
