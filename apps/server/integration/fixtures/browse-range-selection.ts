import type { BrowseSelectionTable } from '@repo/schemas/browse-selection'

const prefix: Record<BrowseSelectionTable, [string, number]> = {
  tracks: ['track-', 4],
  albums: ['album-', 4],
  films: ['film-', 4],
  artists: ['artist-', 4],
  'films/people': ['person-', 4],
  subscriptions: ['yt-test', 4],
  mixes: ['nts.mix-', 4],
  'subscriptions/channels': ['UC', 22],
  'mixes/shows': ['nts.show-', 4],
  'tracks/playlists': ['list-tracks-', 4],
  'albums/playlists': ['list-albums-', 4],
  'films/playlists': ['list-films-', 4],
  'mixes/playlists': ['list-mixes-', 4],
  'subscriptions/playlists': ['list-subscriptions-', 4],
  'films/collections': ['collection-film-', 4],
  'albums/collections': ['collection-album-', 4],
  'albums/tags': ['tag-album-', 4],
  'films/tags': ['tag-film-', 4],
}
export const idAt = (table: BrowseSelectionTable, index: number) => {
  const [start, length] = prefix[table]
  return `${start}${String(index).padStart(length, '0')}`
}

export const browseRangeSelectionFixtureSql = `
  insert into media_item (id, slug, media_type, title)
  select kind || '-' || k, kind || '-' || k, kind::media_type, 'Range fixture ' || k
  from (select lpad(n::text, 4, '0') k from generate_series(0, 1001) n) numbered
  cross join (values ('track'), ('album'), ('film')) kinds(kind);
  insert into library_track (media_item_id) select id from media_item where id ~ '^track-[0-9]{4}$';
  insert into album (media_item_id) select id from media_item where id ~ '^album-[0-9]{4}$';
  insert into film (media_item_id) select id from media_item where id ~ '^film-[0-9]{4}$';
  insert into artist (id, name, sort_name)
  select kind || '-' || k, kind || ' range fixture ' || k, 'Shared sort name'
  from (select lpad(n::text, 4, '0') k from generate_series(0, 1001) n) numbered
  cross join (values ('artist'), ('person')) kinds(kind);
  insert into media_credit (media_item_id, artist_id, role)
  select 'album-0000', id, 'artist' from artist where id ~ '^artist-[0-9]{4}$'
  union all select 'film-0000', id, 'actor' from artist where id ~ '^person-[0-9]{4}$';
  insert into subscription_source (id, type, title, history_complete)
  select 'UC' || lpad(n::text, 22, '0'), 'youtube', 'Range fixture', n % 2 = 0 from generate_series(0, 1001) n
  union all select 'nts.show-' || lpad(n::text, 4, '0'), 'nts', 'Range fixture', n % 2 = 0 from generate_series(0, 1001) n;
  insert into subscription_item (id, source_id, type, title, published_at, search)
  select 'yt-test' || k, 'UC0000000000000000000000', 'youtube', 'Range fixture ' || k, '2024-01-01'::timestamp, to_tsvector('simple','Range fixture')
  from (select lpad(n::text, 4, '0') k from generate_series(0, 1001) n) numbered
  union all select 'nts.mix-' || k, 'nts.show-0000', 'nts', 'Range fixture ' || k, '2024-01-01'::timestamp, to_tsvector('simple','Range fixture')
  from (select lpad(n::text, 4, '0') k from generate_series(0, 1001) n) numbered;
  insert into library_playlist (id, library, type, name)
  select 'list-' || library || '-' || lpad(n::text, 4, '0'), library, 'playlist', 'Range fixture ' || lpad(n::text, 4, '0')
  from generate_series(0, 1001) n cross join (values ('tracks'), ('albums'), ('films'), ('subscriptions'), ('mixes')) libraries(library);
  insert into playlist (id, kind, name)
  select 'collection-' || kind || '-' || lpad(n::text, 4, '0'), 'collection', 'Range fixture ' || kind || ' ' || lpad(n::text, 4, '0')
  from generate_series(0, 1001) n cross join (values ('album'), ('film')) kinds(kind);
  insert into playlist_item (playlist_id, media_item_id, position)
  select id, 'film-0000', 1 from playlist where id ~ '^collection-film-[0-9]{4}$'
  union all select id, 'album-0000', 1 from playlist where id ~ '^collection-album-[0-9]{4}$';
  insert into tag (id, media_type, name)
  select 'tag-' || kind || '-' || k, kind::media_type, 'Range fixture ' || k
  from (select lpad(n::text, 4, '0') k from generate_series(0, 1001) n) numbered
  cross join (values ('album'), ('film')) kinds(kind);
`
